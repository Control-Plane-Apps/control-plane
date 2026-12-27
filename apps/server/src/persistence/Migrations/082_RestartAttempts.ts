import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE provider_restart_attempts (
    thread_id TEXT NOT NULL, thread_created_at TEXT NOT NULL,
    previous_turn TEXT NOT NULL,
    PRIMARY KEY (thread_id, thread_created_at, previous_turn)
  ) STRICT`;
  yield* sql`INSERT INTO provider_restart_attempts
    SELECT thread_id, thread_created_at, previous_turn FROM provider_restart_lineage`;
});
