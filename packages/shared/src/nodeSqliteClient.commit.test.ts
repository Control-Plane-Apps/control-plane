// @effect-diagnostics nodeBuiltinImport:off - real database files, read back through a second connection.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Scheduler from "effect/Scheduler";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { isSqlError } from "effect/unstable/sql/SqlError";
import { vi } from "vite-plus/test";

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

/** Every ROLLBACK that reaches SQLite, whether run directly or through a prepared statement. */
const recordRollbacks = Effect.acquireRelease(
  Effect.sync(() => ({
    exec: vi.spyOn(NodeSqlite.DatabaseSync.prototype, "exec"),
    prepare: vi.spyOn(NodeSqlite.DatabaseSync.prototype, "prepare"),
  })),
  ({ exec, prepare }) =>
    Effect.sync(() => {
      exec.mockRestore();
      prepare.mockRestore();
    }),
).pipe(
  Effect.map(
    ({ exec, prepare }) =>
      () =>
        [...exec.mock.calls, ...prepare.mock.calls].filter(([sql]) => /^\s*ROLLBACK/i.test(sql))
          .length,
  ),
);

const createDeferredForeignKey = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`PRAGMA foreign_keys = ON`;
  yield* sql`CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT NOT NULL)`;
  yield* sql`CREATE TABLE parents(id INTEGER PRIMARY KEY)`;
  yield* sql`CREATE TABLE children(
    parent_id INTEGER NOT NULL REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED
  )`;
});

it.effect("runs no rollback and logs no warning after a good commit", () => {
  const warnings: Array<unknown> = [];
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Warn") warnings.push(message);
  });

  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* createDeferredForeignKey;
    const rollbacks = yield* recordRollbacks;

    yield* sql.withTransaction(sql`INSERT INTO notes(body) VALUES ('good')`);
    assert.deepEqual({ rollbacks: rollbacks(), warnings }, { rollbacks: 0, warnings: [] });

    // The same counter sees the one rollback that a refused COMMIT needs.
    const refused = yield* Effect.exit(
      sql.withTransaction(sql`INSERT INTO children(parent_id) VALUES (404)`),
    );
    assert.equal(outcome(refused), "FOREIGN KEY constraint failed");
    assert.deepEqual({ rollbacks: rollbacks(), warnings }, { rollbacks: 1, warnings: [] });
  }).pipe(
    Effect.scoped,
    Effect.provide(
      SqliteClient.layerMemory().pipe(
        Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false })),
      ),
    ),
  );
});

it.effect("rolls back before a waiting transaction gets the lock", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* createDeferredForeignKey;
    const holdsLock = yield* Deferred.make<void>();
    const mayCommit = yield* Deferred.make<void>();

    // Pauses after every step, so a waiting fiber runs as soon as the lock is free. Three is
    // the smallest budget that works: resuming uses two, and a fiber with less never moves on.
    const refused = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT INTO children(parent_id) VALUES (404)`;
          yield* Deferred.succeed(holdsLock, undefined);
          yield* Deferred.await(mayCommit);
        }),
      )
      .pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 3), Effect.forkScoped);
    yield* Deferred.await(holdsLock);

    // Starts at once and runs until it has to wait for the lock.
    const waiting = yield* sql
      .withTransaction(sql`INSERT INTO notes(body) VALUES ('waited')`)
      .pipe(Effect.forkScoped({ startImmediately: true }));
    assert.isUndefined(waiting.pollUnsafe());

    yield* Deferred.succeed(mayCommit, undefined);
    const outcomes = {
      refused: outcome(yield* Fiber.await(refused)),
      waiting: outcome(yield* Fiber.await(waiting)),
    };
    assert.deepEqual(outcomes, { refused: "FOREIGN KEY constraint failed", waiting: "ok" });

    const rows = yield* sql<{ readonly body: string }>`SELECT body FROM notes`;
    assert.deepEqual(
      rows.map((row) => row.body),
      ["waited"],
    );
  }).pipe(Effect.scoped, Effect.provide(SqliteClient.layerMemory())),
);
