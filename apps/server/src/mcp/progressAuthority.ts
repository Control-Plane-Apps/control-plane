import type { ThreadId } from "@cp/contracts";
import * as Effect from "effect/Effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { isProgressQuestion } from "../orchestration/progressClarification.ts";

// For sessions surviving an upgrade, bind the check to the adopted request
// and acknowledged steers, including those inherited by a continuation.
// Unsent messages and unrelated turns never change the caller's authority.
export function hasProgressOrigin(sql: SqlClient, threadId: ThreadId) {
  return sql<{ text: string; answered: number }>`
    WITH current_turn AS (
      SELECT t.row_id FROM projection_thread_sessions s
      JOIN projection_turns t ON t.thread_id=s.thread_id AND t.turn_id=s.active_turn_id
      WHERE s.thread_id=${threadId}
    ), origin AS (
      SELECT row_id, pending_message_id FROM projection_turns
      WHERE thread_id=${threadId} AND row_id <= (SELECT row_id FROM current_turn)
        AND turn_id IS NOT NULL AND pending_message_id IS NOT NULL
      ORDER BY row_id DESC LIMIT 1
    )
    SELECT m.text, EXISTS (SELECT 1 FROM projection_thread_messages answer
      WHERE answer.message_id='clarification:' || m.message_id
        AND answer.thread_id=m.thread_id AND answer.role='assistant') AS answered
    FROM projection_thread_messages m
    WHERE m.thread_id=${threadId} AND m.role='user' AND m.message_id IN (
      SELECT pending_message_id FROM origin
      UNION ALL
      SELECT json_extract(a.payload_json,'$.requestId')
      FROM projection_thread_activities a CROSS JOIN projection_turns t
        ON t.thread_id=a.thread_id AND t.turn_id=a.turn_id
      WHERE a.thread_id=${threadId} AND a.kind='provider.user-steer.accepted'
        AND t.row_id BETWEEN (SELECT row_id FROM origin) AND (SELECT row_id FROM current_turn)
    )`.pipe(
    Effect.map((rows) => rows.some((row) => row.answered === 1 || isProgressQuestion(row.text))),
  );
}
