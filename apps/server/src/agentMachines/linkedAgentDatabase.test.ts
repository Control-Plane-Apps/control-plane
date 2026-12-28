// @effect-diagnostics nodeBuiltinImport:off - checks the real files, and kills real processes.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { layerConfig } from "../persistence/Layers/Sqlite.ts";
import { RemoteAgentRecord, RemoteAgentStore, remoteAgentStoreLayer } from "./RemoteAgentStore.ts";
import { makeRecord } from "./testFixtures.ts";

const NOW = Date.parse("2026-12-27T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const encodeWhole = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({ version: Schema.Literal(1), agents: Schema.Array(RemoteAgentRecord) }),
  ),
);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const record = (threadId: string, overrides: Partial<RemoteAgentRecord> = {}) =>
  makeRecord({ threadId, createdAt: iso(NOW), ...overrides });
const placement = {
  threadId: "child",
  machineId: "mini",
  peerProjectId: "peer",
  createdAt: iso(NOW),
  peerCreatedAt: iso(NOW),
};
const withResults = (ids: readonly string[]): Partial<RemoteAgentRecord> => ({
  manager: true,
  resultReceipts: ids,
  resultAssignments: Object.fromEntries(
    ids.map((id) => [id, { assignment: "root", child: "c" as never }]),
  ),
  resultPlacements: Object.fromEntries(ids.map((id) => [id, placement])),
});

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "cp-linked-agent-database-" });
  const config = ServerConfig.layerTest(process.cwd(), baseDir);
  const { stateDir } = yield* ServerConfig.ServerConfig.pipe(Effect.provide(config));
  yield* TestClock.setTime(NOW);
  const file = `${stateDir}/remote-agents.json`;
  /** Runs `body` on a server that starts here and stops at the end. */
  const server = <A, E, R>(
    switchOn: boolean,
    body: (server: {
      readonly store: RemoteAgentStore["Service"];
      readonly sql: SqlClient.SqlClient;
    }) => Effect.Effect<A, E, R>,
  ) =>
    Layer.build(
      remoteAgentStoreLayer({ switchOn }).pipe(
        Layer.provideMerge(layerConfig),
        Layer.provide(config),
      ),
    ).pipe(
      Effect.flatMap((context) =>
        body({
          store: Context.get(context, RemoteAgentStore),
          sql: Context.get(context, SqlClient.SqlClient),
        }),
      ),
      Effect.scoped,
    );
  return {
    baseDir,
    stateDir,
    file,
    server,
    untouched: `${stateDir}/remote-agents.before-database.json`,
    files: () => NodeFS.readdirSync(stateDir).filter((name) => name.startsWith("remote-agents")),
    read: (path: string) => NodeFS.readFileSync(path, "utf8"),
    write: (text: string) => NodeFS.writeFileSync(file, text),
  };
});

const storeRow = (sql: SqlClient.SqlClient) =>
  sql<{
    active: number;
    revision: number;
    imported_at: string | null;
    import_error: string | null;
    unreadable: string;
    reports: string;
  }>`SELECT active, revision, imported_at, import_error, unreadable, reports
    FROM linked_agent_store`.pipe(Effect.map((rows) => rows[0]!));
/** The check that runs once a minute works beside the test. Ends when the list has what it took in. */
const listOnce = (
  store: RemoteAgentStore["Service"],
  done: (agents: readonly RemoteAgentRecord[]) => boolean,
) => Effect.yieldNow.pipe(Effect.andThen(store.list), Effect.repeat({ until: done }));
const ids = (records: readonly RemoteAgentRecord[]) => records.map((agent) => agent.threadId);

