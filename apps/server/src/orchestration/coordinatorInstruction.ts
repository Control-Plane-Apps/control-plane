import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { ENDED_BY_RESTART } from "./restartStop.ts";
import { sessionStopReason } from "./sessionStop.ts";

/**
 * What each refusal means. A final one can never clear for this exact message.
 * The others end on their own or by the user's action, so the message waits.
 */
const REFUSALS = {
  "project-archived": { final: false, detail: "The Project is archived." },
  "coordinator-changed": { final: true, detail: "Coordinator ownership changed." },
  "coordinator-waiting": {
    final: false,
    detail: "Coordinator awaits approval or user input.",
  },
  "turn-ended": { final: true, detail: "The originating turn is no longer eligible." },
  "coordinator-stopped": {
    final: false,
    detail: "The coordinator was stopped.",
  },
  "turn-settling": { final: false, detail: "The originating turn is no longer eligible." },
  "agent-changed": { final: true, detail: "Agent ownership changed." },
  "agent-settled": {
    final: true,
    detail: "The agent was settled after this message was queued. Send it again to wake the agent.",
  },
  "agent-stopped": {
    final: false,
    detail: "The agent was stopped. Ask the user to open it and send it a message to restart it.",
  },
  "agent-waiting": { final: false, detail: "Agent awaits approval or user input." },
  "turn-undone": { final: true, detail: "The turn that sent it was undone." },
  unverifiable: { final: true, detail: "Cannot verify the original coordinator instruction." },
} as const;

/**
 * How long a turn that failed while the server runs, without a checkpoint, may still turn
 * out to have completed. One that a restart ended cannot, so it is over at once.
 */
const TURN_SETTLE_MS = 5 * 60_000;

export type InstructionRefusal = { readonly final: boolean; readonly detail: string };

