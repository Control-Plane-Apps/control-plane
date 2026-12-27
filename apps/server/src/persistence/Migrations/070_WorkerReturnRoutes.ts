import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS worker_return_routes (
    thread_id TEXT PRIMARY KEY,
    worker_project TEXT NOT NULL,
    origin TEXT NOT NULL,
    home TEXT NOT NULL,
    destination TEXT NOT NULL,
    target TEXT NOT NULL,
    move_id TEXT NOT NULL
  )`;
});
