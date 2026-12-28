import { ThreadId, type RemoteAgentRecord } from "@cp/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import type { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import type { ReachShape } from "./Reach.ts";
import { verifiedRemoteManager } from "../agentMachines/remoteManager.ts";
import { AGENT_FIRST_MESSAGE_PREFIX } from "../orchestration/agentProtocol.ts";
import { ReachRequest, opFailed, type ReachRequest as Request } from "./reachProtocol.ts";
import { projectMoveFenceOwner, hasUnresolvedWorkerWrites } from "./projectMoveFence.ts";

export const WorkerRoute = Schema.Struct({
  threadId: Schema.String,
  machineId: Schema.String,
  projectId: Schema.String,
  settledManager: Schema.optionalKey(Schema.Literal(true)),
  creation: Schema.optionalKey(
    Schema.Struct({
      messageId: Schema.NonEmptyString,
      creator: Schema.NonEmptyString,
      peerCreatedAt: Schema.optionalKey(Schema.NonEmptyString),
      empty: Schema.Boolean,
    }),
  ),
  wait: Schema.optionalKey(
    Schema.Struct({
      id: Schema.NonEmptyString,
      settled: Schema.Boolean,
    }),
  ),
  origin: Schema.Struct({ machineId: Schema.String, projectId: Schema.String }),
  lineage: Schema.optionalKey(
    Schema.Struct({
      creatorThreadId: Schema.NonEmptyString,
      createdAt: Schema.NonEmptyString,
      manager: Schema.Boolean,
    }),
  ),
});
type WorkerRoute = typeof WorkerRoute.Type;
// Only the bridge's outage IDs can be stale. Checkpoint and recovery holds
// require their own explicit resolution. This predicate alone proves nothing.
export function isMoveWaitCandidate(record: RemoteAgentRecord) {
  const prefix = record.threadId + ":";
  return (
    !!record.threadId &&
    record.waitId != null &&
    record.waitId.startsWith(prefix) &&
    /^\d+$/.test(record.waitId.slice(prefix.length)) &&
    (record.state === "open"
      ? record.endedAt === null
      : record.state === "settled" && !!record.endedAt) &&
    !record.inFlight &&
    !record.queuedSends.length &&
    record.stoppingAt == null &&
    !record.handoff &&
    !record.resumeCheckpoint &&
    record.lastResumedWaitId !== record.waitId &&
    record.lastRecoveredWaitId !== record.waitId &&
    !record.abandonedHolds?.length &&
    record.firstMessageAccepted !== false &&
    record.createAttempted !== false
  );
}

// A transfer must never turn an unacknowledged create into work on the new owner.
// Keep the original request identity indefinitely, including across rollback.
export function hasUnresolvedCreate(record: RemoteAgentRecord) {
  return !!(
    !record.firstMessageId ||
    record.manager ||
    record.createAttempted === false ||
    record.notifiedWaitId ||
    record.firstMessageAccepted ||
    record.endedAt !== null ||
    record.waitId != null ||
    record.preservedMoveWaitId ||
    record.archiveConfirmed ||
    record.resultReceipts?.length ||
    Object.keys(record.resultPlacements ?? {}).length ||
    record.peerReceipts?.length ||
    record.lastActivityAt != null ||
    record.workspaceCheckpoint ||
    record.workspacePosition ||
    record.lastRecoveredWaitId ||
    record.lastResumedWaitId ||
    record.handoffContext ||
    record.handoffHomeMachine ||
    record.inFlight ||
    record.queuedSends.length ||
    record.handoff ||
    record.stoppingAt ||
    record.resumeCheckpoint ||
    record.abandonedHolds?.length
  );
}

export function moveRecord(record: RemoteAgentRecord): RemoteAgentRecord {
  if (record.state !== "pending" || hasUnresolvedCreate(record)) return record;
  // An older version drops startUnconfirmedAt, which would change the checksum.
  return {
    ...Struct.omit(record, ["startUnconfirmedAt"]),
    state: "lost",
    lastPhase: "failed",
    unstartedMove: true,
  };
}

const settledManager = (record: RemoteAgentRecord) =>
  record.manager === true && record.state === "settled";

