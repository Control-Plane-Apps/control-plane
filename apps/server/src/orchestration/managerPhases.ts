import {
  MessageId,
  OrchestrationAgentMessageSource,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import { makeAgentPushQueries } from "./agentPushes.ts";
import {
  agentStopId,
  agentPushId,
  MANAGER_PHASE_PREFIX,
  AGENT_DELIVERY_START_PREFIX,
  AGENT_DELIVERY_RETRY_PREFIX,
} from "./agentProtocol.ts";

export const phasePrefix = MANAGER_PHASE_PREFIX;
type Grant = {
  projectId: ProjectId;
  assignmentId: string;
  phaseId: string;
  decisionId: string;
  coordinatorId: ThreadId;
  managerId: ThreadId;
  destinationId: string;
  action: string;
  results: readonly { workerId: ThreadId; requestId: MessageId }[];
};
type Phase = {
  request_id: MessageId;
  project_id: ProjectId;
  manager_id: ThreadId;
  coordinator_id: ThreadId;
  destination_id: string;
  action: string;
  source_json: string | null;
  hold: string | null;
  stopped: string | null;
  accepted: number;
  blocker: string | null;
};

const encode = Schema.encodeEffect(Schema.UnknownFromJsonString);
export const encodePhaseValue = (value: unknown) => encode(value).pipe(Effect.orDie);
export const decodeRoute = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationAgentMessageSource),
);