it.layer(NodeServices.layer)("linked agents in the database", (it) => {
  it.effect("switched off, saves exactly as before and never touches the new tables", () =>
    Effect.gen(function* () {
      const { file, files, read, server, write } = yield* setup;
      const agents = [record("a"), record("m", withResults(["r1"]))];
      const before = encodeWhole({ version: 1, agents });
      write(before);
      yield* server(false, ({ store, sql }) =>
        Effect.gen(function* () {
          assert.deepEqual(yield* sql`SELECT * FROM linked_agents`, []);
          assert.deepEqual(yield* storeRow(sql), {
            active: 0,
            revision: 0,
            imported_at: null,
            import_error: null,
            unreadable: "[]",
            reports: "[]",
          });
          assert.strictEqual(read(file), before);
          // Without the tables, any use of them would fail.
          for (const table of ["linked_agents", "linked_agent_results", "linked_agent_store"])
            yield* sql.unsafe(`DROP TABLE ${table}`);
          assert.deepEqual(yield* store.list, agents);
          assert.deepEqual(yield* store.listForStatus, agents);
          assert.deepEqual(yield* store.listForMove, agents);
          yield* store.put(record("b"));
          yield* store.update("a", (agent) => ({ ...agent, title: "New" }));
          yield* store.remove("b");
          yield* sql`INSERT INTO project_move_fences (project_id, move_id) VALUES ('moving', 'x')`;
          const moved = record("moved", { homeProjectId: "moving" });
          yield* store.replaceForMove("moving", "x", [moved], false);
          assert.strictEqual(
            read(file),
            encodeWhole({
              version: 1,
              agents: [{ ...agents[0]!, title: "New" }, agents[1]!, moved],
            }),
          );
        }),
      );
      assert.deepEqual(files(), ["remote-agents.json"]);
    }),
  );

  it.effect("imports the file once, keeps an untouched copy and stays switched on", () =>
    Effect.gen(function* () {
      const { file, files, read, server, untouched, write } = yield* setup;
      const agents = [
        record("b", { queuedSends: [], waitId: "wait" }),
        record("m", withResults(["r2", "r1", "r3"])),
        record("a", { state: "settled", endedAt: iso(NOW - 30 * DAY_MS), title: "\ud800 \u2028" }),
      ];
      // An older version may write fields in another order and with a line break at the end.
      const text = `${encodeJson({ version: 1, agents: agents.map((agent) => Object.fromEntries(Object.entries(agent).toReversed())) })}\n`;
      write(text);
      yield* server(true, ({ store, sql }) =>
        Effect.gen(function* () {
          assert.deepEqual(yield* store.listForMove, agents);
          assert.strictEqual((yield* storeRow(sql)).active, 1);
          assert.deepEqual(
            yield* sql`SELECT thread_id, manager, held, state FROM linked_agents ORDER BY position`,
            [
              { thread_id: "b", manager: 0, held: 1, state: "open" },
              { thread_id: "m", manager: 1, held: 0, state: "open" },
              { thread_id: "a", manager: 0, held: 0, state: "settled" },
            ],
          );
          yield* store.put(record("new"));
        }),
      );
      assert.strictEqual(read(untouched), text);
      assert.notStrictEqual(NodeFS.statSync(untouched).ino, NodeFS.statSync(file).ino);
      assert.deepEqual(files().toSorted(), [
        "remote-agents.before-database.json",
        "remote-agents.json",
      ]);

      // The release before the switch, and any later start, use the database they find.
      for (const switchOn of [false, true])
        yield* server(switchOn, ({ store }) =>
          Effect.gen(function* () {
            // The first save removed the agent that ended a month ago.
            assert.deepEqual(ids(yield* store.list), ["b", "m", "new"]);
            assert.deepEqual(Option.getOrThrow(yield* store.get("m")), agents[1]);
          }),
        );
      assert.strictEqual(read(untouched), text);
    }),
  );

  it.effect("starts empty without a file", () =>
    Effect.gen(function* () {
      const { files, server } = yield* setup;
      yield* server(true, ({ store }) =>
        Effect.gen(function* () {
          assert.deepEqual(yield* store.listForMove, []);
          yield* store.put(record("a"));
          assert.deepEqual(ids(yield* store.list), ["a"]);
        }),
      );
      assert.deepEqual(files(), ["remote-agents.json"]);
    }),
  );

  it.effect("stays on the file when an id is listed twice, and imports once that is repaired", () =>
    Effect.gen(function* () {
      const { file, read, server, write } = yield* setup;
      const text = encodeWhole({ version: 1, agents: [record("a"), record("a")] });
      write(text);
      yield* server(true, ({ store, sql }) =>
        Effect.gen(function* () {
          const row = yield* storeRow(sql);
          assert.strictEqual(row.active, 0);
          assert.match(row.import_error!, /lists a twice/);
          assert.deepEqual(yield* sql`SELECT * FROM linked_agents`, []);
          assert.strictEqual(read(file), text);
          yield* store.put(record("b"));
          assert.include(read(file), '"threadId":"b"');
        }),
      );
      write(encodeWhole({ version: 1, agents: [record("a")] }));
      yield* server(true, ({ store, sql }) =>
        Effect.gen(function* () {
          const { active, import_error } = yield* storeRow(sql);
          assert.deepEqual({ active, import_error }, { active: 1, import_error: null });
          assert.deepEqual(ids(yield* store.list), ["a"]);
        }),
      );
    }),
  );

  it.effect("stays on the file when the untouched copy cannot be made", () =>
    Effect.gen(function* () {
      const { file, read, server, untouched, write } = yield* setup;
      const text = encodeWhole({ version: 1, agents: [record("a")] });
      write(text);
      NodeFS.mkdirSync(untouched);
      yield* server(true, ({ store, sql }) =>
        Effect.gen(function* () {
          assert.match((yield* storeRow(sql)).import_error!, /untouched copy/);
          assert.deepEqual(ids(yield* store.list), ["a"]);
        }),
      );
      assert.strictEqual(read(file), text);
      NodeFS.rmdirSync(untouched);
      yield* server(true, ({ sql }) =>
        Effect.map(storeRow(sql), (row) => assert.strictEqual(row.active, 1)),
      );
      assert.strictEqual(read(untouched), text);
    }),
  );

  it.effect("sets an unreadable file aside, starts empty and blocks moves", () =>
    Effect.gen(function* () {
      const { file, read, server, untouched, write } = yield* setup;
      write("{ not json");
      yield* server(true, ({ store, sql }) =>
        Effect.gen(function* () {
          assert.deepEqual(yield* store.list, []);
          assert.match((yield* Effect.flip(store.listForMove)).detail, /unreadable/);
          assert.include((yield* storeRow(sql)).reports, "list:unreadable:");
        }),
      );
      assert.strictEqual(read(file), "{ not json");
      assert.strictEqual(read(`${file}.unreadable`), "{ not json");
      assert.strictEqual(read(untouched), "{ not json");
    }),
  );

  it.effect("imports the good agents, keeps the text of a bad one and never replaces it", () =>
    Effect.gen(function* () {
      const { server, write } = yield* setup;
      const bad = { ...record("bad"), state: "sleeping" };
      write(encodeJson({ version: 1, agents: [record("a"), bad, record("b")] }));
      yield* server(true, ({ store, sql }) =>
        Effect.gen(function* () {
          assert.deepEqual(ids(yield* store.list), ["a", "b"]);
          assert.deepEqual(ids(yield* store.listForStatus), ["a", "b"]);
          assert.strictEqual((yield* storeRow(sql)).unreadable, encodeJson([encodeJson(bad)]));
          assert.match((yield* Effect.flip(store.listForMove)).detail, /unreadable/);
          yield* Effect.flip(store.put(record("bad")));
          yield* store.put(record("c"));
          assert.deepEqual(ids(yield* store.list), ["a", "b", "c"]);
        }),
      );
    }),
  );

  it.effect("keeps a row that only a newer version can read", () =>
    Effect.gen(function* () {
      const { server } = yield* setup;
      yield* server(true, ({ store, sql }) =>
        Effect.gen(function* () {
          yield* store.put(record("a"));
          yield* store.put(record("b"));
          yield* sql`UPDATE linked_agents SET revision = 100,
            record = json_set(record, '$.state', 'sleeping') WHERE thread_id = 'a'`;
          yield* sql`UPDATE linked_agent_store SET revision = 100`;
          assert.deepEqual(ids(yield* store.list), ["b"]);
          assert.match((yield* Effect.flip(store.listForMove)).detail, /unreadable/);
          yield* Effect.flip(store.put(record("a")));
          assert.isTrue(Option.isNone(yield* store.update("a", (agent) => agent)));
          yield* store.update("b", (agent) => ({ ...agent, title: "New" }));
          const rows = yield* sql<{ record: string; removed_at: string | null }>`
            SELECT record, removed_at FROM linked_agents WHERE thread_id = 'a'`;
          assert.include(rows[0]!.record, "sleeping");
          assert.isNull(rows[0]!.removed_at);
        }),
      );
    }),
  );

  it.effect("forgets a save when the transaction around it is undone", () =>
    Effect.gen(function* () {
      const { server } = yield* setup;
      yield* server(true, (first) =>
        server(true, (second) =>
          Effect.gen(function* () {
            const { store, sql } = first;
            yield* store.put(record("a", { title: "Before" }));
            yield* store.list;
            const undone = sql.withTransaction(
              Effect.gen(function* () {
                yield* store.update("a", (agent) => ({ ...agent, title: "Undone" }));
                yield* store.put(record("b"));
                assert.strictEqual(Option.getOrThrow(yield* store.get("a")).title, "Undone");
                assert.deepEqual(ids(yield* store.listForStatus), ["a", "b"]);
                return yield* Effect.fail("undo");
              }),
            );
            assert.strictEqual(yield* Effect.flip(undone), "undo");
            assert.deepEqual(yield* store.list, [record("a", { title: "Before" })]);
            // The undone revision number is used again, by another server.
            yield* second.store.update("a", (agent) => ({ ...agent, title: "After" }));
            assert.deepEqual(yield* store.list, [record("a", { title: "After" })]);
          }),
        ),
      );
    }),
  );

  // A read that pauses between getting the connection and running leaves room for another caller
  // to open a transaction. The tests below try a range of pauses, because a small code change
  // moves that point by a few steps. A plain statement shows that the range still reaches it.
  const readBeside = <B, E2, A, E, R>(
    read: Effect.Effect<B, E2>,
    readerPause: number,
    writerPause: number,
    work: Effect.Effect<A, E, R>,
  ) =>
    Effect.gen(function* () {
      const reader = yield* read.pipe(
        Effect.provideService(References.MaxOpsBeforeYield, readerPause),
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      yield* work.pipe(Effect.provideService(References.MaxOpsBeforeYield, writerPause));
      return yield* Fiber.join(reader);
    });

  it.effect("a read beside a save that is undone never keeps it", () =>
    Effect.gen(function* () {
      const { server } = yield* setup;
      yield* server(true, ({ store, sql }) =>
        Effect.gen(function* () {
          const before = [record("a", { title: "Before" })];
          yield* store.put(before[0]!);
          const plain = sql<{ title: string }>`SELECT json_extract(record, '$.title') AS title
            FROM linked_agents`;
          let reached = 0;
          for (let pause = 10; pause < 130; pause++) {
            const undone = sql.withTransaction(
              store
                .update("a", (agent) => ({ ...agent, title: "Undone" }))
                .pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.fail("undo"))),
            );
            const listed = yield* readBeside(store.list, pause, 2048, Effect.flip(undone));
            assert.deepEqual(listed, before);
            assert.deepEqual(yield* store.list, before);
            const [row] = yield* readBeside(plain, pause, 2048, Effect.flip(undone));
            if (row!.title === "Undone") reached++;
          }
          assert.isAbove(reached, 0);
        }),
      );
    }),
  );

  it.effect("a read beside a save of several agents sees all of it or none", () =>
    Effect.gen(function* () {
      const { server } = yield* setup;
      yield* server(true, ({ store, sql }) =>
        Effect.gen(function* () {
          yield* sql`INSERT INTO project_move_fences (project_id, move_id) VALUES ('moving', 'x')`;
          const titles = (agents: readonly RemoteAgentRecord[]) =>
            agents.map((agent) => agent.title);
          const save = (title: string) =>
            store.replaceForMove(
              "moving",
              "x",
              ["a", "b", "c", "d"].map((id) => record(id, { homeProjectId: "moving", title })),
              false,
            );
          const plain = sql<{ title: string }>`SELECT json_extract(record, '$.title') AS title
            FROM linked_agents`;
          yield* save("0");
          let reached = 0;
          for (let readerPause = 10; readerPause < 70; readerPause += 3)
            for (let writerPause = 100; writerPause < 900; writerPause += 20) {
              const title = `${readerPause} ${writerPause}`;
              const seen = yield* readBeside(store.list, readerPause, writerPause, save(title));
              assert.strictEqual(new Set(titles(seen)).size, 1);
              assert.deepEqual(titles(yield* store.list), [title, title, title, title]);
              // The same pauses do let a statement of its own see half a save.
              const rows = yield* readBeside(
                plain,
                readerPause,
                writerPause,
                save(`${title} plain`),
              );
              if (new Set(rows.map((row) => row.title)).size > 1) reached++;
            }
          assert.isAbove(reached, 0);
        }),
      );
    }),
  );

  it.effect.each([true, false])(
    "keeps empty and missing result assignments apart (empty: %s)",
    (empty) =>
      Effect.gen(function* () {
        const { server } = yield* setup;
        const manager = record("m", {
          manager: true,
          resultReceipts: ["r1"],
          ...(empty ? { resultAssignments: {}, resultPlacements: {} } : {}),
        });
        yield* server(true, ({ store }) => store.put(manager));
        yield* server(true, ({ store }) =>
          Effect.map(store.list, (agents) => assert.deepEqual(agents, [manager])),
        );
      }),
  );

  it.effect("puts a new agent after one that only a newer version can read", () =>
    Effect.gen(function* () {
      const { server } = yield* setup;
      yield* server(true, ({ store, sql }) =>
        Effect.gen(function* () {
          yield* store.put(record("a"));
          yield* store.put(record("b"));
          yield* sql`UPDATE linked_agents SET revision = 100,
            record = json_set(record, '$.state', 'sleeping') WHERE thread_id = 'b'`;
          yield* sql`UPDATE linked_agent_store SET revision = 100`;
          yield* store.put(record("c"));
          assert.deepEqual(yield* sql`SELECT thread_id, position FROM linked_agents ORDER BY 2`, [
            { thread_id: "a", position: 0 },
            { thread_id: "b", position: 1 },
            { thread_id: "c", position: 2 },
          ]);
        }),
      );
    }),
  );

  it.effect("sets aside an agent whose id the database cannot hold, and saves the others", () =>
    Effect.gen(function* () {
      const { server, write } = yield* setup;
      write(encodeWhole({ version: 1, agents: [record("a"), record("t\ud800x")] }));
      yield* server(true, ({ store, sql }) =>
        Effect.gen(function* () {
          yield* store.update("a", (agent) => ({ ...agent, title: "New" }));
          assert.deepEqual(yield* store.list, [record("a", { title: "New" })]);
          assert.include((yield* storeRow(sql)).unreadable, "ud800x");
        }),
      );
    }),
  );

  it.effect("does not import over what another server imported and saved meanwhile", () =>
    Effect.gen(function* () {
      const { file, read, server, stateDir, write } = yield* setup;
      write(encodeWhole({ version: 1, agents: [record("a")] }));
      const running = yield* server(true, ({ store }) =>
        Effect.map(store.put(record("saved-later")), () => read(file)),
      );
      assert.notInclude(running, "saved-later");
      write(running);
      // As this server finds it: not active yet, then switched on while it waits for the lock.
      const other = new NodeSqlite.DatabaseSync(`${stateDir}/state.sqlite`);
      other.exec("UPDATE linked_agent_store SET active = 0");
      const all = NodeSqlite.StatementSync.prototype.all;
      let asked = 0;
      NodeSqlite.StatementSync.prototype.all = function (
        this: NodeSqlite.StatementSync,
        ...params
      ) {
        const rows = Reflect.apply(all, this, params) as ReturnType<typeof all>;
        if (this.sourceSQL.startsWith("SELECT active FROM") && asked++ === 0)
          other.exec("UPDATE linked_agent_store SET active = 1");
        return rows;
      } as typeof all;
      yield* server(true, ({ store }) =>
        Effect.map(store.list, (agents) => assert.deepEqual(ids(agents), ["a", "saved-later"])),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            NodeSqlite.StatementSync.prototype.all = all;
            other.close();
          }),
        ),
      );
      assert.isAbove(asked, 1);
    }),
  );

  /** The import's COMMIT fails as on a full disk, and SQLite undoes the transaction. */
  const failImportCommit = Effect.acquireRelease(
    Effect.sync(() => {
      const { run } = NodeSqlite.StatementSync.prototype;
      const { prepare } = NodeSqlite.DatabaseSync.prototype;
      let database: NodeSqlite.DatabaseSync;
      let imported = false;
      NodeSqlite.DatabaseSync.prototype.prepare = function (this: NodeSqlite.DatabaseSync, text) {
        database = this;
        return Reflect.apply(prepare, this, [text]);
      };
      NodeSqlite.StatementSync.prototype.run = function (
        this: NodeSqlite.StatementSync,
        ...params
      ) {
        if (imported && this.sourceSQL === "COMMIT") {
          imported = false;
          database.exec("ROLLBACK");
          throw new Error("disk I/O error (planted)");
        }
        if (this.sourceSQL.includes("SET active = 1")) imported = true;
        return Reflect.apply(run, this, params) as ReturnType<typeof run>;
      } as typeof run;
      return { run, prepare };
    }),
    ({ run, prepare }) =>
      Effect.sync(() => {
        NodeSqlite.StatementSync.prototype.run = run;
        NodeSqlite.DatabaseSync.prototype.prepare = prepare;
      }),
  );

  it.effect("tells about an unreadable file even when the import that found it was not saved", () =>
    Effect.gen(function* () {
      const { file, read, server, untouched, write } = yield* setup;
      write("{ not json");
      yield* failImportCommit.pipe(
        Effect.andThen(
          server(true, ({ store, sql }) =>
            Effect.gen(function* () {
              const row = yield* storeRow(sql);
              assert.strictEqual(row.active, 0);
              assert.match(row.import_error!, /planted/);
              // The file is in charge for this run and sets its own bad list aside.
              yield* store.put(record("a"));
              assert.include(read(file), '"threadId":"a"');
            }),
          ),
        ),
        Effect.scoped,
      );
      for (let start = 0; start < 2; start++)
        yield* server(true, ({ store, sql }) =>
          Effect.gen(function* () {
            assert.deepEqual(ids(yield* store.list), ["a"]);
            assert.lengthOf((yield* storeRow(sql)).reports.match(/list:unreadable:/g)!, 1);
            assert.match((yield* Effect.flip(store.listForMove)).detail, /unreadable/);
          }),
        );
      assert.strictEqual(read(`${file}.unreadable`), "{ not json");
      assert.strictEqual(read(untouched).includes('"threadId":"a"'), true);
    }),
  );

  // Which store a server uses is decided when it starts. One that still uses the file saves there,
  // and the server on the database has to take that in.
  it.effect("takes in what a server that already ran on the file saves after the switch", () =>
    Effect.gen(function* () {
      const { server, write } = yield* setup;
      write(encodeWhole({ version: 1, agents: [record("a"), record("b")] }));
      yield* server(false, (old) =>
        server(true, (fresh) =>
          Effect.gen(function* () {
            yield* old.store.put(record("by-old"));
            yield* fresh.store.put(record("by-new"));
            yield* old.store.update("a", (agent) => ({ ...agent, title: "Old title" }));
            yield* TestClock.adjust("2 minutes");
            const agents = yield* listOnce(fresh.store, (found) =>
              found.some((agent) => agent.title === "Old title"),
            );
            assert.sameMembers(ids(agents), ["a", "b", "by-old", "by-new"]);
            // And the other way round. This save returns once the file has everything.
            yield* fresh.store.update("by-new", (agent) => ({ ...agent, createAttempted: true }));
            assert.sameMembers(ids(yield* old.store.list), ["a", "b", "by-old", "by-new"]);
            yield* old.store.put(record("by-old-later"));
          }),
        ),
      );
      yield* server(true, ({ store }) =>
        Effect.gen(function* () {
          assert.sameMembers(ids(yield* store.list), [
            "a",
            "b",
            "by-old",
            "by-new",
            "by-old-later",
          ]);
        }),
      );
    }),
  );

  it.effect(
    "takes in what a server saves that gave up waiting for the import",
    () =>
      Effect.gen(function* () {
        const { server, stateDir, write } = yield* setup;
        write(encodeWhole({ version: 1, agents: [record("a")] }));
        yield* server(false, () => Effect.void);
        const other = new NodeSqlite.DatabaseSync(`${stateDir}/state.sqlite`);
        other.exec("BEGIN IMMEDIATE");
        yield* server(true, (late) =>
          Effect.gen(function* () {
            other.exec("COMMIT");
            other.close();
            assert.strictEqual((yield* storeRow(late.sql)).active, 0);
            yield* server(true, ({ store }) =>
              Effect.gen(function* () {
                assert.deepEqual(ids(yield* store.list), ["a"]);
                yield* late.store.put(record("by-late"));
                yield* TestClock.adjust("2 minutes");
                const agents = yield* listOnce(store, (found) => found.length > 1);
                assert.deepEqual(ids(agents), ["a", "by-late"]);
              }),
            );
            yield* late.store.put(record("by-late-2"));
          }),
        );
        yield* server(true, ({ store }) =>
          Effect.gen(function* () {
            assert.deepEqual(ids(yield* store.list), ["a", "by-late", "by-late-2"]);
          }),
        );
      }),
    30_000,
  );

  it.effect("writes one row for one new result", () =>
    Effect.gen(function* () {
      const { server } = yield* setup;
      yield* server(true, ({ store, sql }) =>
        Effect.gen(function* () {
          const many = Array.from({ length: 200 }, (_, index) => `r${index}`);
          yield* store.put(record("m", withResults(many)));
          yield* store.put(record("other"));
          const changes = sql<{ total: number }>`SELECT total_changes() AS total`.pipe(
            Effect.map((rows) => rows[0]!.total),
          );
          const bare = yield* changes;
          yield* store.update("m", (agent) => agent);
          // What every save costs, whatever it changes.
          const overhead = (yield* changes) - bare;
          const before = yield* changes;
          yield* store.update("m", (agent) => ({ ...agent, ...withResults([...many, "new"]) }));
          // The result, the revision, and the agent with what the last copy had of it. Then the
          // copy: one note before the file is replaced, one after, and the agent is as it has it.
          assert.strictEqual((yield* changes) - before - overhead, 7);
          assert.deepEqual(
            Option.getOrThrow(yield* store.get("m")),
            record("m", withResults([...many, "new"])),
          );
          yield* store.remove("m");
          yield* store.put(record("m", withResults(["fresh"])));
          assert.deepEqual(Option.getOrThrow(yield* store.get("m")).resultReceipts, ["fresh"]);
        }),
      );
    }),
  );

  it.effect("drops the untouched copy and removed agents after 30 days", () =>
    Effect.gen(function* () {
      const { server, untouched, write } = yield* setup;
      write(encodeWhole({ version: 1, agents: [record("a"), record("m", withResults(["r"]))] }));
      const rows = (sql: SqlClient.SqlClient) =>
        sql`SELECT thread_id FROM linked_agents UNION ALL SELECT thread_id FROM linked_agent_results`;
      yield* server(true, ({ store, sql }) =>
        Effect.gen(function* () {
          yield* store.remove("m");
          yield* TestClock.setTime(NOW + 29 * DAY_MS);
          assert.strictEqual((yield* rows(sql)).length, 3);
          assert.isTrue(NodeFS.existsSync(untouched));
        }),
      );
      yield* TestClock.setTime(NOW + 31 * DAY_MS);
      yield* server(false, ({ store, sql }) =>
        Effect.gen(function* () {
          // The clean-up runs beside the server. Its next turn is a day later.
          yield* TestClock.adjust("1 day");
          assert.deepEqual(yield* rows(sql), [{ thread_id: "a" }]);
          assert.isFalse(NodeFS.existsSync(untouched));
          assert.deepEqual(ids(yield* store.list), ["a"]);
        }),
      );
    }),
  );
});