export function openWorkerRoutes(
  records: readonly RemoteAgentRecord[],
  machineId: string,
  projectId: string,
) {
  const settledParents = new Set(records.filter(settledManager).map((r) => r.threadId));
  const managers = new Set(
    records
      .filter((record) => record.homeProjectId === projectId && record.manager)
      .map((record) => record.threadId),
  );
  return records
    .map(moveRecord)
    .filter(
      (record) =>
        record.homeProjectId === projectId &&
        (record.state === "open" ||
          record.waitId != null ||
          settledManager(record) ||
          record.unstartedMove),
    )
    .map((record) => ({
      threadId: record.threadId,
      machineId: record.machineId,
      projectId: record.peerProjectId,
      ...(settledManager(record) ? { settledManager: true as const } : {}),
      ...((record.unstartedMove || record.waitId != null || settledManager(record)) &&
      record.firstMessageId
        ? {
            creation: {
              messageId: record.firstMessageId,
              creator: record.creatorThreadId,
              ...(record.peerCreatedAt !== undefined
                ? { peerCreatedAt: record.peerCreatedAt }
                : {}),
              empty: !!record.unstartedMove,
            },
          }
        : {}),
      ...(record.waitId != null
        ? {
            wait: {
              id: record.waitId,
              settled: record.state === "settled" || settledParents.has(record.creatorThreadId),
            },
          }
        : {}),
      origin: record.placementOrigin ?? { machineId, projectId },
      ...(!record.unstartedMove && (record.manager || managers.has(record.creatorThreadId))
        ? {
            lineage: {
              creatorThreadId: record.creatorThreadId,
              createdAt: record.peerCreatedAt ?? record.createdAt,
              manager: record.manager === true,
            },
          }
        : {}),
    }))
    .sort((a, b) => a.threadId.localeCompare(b.threadId));
}

const verified = Schema.Struct({
  verified: Schema.Literal(true),
  creationVerified: Schema.optionalKey(Schema.NonEmptyString),
  terminalVerified: Schema.optionalKey(Schema.Boolean),
  managerVerified: Schema.optionalKey(Schema.Literal(true)),
  lineageVerified: Schema.optionalKey(Schema.Literal(true)),
  completedWaitId: Schema.optionalKey(Schema.NonEmptyString),
});
const Binding = Schema.Struct({
  destination: Schema.NonEmptyString,
  target: Schema.NonEmptyString,
  moveId: Schema.NonEmptyString,
});
const decodeBinding = Schema.decodeUnknownEffect(Binding);
const decodeDirect = Schema.decodeUnknownEffect(
  Schema.Struct({
    origin: Schema.NonEmptyString,
    home: Schema.NonEmptyString,
    target: Schema.NonEmptyString,
    move_id: Schema.NonEmptyString,
  }),
);

// Install a hint only while the original home is fenced. It conveys no
// authority until the destination can prove this exact move is active.
export const bindWorkerReturns = (
  reach: ReachShape,
  routes: readonly WorkerRoute[],
  binding: typeof Binding.Type,
) =>
  Effect.gen(function* () {
    const terminal = yield* verifyWorkers(
      reach,
      routes.filter((route) => route.wait),
    );
    yield* Effect.forEach(
      routes.filter((route) => !terminal.has(route.threadId) && !route.creation?.empty),
      (route) =>
        Effect.gen(function* () {
          const worker = (yield* reach.machines).find((machine) => machine.id === route.machineId);
          if (!worker) return yield* opFailed("Missing worker return route.");
          const ack = yield* reach.call(
            worker,
            "agent.bindReturn",
            { ...route, ...binding },
            { threadId: "", threadTitle: "" },
            Schema.Struct({ bound: Schema.String }),
            { fresh: true },
          );
          if (ack.bound !== binding.moveId)
            return yield* opFailed("Worker return binding was not confirmed.");
        }),
      { discard: true },
    );
  });

const decodeWorker = Schema.decodeUnknownEffect(WorkerRoute);

