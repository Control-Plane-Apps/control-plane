import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

// Clients group agents under the manager that created them. The creator is
// recorded on thread.created; keep it on the thread row so shells carry it,
// and backfill from the latest creation event still in the log.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(projection_threads)
  `;
  if (columns.some((column) => column.name === "created_by_thread_id")) return;

  yield* sql`ALTER TABLE projection_threads ADD COLUMN created_by_thread_id TEXT`;
  yield* sql`
    UPDATE projection_threads
    SET created_by_thread_id = (
      SELECT CASE WHEN e.event_type = 'thread.history-restored'
                  THEN json_extract(e.payload_json, '$.event.payload.createdByThreadId')
                  ELSE json_extract(e.payload_json, '$.createdByThreadId') END
      FROM orchestration_events e
      WHERE e.aggregate_kind = 'thread'
        AND e.stream_id = projection_threads.thread_id
        AND (e.event_type = 'thread.created' OR (e.event_type = 'thread.history-restored'
          AND json_extract(e.payload_json, '$.event.type') = 'thread.created'))
      ORDER BY e.sequence DESC
      LIMIT 1
    )
  `;
});
