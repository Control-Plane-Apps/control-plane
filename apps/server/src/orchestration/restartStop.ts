import type * as SqlClient from "effect/unstable/sql/SqlClient";

// A Stop can already be inside the snapshot while the provider still projects
// running. Only a start adopted by this turn supersedes that Stop. A pending
// start for different work cannot authorize resuming the old session.
export const restartAllowedByStop = (
  sql: SqlClient.SqlClient,
  threadId: string,
  previous: string | null,
) => sql`NOT EXISTS (
  SELECT 1 FROM orchestration_events stop
  WHERE stop.aggregate_kind='thread' AND stop.stream_id=${threadId}
    AND (stop.event_type='thread.session-stop-requested'
      OR (stop.event_type='thread.turn-interrupt-requested'
        AND (json_extract(stop.payload_json,'$.turnId') IS NULL
          OR json_extract(stop.payload_json,'$.turnId')=${previous})))
    AND stop.sequence > coalesce((
      SELECT max(start.sequence) FROM orchestration_events start
      WHERE start.aggregate_kind='thread' AND start.stream_id=${threadId}
        AND (start.event_type='thread.created'
          OR (start.event_type='thread.turn-start-requested' AND EXISTS (
            SELECT 1 FROM projection_turns t WHERE t.thread_id=start.stream_id
              AND t.turn_id=${previous} AND t.pending_message_id=json_extract(start.payload_json,'$.messageId')
          )))
    ),0)
)`;
