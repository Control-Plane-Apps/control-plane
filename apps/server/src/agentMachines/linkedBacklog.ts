import {
  LinkedWorkerGrant,
  LOCAL_AGENT_MACHINE,
  type ProjectId,
  type ThreadId,
  type OrchestrationAgentMessageSource,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import { isCapacityShortage } from "./admissionRefill.ts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import type { AgentMachinesShape, PlacementInputs } from "./AgentMachines.ts";
import { RemoteAgentError, type RemoteAgentsShape } from "./RemoteAgents.ts";
import { isReportedWait } from "./admissionRefill.ts";
import { placeAgent } from "./placement.ts";
import { managerPhases, decodeRoute, encodePhaseValue } from "../orchestration/managerPhases.ts";
import { agentCreateIds, agentPushId } from "../orchestration/agentProtocol.ts";
import { projectMoveFenceOwner } from "../reach/projectMoveFence.ts";
import { stricterRuntimeMode } from "../mcp/toolkits/agents/agentScope.ts";
import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import type { PlacedAgentContextInput } from "../provider/placedAgentContext.ts";

type Requirements = NonNullable<OrchestrationAgentMessageSource["backlog"]>;
export function selectLinkedHost(
  inputs: PlacementInputs,
  allowed: readonly string[],
  requirements: Requirements,
  now: number,
  named = allowed.length === 1,
) {
  const candidates = inputs.candidates.map((candidate) => {
    const { id, capacity } = candidate;
    if (
      id === LOCAL_AGENT_MACHINE ||
      !allowed.includes(id) ||
      (!named && inputs.settings.machines[id]?.preference === 0) ||
      !inputs.peerProjectIds.get(id) ||
      requirements.capabilities.some(
        (c) => c !== capacity?.platform && c !== capacity?.architecture,
      )
    )
      return { ...candidate, ineligibleReason: "outside approved linked scope" };
    return candidate;
  });
  const choice = placeAgent({
    settings: inputs.settings,
    now,
    candidates,
    requested: allowed.length === 1 ? allowed[0] : undefined,
  });
  if (
    choice.kind !== "placed" ||
    !allowed.includes(choice.machineId) ||
    choice.machineId === LOCAL_AGENT_MACHINE
  )
    return null;
  const peerProjectId = inputs.peerProjectIds.get(choice.machineId);
  return peerProjectId
    ? { machineId: choice.machineId, machineLabel: choice.label, peerProjectId }
    : null;
}

// Discovery and sends remain parallel. Only selection follows durable queue
// order. A skipped row must release its successor without jumping an older row.
export const makeLinkedBatch = Effect.fnUntraced(function* (size: number) {
  const gates = yield* Effect.forEach(Array.from({ length: size }), () => Deferred.make<void>());
  const finished = new Set<number>();
  let cursor = 0;
  const finish = (index: number) =>
    Effect.gen(function* () {
      if (index < cursor) return;
      finished.add(index);
      while (finished.delete(cursor)) {
        const next = gates[++cursor];
        if (next) yield* Deferred.succeed(next, undefined);
      }
    }).pipe(Effect.uninterruptible);
  const booked = new Map<string, { bytes: number; millicores: number }>();
  const draining = new Set<string>();
  const select = Effect.fnUntraced(function* (
    index: number,
    inputs: PlacementInputs,
    allowed: readonly string[],
    requirements: Requirements,
    named: boolean,
    fallback?: PlacementInputs,
  ) {
    const gate = gates[index];
    if (index && gate) yield* Deferred.await(gate);
    const now = yield* DateTime.now;
    const demand = requirements.nextPhase;
    const candidates = inputs.candidates.map((candidate) => {
      if (draining.has(candidate.id))
        return { ...candidate, ineligibleReason: "Waiting for older linked assignment" };
      const used = booked.get(candidate.id);
      const offer = candidate.capacity;
      if (!used || !offer) return candidate;
      if (offer.resources) {
        const { available, peak } = offer.resources;
        const headroom = Math.min(
          offer.headroom,
          (available.bytes - used.bytes) / peak.bytes,
          (available.millicores - used.millicores) / peak.millicores,
        );
        return { ...candidate, capacity: { ...offer, headroom } };
      }
      // Older peers report only the limiting ratio. Charge the larger fraction.
      const spent = Math.max(used.bytes / demand.bytes, used.millicores / demand.millicores);
      return { ...candidate, capacity: { ...offer, headroom: offer.headroom - spent } };
    });
    const selected = selectLinkedHost(
      { ...inputs, candidates },
      allowed,
      requirements,
      DateTime.toEpochMillis(now),
      named,
    );
    if (selected) {
      const previous = booked.get(selected.machineId);
      const peak =
        candidates.find((c) => c.id === selected.machineId)?.capacity?.resources?.peak ?? demand;
      booked.set(selected.machineId, {
        bytes: (previous?.bytes ?? 0) + peak.bytes,
        millicores: (previous?.millicores ?? 0) + peak.millicores,
      });
    }
    // A shortage response has no platform or architecture. A smaller probe
    // can identify one eligible drain target, never authorize the large job.
    const waiting =
      !selected && fallback
        ? selectLinkedHost(
            fallback,
            allowed.filter(
              (id) =>
                !draining.has(id) &&
                !booked.has(id) &&
                inputs.peerProjectIds.get(id) === fallback.peerProjectIds.get(id) &&
                inputs.candidates.some(
                  (c) => c.id === id && isCapacityShortage(c.ineligibleReason),
                ),
            ),
            requirements,
            DateTime.toEpochMillis(now),
            named,
          )
        : null;
    if (waiting) draining.add(waiting.machineId);
    yield* finish(index);
    return { selected, now, waiting };
  });
  return { select, finish };
});

const decodeGrant = Schema.decodeUnknownEffect(Schema.fromJsonString(LinkedWorkerGrant));
const decodePin = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      machineId: Schema.String,
      machineLabel: Schema.String,
      peerProjectId: Schema.String,
      createdAt: Schema.String,
    }),
  ),
);
interface Pending {
  request_id: string;
  decision_id: string;
  manager_id: ThreadId;
  next_worker_id: ThreadId;
  coordinator_id: ThreadId;
  project_id: ProjectId;
  destination_id: string;
  linked_grant: string;
  linked_route: string | null;
  source_json: string;
  action: string;
  stopped: string | null;
  accepted: number;
  linked_sent: number;
}
export function linkedBacklog(
  sql: SqlClient.SqlClient,
  machines: Pick<AgentMachinesShape, "placementInputs" | "linkedWaits">,
  remote: Pick<RemoteAgentsShape, "get" | "reserve" | "start" | "recoverStart" | "homeLabel">,
  snapshots: Pick<ProjectionSnapshotQueryShape, "getProjectShellById" | "getThreadShellById">,
  homeId: string,
  context: (input: PlacedAgentContextInput) => Effect.Effect<string | undefined>,
) {
  const phases = managerPhases(sql);
  const run = (
    q: Pending,
    index: number,
    batch: Effect.Success<ReturnType<typeof makeLinkedBatch>>,
  ) =>
    Effect.gen(function* () {
      const {
        request_id: id,
        manager_id: managerId,
        next_worker_id: threadId,
        project_id: projectId,
      } = q;
      machines.linkedWaits?.record(id, []);
      const ids = agentCreateIds(managerId, id);
      const reconcile = (
        pin: { machineId: string; peerProjectId: string },
        peerCreatedAt: string,
      ) =>
        Effect.gen(function* () {
          const push = agentPushId(threadId, ids.messageId);
          yield* sql`UPDATE manager_phases SET linked_completed=${push},blocker=stopped WHERE request_id=${id}
       AND linked_route=${q.linked_route} AND linked_completed IS NULL
       AND manager_id=${managerId} AND next_worker_id=${threadId} AND project_id=${projectId}
       AND (accepted=1 OR (stopped IS NOT NULL AND linked_sent=1)) AND EXISTS(
        SELECT 1 FROM projection_thread_messages m JOIN orchestration_command_receipts r ON r.command_id=m.message_id AND r.status='accepted'
        WHERE r.aggregate_kind='thread' AND r.aggregate_id=${managerId} AND r.result_sequence>manager_phases.approved_sequence
        AND json_extract(m.source_json,'$.kind')='agent' AND m.message_id=${push} AND m.thread_id=${managerId} AND json_extract(m.source_json,'$.threadId')=${threadId}
        AND json_extract(m.source_json,'$.linkedResult.requestId')=${ids.messageId}
        AND json_extract(m.source_json,'$.linkedResult.recipient')=${managerId}
        AND json_extract(m.source_json,'$.linkedResult.machineId')=${pin.machineId}
        AND json_extract(m.source_json,'$.linkedResult.projectId')=${pin.peerProjectId}
        AND json_extract(m.source_json,'$.linkedResult.peerCreatedAt')=${peerCreatedAt}
        AND length(trim(json_extract(m.source_json,'$.linkedResult.turnId')))>0)`;
        });
      // Stop and an exact terminal receipt settle the writer before acceptance or
      // registry checks. A stopped or accepted claim is receipt-only: its immutable
      // creation timestamp binds the peer even after the registry entry is gone.
      const reason = q.stopped === null ? yield* phases.reason(id) : q.stopped;
      if (q.stopped === null && reason === "Stopped after approval") yield* phases.stop(id, reason);
      const stopped = q.stopped !== null || reason === "Stopped after approval";
      const prior = stopped ? null : Option.getOrNull(yield* remote.get(threadId));
      if (stopped || q.accepted) {
        if (!q.linked_route) return;
        const route = yield* decodePin(q.linked_route);
        const live =
          prior &&
          prior.machineId === route.machineId &&
          prior.peerProjectId === route.peerProjectId &&
          prior.createdAt === route.createdAt;
        return yield* reconcile(
          route,
          live ? (prior.peerCreatedAt ?? prior.createdAt) : route.createdAt,
        );
      }
      const grant = yield* decodeGrant(q.linked_grant);
      const requirements = (yield* decodeRoute(q.source_json)).backlog;
      if (!requirements) return;
      // A crash before reservation leaves no worker or dispatch marker. Recheck all approved offers.
      const pin =
        q.linked_route && (prior || q.linked_sent) ? yield* decodePin(q.linked_route) : null;
      if (
        prior &&
        (!pin ||
          prior.machineId !== pin.machineId ||
          prior.peerProjectId !== pin.peerProjectId ||
          prior.createdAt !== pin.createdAt ||
          prior.creatorThreadId !== managerId ||
          prior.homeProjectId !== projectId ||
          prior.manager ||
          prior.firstMessageId !== ids.messageId ||
          prior.stoppingAt ||
          prior.preservedMoveWaitId ||
          prior.unreachableSince ||
          prior.handoff ||
          prior.waitId ||
          prior.inFlight?.suppressed)
      )
        return yield* phases.block(id, "Linked identity changed or held");
      if (reason) return yield* phases.block(id, reason);
      const confirm = sql`UPDATE manager_phases SET accepted=1,blocker=COALESCE(stopped,'Linked start confirmed') WHERE request_id=${id} AND linked_route IS NOT NULL AND linked_completed IS NULL`;
      if (!prior && q.linked_sent)
        return yield* phases.block(id, "Missing linked receipt. Reconcile before retry");
      if (prior?.firstMessageAccepted) return yield* confirm;
      if (prior && prior.createAttempted !== false) {
        const found = yield* remote.recoverStart(
          prior,
          ids.messageId,
          undefined,
          q.linked_sent === 3,
        );
        if (found?.firstMessageAccepted) return yield* confirm;
        const emptyCreate = q.linked_sent === 3 && found?.state === "pending";
        if (prior.state !== "pending" || (!emptyCreate && q.linked_sent !== 2) || prior.inFlight)
          return yield* phases.block(id, "Linked start needs reconciliation");
      }
      const project = Option.getOrNull(yield* snapshots.getProjectShellById(projectId));
      const manager = Option.getOrNull(yield* snapshots.getThreadShellById(managerId));
      const coordinator = Option.getOrNull(yield* snapshots.getThreadShellById(q.coordinator_id));
      if (!project || !manager || !coordinator) return;
      const baseModel = project.defaultModelSelection ?? coordinator.modelSelection;
      const home = {
        id: project.id,
        title: project.title,
        workspaceRoot: project.workspaceRoot,
        repositoryIdentity: project.repositoryIdentity,
        baseModel,
        estimate: requirements.nextPhase,
      };
      const eligible = [q.destination_id, ...grant.alternateDestinationIds];
      const inputs = yield* machines.placementInputs(home, {
        requested: eligible.length === 1 ? q.destination_id : undefined,
      });
      const allowed = pin ? [pin.machineId] : eligible;
      const named = eligible.length === 1;
      const shortage = inputs.candidates.some(
        (candidate) =>
          allowed.includes(candidate.id) && isCapacityShortage(candidate.ineligibleReason),
      );
      const fallback =
        shortage &&
        !selectLinkedHost(
          inputs,
          allowed,
          requirements,
          DateTime.toEpochMillis(yield* DateTime.now),
          named,
        )
          ? yield* machines.placementInputs(
              { ...home, estimate: undefined },
              { requested: allowed.length === 1 ? allowed[0] : undefined },
            )
          : undefined;
      const { selected, now, waiting } = yield* batch.select(
        index,
        inputs,
        allowed,
        requirements,
        named,
        fallback,
      );
      if (
        waiting &&
        (!pin ||
          (pin.peerProjectId === waiting.peerProjectId && eligible.includes(pin.machineId))) &&
        (yield* phases.reason(id)) === null
      ) {
        const demand = { ...home, linkedRequestId: ids.messageId };
        yield* machines.placementInputs(demand, { requested: waiting.machineId });
      }
      if (
        !selected ||
        (pin && (pin.peerProjectId !== selected.peerProjectId || !eligible.includes(pin.machineId)))
      ) {
        const blocker = "Waiting for fresh eligible linked capacity";
        yield* phases.block(id, blocker);
        machines.linkedWaits?.record(
          id,
          inputs.candidates.flatMap((candidate) => {
            const peer = inputs.peerProjectIds.get(candidate.id);
            const reason = candidate.ineligibleReason;
            if (
              !peer ||
              !eligible.includes(candidate.id) ||
              (pin && (pin.machineId !== candidate.id || pin.peerProjectId !== peer)) ||
              !reason ||
              !isReportedWait(reason)
            )
              return [];
            return [
              {
                decision: q.decision_id,
                project: projectId,
                destination: candidate.id,
                peer,
                blocker,
                measurement: candidate.capacityMeasurement ?? reason,
              },
            ];
          }),
        );
        return;
      }
      const route = pin ?? { ...selected, createdAt: DateTime.formatIso(now) };
      const encoded = pin && q.linked_route ? q.linked_route : yield* encodePhaseValue(route);
      // The first committed route owns the writer even if the peer response is lost.
      const authorize = Effect.gen(function* () {
        if (
          (yield* projectMoveFenceOwner(sql, projectId)) !== null ||
          (yield* phases.reason(id)) !== null
        )
          return false;
        const [ok] =
          yield* sql`SELECT 1 FROM manager_phases WHERE request_id=${id} AND linked_route=${encoded}
       AND linked_grant=${q.linked_grant} AND source_json=${q.source_json} AND action=${q.action}`;
        return !!ok;
      });
      const claimed = yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`UPDATE manager_phases SET linked_route=linked_route WHERE 0`;
          if (
            (yield* phases.reason(id)) !== null ||
            (yield* projectMoveFenceOwner(sql, projectId)) !== null
          )
            return false;
          const changed =
            yield* sql`UPDATE manager_phases SET linked_route=${encoded} WHERE request_id=${id} AND linked_route IS ${q.linked_route} AND linked_sent=${q.linked_sent}
       AND linked_grant=${q.linked_grant} AND source_json=${q.source_json} AND action=${q.action} RETURNING request_id`;
          return changed.length === 1;
        }),
      );
      if (!claimed) return;
      const label = yield* remote.homeLabel;
      const input = {
        ...route,
        home: { machineId: homeId, project: home, label },
        creator: { id: managerId, title: manager.title },
        ids,
        threadId,
        title: grant.title,
        message: q.action,
        baseModel,
        requestedModel: undefined,
        estimate: requirements.nextPhase,
        runtimeMode: stricterRuntimeMode(coordinator.runtimeMode, manager.runtimeMode),
        projectContext: yield* context({
          project,
          threadId,
          title: grant.title,
          message: q.action,
          homeLabel: label,
        }),
      };
      const guard = authorize.pipe(
        Effect.orElseSucceed(() => false),
        Effect.flatMap((ok) =>
          ok
            ? Effect.void
            : Effect.fail(new RemoteAgentError({ detail: "Linked phase held or stopped" })),
        ),
      );
      yield* guard;
      const { record } = yield* remote.reserve(input);
      if (
        record.creatorThreadId !== managerId ||
        record.homeProjectId !== projectId ||
        record.manager ||
        record.createdAt !== route.createdAt ||
        record.firstMessageId !== ids.messageId ||
        record.machineId !== route.machineId ||
        record.peerProjectId !== route.peerProjectId
      )
        return;
      // 0 is inert, 3 permits create only, 1 means a turn may have been sent
      // (including legacy attempts), and 2 is a confirmed capacity refusal.
      const sending =
        yield* sql`UPDATE manager_phases SET linked_sent=3 WHERE request_id=${id} AND linked_route=${encoded} AND linked_sent=${q.linked_sent} AND stopped IS NULL AND hold IS NULL AND accepted=0 RETURNING request_id`;
      if (!sending.length) return;
      const beforeFirstTurn = Effect.gen(function* () {
        yield* guard;
        const marked = yield* sql`UPDATE manager_phases SET linked_sent=1 WHERE request_id=${id}
          AND linked_route=${encoded} AND linked_sent=3 AND stopped IS NULL AND hold IS NULL AND accepted=0 RETURNING request_id`.pipe(
          Effect.mapError(
            () => new RemoteAgentError({ detail: "Failed to record linked first turn" }),
          ),
        );
        if (!marked.length)
          return yield* new RemoteAgentError({ detail: "Linked turn no longer authorized" });
      });
      const started = yield* remote.start(input, record, guard, beforeFirstTurn).pipe(
        Effect.tapError((error) =>
          Effect.gen(function* () {
            // Nothing reached the peer after the marker: undo it so Stop can release the writer.
            if (error.firstTurnUnsent)
              yield* sql`UPDATE manager_phases SET linked_sent=3,
                linked_route=CASE WHEN stopped IS NOT NULL THEN NULL ELSE linked_route END
                WHERE request_id=${id} AND linked_route=${encoded} AND linked_sent=1 AND accepted=0`;
            if (error.capacityDeferred)
              yield* sql`UPDATE manager_phases SET linked_sent=2 WHERE request_id=${id} AND linked_route=${encoded} AND accepted=0`;
            // Only the transport can prove that no create was sent.
            if (error.stage === "create" && Option.isNone(yield* remote.get(threadId)))
              yield* sql`UPDATE manager_phases SET linked_route=NULL,linked_sent=0 WHERE request_id=${id} AND linked_route=${encoded} AND accepted=0`;
          }),
        ),
      );
      if (started.firstMessageAccepted) yield* confirm;
    });
  return Effect.gen(function* () {
    const rows =
      yield* sql<Pending>`SELECT * FROM manager_phases WHERE linked_grant IS NOT NULL AND source_json IS NOT NULL
     AND linked_completed IS NULL AND ((stopped IS NULL AND hold IS NULL)
      OR (stopped IS NOT NULL AND linked_route IS NOT NULL AND (accepted=1 OR linked_sent=1))) ORDER BY rowid`;
    machines.linkedWaits?.retain(new Set(rows.map((q) => q.request_id)));
    const batch = yield* makeLinkedBatch(rows.length);
    yield* Effect.forEach(
      rows,
      (row, index) =>
        run(row, index, batch).pipe(
          Effect.ensuring(batch.finish(index)),
          Effect.catch(() =>
            phases.block(row.request_id, "Reconcile linked placement before retry"),
          ),
        ),
      { concurrency: "unbounded", discard: true },
    );
  });
}
