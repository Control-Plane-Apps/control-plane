import type * as SqlClient from "effect/unstable/sql/SqlClient";
import type { Fragment } from "effect/unstable/sql/Statement";

/**
 * The FROM clause for a thread's latest creation event, native or restored by a
 * Project move. A creation is usually the oldest event of its thread, so ordering
 * by the sequence index would read the whole history to reach it. The unary plus
 * keeps SQLite on the event type index, which reads only the creation rows.
 */
export const fromLatestCreation = (sql: SqlClient.SqlClient, threadId: string | Fragment) => sql`
  FROM orchestration_events
  WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
    AND event_type IN ('thread.created', 'thread.history-restored')
    AND (event_type = 'thread.created'
      OR json_extract(payload_json, '$.event.type') = 'thread.created')
  ORDER BY +sequence DESC LIMIT 1
`;
