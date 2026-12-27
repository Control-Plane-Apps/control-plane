import * as Effect from "effect/Effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { sessionStopReason } from "./sessionStop.ts";

// The admission turn may have finished before the target becomes idle.
// Its durable claim must still belong to the current coordinator.
export const instructionBlock = Effect.fnUntraced(function* (
  sql: SqlClient,
  claim: string,
  sender: string,
  target: string,
  queued: boolean,
  remoteProject?: string,
) {
  const [owner] = yield* sql<{ reason: string | null }>`
 SELECT CASE
   WHEN c.deleted_at IS NOT NULL OR c.archived_at IS NOT NULL OR c.settled_at IS NOT NULL
     OR p.deleted_at IS NOT NULL OR json_extract(p.assistant_json,'$.archivedAt') IS NOT NULL
     OR json_extract(p.assistant_json,'$.coordinatorThreadId') IS NOT c.thread_id
     OR json_extract(p.assistant_json,'$.scope')='global' THEN 'Coordinator ownership changed.'
   WHEN c.pending_approval_count>0 OR c.pending_user_input_count>0 THEN 'Coordinator awaits approval or user input.'
   WHEN s.status='interrupted' OR (s.status='stopped' AND ${sessionStopReason(sql, "s")} IS NOT 'idle')
     OR t.state NOT IN ('running','completed')
     OR (t.state='running' AND s.active_turn_id IS NOT t.turn_id)
     OR (${queued ? 0 : 1}=1 AND t.state!='running') THEN 'The originating turn is no longer eligible.'
   WHEN ${remoteProject ?? null} IS NOT NULL THEN NULL
   WHEN w.thread_id IS NULL OR w.project_id!=c.project_id OR w.deleted_at IS NOT NULL OR w.archived_at IS NOT NULL
     OR c.thread_id IS NOT (SELECT coalesce(json_extract(e.payload_json,'$.createdByThreadId'),
      json_extract(e.payload_json,'$.event.payload.createdByThreadId'))
      FROM orchestration_events e WHERE e.aggregate_kind='thread' AND e.stream_id=w.thread_id
       AND (e.event_type='thread.created' OR (e.event_type='thread.history-restored'
        AND json_extract(e.payload_json,'$.event.type')='thread.created')) ORDER BY sequence DESC LIMIT 1)
     THEN 'Agent ownership changed.'
   -- Only a new message may reopen a settled agent, never one that waited.
   WHEN w.settled_at IS NOT NULL AND ${queued ? 1 : 0}=1 THEN 'The agent was settled after this message was queued. Send it again to wake the agent.'
   WHEN ${sessionStopReason(sql, "ws")}='requested'
     OR (w.settled_at IS NULL AND ws.status IN ('stopped','interrupted') AND ${sessionStopReason(sql, "ws")} IS NOT 'idle')
     THEN 'The agent was stopped. Ask the user to open it and send it a message to restart it.'
   WHEN w.pending_approval_count>0 OR w.pending_user_input_count>0 THEN 'Agent awaits approval or user input.'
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
  return owner ? owner.reason : "Cannot verify the original coordinator instruction.";
});
