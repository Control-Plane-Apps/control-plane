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
    expect(yield* runMigrations({ toMigrationInclusive: 86 })).toEqual([[86, "WaitingTurnStarts"]]);
    expect(yield* schema).toEqual(before);
    expect(yield* sql`SELECT * FROM waiting_turn_starts`).toEqual([]);

    // A release that stops at 84 opens the same database.
    expect(yield* runMigrations({ toMigrationInclusive: 84 })).toEqual([]);
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("replaces the table of an unreleased build", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 84 });
    yield* sql`CREATE TABLE waiting_turn_starts (
      thread_id TEXT NOT NULL, message_id TEXT NOT NULL, sequence INTEGER NOT NULL,
      position INTEGER NOT NULL, handed_over_at TEXT, attempts INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (thread_id, message_id)) STRICT, WITHOUT ROWID`;
    yield* sql`INSERT INTO effect_sql_migrations (migration_id, name)
      VALUES (85, 'WaitingTurnStarts')`;
    expect(yield* runMigrations({ toMigrationInclusive: 86 })).toEqual([[86, "WaitingTurnStarts"]]);
    expect(
      yield* sql`SELECT last_sequence, accepted_at, accepted_turn FROM waiting_turn_starts`,
    ).toEqual([]);
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);
