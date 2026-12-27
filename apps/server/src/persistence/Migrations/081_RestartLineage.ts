import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Only startup writes these receipts. Client commands and transcript rows cannot mint one.
  yield* sql`CREATE TABLE provider_restart_lineage (
    thread_id TEXT NOT NULL, thread_created_at TEXT NOT NULL,
    previous_turn TEXT NOT NULL, resumed_turn TEXT NOT NULL,
    PRIMARY KEY (thread_id, thread_created_at, previous_turn),
    UNIQUE (thread_id, thread_created_at, resumed_turn),
    CHECK (previous_turn <> resumed_turn)
  ) STRICT`;
});
