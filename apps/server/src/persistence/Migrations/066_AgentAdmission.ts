import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS agent_admission (
      thread_id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL,
      peak_bytes INTEGER NOT NULL,
      peak_millicores INTEGER NOT NULL,
      running INTEGER NOT NULL DEFAULT 0
    )
  `;
});
