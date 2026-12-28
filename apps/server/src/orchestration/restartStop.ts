import type * as SqlClient from "effect/unstable/sql/SqlClient";

/** The session errors that say a restart ended the turn. Nothing runs or continues it any more. */
export const ENDED_BY_RESTART = {
  orphaned: "Provider session did not survive a server restart. Send a new message to continue.",
  interrupted:
    "The server stopped again while it continued this turn, so the turn may not be finished. Check what was done, then send a new message to continue.",
  unstarted:
    "This turn did not start again after the server restart. Send a new message to continue.",
  failed:
    "Could not continue this thread after the server restart. Send a new message to continue.",
  replaced: "Provider session did not survive a server restart.",
} as const;

// A restart has no pending message. Only walk server receipts for this
// incarnation, one adjacent turn at a time. Decreasing row IDs bound the
// walk even for corrupt cycles. Never infer a parent from recency alone.
export const restartAuthorization = (
  sql: SqlClient.SqlClient,
  threadId: string,
  previous: string | null,
) => sql`WITH RECURSIVE ancestry(row_id,turn_id,message_id) AS (
    SELECT row_id,turn_id,pending_message_id FROM projection_turns
    WHERE thread_id=${threadId} AND turn_id=${previous}
    UNION ALL
    SELECT p.row_id,p.turn_id,p.pending_message_id FROM ancestry child
    JOIN provider_restart_lineage l ON l.thread_id=${threadId} AND l.resumed_turn=child.turn_id
    JOIN projection_threads t ON t.thread_id=l.thread_id AND t.created_at=l.thread_created_at
    JOIN provider_restart_attempts a ON a.thread_id=l.thread_id
      AND a.thread_created_at=l.thread_created_at AND a.previous_turn=l.previous_turn
    JOIN projection_turns p ON p.thread_id=l.thread_id AND p.turn_id=l.previous_turn
    WHERE child.message_id IS NULL AND p.row_id<child.row_id
      AND p.state IN ('completed','interrupted')
      AND NOT EXISTS (SELECT 1 FROM projection_turns gap WHERE gap.thread_id=l.thread_id
        AND gap.row_id>p.row_id AND gap.row_id<child.row_id)
  ), authorization AS (
    SELECT min(start.sequence) AS seq, min(root.message_id) AS message_id FROM ancestry root
    JOIN orchestration_events start ON start.aggregate_kind='thread' AND start.stream_id=${threadId}
      AND start.event_type='thread.turn-start-requested'
      AND json_extract(start.payload_json,'$.messageId')=root.message_id
    WHERE NOT EXISTS (SELECT 1 FROM provider_restart_lineage l
      JOIN projection_threads t ON t.thread_id=l.thread_id AND t.created_at=l.thread_created_at
      WHERE l.thread_id=${threadId} AND l.resumed_turn=root.turn_id)
      AND NOT EXISTS (SELECT 1 FROM projection_turns other WHERE other.thread_id=${threadId}
        AND other.pending_message_id=root.message_id AND other.turn_id<>root.turn_id)
    HAVING count(*)=1
  )`;

export const restartAllowedByStop = (
  sql: SqlClient.SqlClient,
  threadId: string,
  previous: string | null,
) => sql`NOT EXISTS (
  ${restartAuthorization(sql, threadId, previous)}
  SELECT 1 FROM orchestration_events stop
  WHERE stop.aggregate_kind='thread' AND stop.stream_id=${threadId}
    AND (stop.event_type='thread.session-stop-requested'
      OR (stop.event_type='thread.turn-interrupt-requested'
        AND (json_extract(stop.payload_json,'$.turnId') IS NULL
          OR json_extract(stop.payload_json,'$.turnId')=${previous}
          OR json_extract(stop.payload_json,'$.turnId') IN (SELECT turn_id FROM ancestry))))
    AND stop.sequence > max(coalesce((SELECT seq FROM authorization),0),coalesce((
      SELECT max(sequence) FROM orchestration_events WHERE aggregate_kind='thread'
        AND stream_id=${threadId} AND event_type='thread.created'
    ),0))
)`;
