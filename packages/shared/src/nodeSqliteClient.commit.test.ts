// @effect-diagnostics nodeBuiltinImport:off - real database files, read back through a second connection.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { isSqlError } from "effect/unstable/sql/SqlError";

import * as SqliteClient from "./nodeSqliteClient.ts";

const databaseFile = Effect.acquireRelease(
  Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-failed-commit-"))),
  (directory) => Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
).pipe(Effect.map((directory) => NodePath.join(directory, "test.sqlite")));

const openSecondConnection = (filename: string) =>
  Effect.acquireRelease(
    Effect.sync(() => new NodeSqlite.DatabaseSync(filename)),
    (database) => Effect.sync(() => database.close()),
  );

/** "ok", or SQLite's own words for why it refused. */
const outcome = <A, E>(exit: Exit.Exit<A, E>): string => {
  if (Exit.isSuccess(exit)) return "ok";
  const error = Cause.squash(exit.cause);
  const cause = isSqlError(error) ? error.reason.cause : error;
  return cause instanceof Error ? cause.message : String(cause);
};

/** The committed notes, or why this connection cannot read them. */
const committedNotes = (database: NodeSqlite.DatabaseSync): ReadonlyArray<string> | string => {
  try {
    return database
      .prepare("SELECT body FROM notes ORDER BY id")
      .all()
      .map((row) => String(row.body));
  } catch (cause) {
    return cause instanceof Error ? cause.message : String(cause);
  }
};

/**
 * Commits one transaction in a situation SQLite may refuse, then saves twice more on the
 * same client: once in a transaction, once as a plain write. Everything is collected before
 * anything is asserted, so a failing run shows the whole picture.
 */
const saveAroundCommit = (options: {
  readonly journalMode: "WAL" | "DELETE";
  readonly breakForeignKey: boolean;
  readonly readerHoldsDatabase: boolean;
}) =>
  Effect.gen(function* () {
    const filename = yield* databaseFile;

    const live = yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql.unsafe(`PRAGMA journal_mode = ${options.journalMode}`);
      yield* sql`PRAGMA foreign_keys = ON`;
      yield* sql`CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT NOT NULL)`;
      yield* sql`CREATE TABLE parents(id INTEGER PRIMARY KEY)`;
      yield* sql`CREATE TABLE children(
        parent_id INTEGER NOT NULL REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED
      )`;
      yield* sql`INSERT INTO notes(body) VALUES ('before')`;

      const other = yield* openSecondConnection(filename);
      if (options.readerHoldsDatabase) {
        other.exec("BEGIN");
        other.prepare("SELECT body FROM notes").all();
      }

      const commit = yield* Effect.exit(
        sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO notes(body) VALUES ('first')`;
            if (options.breakForeignKey) yield* sql`INSERT INTO children(parent_id) VALUES (404)`;
          }),
        ),
      );
      // The reader leaves, so nothing outside this client can explain what happens next.
      if (options.readerHoldsDatabase) other.exec("COMMIT");

      const nextTransaction = yield* Effect.exit(
        sql.withTransaction(sql`INSERT INTO notes(body) VALUES ('in a transaction')`),
      );
      const plainWrite = yield* Effect.exit(sql`INSERT INTO notes(body) VALUES ('plain')`);

      return {
        commit: outcome(commit),
        commitIsDefect: Exit.isFailure(commit) && Cause.hasDies(commit.cause),
        nextTransaction: outcome(nextTransaction),
        plainWrite: outcome(plainWrite),
        seenBySecondConnection: committedNotes(other),
      };
    }).pipe(Effect.provide(SqliteClient.layer({ filename })));

    // The client is closed by now, as after a server restart.
    const reopened = yield* openSecondConnection(filename);
    return { ...live, afterReopening: committedNotes(reopened) };
  }).pipe(Effect.scoped);

it.effect("keeps saving after a COMMIT refused for a deferred foreign key", () =>
  Effect.gen(function* () {
    const result = yield* saveAroundCommit({
      journalMode: "WAL",
      breakForeignKey: true,
      readerHoldsDatabase: false,
    });
    assert.deepEqual(result, {
      commit: "FOREIGN KEY constraint failed",
      commitIsDefect: true,
      nextTransaction: "ok",
      plainWrite: "ok",
      seenBySecondConnection: ["before", "in a transaction", "plain"],
      afterReopening: ["before", "in a transaction", "plain"],
    });
  }),
);

it.effect("keeps saving after a COMMIT refused because another connection is reading", () =>
  Effect.gen(function* () {
    const result = yield* saveAroundCommit({
      journalMode: "DELETE",
      breakForeignKey: false,
      readerHoldsDatabase: true,
    });
    assert.deepEqual(result, {
      commit: "database is locked",
      commitIsDefect: true,
      nextTransaction: "ok",
      plainWrite: "ok",
      seenBySecondConnection: ["before", "in a transaction", "plain"],
      afterReopening: ["before", "in a transaction", "plain"],
    });
  }),
);

it.effect("commits past a reader in WAL mode, which is what the server uses", () =>
  Effect.gen(function* () {
    const result = yield* saveAroundCommit({
      journalMode: "WAL",
      breakForeignKey: false,
      readerHoldsDatabase: true,
    });
    assert.deepEqual(result, {
      commit: "ok",
      commitIsDefect: false,
      nextTransaction: "ok",
      plainWrite: "ok",
      seenBySecondConnection: ["before", "first", "in a transaction", "plain"],
      afterReopening: ["before", "first", "in a transaction", "plain"],
    });
  }),
);

it.effect("undoes only the failed savepoint, and all of an interrupted transaction", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT NOT NULL)`;

    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`INSERT INTO notes(body) VALUES ('outer')`;
        const inner = yield* Effect.exit(
          sql.withTransaction(
            sql`INSERT INTO notes(body) VALUES ('inner')`.pipe(Effect.andThen(Effect.fail("no"))),
          ),
        );
        assert.equal(outcome(inner), "no");
        yield* sql`INSERT INTO notes(body) VALUES ('outer again')`;
      }),
    );

    const interrupted = yield* Effect.exit(
      sql.withTransaction(
        sql`INSERT INTO notes(body) VALUES ('interrupted')`.pipe(Effect.andThen(Effect.interrupt)),
      ),
    );
    assert.isTrue(Exit.isFailure(interrupted) && Cause.hasInterrupts(interrupted.cause));

    yield* sql.withTransaction(sql`INSERT INTO notes(body) VALUES ('after')`);
    const rows = yield* sql<{ readonly body: string }>`SELECT body FROM notes ORDER BY id`;
    assert.deepEqual(
      rows.map((row) => row.body),
      ["outer", "outer again", "after"],
    );
  }).pipe(Effect.provide(SqliteClient.layerMemory())),
);
