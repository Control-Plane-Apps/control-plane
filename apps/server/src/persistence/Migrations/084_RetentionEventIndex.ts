import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Retention asks whether a thread has any event older than the cutoff. The stream
 * index had no time, so answering "no" read every event row of the thread, payload
 * included, and node:sqlite blocks the whole server meanwhile.
 *
 * The new index extends the old one, so it serves the same lookups and event writes
 * keep the same number of indexes. An index led by the time after the stream would
 * search faster still, but SQLite then prefers it for lookups by event type
 * (assignmentReceipts.ts), which would read far more rows.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_orch_events_stream_sequence_occurred
    ON orchestration_events(aggregate_kind, stream_id, sequence, occurred_at)`;
  yield* sql`DROP INDEX IF EXISTS idx_orch_events_stream_sequence`;
});
