import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@cp/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { runMigrations } from "../Migrations.ts";

it.effect("adds an empty record and leaves the database usable for an older release", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const schema = sql`SELECT name, sql FROM sqlite_master
      WHERE tbl_name <> 'open_sends' ORDER BY name`;
    yield* runMigrations({ toMigrationInclusive: 85 });
    const before = yield* schema;
    expect(yield* runMigrations({ toMigrationInclusive: 86 })).toEqual([[86, "OpenSends"]]);
    expect(yield* schema).toEqual(before);
    expect(yield* sql`SELECT * FROM open_sends`).toEqual([]);

    // A release that stops at 85 opens the same database.
    expect(yield* runMigrations({ toMigrationInclusive: 85 })).toEqual([]);
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);
