import { HostProcessArchitecture, HostProcessPlatform } from "@cp/shared/hostProcess";
import {
  MessageId,
  type ManagerPhaseApproval,
  type ManagerPhaseReceipt,
  type RemoteAgentRecord,
  OrchestrationAgentMessageSource,
  type ProjectId,
  type OrchestrationEvent,
  type ThreadId,
} from "@cp/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import {
  rememberPhaseRequest,
  classifyPhaseDelivery,
  type PhaseDelivery,
} from "./managerPhaseDelivery.ts";
import { type PhaseClaim, phaseDelivery, recordPhaseAttempt } from "./managerPhaseProvenance.ts";
import { projectMoveFenceOwner } from "../reach/projectMoveFence.ts";
import { makeAgentPushQueries } from "./agentPushes.ts";
import {
  agentStopId,
  agentPushId,
  MANAGER_PHASE_PREFIX,
  AGENT_DELIVERY_START_PREFIX,
  AGENT_DELIVERY_RETRY_PREFIX,
} from "./agentProtocol.ts";

// Pair only an exact completed request with a bound assignment. A result
// append and an accepted turn are not proof that the next worker started.
export const recordPhaseEvent = (
  sql: SqlClient.SqlClient,
  event: OrchestrationEvent,
  claim?: PhaseClaim,
  delivery?: PhaseDelivery,
) =>
  Effect.gen(function* () {
    if (event.metadata.historyImport) return;
    if (event.type === "thread.turn-start-requested") {
      rememberPhaseRequest(event);
      if (
        claim &&
        Number.isSafeInteger(claim.attempt) &&
        claim.attempt > 0 &&
        event.payload.messageId.startsWith(MANAGER_PHASE_PREFIX) &&
        String(event.commandId) === String(event.payload.messageId) &&
        event.aggregateId === event.payload.threadId
      )
        yield* recordPhaseAttempt(sql, event, claim);
      return;
    }
    const bound = delivery ? yield* classifyPhaseDelivery(sql, event, delivery) : undefined;
    if (!bound) return;
    if (event.type === "thread.session-set") {
      const { session, threadId } = event.payload;
      if (session.status !== "running" || !session.activeTurnId) return;
      yield* sql`UPDATE manager_phases SET receipt_state=CASE WHEN receipt_state='queued'
        AND stopped IS NULL AND hold IS NULL THEN 'delivered' ELSE receipt_state END,
        adopted_delivery=${phaseDelivery(sql, event)},adopted_at=${session.updatedAt},adopted_turn_id=${session.activeTurnId},adopted_sequence=${event.sequence},
        blocker=NULLIF(blocker,'Awaiting manager start proof')
      WHERE request_id=${bound} AND COALESCE(next_worker_id,manager_id)=${threadId} AND accepted=1 AND adopted_at IS NULL
        AND (attempt_sequence IS NULL OR attempt_sequence<${event.sequence})
        AND (SELECT count(*) FROM projection_turns t WHERE t.thread_id=${threadId}
          AND t.pending_message_id=manager_phases.request_id)=1
        AND request_id IN (
        SELECT pending_message_id FROM projection_turns WHERE thread_id=${threadId} AND turn_id=${session.activeTurnId}
          AND state='running')`;
      return;
    }
    if (
      event.type !== "thread.message-sent" ||
      event.payload.source?.kind !== "agent" ||
      !event.payload.source.threadId
    )
      return;
    const { threadId, messageId } = event.payload;
    const worker = event.payload.source.threadId;
    const prefix = agentPushId(worker, "");
    if (!messageId.startsWith(prefix) || String(event.commandId) !== String(messageId)) return;
    const request = messageId.slice(prefix.length);
    yield* sql`UPDATE manager_phases AS q SET trigger_delivery=${phaseDelivery(sql, event)},trigger_worker_id=${worker},trigger_request_id=${request},
      trigger_turn_id=v.turn_id,trigger_completed_at=v.completed_at,trigger_sequence=${event.sequence}
    FROM projection_turns v JOIN projection_thread_messages m ON m.thread_id=v.thread_id AND m.message_id=v.pending_message_id
    JOIN projection_threads w ON w.thread_id=v.thread_id
    WHERE q.request_id=${bound} AND v.thread_id=${worker} AND v.pending_message_id=${request} AND v.state='completed'
      AND v.turn_id IS NOT NULL AND v.completed_at IS NOT NULL AND w.project_id=q.project_id
      AND json_extract(m.source_json,'$.replyTo')=${threadId} AND json_extract(m.source_json,'$.threadId')=${threadId}
      AND q.manager_id=${threadId} AND q.next_worker_id IS NOT NULL AND q.accepted=0
      AND (q.trigger_worker_id IS NOT ${worker} OR q.trigger_request_id IS NOT ${request})
      AND q.approved_sequence<${event.sequence} AND (q.trigger_sequence IS NULL OR q.trigger_sequence<${event.sequence})
      AND (SELECT count(*) FROM projection_turns t WHERE t.thread_id=v.thread_id AND t.pending_message_id=v.pending_message_id)=1
      AND q.stopped IS NULL AND q.hold IS NULL AND q.source_json IS NOT NULL
      AND (json_array_length(q.results_json)=0 OR EXISTS(
        SELECT 1 FROM json_each(q.results_json) r WHERE json_extract(r.value,'$.push')=${messageId}))`;
  });

