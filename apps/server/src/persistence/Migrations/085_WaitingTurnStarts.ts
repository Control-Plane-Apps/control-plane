import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Turn starts that no provider has accepted yet; see `orchestration/waitingStarts.ts`.
 * An older release ignores the table, so a row it leaves behind is checked
 * against the thread's own history before anything is sent.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS waiting_turn_starts (
    thread_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    position INTEGER NOT NULL,
    handed_over_at TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (thread_id, message_id)
  ) STRICT, WITHOUT ROWID`;
});
