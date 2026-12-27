import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as SqliteClient from "./nodeSqliteClient.ts";

const layer = it.layer(SqliteClient.layerMemory());

layer("NodeSqliteClient", (it) => {
  it.effect("runs prepared queries and returns positional values", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* sql`CREATE TABLE entries(id INTEGER PRIMARY KEY, name TEXT NOT NULL)`;
      yield* sql`INSERT INTO entries(name) VALUES (${"alpha"}), (${"beta"})`;

      const rows = yield* sql<{ readonly id: number; readonly name: string }>`
      SELECT id, name FROM entries ORDER BY id
    `;
      assert.equal(rows.length, 2);
      assert.equal(rows[0]?.name, "alpha");
      assert.equal(rows[1]?.name, "beta");

      const values = yield* sql`SELECT id, name FROM entries ORDER BY id`.values;
      assert.equal(values.length, 2);
      assert.equal(values[0]?.[1], "alpha");
      assert.equal(values[1]?.[1], "beta");

      const unpreparedValues = yield* sql`SELECT id, name FROM entries ORDER BY id`
        .valuesUnprepared;
      assert.deepEqual(unpreparedValues, values);
    }),
  );

  it.effect("returns a typed failure when an unprepared statement cannot be prepared", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const error = yield* Effect.flip(sql.unsafe("SELECT FROM").unprepared);

      assert.equal(error._tag, "SqlError");
      assert.equal(error.reason.operation, "prepare");
    }),
  );
});

it.layer(SqliteClient.layerMemory())("NodeSqliteClient incremental vacuum", (it) => {
  it.effect("PRAGMA incremental_vacuum frees every free page, not just one", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const pragma = (name: string) =>
        sql
          .unsafe<Record<string, number>>(`PRAGMA ${name}`)
          .pipe(Effect.map((rows) => Number(Object.values(rows[0] ?? {})[0] ?? 0)));

      yield* sql.unsafe("PRAGMA auto_vacuum = INCREMENTAL");
      yield* sql`CREATE TABLE blobs(id INTEGER PRIMARY KEY, body TEXT NOT NULL)`;
      for (let i = 0; i < 200; i += 1) {
        yield* sql`INSERT INTO blobs(body) VALUES (${"x".repeat(8_000)})`;
      }
      yield* sql`DELETE FROM blobs`;
      assert.isAbove(yield* pragma("freelist_count"), 100);

      yield* sql.unsafe("PRAGMA incremental_vacuum");
      assert.equal(yield* pragma("freelist_count"), 0);
    }),
  );
});

it.effect("returns a typed failure when the database cannot be opened", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      Layer.build(SqliteClient.layer({ filename: "\0" })).pipe(Effect.scoped),
    );

    assert.equal(error._tag, "SqlError");
    assert.equal(error.reason.operation, "open");
  }),
);

it.effect("hands a reserved connection back without failing after the database has closed", () =>
  Effect.gen(function* () {
    const reservation = yield* Scope.make();
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql.reserve.pipe(Scope.provide(reservation));
    }).pipe(Effect.provide(SqliteClient.layerMemory()));

    const closed = yield* Effect.exit(Scope.close(reservation, Exit.void));
    assert.isTrue(Exit.isSuccess(closed));
  }),
);