/** Probe the actual worker's execution Project and immutable first prompt on its pinned link. */
export const verifyWorkers = (reach: ReachShape, routes: readonly WorkerRoute[]) =>
  Effect.forEach(routes, (route) =>
    Effect.gen(function* () {
      const worker = (yield* reach.machines).find((machine) => machine.id === route.machineId);
      if (!worker || worker.id === (yield* reach.self).environmentId)
        return yield* opFailed(
          "The coordinator needs a direct link to the agent's original worker machine.",
        );
      const result = yield* reach.call(
        worker,
        "agent.routeCheck",
        route,
        { threadId: "", threadTitle: "" },
        verified,
        { fresh: true },
      );
      if (
        (route.settledManager || route.creation?.empty || route.wait?.settled) &&
        result.terminalVerified !== true
      )
        return yield* opFailed(
          "Update the worker to confirm settlement and terminal history for " +
            route.threadId +
            ".",
        );
      if (route.wait && result.terminalVerified === undefined)
        return yield* opFailed("Update the worker to confirm the held agent's settlement state.");
      if (route.creation && result.creationVerified !== route.creation.messageId)
        return yield* opFailed("Update the linked worker to verify its original create request.");
      if (route.settledManager && !result.managerVerified)
        return yield* opFailed("The settled linked manager lacks a verified return route.");
      // Older workers only attest to idleness, even for an unknown wait field.
      if (route.wait && result.completedWaitId !== route.wait.id)
        return yield* opFailed("The worker did not confirm completion for this hold.");
      if (route.lineage && !result.lineageVerified)
        return yield* opFailed("The worker could not verify the linked agent's creator.");
      return result.terminalVerified && route.wait ? [route.threadId] : [];
    }),
  ).pipe(Effect.map((ids) => new Set(ids.flat())));

export const verifyMoveWaits = (
  reach: ReachShape,
  records: readonly RemoteAgentRecord[],
  machineId: string,
  projectId: string,
) =>
  Effect.gen(function* () {
    const held = records.filter((record) => record.waitId != null);
    if (held.some((record) => record.homeProjectId !== projectId || !isMoveWaitCandidate(record)))
      return yield* opFailed("The linked agent hold is unresolved.");
    yield* verifyWorkers(
      reach,
      openWorkerRoutes(records, machineId, projectId).filter(
        (route) => route.wait || route.creation?.empty || route.settledManager,
      ),
    );
  });

