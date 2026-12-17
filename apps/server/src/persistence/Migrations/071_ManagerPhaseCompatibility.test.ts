import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import repair from "./071_ManagerPhaseCompatibility.ts";

const adoption = [
  "trigger_worker_id",
  "trigger_request_id",
  "trigger_turn_id",
  "trigger_completed_at",
  "trigger_sequence",
  "adopted_at",
  "adopted_turn_id",
  "adopted_sequence",
  "next_worker_id",
];
const provenance = ["attempt", "attempt_sequence", "trigger_delivery", "adopted_delivery"];

for (const through of [67, 70]) {
  for (const shape of ["original", "adoption", "current"]) {
    it.effect(`071 preserves the ${shape} manager journal recorded through ${through}`, () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: through });
        // Reproduce the earlier 067 layouts without changing the runner's receipt.
        const missing =
          shape === "current"
            ? []
            : shape === "adoption"
              ? provenance
              : [...adoption, ...provenance];
        yield* sql`DROP INDEX manager_phases_target`;
        yield* sql`DROP INDEX manager_phases_waiting`;
        for (const name of missing) {
          yield* sql`ALTER TABLE manager_phases DROP COLUMN ${sql(name)}`;
        }
        yield* sql`INSERT INTO manager_phases
          (request_id, project_id, manager_id, coordinator_id, assignment_id, phase_id,
           decision_id, destination_id, action, results_json, approved_sequence, accepted, source_json)
          VALUES ('r','p','m','c','a','phase','d','dest','review','[]',12,1,'{}')`;
        if (shape !== "original") {
          yield* sql`UPDATE manager_phases SET next_worker_id='worker', trigger_sequence=15,
            adopted_sequence=20, adopted_turn_id='turn'`;
        }
        if (shape === "current") {
          yield* sql`UPDATE manager_phases SET attempt=3, attempt_sequence=17,
            trigger_delivery='original', adopted_delivery='delayed'`;
        }
        const [before] = yield* sql`SELECT * FROM manager_phases`;
        const applied = yield* runMigrations({ toMigrationInclusive: 71 });
        assert.deepStrictEqual(
          applied.map(([id]) => id),
          through === 67 ? [70, 71] : [71],
        );
        assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 71 }), []);
        yield* repair;
        assert.deepStrictEqual(yield* sql`SELECT * FROM manager_phases`, [
          { ...before, ...Object.fromEntries(missing.map((name) => [name, null])) },
        ]);
        const indexes = yield* sql<{
          name: string;
        }>`SELECT name FROM pragma_index_list('manager_phases')
          WHERE partial=1 ORDER BY name`;
        assert.deepStrictEqual(
          indexes.map(({ name }) => name),
          ["manager_phases_target", "manager_phases_waiting"],
        );
        assert.isTrue(yield* Effect.isFailure(sql`UPDATE manager_phases SET attempt=0`));
        assert.isTrue(
          yield* Effect.isFailure(sql`INSERT INTO manager_phases
          (request_id, project_id, manager_id, coordinator_id, assignment_id, phase_id,
           decision_id, destination_id, action, results_json, approved_sequence)
          VALUES ('other','p','m','c','a','phase','d2','dest','review','[]',21)`),
        );
      }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
    );
  }
}