// The admission turn may have finished before the target becomes idle.
// Its durable claim must still belong to the current coordinator.
export const instructionRefusal = Effect.fnUntraced(function* (
  sql: SqlClient,
  claim: string,
  sender: string,
  target: string,
  queued: boolean,
  remoteProject?: string,
) {
  const settledBefore = DateTime.formatIso(
    DateTime.subtract(yield* DateTime.now, { milliseconds: TURN_SETTLE_MS }),
  );
  const [owner] = yield* sql<{ reason: keyof typeof REFUSALS | null }>`
 SELECT CASE
   WHEN p.deleted_at IS NULL AND json_extract(p.assistant_json,'$.archivedAt') IS NOT NULL THEN 'project-archived'
   WHEN c.deleted_at IS NOT NULL OR c.archived_at IS NOT NULL OR c.settled_at IS NOT NULL
     OR p.deleted_at IS NOT NULL
     OR json_extract(p.assistant_json,'$.coordinatorThreadId') IS NOT c.thread_id
     OR json_extract(p.assistant_json,'$.scope')='global' THEN 'coordinator-changed'
   WHEN c.pending_approval_count>0 OR c.pending_user_input_count>0 THEN 'coordinator-waiting'
   WHEN ${queued ? 0 : 1}=1 AND t.state!='running' THEN 'turn-ended'
   -- A session can take back a turn it still holds, and the checkpoint decides
   -- whether a failed one completed. After that, or once a newer turn runs, it is over.
   WHEN t.state NOT IN ('running','completed') THEN CASE
     WHEN EXISTS (SELECT 1 FROM projection_turns newer WHERE newer.thread_id=t.thread_id
         AND newer.row_id>t.row_id AND newer.turn_id IS NOT NULL)
       OR (s.active_turn_id IS NOT t.turn_id
         AND (t.state='interrupted' OR t.checkpoint_status IN ('ready','error')
           OR (s.status='error' AND s.last_error IN ${sql.in(Object.values(ENDED_BY_RESTART))})))
       OR (s.active_turn_id IS NOT t.turn_id AND s.status NOT IN ('starting','running')
         AND s.updated_at<${settledBefore})
     THEN 'turn-ended' ELSE 'turn-settling' END
   WHEN s.status='interrupted' OR (s.status='stopped' AND ${sessionStopReason(sql, "s")} IS NOT 'idle')
     THEN 'coordinator-stopped'
   -- The next session update ends a turn that another one replaced.
   WHEN t.state='running' AND s.active_turn_id IS NOT t.turn_id THEN 'turn-settling'
   WHEN ${remoteProject ?? null} IS NOT NULL THEN NULL
   WHEN w.thread_id IS NULL OR w.project_id!=c.project_id OR w.deleted_at IS NOT NULL OR w.archived_at IS NOT NULL
     OR c.thread_id IS NOT (SELECT coalesce(json_extract(e.payload_json,'$.createdByThreadId'),
      json_extract(e.payload_json,'$.event.payload.createdByThreadId'))
      FROM orchestration_events e WHERE e.aggregate_kind='thread' AND e.stream_id=w.thread_id
       AND (e.event_type='thread.created' OR (e.event_type='thread.history-restored'
        AND json_extract(e.payload_json,'$.event.type')='thread.created')) ORDER BY sequence DESC LIMIT 1)
     THEN 'agent-changed'
   -- Only a new message may reopen a settled agent, never one that waited.
   WHEN w.settled_at IS NOT NULL AND ${queued ? 1 : 0}=1 THEN 'agent-settled'
   WHEN ${sessionStopReason(sql, "ws")}='requested'
     OR (w.settled_at IS NULL AND ws.status IN ('stopped','interrupted') AND ${sessionStopReason(sql, "ws")} IS NOT 'idle')
     THEN 'agent-stopped'
   WHEN w.pending_approval_count>0 OR w.pending_user_input_count>0 THEN 'agent-waiting'
 END AS reason
 FROM projection_thread_activities a
 JOIN projection_threads c ON c.thread_id=a.thread_id
 JOIN projection_projects p ON p.project_id=c.project_id
 JOIN projection_thread_sessions s ON s.thread_id=c.thread_id
 JOIN projection_turns t ON t.thread_id=c.thread_id AND t.turn_id=a.turn_id
 LEFT JOIN projection_threads w ON w.thread_id=${target}
 LEFT JOIN projection_thread_sessions ws ON ws.thread_id=w.thread_id
 WHERE a.activity_id=${claim} AND a.kind='agent-instruction.claim' AND a.thread_id=${sender}
   AND json_extract(a.payload_json,'$.target')=${target}
   AND (${remoteProject ?? null} IS NULL OR p.project_id=${remoteProject ?? null})
   AND NOT EXISTS (SELECT 1 FROM orchestration_command_receipts WHERE command_id='cp-instruction-refused:' || a.activity_id)
 `;
  // Undoing a turn removes its claims for good.
  const undone = owner
    ? []
    : yield* sql`SELECT 1 FROM orchestration_events
        WHERE aggregate_kind='thread' AND stream_id=${sender} AND event_type='thread.reverted'
          AND NOT EXISTS (SELECT 1 FROM projection_thread_activities WHERE activity_id=${claim})
          AND NOT EXISTS (SELECT 1 FROM orchestration_command_receipts
            WHERE command_id='cp-instruction-refused:' || ${claim}) LIMIT 1`;
  const reason = owner ? owner.reason : undone.length ? "turn-undone" : "unverifiable";
  return reason === null ? null : (REFUSALS[reason] satisfies InstructionRefusal);
});

/**
 * Set when a rewind undid the turn of the manager on this machine that sent an instruction.
 * Its claim stays, because the hourly limit counts it. Nothing else about a manager's queued
 * message is judged here. The home cannot see a rewind on a linked manager's machine.
 */
export const managerTurnUndone = Effect.fnUntraced(function* (
  sql: SqlClient,
  claim: string,
  sender: string,
) {
  const undone = yield* sql`SELECT 1 FROM projection_thread_activities a
    WHERE a.activity_id=${claim} AND a.thread_id=${sender} AND a.kind='agent-instruction.claim'
      AND json_extract(a.payload_json,'$.manager')
      AND NOT EXISTS (SELECT 1 FROM projection_turns t WHERE t.thread_id=a.thread_id AND t.turn_id=a.turn_id)
      AND EXISTS (SELECT 1 FROM orchestration_events e WHERE e.aggregate_kind='thread'
        AND e.stream_id=a.thread_id AND e.event_type='thread.reverted' AND e.occurred_at>=a.created_at)`;
  return undone.length ? (REFUSALS["turn-undone"] satisfies InstructionRefusal) : null;
});

export const instructionBlock = (...input: Parameters<typeof instructionRefusal>) =>
  instructionRefusal(...input).pipe(Effect.map((refusal) => refusal?.detail ?? null));
