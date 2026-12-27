import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE manager_phases ADD COLUMN linked_grant TEXT`;
  yield* sql`ALTER TABLE manager_phases ADD COLUMN linked_route TEXT`;
  yield* sql`ALTER TABLE manager_phases ADD COLUMN linked_sent INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE manager_phases ADD COLUMN linked_completed TEXT`;
  yield* sql`CREATE UNIQUE INDEX manager_linked_worker ON manager_phases(next_worker_id) WHERE linked_grant IS NOT NULL`;
});