export const phasePrefix = MANAGER_PHASE_PREFIX;
type Grant = {
  scope?: ManagerPhaseApproval["scope"];
  linkedWorker?: ManagerPhaseApproval["linkedWorker"];
  projectId: ProjectId;
  assignmentId: string;
  phaseId: string;
  decisionId: string;
  coordinatorId: ThreadId;
  managerId: ThreadId;
  nextWorkerId?: ThreadId;
  destinationId: string;
  action: string;
  results: readonly { workerId: ThreadId; requestId: MessageId }[];
};
type Phase = {
  decision_id: string;
  request_id: MessageId;
  project_id: ProjectId;
  manager_id: ThreadId;
  next_worker_id: ThreadId | null;
  coordinator_id: ThreadId;
  destination_id: string;
  action: string;
  source_json: string | null;
  hold: string | null;
  stopped: string | null;
  accepted: number;
  blocker: string | null;
};

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
export const encodePhaseValue = (value: unknown) => encode(value).pipe(Effect.orDie);
export const decodeRoute = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationAgentMessageSource),
);

// Only a trusted approval adapter may issue a grant. The agent toolkit can
// attach a checked route to an existing grant but cannot mint or rewrite one.
export function managerPhases(sql: SqlClient.SqlClient) {
  const grantRequest = (grant: Grant, mode: "approve" | "replay") =>
    Effect.gen(function* () {
      const {
        projectId,
        assignmentId,
        phaseId,
        managerId,
        coordinatorId,
        decisionId,
        destinationId,
        action,
        results,
      } = grant;
      if (
        ![
          projectId,
          assignmentId,
          phaseId,
          managerId,
          coordinatorId,
          decisionId,
          destinationId,
          action,
        ].every((v) => v.trim()) ||
        managerId === coordinatorId ||
        (grant.nextWorkerId === undefined && !results.length) ||
        (grant.nextWorkerId !== undefined &&
          (!grant.nextWorkerId.trim() ||
            grant.nextWorkerId === managerId ||
            grant.nextWorkerId === coordinatorId)) ||
        results.some((r) => !r.workerId.trim() || !r.requestId.trim())
      )
        return null;
      const id = MessageId.make(
        phasePrefix + (yield* encodePhaseValue([projectId, assignmentId, phaseId])),
      );
      const encoded = yield* encodePhaseValue(
        results.map((r) => ({
          ...r,
          push: agentPushId(r.workerId, r.requestId),
          stop: agentStopId(managerId, r.workerId, r.requestId),
        })),
      );
      if (
        grant.linkedWorker &&
        (!grant.nextWorkerId ||
          destinationId === "local" ||
          grant.linkedWorker.alternateDestinationIds.some(
            (host) => host === "local" || host === destinationId,
          ))
      )
        return null;
      const scope = grant.scope ? yield* encodePhaseValue(grant.scope) : null;
      const linked = grant.linkedWorker ? yield* encodePhaseValue(grant.linkedWorker) : null;
      if (mode === "approve") {
        // A changed scope needs a new phase and a fresh decision. Never supersede
        // a still-open writer. Cancellation closes it without satisfying dependencies.
        const conflict = yield* sql`SELECT 1 FROM manager_phases q
          WHERE project_id=${projectId} AND assignment_id=${assignmentId} AND request_id<>${id}
            AND ((scope_version=${grant.scope?.version ?? 1} AND (manager_id<>${managerId} OR coordinator_id<>${coordinatorId}))
              OR scope_version>${grant.scope?.version ?? 1} OR (scope_version<${grant.scope?.version ?? 1}
              AND receipt_state IS NOT 'verified'
              AND NOT EXISTS (SELECT 1 FROM manager_phase_receipts r WHERE r.request_id=q.request_id
                AND r.scope_version=q.scope_version AND r.revision=q.receipt_revision AND r.state='not-needed')
              AND NOT (stopped IS NOT NULL AND accepted=0 AND linked_sent=0))) LIMIT 1`;
        if (conflict.length) return null;
        yield* sql`INSERT INTO manager_phases(request_id,project_id,assignment_id,phase_id,decision_id,manager_id,coordinator_id,destination_id,action,results_json,next_worker_id,approved_sequence,blocker,linked_grant,scope_version,scope_json)
   VALUES(${id},${projectId},${assignmentId},${phaseId},${decisionId},${managerId},${coordinatorId},${destinationId},${action},${encoded},${grant.nextWorkerId ?? null},
    (SELECT COALESCE(MAX(sequence),0) FROM orchestration_events),${grant.nextWorkerId ? "Waiting for guarded manager assignment" : "Waiting for guarded coordinator request"},${linked},${grant.scope?.version ?? 1},${scope})
   ON CONFLICT DO NOTHING`;
      }
      const [match] =
        yield* sql`SELECT 1 FROM manager_phases WHERE request_id=${id} AND decision_id=${decisionId}
    AND project_id=${projectId} AND assignment_id=${assignmentId} AND phase_id=${phaseId}
    AND manager_id=${managerId} AND coordinator_id=${coordinatorId} AND destination_id=${destinationId}
    AND scope_json IS ${scope} AND linked_grant IS ${linked} AND next_worker_id IS ${grant.nextWorkerId ?? null} AND action=${action} AND results_json=${encoded} AND (${mode} = 'replay' OR (stopped IS NULL AND accepted=0))`;
      return match ? id : null;
    });
  const approve = (grant: Grant) =>
    sql.withTransaction(
      Effect.gen(function* () {
        if ((yield* projectMoveFenceOwner(sql, grant.projectId)) !== null) return null;
        return yield* grantRequest(grant, "approve");
      }),
    );
  // Replay checks the immutable decision even after Stop or adoption. Never issue it again.
  const matchApproval = (grant: Grant) => grantRequest(grant, "replay");
  const bind = (
    id: string,
    project: ProjectId,
    target: ThreadId,
    action: string,
    source: OrchestrationAgentMessageSource,
  ) =>
    sql.withTransaction(
      Effect.gen(function* () {
        if ((yield* projectMoveFenceOwner(sql, project)) !== null) return false;
        if (
          !source.threadId ||
          source.replyTo !== source.threadId ||
          source.replyPath?.at(-1) !== source.threadId
        )
          return false;
        const [grant] = yield* sql<{
          model: string | null;
        }>`SELECT json_extract(scope_json,'$.requestedModel') AS model
          FROM manager_phases WHERE request_id=${id} AND project_id=${project}`;
        if (!grant || (source.requiredModel && source.requiredModel !== grant.model)) return false;
        const route = grant.model ? { ...source, requiredModel: grant.model } : source;
        const bound =
          yield* sql`UPDATE manager_phases SET receipt_state='queued',source_json=${yield* encodePhaseValue(route)},blocker='Waiting for worker results'
    WHERE request_id=${id} AND project_id=${project} AND COALESCE(next_worker_id,manager_id)=${target}
      AND CASE WHEN next_worker_id IS NULL THEN coordinator_id ELSE manager_id END=${source.threadId}
      AND action=${action} AND source_json IS NULL AND stopped IS NULL AND accepted=0 RETURNING request_id`;
        return bound.length === 1;
      }),
    );
  // Report adoption separately from command acceptance, including after a cold restart.
  const evidence = (project: ProjectId, viewer: ThreadId) => sql<{
    requestId: string;
    managerId: ThreadId;
    targetId: ThreadId;
    action: string;
    blocker: string;
    bound: number;
    assignmentId: string;
    phaseId: string;
    scopeVersion: number;
    scopeJson: string | null;
    decisionId: string;
    dependenciesJson: string;
    receiptState: string | null;
    revision: number;
    evidence: string | null;
    hold: string | null;
    stopped: string | null;
  }>`
   SELECT q.request_id AS requestId,q.manager_id AS managerId,COALESCE(q.next_worker_id,q.manager_id) AS targetId,q.action,q.source_json IS NOT NULL AS bound,
     q.assignment_id AS assignmentId,q.phase_id AS phaseId,q.scope_version AS scopeVersion,
     q.scope_json AS scopeJson,q.decision_id AS decisionId,q.results_json AS dependenciesJson,
     COALESCE((SELECT state FROM manager_phase_receipts WHERE request_id=q.request_id AND scope_version=q.scope_version AND revision=q.receipt_revision),q.receipt_state) AS receiptState,q.receipt_revision AS revision,q.receipt_evidence AS evidence,
     q.hold,q.stopped,
     CASE WHEN q.stopped IS NOT NULL THEN q.stopped WHEN q.hold IS NOT NULL THEN q.hold
       WHEN EXISTS (SELECT 1 FROM manager_phase_receipts r WHERE r.request_id=q.request_id AND r.scope_version=q.scope_version AND r.revision=q.receipt_revision AND r.state='not-needed') THEN 'No longer needed'
       WHEN q.receipt_state='blocked' THEN q.receipt_evidence
       WHEN q.receipt_state='verified' THEN 'Verified'
       WHEN q.accepted=0 THEN COALESCE(q.blocker,'Waiting for recheck')
       WHEN q.linked_grant IS NOT NULL THEN 'Linked start confirmed. Waiting for verified result.'
       WHEN EXISTS(SELECT 1 FROM projection_thread_activities a WHERE a.thread_id=COALESCE(q.next_worker_id,q.manager_id) AND a.kind='provider.turn.start.failed'
        AND json_extract(a.payload_json,'$.requestId')=q.request_id) THEN 'Manager start failed. Reconcile before assigning again.'
       WHEN EXISTS(SELECT 1 FROM projection_turns v WHERE v.thread_id=COALESCE(q.next_worker_id,q.manager_id) AND v.pending_message_id=q.request_id AND v.turn_id IS NOT NULL)
        THEN CASE WHEN q.next_worker_id IS NULL THEN 'Manager adopted request' ELSE 'Worker adopted request' END
       ELSE 'Start accepted. Awaiting proof of adoption.' END AS blocker
   FROM manager_phases q JOIN projection_projects p ON p.project_id=q.project_id
   WHERE q.project_id=${project} AND q.coordinator_id=json_extract(p.assistant_json,'$.coordinatorThreadId')
    AND (${viewer} IN(q.manager_id,q.coordinator_id) OR (q.next_worker_id=${viewer} AND q.source_json IS NOT NULL))
    AND (q.receipt_state IS NOT NULL OR (q.linked_completed IS NULL AND NOT EXISTS(SELECT 1 FROM projection_turns v WHERE v.thread_id=COALESCE(q.next_worker_id,q.manager_id) AND v.pending_message_id=q.request_id AND v.turn_id IS NOT NULL AND v.state='completed')))
   ORDER BY q.rowid`;
  const waiting = (
    project: ProjectId,
  ) => sql<Phase>`SELECT * FROM manager_phases WHERE project_id=${project}
    AND linked_grant IS NULL AND accepted=0 AND stopped IS NULL AND source_json IS NOT NULL ORDER BY rowid`;
  const projects = sql<{
    project_id: ProjectId;
  }>`SELECT DISTINCT project_id FROM manager_phases WHERE accepted=0 AND stopped IS NULL AND source_json IS NOT NULL`;
  const block = (id: string, reason: string) =>
    sql`UPDATE manager_phases SET blocker=${reason} WHERE request_id=${id} AND accepted=0 AND stopped IS NULL AND blocker IS NOT ${reason}`;
  const hold = (id: string, reason: string | null) =>
    sql`UPDATE manager_phases SET hold=${reason},blocker=${reason} WHERE request_id=${id} AND accepted=0 AND stopped IS NULL`;
  // Stop races the first-turn claim in SQLite. Only an unattempted turn (0 or 3)
  // or a confirmed refusal (2) can release its writer. A refusal can arrive after Stop.
  const stop = (id: string, reason: string) =>
    sql`UPDATE manager_phases SET stopped=${reason},blocker=${reason},
      linked_route=CASE WHEN accepted=0 AND linked_sent IN (0,2,3) THEN NULL ELSE linked_route END
      WHERE request_id=${id} AND stopped IS NULL AND (accepted=0 OR
       (linked_grant IS NOT NULL AND linked_route IS NOT NULL AND linked_completed IS NULL))`;
  // Stop outranks acceptance: an accepted linked writer must still learn of it.
  const stoppedAfterApproval = sql`
   WHEN EXISTS(SELECT 1 FROM orchestration_events e WHERE e.aggregate_kind='thread' AND e.stream_id IN (q.manager_id,q.coordinator_id,q.next_worker_id)
     AND e.sequence>q.approved_sequence AND e.event_type IN ('thread.session-stop-requested','thread.turn-interrupt-requested')) THEN 'Stopped after approval'`;
  // Both checks use q for the grant, p for its Project and t for its manager.
  // Acceptance changes the idle and pending predicates, never this authority.
  const authority = (closing = false, cancelled = false) => sql`
   WHEN p.project_id IS NULL OR p.deleted_at IS NOT NULL OR json_extract(p.assistant_json,'$.coordinatorThreadId') IS NOT q.coordinator_id
     OR json_extract(p.assistant_json,'$.archivedAt') IS NOT NULL
     OR json_extract(p.assistant_json,'$.retiredAt') IS NOT NULL OR json_extract(p.assistant_json,'$.scope')='global' THEN 'Project ownership changed or archived'
   WHEN t.thread_id IS NULL OR t.project_id!=q.project_id OR t.pinned_at IS NULL OR t.archived_at IS NOT NULL OR t.deleted_at IS NOT NULL
     OR ((${closing ? 1 : 0}=0 OR q.next_worker_id IS NOT NULL) AND (t.settled_at IS NOT NULL OR t.settled_override='settled')) THEN 'Manager unavailable or settled'
   WHEN EXISTS(SELECT 1 FROM orchestration_events e WHERE e.aggregate_kind='thread' AND e.stream_id IN (q.manager_id,q.coordinator_id,q.next_worker_id)
     AND e.sequence>q.approved_sequence AND (e.event_type='thread.created' OR (e.event_type='thread.history-restored'
       AND json_extract(e.payload_json,'$.event.type')='thread.created'))) THEN 'Assignment owner or target recreated after approval'
   ${cancelled ? sql` ` : stoppedAfterApproval}`;
  const workerAuthority = (closing = false) => sql`
   WHEN q.linked_grant IS NULL AND q.next_worker_id IS NOT NULL AND NOT EXISTS(
      SELECT 1 FROM projection_threads child WHERE child.thread_id=q.next_worker_id AND child.project_id=q.project_id
       AND child.pinned_at IS NULL AND child.deleted_at IS NULL AND child.archived_at IS NULL
       AND (${closing ? 1 : 0}=1 OR (child.settled_at IS NULL AND child.settled_override IS NOT 'settled'))
       AND child.pending_approval_count=0 AND child.pending_user_input_count=0 AND (
         SELECT CASE WHEN e.event_type='thread.history-restored' THEN json_extract(e.payload_json,'$.event.payload.createdByThreadId')
                     ELSE json_extract(e.payload_json,'$.createdByThreadId') END
         FROM orchestration_events e WHERE e.aggregate_kind='thread' AND e.stream_id=q.next_worker_id
          AND (e.event_type='thread.created' OR (e.event_type='thread.history-restored' AND json_extract(e.payload_json,'$.event.type')='thread.created'))
         ORDER BY sequence DESC LIMIT 1)=q.manager_id
    ) THEN 'Worker unavailable, held or no longer owned by manager'`;
  const authorizedPhase = (
    id: MessageId,
    project: ProjectId,
    target: ThreadId,
    closing = false,
    cancelled = false,
  ) =>
    sql`SELECT 1 FROM manager_phases q
      JOIN projection_projects p ON p.project_id=q.project_id
      JOIN projection_threads t ON t.thread_id=q.manager_id
      WHERE q.request_id=${id} AND q.project_id=${project}
        AND COALESCE(q.next_worker_id,q.manager_id)=${target}
        AND q.hold IS NULL AND ((${cancelled ? 1 : 0}=0 AND q.accepted=1 AND q.stopped IS NULL)
          OR (${cancelled ? 1 : 0}=1 AND q.accepted=0 AND q.stopped IS NOT NULL AND q.linked_sent IN (0,2,3)))
        AND (CASE ${authority(closing, cancelled)} ${workerAuthority(closing)} ELSE NULL END) IS NULL`.pipe(
      Effect.map((rows) => rows.length === 1),
      Effect.orDie,
    );
  // The caller is resolved by the local toolkit or authenticated placement route.
  // Receipts never enqueue a message or authorize another attempt.
  const receiptDecision = (
    project: ProjectId,
    reporter: ThreadId,
    input: ManagerPhaseReceipt,
    remote?: RemoteAgentRecord,
  ) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const { requestId, scopeVersion, revision, state, evidence } = input;
        const closing = state === "verified" || state === "not-needed";
        if ((yield* projectMoveFenceOwner(sql, project)) !== null)
          return "Project move in progress.";
        const [phase] = yield* sql<{
          target: ThreadId;
          sender: ThreadId;
          linked: number;
          current: string;
          revision: number;
          completed: number;
          consent: number;
        }>`
        SELECT COALESCE(q.next_worker_id,q.manager_id) AS target,
          CASE WHEN q.next_worker_id IS NULL THEN q.coordinator_id ELSE q.manager_id END AS sender,
          q.linked_grant IS NOT NULL AS linked,COALESCE((SELECT state FROM manager_phase_receipts WHERE request_id=q.request_id AND scope_version=q.scope_version AND revision=q.receipt_revision),q.receipt_state) AS current,q.receipt_revision AS revision,
          EXISTS(SELECT 1 FROM manager_phase_receipts r WHERE r.request_id=q.request_id AND r.state='accepted') AS consent,
          (q.linked_completed IS NOT NULL OR (q.linked_grant IS NULL AND EXISTS(
            SELECT 1 FROM projection_turns v WHERE v.thread_id=COALESCE(q.next_worker_id,q.manager_id)
              AND v.pending_message_id=q.request_id AND v.turn_id=q.adopted_turn_id AND v.state='completed'
              AND v.completed_at IS NOT NULL))) AS completed
        FROM manager_phases q WHERE q.project_id=${project} AND q.request_id=${requestId}
          AND q.scope_version=${scopeVersion} AND q.receipt_state IS NOT NULL
          AND NOT EXISTS(SELECT 1 FROM manager_phases newer WHERE newer.project_id=q.project_id
            AND newer.assignment_id=q.assignment_id AND newer.scope_version>q.scope_version)
          AND (q.linked_grant IS NULL OR COALESCE(json_extract(q.linked_route,'$.scopeVersion'),1)=q.scope_version
            OR (${state === "not-needed" ? 1 : 0}=1 AND q.linked_route IS NULL AND q.stopped IS NOT NULL
              AND q.accepted=0 AND q.linked_sent IN (0,2,3) AND q.manager_id=${reporter}))
          AND (q.linked_grant IS NULL OR ${reporter}=q.manager_id OR (
            ${remote?.creatorThreadId ?? null}=q.manager_id AND ${remote?.machineId ?? null}=json_extract(q.linked_route,'$.machineId')
            AND ${remote?.peerProjectId ?? null}=json_extract(q.linked_route,'$.peerProjectId')
            AND ${remote?.createdAt ?? null}=json_extract(q.linked_route,'$.createdAt')))`;
        if (!phase)
          return "Phase missing, route changed or scope superseded. Check the current request and version.";
        if (reporter !== (closing ? phase.sender : phase.target))
          return closing
            ? "Only the assigning owner can close this phase."
            : "Only the assigned target can report progress.";
        if (
          remote &&
          (!phase.linked ||
            remote.state !== "open" ||
            remote.stoppingAt ||
            remote.waitId ||
            remote.handoff ||
            remote.preservedMoveWaitId ||
            remote.threadId !== reporter ||
            remote.homeProjectId !== project)
        )
          return "Linked reporter unavailable, held or changed.";
        if (!remote && phase.linked && reporter === phase.target)
          return "Report through the assigned linked machine.";
        if (revision < phase.revision) {
          const duplicate =
            yield* sql`SELECT 1 FROM manager_phase_receipts WHERE request_id=${requestId}
          AND scope_version=${scopeVersion} AND revision=${revision + 1} AND reporter_id=${reporter}
          AND state=${state} AND evidence=${evidence}`;
          return (
            duplicate.length === 1 || "Revision already used with different evidence or state."
          );
        }
        if (revision !== phase.revision) return "Revision changed. Read the current receipt.";
        if (phase.current === "verified" || phase.current === "not-needed")
          return "Phase already closed.";
        const cancelled = state === "not-needed" && phase.current === "queued";
        if (phase.current === "queued" && !cancelled) return "Phase delivery is pending.";
        if (
          !(yield* authorizedPhase(
            MessageId.make(requestId),
            project,
            phase.target,
            closing,
            cancelled,
          ))
        )
          return "Phase stopped, held or no longer owned by this manager.";
        if (!cancelled && closing !== !!phase.completed)
          return "A completed phase requires owner review. Only completed phases can be closed.";

        if (state === "accepted" && phase.consent) return "Acceptance already recorded.";
        if (state === "working" && (!phase.consent || phase.completed))
          return "Explicit acceptance is required before working.";
        // The existing state constraint predates cancellation. Keep the terminal
        // outcome in the log and fail closed for older readers. Never
        // unlock a dependency requiring successful verification.
        const changed =
          yield* sql`UPDATE manager_phases SET receipt_state=${state === "not-needed" ? "blocked" : state},receipt_evidence=${evidence},receipt_revision=receipt_revision+1
        WHERE request_id=${requestId} AND receipt_revision=${revision} AND scope_version=${scopeVersion} RETURNING request_id`;
        if (!changed.length) return "Revision changed during the write.";
        yield* sql`INSERT INTO manager_phase_receipts(request_id,scope_version,revision,state,reporter_id,evidence,recorded_at)
        VALUES(${requestId},${scopeVersion},${revision + 1},${state},${reporter},${evidence},strftime('%Y-%m-%dT%H:%M:%fZ','now'))`;
        return true;
      }),
    );
  const reason = (id: string) =>
    Effect.gen(function* () {
      const [row] = yield* sql<{
        manager_id: ThreadId;
        reason: string | null;
      }>`SELECT COALESCE(q.next_worker_id,q.manager_id) AS manager_id, CASE
   WHEN q.stopped IS NOT NULL THEN q.stopped
   ${stoppedAfterApproval}
   WHEN q.accepted=1 THEN 'Start already accepted'
   WHEN q.attempt IS NOT NULL OR q.attempt_sequence IS NOT NULL OR q.adopted_sequence IS NOT NULL
     OR q.adopted_at IS NOT NULL OR q.adopted_turn_id IS NOT NULL
     OR EXISTS(SELECT 1 FROM manager_phase_claims c WHERE c.request_id=q.request_id AND c.not_delivered IS NULL)
     OR EXISTS(SELECT 1 FROM orchestration_events e WHERE e.command_id=q.request_id)
     OR EXISTS(SELECT 1 FROM projection_turns v WHERE v.pending_message_id=q.request_id)
     OR EXISTS(SELECT 1 FROM projection_thread_messages m WHERE m.message_id=q.request_id)
     OR EXISTS(SELECT 1 FROM orchestration_command_receipts c WHERE c.command_id=q.request_id)
     THEN 'Phase identity already in use. Reconcile before continuing.'
   WHEN q.hold IS NOT NULL THEN q.hold
   WHEN q.linked_grant IS NOT NULL AND EXISTS(SELECT 1 FROM projection_threads WHERE thread_id=q.next_worker_id) THEN 'Linked worker identity already in use'
   WHEN q.linked_grant IS NULL AND EXISTS (SELECT 1 FROM json_each(q.source_json,'$.backlog.capabilities') capability
      WHERE capability.value NOT IN (${yield* HostProcessPlatform},${yield* HostProcessArchitecture})) THEN 'Required host capability unavailable'
   WHEN EXISTS (SELECT 1 FROM json_each(q.source_json,'$.backlog.dependsOn') dependency WHERE NOT EXISTS (
      SELECT 1 FROM manager_phases d LEFT JOIN projection_turns v ON v.thread_id=d.next_worker_id
       AND v.pending_message_id=d.request_id AND v.turn_id=d.adopted_turn_id AND v.state='completed'
      WHERE d.project_id=q.project_id AND d.manager_id=q.manager_id AND d.request_id=dependency.value
        AND NOT EXISTS (SELECT 1 FROM manager_phase_receipts r WHERE r.request_id=d.request_id
          AND r.scope_version=d.scope_version AND r.revision=d.receipt_revision AND r.state='not-needed')
        AND (d.linked_completed IS NOT NULL OR (d.linked_grant IS NULL AND v.turn_id IS NOT NULL)) AND d.accepted=1 AND d.stopped IS NULL AND d.hold IS NULL
   )) THEN 'Waiting for approved dependencies'
   WHEN json_extract(q.source_json,'$.backlog.exclusiveWriter') IS NOT NULL AND EXISTS (
      SELECT 1 FROM manager_phases w WHERE w.project_id=q.project_id AND w.request_id<>q.request_id AND w.linked_completed IS NULL
       AND (w.accepted=1 OR (w.linked_route IS NOT NULL AND (w.stopped IS NULL OR w.linked_sent NOT IN (0,2,3))))
       AND json_extract(w.source_json,'$.backlog.exclusiveWriter')=json_extract(q.source_json,'$.backlog.exclusiveWriter')
       AND NOT EXISTS (SELECT 1 FROM projection_turns v WHERE v.thread_id=w.next_worker_id
        AND v.pending_message_id=w.request_id AND v.turn_id=w.adopted_turn_id AND v.state='completed')
   ) THEN 'Exclusive writer still active'
   WHEN q.source_json IS NULL THEN 'Waiting for guarded coordinator request'
   ${authority()}
   WHEN NOT EXISTS(SELECT 1 FROM projection_threads owner WHERE owner.thread_id=q.coordinator_id
     AND owner.project_id=q.project_id AND owner.pending_approval_count=0 AND owner.pending_user_input_count=0
     AND owner.deleted_at IS NULL AND owner.archived_at IS NULL) THEN 'Coordinator unavailable or awaiting input'
   WHEN t.pending_approval_count>0 OR t.pending_user_input_count>0 THEN 'Manager awaiting approval or input'
   ${workerAuthority()}
   WHEN EXISTS(SELECT 1 FROM projection_thread_sessions s WHERE s.thread_id=COALESCE(q.next_worker_id,q.manager_id) AND (s.status IN ('starting','running','interrupted','error','stopped') OR s.active_turn_id IS NOT NULL))
    OR EXISTS(SELECT 1 FROM projection_turns v WHERE v.thread_id=COALESCE(q.next_worker_id,q.manager_id) AND v.state='pending' AND v.turn_id IS NULL) THEN CASE WHEN q.next_worker_id IS NULL THEN 'Manager not idle' ELSE 'Worker not idle' END
   WHEN EXISTS(SELECT 1 FROM json_each(q.results_json) r JOIN orchestration_command_receipts c ON c.command_id=json_extract(r.value,'$.stop') AND c.status='accepted') THEN 'Worker stopped'
   WHEN EXISTS(SELECT 1 FROM json_each(q.results_json) r WHERE NOT EXISTS(
    SELECT 1 FROM projection_thread_messages m JOIN orchestration_command_receipts c ON c.command_id=m.message_id AND c.status='accepted'
    LEFT JOIN orchestration_command_receipts delivery ON delivery.command_id IN (
       ${AGENT_DELIVERY_START_PREFIX} || m.message_id, ${AGENT_DELIVERY_RETRY_PREFIX} || m.message_id)
       AND delivery.status='accepted' AND delivery.aggregate_id=q.manager_id
    LEFT JOIN orchestration_events head ON head.sequence=delivery.result_sequence
      AND head.stream_id=q.manager_id AND head.event_type='thread.turn-start-requested'
    LEFT JOIN projection_turns reviewed ON reviewed.thread_id=q.manager_id AND reviewed.turn_id IS NOT NULL
      AND reviewed.state='completed' AND reviewed.pending_message_id=json_extract(head.payload_json,'$.messageId')
    JOIN projection_turns v ON v.thread_id=json_extract(r.value,'$.workerId') AND v.pending_message_id=json_extract(r.value,'$.requestId')
     AND v.turn_id IS NOT NULL AND v.state='completed'
    JOIN projection_thread_messages a ON a.message_id=v.pending_message_id AND a.thread_id=v.thread_id
     AND json_extract(a.source_json,'$.replyTo')=q.manager_id AND json_extract(a.source_json,'$.threadId')=q.manager_id
    JOIN projection_threads w ON w.thread_id=v.thread_id AND w.project_id=q.project_id
    WHERE (q.next_worker_id IS NOT NULL OR reviewed.turn_id IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM manager_phases d JOIN manager_phase_receipts receipt
        ON receipt.request_id=d.request_id AND receipt.scope_version=d.scope_version
          AND receipt.revision=d.receipt_revision AND receipt.state='not-needed'
        WHERE d.request_id=v.pending_message_id AND d.project_id=q.project_id
          AND d.manager_id=q.manager_id AND d.next_worker_id=v.thread_id)
      AND NOT EXISTS (SELECT 1 FROM projection_thread_activities receipt
        WHERE receipt.thread_id=q.manager_id AND receipt.kind='agent.assignment.receipt'
          AND json_extract(receipt.payload_json,'$.state')='not-needed'
          AND json_extract(receipt.payload_json,'$.reporter')=q.manager_id
          AND json_extract(receipt.payload_json,'$.target')=v.thread_id
          AND json_extract(receipt.payload_json,'$.requestId')=v.pending_message_id)
      AND m.message_id=json_extract(r.value,'$.push') AND m.thread_id=q.manager_id AND json_extract(m.source_json,'$.threadId')=json_extract(r.value,'$.workerId')
   )) THEN 'Waiting for verified worker results'
   ELSE NULL END AS reason FROM manager_phases q
   LEFT JOIN projection_projects p ON p.project_id=q.project_id LEFT JOIN projection_threads t ON t.thread_id=q.manager_id
   WHERE q.request_id=${id}`;
      if (!row) return "Missing phase approval";
      if (row.reason !== null) return row.reason;
      // A newer held send or failed result takes precedence, including when
      // it arrived between the reactor pass and the engine writer lock.
      return yield* makeAgentPushQueries(sql)
        .hasHeldDelivery(row.manager_id)
        .pipe(
          Effect.map((held) => (held ? "Manager has an earlier pending delivery" : null)),
          Effect.orElseSucceed(() => "Could not verify pending manager deliveries"),
        );
    });
  return {
    receiptDecision,
    receipt: (...args: Parameters<typeof receiptDecision>) =>
      receiptDecision(...args).pipe(Effect.map((result) => result === true)),
    approve,
    matchApproval,
    bind,
    evidence,
    waiting,
    projects,
    block,
    hold,
    stop,
    reason,
    canDeliver: (id: MessageId, project: ProjectId, target: ThreadId) =>
      authorizedPhase(id, project, target),
  };
}
