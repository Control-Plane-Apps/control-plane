import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@cp/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { runMigrations } from "../Migrations.ts";

it.effect("adds an empty record and leaves the database usable for an older release", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const schema = sql`SELECT name, sql FROM sqlite_master
      WHERE name <> 'waiting_turn_starts' ORDER BY name`;
    yield* runMigrations({ toMigrationInclusive: 84 });
    const before = yield* schema;
    expect(yield* runMigrations({ toMigrationInclusive: 85 })).toEqual([[85, "WaitingTurnStarts"]]);
    expect(yield* schema).toEqual(before);
    expect(yield* sql`SELECT * FROM waiting_turn_starts`).toEqual([]);

    // A release that stops at 84 opens the same database.
    expect(yield* runMigrations({ toMigrationInclusive: 84 })).toEqual([]);
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);
