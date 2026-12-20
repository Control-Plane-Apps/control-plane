import type { ThreadId } from "@t3tools/contracts";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

// Only a not-yet-adopted delivery can be held. A steer may already have a
// turn id on its message without a projection_turns row of its own.
export function pendingStatusAnswers(
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  candidates: readonly string[],
) {
  return sql<{ id: string }>`
    SELECT m.message_id AS id FROM projection_thread_messages m
    WHERE m.thread_id=${threadId}
      AND m.message_id IN (SELECT value FROM json_each(${JSON.stringify(candidates)}))
      AND m.role='user' AND m.turn_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM projection_turns t
        WHERE t.thread_id=m.thread_id AND t.pending_message_id=m.message_id
          AND (t.turn_id IS NOT NULL OR t.state!='pending'))
      AND NOT EXISTS (SELECT 1 FROM projection_thread_activities a
        WHERE a.thread_id=m.thread_id
          AND a.kind IN ('provider.turn.start.failed','agent-send.dropped','provider.user-steer.accepted')
          AND coalesce(json_extract(a.payload_json,'$.requestId'),json_extract(a.payload_json,'$.messageId'))=m.message_id)
  `;
}