const helper = NodeURL.fileURLToPath(new URL("./linkedAgentImport.testHelper.ts", import.meta.url));
const killedAt = (baseDir: string, step: string) =>
  new Promise<string | null>((resolve, reject) => {
    const child = NodeChildProcess.spawn(process.execPath, [helper, baseDir, step], {
      stdio: "ignore",
    });
    child.on("error", reject);
    child.on("close", (_code, signal) => resolve(signal));
  });

it.live.each([
  ["copy-writing", false],
  ["copy-written", false],
  ["copy-renamed", false],
  ["inserting", false],
  ["before-commit", false],
  ["after-commit", true],
] as const)(
  "a server killed at %s leaves exactly one list in charge",
  ([step, active]) =>
    Effect.gen(function* () {
      const { baseDir, file, files, read, server, untouched, write } = yield* setup;
      const agents = Array.from({ length: 120 }, (_, index) =>
        record(`a${index}`, index % 40 === 0 ? withResults(["r1", "r2"]) : {}),
      );
      const text = encodeWhole({ version: 1, agents });
      write(text);
      assert.strictEqual(yield* Effect.promise(() => killedAt(baseDir, step)), "SIGKILL");
      assert.strictEqual(read(file), text);
      yield* server(false, ({ store, sql }) =>
        Effect.gen(function* () {
          assert.strictEqual((yield* storeRow(sql)).active, active ? 1 : 0);
          assert.strictEqual(
            (yield* sql`SELECT thread_id FROM linked_agents`).length,
            active ? agents.length : 0,
          );
          assert.deepEqual(yield* store.listForMove, agents);
        }),
      );
      yield* server(true, ({ store, sql }) =>
        Effect.gen(function* () {
          assert.strictEqual((yield* storeRow(sql)).active, 1);
          assert.deepEqual(yield* store.listForMove, agents);
        }),
      );
      assert.strictEqual(read(untouched), text);
      assert.deepEqual(files().toSorted(), [
        "remote-agents.before-database.json",
        "remote-agents.json",
      ]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, TestClock.layer()))),
  60_000,
);

it.live(
  "two servers starting together import once",
  () =>
    Effect.gen(function* () {
      const { baseDir, server, write } = yield* setup;
      // Create the database first, as an update would find it.
      yield* server(false, () => Effect.void);
      const agents = Array.from({ length: 120 }, (_, index) => record(`a${index}`));
      write(encodeWhole({ version: 1, agents }));
      assert.deepEqual(
        yield* Effect.promise(() =>
          Promise.all([killedAt(baseDir, "started"), killedAt(baseDir, "started")]),
        ),
        ["SIGKILL", "SIGKILL"],
      );
      yield* server(true, ({ store, sql }) =>
        Effect.gen(function* () {
          const { active, revision } = yield* storeRow(sql);
          assert.deepEqual({ active, revision }, { active: 1, revision: 1 });
          assert.deepEqual(yield* store.listForMove, agents);
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, TestClock.layer()))),
  60_000,
);