export const checkWorkerRoute = (
  reach: ReachShape,
  snapshots: Pick<
    ProjectionSnapshotQuery["Service"],
    "getThreadShellById" | "getHandoffActivities"
  >,
  request: Request,
  sql: SqlClient.SqlClient,
) =>
  Effect.gen(function* () {
    const input = yield* decodeWorker(request.input);
    if (
      input.machineId !== (yield* reach.self).environmentId ||
      !(yield* reach.machines).some((machine) => machine.id === input.origin.machineId)
    )
      return yield* opFailed("The worker's return link cannot be verified.");
    // Read the shell and the first user prompt in one snapshot. Select the
    // prompt before checking its provenance so a later agent cannot qualify it.
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const id = ThreadId.make(input.threadId);
        const shell = Option.getOrNull(yield* snapshots.getThreadShellById(id));
        const wait = input.wait;
        const creation = input.creation;
        const unverified = () =>
          opFailed(
            "The linked agent's original Project, return route or idle state could not be verified.",
          );
        if (shell?.settledAt && wait && !wait.settled && !creation)
          return yield* opFailed(
            "The settled worker " +
              id +
              " needs its original first message ID to verify this open hold.",
          );
        if (
          !shell ||
          shell.id !== id ||
          shell.projectId !== input.projectId ||
          shell.archivedAt ||
          ((shell.settledAt !== null) !==
            !!(wait?.settled || input.settledManager || creation?.empty) &&
            !(shell.settledAt && wait && !wait.settled && creation && !input.lineage?.manager)) ||
          shell.hasPendingApprovals ||
          shell.hasPendingUserInput ||
          shell.latestTurn?.state === "running" ||
          shell.session?.activeTurnId ||
          shell.session?.status === "starting" ||
          shell.session?.status === "running" ||
          (yield* snapshots.getHandoffActivities(id)).some((a) => a.kind === "agent.handoff.held")
        )
          return yield* unverified();

        if (
          (input.settledManager || creation) &&
          (yield* sql`
          SELECT 1 FROM worker_return_routes WHERE thread_id=${id} AND
            (worker_project!=${input.projectId} OR origin!=${input.origin.machineId} OR home!=${input.origin.projectId})
        `).length
        )
          return yield* opFailed(
            "A different placement already owns the worker return route for " + id + ".",
          );
        if (creation) {
          const prefix = AGENT_FIRST_MESSAGE_PREFIX + creation.creator + ":";
          const invalid = () =>
            opFailed(
              "Cannot verify the original create command for " +
                id +
                ". Check the creator, first message ID and worker history.",
            );
          if (
            !creation.messageId.startsWith(prefix) ||
            creation.messageId.length === prefix.length ||
            (creation.peerCreatedAt !== undefined && creation.peerCreatedAt !== shell.createdAt)
          )
            return yield* invalid();
          const command =
            "cp-agent-create:" + creation.messageId.slice(AGENT_FIRST_MESSAGE_PREFIX.length);
          // Reject reused and restored streams, even when one creation matches.
          const rows =
            yield* sql`SELECT CASE WHEN event_type='thread.created' AND command_id=${command}
              AND json_extract(payload_json, '$.threadId')=${id}
              AND NOT EXISTS (SELECT 1 FROM orchestration_events other WHERE other.command_id=${command}
                AND other.event_type='thread.created' AND other.stream_id!=${id})
              AND json_extract(payload_json, '$.projectId')=${input.projectId}
              AND json_extract(payload_json, '$.createdAt')=${shell.createdAt} THEN 1 ELSE 0 END AS matched FROM orchestration_events
            WHERE aggregate_kind='thread' AND stream_id=${id} AND
            (event_type='thread.created' OR (event_type='thread.history-restored' AND
             json_extract(payload_json, '$.event.type')='thread.created'))`;
          if (rows.length !== 1 || rows[0]?.matched !== 1) return yield* invalid();
          if (creation.empty) {
            const start =
              "cp-agent-start:" + creation.messageId.slice(AGENT_FIRST_MESSAGE_PREFIX.length);
            if (
              request.op !== "agent.routeCheck" ||
              wait ||
              input.lineage ||
              input.settledManager ||
              shell.pinnedAt ||
              shell.latestTurn ||
              shell.latestUserMessageAt ||
              shell.session ||
              shell.backgroundLiveness ||
              shell.hasActionableProposedPlan ||
              (yield* hasUnresolvedWorkerWrites(sql, input.projectId, id)) ||
              (yield* sql`SELECT 1 WHERE EXISTS (SELECT 1 FROM projection_turns WHERE thread_id=${id})
                  OR EXISTS (SELECT 1 FROM projection_thread_messages WHERE thread_id=${id})
                  OR EXISTS (SELECT 1 FROM projection_thread_activities WHERE thread_id=${id})
                  OR EXISTS (SELECT 1 FROM orchestration_command_receipts
                    WHERE command_id=${start} OR command_id=${creation.messageId}
                      OR (aggregate_id=${id} AND command_id GLOB 'cp-agent-start:*'))
                  OR EXISTS (SELECT 1 FROM worker_return_routes WHERE thread_id=${id})
                  OR (SELECT count(*) FROM orchestration_events WHERE aggregate_kind='thread'
                    AND stream_id=${id}) != 2
                  OR NOT EXISTS (SELECT 1 FROM orchestration_events s JOIN orchestration_events c
                    ON c.stream_id=s.stream_id AND c.aggregate_kind='thread' AND c.event_type='thread.created'
                    WHERE s.aggregate_kind='thread' AND s.stream_id=${id} AND s.event_type='thread.settled'
                    AND s.sequence>c.sequence AND json_extract(s.payload_json,'$.settledAt')=${shell.settledAt})
                  OR EXISTS (SELECT 1 FROM orchestration_events WHERE aggregate_kind='thread'
                    AND stream_id=${id} AND event_type NOT IN ('thread.created','thread.settled'))`)
                .length
            )
              return yield* opFailed(
                "The pending create " +
                  id +
                  " is not a settled empty worker. Check start receipts, activity and settlement history.",
              );
            return { verified: true, terminalVerified: true, creationVerified: creation.messageId };
          }
        }
        if (input.settledManager) {
          const grant = yield* verifiedRemoteManager(sql, id);
          if (
            !input.lineage?.manager ||
            wait ||
            !grant ||
            grant.machineId !== input.origin.machineId ||
            grant.projectId !== input.origin.projectId ||
            grant.creatorThreadId !== input.lineage.creatorThreadId ||
            (yield* hasUnresolvedWorkerWrites(sql, input.projectId, id))
          )
            return yield* opFailed(
              "The settled linked manager lacks its original authority grant or has unfinished work.",
            );
        }
        const [first] = yield* sql<{ creator: string | null; message_id: string }>`
          SELECT message_id, json_extract(source_json, '$.threadId') AS creator FROM projection_thread_messages
          WHERE message_id = (
            SELECT message_id FROM projection_thread_messages
            WHERE thread_id = ${id} AND role = 'user' ORDER BY created_at, message_id LIMIT 1
          )
          AND thread_id = ${id}
          AND json_extract(source_json, '$.kind') = 'agent'
          AND json_extract(source_json, '$.placementHome.machineId') = ${input.origin.machineId}
          AND json_extract(source_json, '$.placementHome.projectId') = ${input.origin.projectId}`;
        if (
          !first ||
          (creation &&
            (first.creator !== creation.creator || first.message_id !== creation.messageId)) ||
          (input.lineage &&
            (first.creator !== input.lineage.creatorThreadId ||
              (shell.createdAt !== input.lineage.createdAt &&
                (!creation || input.lineage.manager)) ||
              (input.lineage.manager && shell.pinnedAt !== shell.createdAt)))
        )
          return yield* unverified();
        const proof = {
          verified: true,
          ...(input.lineage ? { lineageVerified: true } : {}),
          ...(creation ? { creationVerified: creation.messageId } : {}),
          ...(input.settledManager ? { managerVerified: true } : {}),
        };
        const bind = Effect.gen(function* () {
          const binding = yield* decodeBinding(request.input);
          if (
            request.caller.environmentId !== input.origin.machineId ||
            (wait && shell.settledAt) ||
            binding.destination === input.origin.machineId ||
            binding.destination === input.machineId ||
            !(yield* reach.machines).some((machine) => machine.id === binding.destination)
          )
            return yield* unverified();
          yield* sql`INSERT INTO worker_return_routes
            (thread_id,worker_project,origin,home,destination,target,move_id)
            VALUES (${id},${input.projectId},${input.origin.machineId},${input.origin.projectId},
              ${binding.destination},${binding.target},${binding.moveId})
            ON CONFLICT(thread_id) DO UPDATE SET destination=excluded.destination,
              target=excluded.target, move_id=excluded.move_id`;
          return { bound: binding.moveId };
        });
        if (!wait && !input.settledManager)
          return request.op === "agent.bindReturn" ? yield* bind : proof;

        const turn = shell.latestTurn;
        const refused = () =>
          opFailed(
            "The " +
              (input.settledManager ? "settled linked manager " : "linked worker ") +
              id +
              " needs a completed turn with a final reply and no pending work.",
          );
        if (
          (wait &&
            (!wait.id.startsWith(id + ":") || !/^\d+$/.test(wait.id.slice(id.length + 1)))) ||
          shell.hasActionableProposedPlan ||
          shell.backgroundLiveness ||
          shell.session?.lastError ||
          (shell.session && !["idle", "ready", "stopped"].includes(shell.session.status)) ||
          turn?.state !== "completed" ||
          !turn.completedAt ||
          !turn.assistantMessageId ||
          !shell.latestUserMessageAt ||
          shell.latestUserMessageAt > turn.completedAt ||
          (yield* hasUnresolvedWorkerWrites(sql, input.projectId, id))
        )
          return yield* refused();
        const rows = yield* sql`
          SELECT 1 WHERE EXISTS (
              SELECT 1 FROM projection_turns t
              WHERE t.thread_id = ${id} AND t.turn_id = ${turn.turnId}
                AND t.pending_message_id = (
                  SELECT message_id FROM projection_thread_messages
                  WHERE thread_id = ${id} AND role = 'user' ORDER BY created_at DESC, rowid DESC LIMIT 1
                )
            )
            AND EXISTS (
              SELECT 1 FROM projection_thread_messages
              WHERE thread_id = ${id} AND turn_id = ${turn.turnId}
                AND message_id = ${turn.assistantMessageId} AND role = 'assistant'
                AND is_streaming = 0 AND length(trim(text)) > 0
            )
            AND NOT EXISTS (
              SELECT 1 FROM projection_turns WHERE thread_id = ${id} AND state IN ('pending', 'running')
            )
            AND NOT EXISTS (
              SELECT 1 FROM projection_thread_messages WHERE thread_id = ${id} AND is_streaming = 1
            )`;
        if (!rows.length) return yield* refused();
        if (request.op === "agent.bindReturn") return yield* bind;
        return {
          ...proof,
          terminalVerified: !!shell.settledAt,
          ...(wait ? { completedWaitId: wait.id } : {}),
        };
      }),
    );
  });