// Only a trusted approval adapter may issue a grant. The agent toolkit can
// attach a checked route to an existing grant but cannot mint or rewrite one.
export function managerPhases(sql: SqlClient.SqlClient) {
  const approve = (grant: Grant) =>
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
        !results.length ||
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
      yield* sql`INSERT INTO manager_phases(request_id,project_id,assignment_id,phase_id,decision_id,manager_id,coordinator_id,destination_id,action,results_json,approved_sequence,blocker)
   VALUES(${id},${projectId},${assignmentId},${phaseId},${decisionId},${managerId},${coordinatorId},${destinationId},${action},${encoded},
    (SELECT COALESCE(MAX(sequence),0) FROM orchestration_events),'Waiting for guarded coordinator request')
   ON CONFLICT DO NOTHING`;
      const [match] =
        yield* sql`SELECT 1 FROM manager_phases WHERE request_id=${id} AND decision_id=${decisionId}
    AND manager_id=${managerId} AND coordinator_id=${coordinatorId} AND destination_id=${destinationId}
    AND action=${action} AND results_json=${encoded} AND stopped IS NULL AND accepted=0`;
      return match ? id : null;
    });
  const bind = (
    id: string,
    project: ProjectId,
    manager: ThreadId,
    action: string,
    source: OrchestrationAgentMessageSource,
  ) =>
    Effect.gen(function* () {
      if (
        !source.threadId ||
        source.replyTo !== source.threadId ||
        source.replyPath?.at(-1) !== source.threadId
      )
        return false;
      const bound =
        yield* sql`UPDATE manager_phases SET source_json=${yield* encodePhaseValue(source)},blocker='Waiting for worker results'
    WHERE request_id=${id} AND project_id=${project} AND manager_id=${manager} AND coordinator_id=${source.threadId}
      AND action=${action} AND source_json IS NULL AND stopped IS NULL AND accepted=0 RETURNING request_id`;
      return bound.length === 1;
    });
  // Report adoption separately from command acceptance, including after a cold restart.
  const evidence = (project: ProjectId, viewer: ThreadId) => sql<{
    requestId: string;
    managerId: ThreadId;
    action: string;
    blocker: string;
    bound: number;
  }>`
   SELECT q.request_id AS requestId,q.manager_id AS managerId,q.action,q.source_json IS NOT NULL AS bound,
     CASE WHEN q.accepted=0 THEN COALESCE(q.blocker,'Waiting for recheck')
       WHEN EXISTS(SELECT 1 FROM projection_thread_activities a WHERE a.thread_id=q.manager_id AND a.kind='provider.turn.start.failed'
        AND json_extract(a.payload_json,'$.requestId')=q.request_id) THEN 'Manager start failed. Reconcile before assigning again.'
       WHEN EXISTS(SELECT 1 FROM projection_turns v WHERE v.thread_id=q.manager_id AND v.pending_message_id=q.request_id AND v.turn_id IS NOT NULL)
        THEN 'Manager adopted request'
       ELSE 'Start accepted. Awaiting proof of adoption.' END AS blocker
   FROM manager_phases q JOIN projection_projects p ON p.project_id=q.project_id
   WHERE q.project_id=${project} AND q.coordinator_id=json_extract(p.assistant_json,'$.coordinatorThreadId')
    AND ${viewer} IN(q.manager_id,q.coordinator_id)
    AND NOT EXISTS(SELECT 1 FROM projection_turns v WHERE v.thread_id=q.manager_id AND v.pending_message_id=q.request_id AND v.turn_id IS NOT NULL AND v.state='completed')
   ORDER BY q.rowid`;
  const waiting = (
    project: ProjectId,
  ) => sql<Phase>`SELECT * FROM manager_phases WHERE project_id=${project}
    AND accepted=0 AND stopped IS NULL AND source_json IS NOT NULL ORDER BY rowid`;
  const projects = sql<{
    project_id: ProjectId;
  }>`SELECT DISTINCT project_id FROM manager_phases WHERE accepted=0 AND stopped IS NULL AND source_json IS NOT NULL`;
  const block = (id: string, reason: string) =>
    sql`UPDATE manager_phases SET blocker=${reason} WHERE request_id=${id} AND accepted=0 AND stopped IS NULL AND blocker IS NOT ${reason}`;
  const hold = (id: string, reason: string | null) =>
    sql`UPDATE manager_phases SET hold=${reason},blocker=${reason} WHERE request_id=${id} AND accepted=0 AND stopped IS NULL`;
  const stop = (id: string, reason: string) =>
    sql`UPDATE manager_phases SET stopped=${reason},blocker=${reason} WHERE request_id=${id} AND accepted=0 AND stopped IS NULL`;
  const reason = (id: string) =>
    Effect.gen(function* () {
      const [row] = yield* sql<{
        manager_id: ThreadId;
        reason: string | null;
      }>`SELECT q.manager_id, CASE
   WHEN q.stopped IS NOT NULL THEN q.stopped
   WHEN q.accepted=1 THEN 'Start already accepted'
   WHEN EXISTS(SELECT 1 FROM projection_thread_messages m WHERE m.message_id=q.request_id)
     OR EXISTS(SELECT 1 FROM orchestration_command_receipts c WHERE c.command_id=q.request_id)
     THEN 'Phase identity already in use. Reconcile before continuing.'
   WHEN q.hold IS NOT NULL THEN q.hold
   WHEN q.source_json IS NULL THEN 'Waiting for guarded coordinator request'
   WHEN p.project_id IS NULL OR p.deleted_at IS NOT NULL OR json_extract(p.assistant_json,'$.coordinatorThreadId') IS NOT q.coordinator_id
     OR json_extract(p.assistant_json,'$.archivedAt') IS NOT NULL OR json_extract(p.assistant_json,'$.scope')='global' THEN 'Project ownership changed or archived'
   WHEN t.thread_id IS NULL OR t.project_id!=q.project_id OR t.pinned_at IS NULL OR t.archived_at IS NOT NULL OR t.deleted_at IS NOT NULL
     OR t.settled_at IS NOT NULL OR t.settled_override='settled' THEN 'Manager unavailable or settled'
   WHEN EXISTS(SELECT 1 FROM orchestration_events e WHERE e.aggregate_kind='thread' AND e.stream_id IN (q.manager_id,q.coordinator_id)
     AND e.sequence>q.approved_sequence AND e.event_type IN ('thread.session-stop-requested','thread.turn-interrupt-requested')) THEN 'Stopped after approval'
   WHEN NOT EXISTS(SELECT 1 FROM projection_threads owner WHERE owner.thread_id=q.coordinator_id
     AND owner.project_id=q.project_id AND owner.pending_approval_count=0 AND owner.pending_user_input_count=0
     AND owner.deleted_at IS NULL AND owner.archived_at IS NULL) THEN 'Coordinator unavailable or awaiting input'
   WHEN t.pending_approval_count>0 OR t.pending_user_input_count>0 THEN 'Manager awaiting approval or input'
   WHEN EXISTS(SELECT 1 FROM projection_thread_sessions s WHERE s.thread_id=q.manager_id AND (s.status IN ('starting','running','interrupted','error','stopped') OR s.active_turn_id IS NOT NULL))
    OR EXISTS(SELECT 1 FROM projection_turns v WHERE v.thread_id=q.manager_id AND v.state='pending' AND v.turn_id IS NULL) THEN 'Manager not idle'
   WHEN EXISTS(SELECT 1 FROM json_each(q.results_json) r JOIN orchestration_command_receipts c ON c.command_id=json_extract(r.value,'$.stop') AND c.status='accepted') THEN 'Worker stopped'
   WHEN EXISTS(SELECT 1 FROM json_each(q.results_json) r WHERE NOT EXISTS(
    SELECT 1 FROM projection_thread_messages m JOIN orchestration_command_receipts c ON c.command_id=m.message_id AND c.status='accepted'
    JOIN orchestration_command_receipts delivery ON delivery.command_id IN (
       ${AGENT_DELIVERY_START_PREFIX} || m.message_id, ${AGENT_DELIVERY_RETRY_PREFIX} || m.message_id)
       AND delivery.status='accepted' AND delivery.aggregate_id=q.manager_id
    JOIN orchestration_events head ON head.sequence=delivery.result_sequence
      AND head.stream_id=q.manager_id AND head.event_type='thread.turn-start-requested'
    JOIN projection_turns reviewed ON reviewed.thread_id=q.manager_id AND reviewed.turn_id IS NOT NULL
      AND reviewed.state='completed' AND reviewed.pending_message_id=json_extract(head.payload_json,'$.messageId')
    JOIN projection_turns v ON v.thread_id=json_extract(r.value,'$.workerId') AND v.pending_message_id=json_extract(r.value,'$.requestId')
     AND v.turn_id IS NOT NULL AND v.state='completed'
    JOIN projection_thread_messages a ON a.message_id=v.pending_message_id AND a.thread_id=v.thread_id
     AND json_extract(a.source_json,'$.replyTo')=q.manager_id AND json_extract(a.source_json,'$.threadId')=q.manager_id
    JOIN projection_threads w ON w.thread_id=v.thread_id AND w.project_id=q.project_id
    WHERE m.message_id=json_extract(r.value,'$.push') AND m.thread_id=q.manager_id AND json_extract(m.source_json,'$.threadId')=json_extract(r.value,'$.workerId')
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
  return { approve, bind, evidence, waiting, projects, block, hold, stop, reason };
}
