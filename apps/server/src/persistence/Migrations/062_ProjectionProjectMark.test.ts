import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { runMigrations } from "../Migrations.ts";
import projectMarkMigration from "./062_ProjectionProjectMark.ts";

it.layer(NodeSqliteClient.layerMemory())("062_ProjectionProjectMark", (it) => {
  it.effect("keeps existing projects and their saved icon and permits a rerun", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 61 });
      yield* sql`
        INSERT INTO projection_projects
          (project_id, title, workspace_root, scripts_json, created_at, updated_at, project_icon_json)
        VALUES
          ('existing', 'Existing', '/existing', '[]', '2026-01-01', '2026-01-01', '{"kind":"emoji","emoji":"X"}')
      `;
      yield* runMigrations({ toMigrationInclusive: 62 });
      yield* projectMarkMigration;
      const rows =
        yield* sql`SELECT project_mark, project_icon_json FROM projection_projects WHERE project_id = 'existing'`;
      assert.deepEqual(rows, [
        { project_mark: null, project_icon_json: '{"kind":"emoji","emoji":"X"}' },
      ]);
    }),
  );
});
