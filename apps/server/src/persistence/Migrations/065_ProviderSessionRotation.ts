import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Native sessions survive process restarts. Keep this out of the rebuildable projections.
  yield* sql`
    CREATE TABLE IF NOT EXISTS provider_session_rotation (
      thread_id TEXT PRIMARY KEY,
      session_key TEXT NOT NULL,
      started_at TEXT NOT NULL,
      handoff TEXT,
      prepared_at TEXT
    )
  `;
});
