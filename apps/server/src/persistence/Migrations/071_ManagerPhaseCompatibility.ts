import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import ensureManagerPhases from "./067_ManagerPhases.ts";

// Some databases recorded 067 before adoption or provenance existed. Add the
// nullable adoption fields before 067 tries to index them. A historical row
// alone cannot establish a worker assignment, a delivery or a claim number.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ name: string }>`PRAGMA table_info(manager_phases)`;
  const names = new Set(columns.map(({ name }) => name));
  if (names.size > 0) {
    for (const name of [
      "trigger_worker_id",
      "trigger_request_id",
      "trigger_turn_id",
      "trigger_completed_at",
      "adopted_at",
      "adopted_turn_id",
      "next_worker_id",
    ]) {
      if (!names.has(name)) yield* sql`ALTER TABLE manager_phases ADD COLUMN ${sql(name)} TEXT`;
    }
    for (const name of ["trigger_sequence", "adopted_sequence"]) {
      if (!names.has(name)) yield* sql`ALTER TABLE manager_phases ADD COLUMN ${sql(name)} INTEGER`;
    }
  }
  yield* ensureManagerPhases;
});
