import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@cp/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { runMigrations } from "../Migrations.ts";

it.effect("adds a switched-off, empty store and leaves the database usable for 086", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const schema = sql`SELECT name, sql FROM sqlite_master
      WHERE tbl_name NOT LIKE 'linked_agent%' ORDER BY name`;
    yield* runMigrations({ toMigrationInclusive: 86 });
    const before = yield* schema;
    expect(yield* runMigrations({ toMigrationInclusive: 87 })).toEqual([[87, "LinkedAgents"]]);
    expect(yield* schema).toEqual(before);
    expect(yield* sql`SELECT * FROM linked_agents`).toEqual([]);
    expect(yield* sql`SELECT * FROM linked_agent_results`).toEqual([]);
    expect(
      yield* sql`SELECT id, active, revision, imported_at, unreadable FROM linked_agent_store`,
    ).toEqual([{ id: 1, active: 0, revision: 0, imported_at: null, unreadable: "[]" }]);

    // A release that stops at 86 opens the same database.
    expect(yield* runMigrations({ toMigrationInclusive: 86 })).toEqual([]);
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);