/** Save only the identity needed to authenticate a callback that still arrives at a former home.
 * These rows have no effect until that home has a matching receipt relinquishing execution. */
export const rememberWorkerRoutes = (
  sql: SqlClient.SqlClient,
  projectId: string,
  moveId: string,
  self: string,
  agents: readonly RemoteAgentRecord[],
  terminal: ReadonlySet<string>,
) =>
  Effect.forEach(
    agents.filter(
      (agent) =>
        !terminal.has(agent.threadId) &&
        (agent.state === "open" || settledManager(agent)) &&
        agent.placementOrigin?.machineId === self &&
        agent.placementOrigin.projectId === projectId,
    ),
    (agent) =>
      sql`INSERT INTO project_move_agent_relays (home_project_id,move_id,worker_id,worker_project_id,thread_id)
      VALUES (${projectId},${moveId},${agent.machineId},${agent.peerProjectId},${agent.threadId}) ON CONFLICT DO NOTHING`,
    { discard: true },
  );

/** A worker created on a former target still sends callbacks here after rollback.
 * Its original thread ID cannot be reassigned to another local placement. */
export const hasReturnedWorkerRoute = (sql: SqlClient.SqlClient, threadId: string) =>
  sql`SELECT 1 FROM project_move_agent_relays a JOIN project_move_receipts r
      ON r.project_id=a.home_project_id AND r.move_id=a.move_id
      WHERE a.thread_id=${threadId} AND r.role='target' AND r.phase='rolled-back' LIMIT 1`.pipe(
    Effect.map((rows) => rows.length > 0),
  );

