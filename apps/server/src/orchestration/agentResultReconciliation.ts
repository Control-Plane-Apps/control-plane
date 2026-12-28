import type * as SqlClient from "effect/unstable/sql/SqlClient";
import { AGENT_PUSH_MESSAGE_PREFIX, AGENT_STOP_PREFIX } from "./agentProtocol.ts";

/**
 * Applied to an appended message m. Keep the message and its append receipt
 * intact. Neither closing a recipient nor cancelling a request proves that
 * the recipient read it. Reopening must not revive the old queue.
 */
export function resultMayWake(sql: SqlClient.SqlClient) {
  return sql`(
    m.message_id NOT GLOB ${AGENT_PUSH_MESSAGE_PREFIX + "*"}
    OR (
      NOT EXISTS (
        SELECT 1 FROM orchestration_events boundary
        WHERE boundary.aggregate_kind = 'thread' AND boundary.stream_id = m.thread_id
          AND boundary.sequence > (
            SELECT result_sequence FROM orchestration_command_receipts
            WHERE command_id = m.message_id
          )
          AND boundary.event_type IN ('thread.settled', 'thread.session-stop-requested', 'thread.turn-interrupt-requested')
          AND (
            boundary.event_type = 'thread.settled'
            OR (boundary.event_type = 'thread.session-stop-requested' AND (
              boundary.command_id GLOB 'mcp-agent-session-stop:*'
              OR boundary.command_id GLOB 'cp-remote-session-stop:*'
            ))
            OR (boundary.event_type = 'thread.turn-interrupt-requested' AND (
              boundary.command_id GLOB 'mcp-agent-stop:*'
              OR boundary.command_id GLOB 'cp-remote-stop:*'
            ))
          )
      )
      -- Preserve the entire worker:request suffix, including embedded colons.
      -- A rerouted return can have a different owner than its recipient.
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_command_receipts stop
        WHERE stop.status = 'accepted'
          AND stop.command_id = ${AGENT_STOP_PREFIX} || COALESCE((
            SELECT json_extract(request.source_json, '$.replyTo')
            FROM projection_thread_messages request
            WHERE request.message_id = substr(m.message_id,
              ${AGENT_PUSH_MESSAGE_PREFIX.length + 2} + length(json_extract(m.source_json, '$.threadId')))
              AND request.thread_id = json_extract(m.source_json, '$.threadId')
              AND m.message_id = ${AGENT_PUSH_MESSAGE_PREFIX} || request.thread_id || ':' || request.message_id
          ), m.thread_id) || ':' || substr(m.message_id, ${AGENT_PUSH_MESSAGE_PREFIX.length + 1})
      )
    )
  )`;
}
