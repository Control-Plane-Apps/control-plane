import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Keep released IDs until the parent turn drains. A late retry must never
  // reserve the same phase again or shrink a newer one.
  yield* sql`CREATE TABLE IF NOT EXISTS agent_phase_demand (
    thread_id TEXT NOT NULL REFERENCES agent_admission(thread_id) ON DELETE CASCADE,
    request_id TEXT NOT NULL, phase_id TEXT NOT NULL, estimate TEXT NOT NULL,
    bytes INTEGER NOT NULL, millicores INTEGER NOT NULL, released INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(thread_id,request_id,phase_id)
  ) STRICT`;
});
