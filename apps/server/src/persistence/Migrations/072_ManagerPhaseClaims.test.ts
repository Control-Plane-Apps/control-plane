import { assert, it } from "@effect/vitest";
import * as Client from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

for (const from of ["fresh", "071"]) {
  it.effect(`072 creates an empty claim ledger from ${from} without guessing prior attempts`, () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      if (from === "071") {
        yield* runMigrations({ toMigrationInclusive: 71 });
        yield* sql`INSERT INTO manager_phases
          (request_id, project_id, manager_id, coordinator_id, assignment_id, phase_id,
           decision_id, destination_id, action, results_json, approved_sequence, accepted)
          VALUES ('legacy','p','m','c','a','phase','d','dest','review','[]',12,1)`;
      }
      const applied = yield* runMigrations({ toMigrationInclusive: 72 });
      assert.deepStrictEqual(applied.at(-1), [72, "ManagerPhaseClaims"]);
      if (from === "071") {
        assert.strictEqual(applied.length, 1);
        assert.deepStrictEqual(
          yield* sql`SELECT accepted, attempt, attempt_sequence FROM manager_phases`,
          [{ accepted: 1, attempt: null, attempt_sequence: null }],
        );
      }
      assert.deepStrictEqual(yield* sql`SELECT * FROM manager_phase_claims`, []);
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM pragma_index_list('manager_phase_claims')
          WHERE partial=1 AND "unique"=1`,
        [{ name: "manager_phase_open_claim" }],
      );
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 72 }), []);
    }).pipe(Effect.provide(Client.layerMemory())),
  );
}