const PeerScope = Schema.Struct({ threadId: Schema.String, projectId: Schema.String });
const decodeScope = Schema.decodeUnknownEffect(PeerScope);
const Forward = Schema.Struct({
  original: ReachRequest,
  home: Schema.String,
  target: Schema.String,
  moveId: Schema.String,
});
const decodeForward = Schema.decodeUnknownEffect(Forward);
type RelayRow = {
  home_project_id: string;
  peer_id: string;
  peer_project_id: string;
  role: string;
  phase: string;
  move_id: string;
};
export const routePlacedPeer = <A, E>(
  sql: SqlClient.SqlClient,
  reach: ReachShape,
  local: (
    request: Request,
    relay?: { target: string; origin: string; project: string },
  ) => Effect.Effect<A, E>,
  request: Request,
  localAssociations: Effect.Effect<readonly RemoteAgentRecord[], Error> | undefined,
) =>
  Effect.gen(function* () {
    if (request.op === "agent.movedPeers") {
      const input = yield* decodeDirect(request.input);
      const [active] = yield* sql`SELECT 1 FROM project_move_receipts
        WHERE project_id=${input.target} AND move_id=${input.move_id}
        AND role='target' AND phase='active' AND peer_id=${input.origin}
        AND peer_project_id=${input.home} AND rowid=(
          SELECT MAX(rowid) FROM project_move_receipts WHERE project_id=${input.target})`;
      if (!active || (yield* projectMoveFenceOwner(sql, input.target)) !== null)
        return yield* opFailed("The direct worker route is no longer active.");
      return yield* local(request, {
        target: input.target,
        origin: input.origin,
        project: input.home,
      });
    }
    if (request.op === "agent.peerRelay") {
      const forwarded = yield* decodeForward(request.input);
      if (forwarded.original.op !== "agent.peers")
        return yield* opFailed("Invalid forwarded placement operation.");
      const origin = yield* decodeScope(forwarded.original.input);
      if (
        origin.threadId !== forwarded.original.caller.threadId ||
        request.caller.threadId !== origin.threadId
      )
        return yield* opFailed("The forwarded worker scope differs.");
      const [receipt] =
        yield* sql<RelayRow>`SELECT * FROM project_move_receipts WHERE project_id=${forwarded.target}
        AND rowid=(SELECT MAX(rowid) FROM project_move_receipts WHERE project_id=${forwarded.target})
        AND move_id=${forwarded.moveId} AND peer_project_id=${forwarded.home} AND peer_id=${request.caller.environmentId}`;
      if (
        !receipt ||
        !(
          (receipt.role === "source" && receipt.phase === "rolled-back") ||
          (receipt.role === "target" && receipt.phase === "active")
        ) ||
        (yield* projectMoveFenceOwner(sql, forwarded.target)) !== null
      )
        return yield* opFailed("The coordinator has not taken ownership of this worker.");
      // The normal handler also matches machine, execution Project, live record, and target peer.
      return yield* local(forwarded.original, {
        target: forwarded.target,
        origin: request.caller.environmentId,
        project: forwarded.home,
      });
    }
    const scope = yield* decodeScope(request.input);
    if (scope.threadId !== request.caller.threadId)
      return yield* opFailed("The worker's scope differs.");
    const rows =
      yield* sql<RelayRow>`SELECT a.home_project_id,r.peer_id,r.peer_project_id,r.role,r.phase,r.move_id
      FROM project_move_agent_relays a JOIN project_move_receipts r ON r.project_id=a.home_project_id AND r.move_id=a.move_id
      WHERE a.worker_id=${request.caller.environmentId} AND a.worker_project_id=${scope.projectId} AND a.thread_id=${scope.threadId}
      AND ((r.role='source' AND r.phase='active' AND r.rowid=(
          SELECT MAX(current.rowid) FROM project_move_receipts current WHERE current.project_id=r.project_id))
        OR (r.role='target' AND r.phase='rolled-back'))
      ORDER BY r.rowid DESC LIMIT 2`;
    if (!rows.length) return yield* local(request);
    if (rows.length !== 1)
      return yield* opFailed("The worker's former home has ambiguous placement receipts.");
    const row = rows[0]!;
    // A terminal return route belongs to this exact worker. A later occupant of
    // the checkout has its own coordinator and cannot inherit its authority.
    if (
      row.role === "target" &&
      (!localAssociations ||
        (yield* localAssociations).some((record) => record.threadId === scope.threadId))
    )
      return yield* opFailed("A local association conflicts with the worker's return route.");
    if (
      row.role === "source" &&
      (yield* projectMoveFenceOwner(sql, row.home_project_id)) !== row.move_id
    )
      return yield* opFailed("The former coordinator fence cannot be verified.");
    const peer = (yield* reach.machines).find((machine) => machine.id === row.peer_id);
    if (!peer) return yield* opFailed("The worker's current coordinator is unreachable.");
    return yield* reach.call(
      peer,
      "agent.peerRelay",
      {
        original: request,
        home: row.home_project_id,
        target: row.peer_project_id,
        moveId: row.move_id,
      },
      { threadId: scope.threadId, threadTitle: "" },
      Schema.Unknown,
      {
        fresh: true,
        relay: { callerId: request.caller.environmentId, requestId: request.requestId },
      },
    );
  });
