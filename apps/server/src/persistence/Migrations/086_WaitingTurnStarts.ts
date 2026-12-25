import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Turn starts without an outcome; see `orchestration/waitingStarts.ts`. An older
 * release ignores the table. `last_sequence` stops following the event log when
 * it does, which marks the rows it left behind.
 *
 * Builds before the first release recorded migration 85 and made this table
 * with fewer columns, hence the DROP.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TABLE IF EXISTS waiting_turn_starts`;
  yield* sql`CREATE TABLE waiting_turn_starts (
    thread_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    position INTEGER NOT NULL,
    last_sequence INTEGER NOT NULL,
    accepted_at TEXT NOT NULL,
    handed_over_at TEXT,
    accepted_turn TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (thread_id, message_id)
  ) STRICT, WITHOUT ROWID`;
});
