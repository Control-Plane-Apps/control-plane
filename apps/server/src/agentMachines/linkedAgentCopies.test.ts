// @effect-diagnostics nodeBuiltinImport:off - checks the real files, and kills real processes.
import * as NodeSqliteClient from "@cp/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { layerConfig } from "../persistence/Layers/Sqlite.ts";
import { backupDatabaseOnce, restoreDatabaseBackup } from "../serviceLauncher.ts";
import type { UrgentChange } from "./linkedAgentCopy.ts";
import { januarySave } from "./linkedAgentJanuary.testHelper.ts";
import { writeLinkedAgentFile } from "./linkedAgentRepair.ts";
import { RemoteAgentRecord, RemoteAgentStore, remoteAgentStoreLayer } from "./RemoteAgentStore.ts";
import { makeRecord } from "./testFixtures.ts";

const NOW = Date.parse("2026-12-27T12:00:00.000Z");
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
// What every released version does: decode and encode the whole file at once.
const StoreFile = Schema.fromJsonString(
  Schema.Struct({ version: Schema.Literal(1), agents: Schema.Array(RemoteAgentRecord) }),
);
const encodeWhole = Schema.encodeSync(StoreFile);
const decodeWhole = Schema.decodeUnknownSync(StoreFile);
const record = (threadId: string, overrides: Partial<RemoteAgentRecord> = {}) =>
  makeRecord({ threadId, title: threadId, createdAt: iso(NOW), ...overrides });
const send = (messageId: string, overrides = {}) => ({
  messageId,
  text: `Text of ${messageId}`,
  replyTo: "coordinator",
  queuedAt: iso(NOW),
  ...overrides,
});
const receipt = (messageId: string) => ({
  messageId,
  senderThreadId: "coordinator",
  text: "Do it",
});

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "cp-linked-agent-copies-" });
  const config = ServerConfig.layerTest(process.cwd(), baseDir);
  const { stateDir } = yield* ServerConfig.ServerConfig.pipe(Effect.provide(config));
  yield* TestClock.setTime(NOW);
  const file = `${stateDir}/remote-agents.json`;
  const dbPath = `${stateDir}/state.sqlite`;
  const inFile = () => decodeWhole(NodeFS.readFileSync(file, "utf8")).agents;
  const server = <A, E, R>(
    body: (server: {
      readonly store: RemoteAgentStore["Service"];
      readonly sql: SqlClient.SqlClient;
    }) => Effect.Effect<A, E, R>,
    withoutUrgent: readonly UrgentChange[] = [],
  ) =>
    Layer.build(
      remoteAgentStoreLayer({ switchOn: true, withoutUrgent }).pipe(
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
    dbPath,
    server,
    repair: writeLinkedAgentFile({ stateDir, dbPath }).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
    ),
    inFile,
    seed: (agents: readonly RemoteAgentRecord[]) =>
      NodeFS.writeFileSync(file, encodeWhole({ version: 1, agents })),
    /** An older release saving a change: it decodes, changes and encodes the whole list. */
    older: (change: (agents: readonly RemoteAgentRecord[]) => readonly RemoteAgentRecord[]) =>
      NodeFS.writeFileSync(file, encodeWhole({ version: 1, agents: change(inFile()) })),
    leftovers: () => NodeFS.readdirSync(stateDir).filter((name) => name.endsWith(".tmp")),
  };
});
const helper = NodeURL.fileURLToPath(new URL("./linkedAgentCopies.testHelper.ts", import.meta.url));
const killedAt = (baseDir: string, step: string) =>
  new Promise<string | null>((resolve, reject) => {
    const child = NodeChildProcess.spawn(process.execPath, [helper, baseDir, step], {
      stdio: "ignore",
    });
    child.on("error", reject);
    child.on("close", (_code, signal) => resolve(signal));
  });

/** Stops the next copy once it has its content, before anything is written or noted. */
const holdNextCopy = () => {
  const { promises } = NodeFS;
  const { open } = promises;
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<void>();
  promises.open = async (...args) => {
    promises.open = open;
    reached.resolve();
    await release.promise;
    const file = await open(...args);
    opened.resolve();
    return file;
  };
  return {
    reached: Effect.promise(() => reached.promise),
    /** Returns once its temp file is there. */
    release: Effect.promise(() => {
      release.resolve();
      return opened.promise;
    }),
  };
};
/** Lets files and other fibers go on until `ready`. The clock of the test stands still. */
const until = <E, R>(ready: Effect.Effect<boolean, E, R>) =>
  Effect.promise(() => new Promise((resolve) => setImmediate(resolve))).pipe(
    Effect.andThen(ready),
    Effect.repeat({ until: (done) => done }),
  );

const differences = (store: RemoteAgentStore["Service"]) =>
  Effect.map(store.notebook!.read, (notices) =>
    (notices?.differences ?? []).map((found) => `${found.outcome} ${found.title}`),
  );
/** What an older release does to a hold like ours once the machine answers. */
const cleared = (agent: RemoteAgentRecord): RemoteAgentRecord =>
  agent.waitId?.startsWith(`${agent.threadId}:`)
    ? { ...Struct.omit(agent, ["waitId"]), lastResumedWaitId: agent.waitId }
    : agent;

it.layer(NodeServices.layer)("copies for older versions", (it) => {
  it.effect("holds open agents and leaves out waiting messages while running, not after", () =>
    Effect.gen(function* () {
      const { file, inFile, seed, server } = yield* setup;
      const agents = [
        record("open", { queuedSends: [send("m1")] }),
        record("decided", { queuedSends: [send("m2", { decisionClaimed: true }), send("m3")] }),
        record("starting", { state: "pending", createAttempted: true }),
        record("stopping", { stoppingAt: iso(NOW) }),
        record("held", { waitId: "needs-a-person" }),
        record("done", { state: "settled", endedAt: iso(NOW) }),
      ];
      seed(agents);
      yield* server(({ store }) =>
        Effect.gen(function* () {
          // Nothing changed yet, so the file from before still is right.
          assert.deepEqual(inFile(), agents);
          yield* store.update("done", (agent) => ({ ...agent, title: "Changed" }));
          assert.deepEqual(
            inFile().map((agent) => [
              agent.threadId,
              agent.waitId,
              agent.queuedSends.map((queued) => queued.messageId),
            ]),
            [
              ["open", "open:1", []],
              ["decided", "decided:1", ["m2"]],
              ["starting", undefined, []],
              ["stopping", undefined, []],
              ["held", "needs-a-person", []],
              ["done", undefined, []],
            ],
          );
          assert.deepEqual((yield* store.list).slice(0, 5), agents.slice(0, 5));
        }),
      );
      const expected = agents.with(5, { ...agents[5]!, title: "Changed" });
      assert.deepEqual(inFile(), expected);

      // A run that changes nothing leaves the file as it is. The next one has holds of its own.
      const before = NodeFS.statSync(file).mtimeMs;
      yield* server(() => TestClock.adjust("5 minutes"));
      assert.strictEqual(NodeFS.statSync(file).mtimeMs, before);
      yield* server(({ store }) =>
        Effect.gen(function* () {
          yield* store.update("done", (agent) => ({ ...agent, title: "Again" }));
          assert.strictEqual(inFile()[0]!.waitId, "open:3");
        }),
      );
    }),
  );

  const urgent: readonly [UrgentChange, (agent: RemoteAgentRecord) => RemoteAgentRecord][] = [
    ["new-agent", (agent) => ({ ...agent, createAttempted: true })],
    ["moved", (agent) => ({ ...agent, machineId: "office" })],
    ["owner", (agent) => ({ ...agent, creatorThreadId: "other" })],
    ["result", (agent) => ({ ...agent, resultReceipts: ["r1"] })],
    ["message", (agent) => ({ ...agent, peerReceipts: [receipt("p1")] })],
    ["decision", (agent) => ({ ...agent, queuedSends: [send("d1", { decisionClaimed: true })] })],
    ["stop", (agent) => ({ ...agent, stoppingAt: iso(NOW) })],
  ];
  it.effect.each(urgent)(
    "has a change of kind %s in the file before the save returns",
    ([kind, change]) =>
      Effect.gen(function* () {
        for (const without of [[], [kind]]) {
          const { inFile, seed, server } = yield* setup;
          seed([record("a"), record("b")]);
          yield* server(
            ({ store }) =>
              Effect.gen(function* () {
                yield* store.update("b", (agent) => ({ ...agent, title: "Changed" }));
                yield* store.update("a", (agent) => ({ ...change(agent), title: "Urgent" }));
                // Left out on purpose, the change is missing. So the copy above is what brings it.
                assert.strictEqual(inFile()[0]!.title, without.length === 0 ? "Urgent" : "a");
              }),
            without,
          );
        }
      }),
  );

  it.effect("writes other changes once a minute", () =>
    Effect.gen(function* () {
      const { inFile, seed, server } = yield* setup;
      seed([record("a")]);
      yield* server(({ sql, store }) =>
        Effect.gen(function* () {
          yield* store.update("a", (agent) => ({ ...agent, title: "One" }));
          yield* TestClock.adjust("59 seconds");
          assert.strictEqual(inFile()[0]!.title, "a");
          yield* TestClock.adjust("1 second");
          // The copy is written beside the server. An urgent one waits for it.
          yield* store.update("a", (agent) => ({ ...agent, stoppingAt: iso(NOW) }));
          assert.strictEqual(inFile()[0]!.title, "One");
          assert.deepEqual(yield* sql`SELECT copy_kind AS kind FROM linked_agent_store`, [
            { kind: "paused" },
          ]);
        }),
      );
    }),
  );

  it.effect("finds nothing to report when an older version only cleared the holds", () =>
    Effect.gen(function* () {
      const { older, seed, server } = yield* setup;
      seed([record("a", { queuedSends: [send("m1")] }), record("b")]);
      yield* server(({ store }) =>
        Effect.gen(function* () {
          yield* store.update("b", (agent) => ({ ...agent, title: "Changed" }));
          const before = yield* store.list;
          older((agents) => agents.map(cleared));
          yield* TestClock.adjust("1 minute");
          // The check runs beside the test. The message goes out now, which is worth telling.
          const found = yield* Effect.yieldNow.pipe(
            Effect.andThen(differences(store)),
            Effect.repeat({ until: (list) => list.length > 0 }),
          );
          assert.deepEqual(found, ["sent-now a"]);
          assert.deepEqual(yield* store.list, before);
        }),
      );
      older((agents) => agents);
      yield* server(({ store }) =>
        Effect.map(differences(store), (found) => assert.deepEqual(found, ["sent-now a"])),
      );
    }),
  );

  it.effect("takes in what an older version did, once, and reports what it removed", () =>
    Effect.gen(function* () {
      const { inFile, older, seed, server } = yield* setup;
      seed([record("a"), record("b"), record("c", { queuedSends: [send("m1")] }), record("d")]);
      yield* server(({ store }) => store.update("d", (agent) => ({ ...agent, title: "D" })));
      older((agents) => [
        ...agents
          .filter((agent) => agent.threadId !== "c")
          .map((agent) =>
            agent.threadId === "b"
              ? { ...agent, state: "settled" as const, endedAt: iso(NOW) }
              : agent,
          ),
        record("theirs"),
      ]);
      const expected = [
        record("a"),
        record("b", { state: "settled", endedAt: iso(NOW) }),
        record("d", { title: "D" }),
        record("theirs"),
      ];
      for (let start = 0; start < 2; start++)
        yield* server(({ store }) =>
          Effect.gen(function* () {
            assert.deepEqual(yield* store.list, expected);
            assert.deepEqual(yield* differences(store), ["removed c"]);
          }),
        );
      yield* server(({ store }) =>
        Effect.gen(function* () {
          const { differences: found } = (yield* store.notebook!.read)!;
          assert.match(found[0]!.detail, /1 waiting message was dropped/);
          yield* store.notebook!.dismiss(found.map(({ id }) => id));
          assert.isNull(yield* store.notebook!.read);
          assert.lengthOf(yield* store.notebook!.untold, 1);
        }),
      );
      assert.deepEqual(inFile(), expected);
    }),
  );

  it.effect("keeps every agent when the older version had lost its list", () =>
    Effect.gen(function* () {
      const { file, older, seed, server } = yield* setup;
      seed([record("a"), record("b")]);
      yield* server(({ store }) => store.put(record("c")));
      older(() => [record("theirs")]);
      yield* server(({ store }) =>
        Effect.gen(function* () {
          assert.sameMembers(
            (yield* store.list).map((agent) => agent.threadId),
            ["a", "b", "c", "theirs"],
          );
          assert.deepEqual(yield* differences(store), ["kept Linked agents"]);
        }),
      );
      NodeFS.writeFileSync(file, "{ not json");
      yield* server(({ store }) =>
        Effect.gen(function* () {
          assert.lengthOf(yield* store.list, 4);
          assert.deepEqual(yield* differences(store), [
            "kept Linked agents",
            "needs-check Linked agents",
          ]);
          assert.strictEqual(NodeFS.readFileSync(`${file}.unreadable`, "utf8"), "{ not json");
          yield* store.put(record("d"));
        }),
      );
    }),
  );

  it.effect("writes everything into the file without a server, and joins what was there", () =>
    Effect.gen(function* () {
      const { baseDir, file, inFile, older, repair, seed, server } = yield* setup;
      seed([record("a"), record("b", { queuedSends: [send("m1")] })]);
      yield* server(() => Effect.void);
      assert.strictEqual(
        yield* Effect.promise(() => killedAt(baseDir, "urgent/before-rename")),
        "SIGKILL",
      );
      // What the crash left: a minute behind, on hold and without the waiting message.
      assert.deepEqual(
        inFile().map((agent) => [agent.title, agent.waitId, agent.queuedSends.length]),
        [
          ["a", "a:2", 0],
          ["b", "b:2", 0],
        ],
      );
      older((agents) => [...agents, record("theirs")]);
      const replaced = NodeFS.readFileSync(file);
      const written = (yield* repair)!;
      assert.include(written, { agents: 3, unreadable: 0 });
      assert.deepEqual(NodeFS.readFileSync(`${written.backup}.json`), replaced);
      const backup = new NodeSqlite.DatabaseSync(`${written.backup}.sqlite`, { readOnly: true });
      assert.deepEqual(
        backup
          .prepare("SELECT thread_id FROM linked_agents ORDER BY position")
          .all()
          .map((row) => row.thread_id),
        ["a", "b"],
      );
      assert.strictEqual(backup.prepare("SELECT active FROM linked_agent_store").get()!.active, 1);
      backup.close();
      assert.deepEqual(inFile(), [
        record("a", { title: "Urgent", peerReceipts: [receipt("p1")] }),
        record("b", { queuedSends: [send("m1")] }),
        record("theirs"),
      ]);
      const expected = inFile();
      yield* server(({ store }) =>
        Effect.map(store.list, (agents) => assert.deepEqual(agents, expected)),
      );
    }),
  );

  it.effect("repairs nothing while the file is in charge, or while a server has the database", () =>
    Effect.gen(function* () {
      const { baseDir, file, repair, seed, server } = yield* setup;
      seed([record("a")]);
      // A server of the version before the switch: it has the tables and does not use them.
      yield* Layer.build(
        layerConfig.pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir))),
      ).pipe(Effect.scoped);
      assert.isNull(yield* repair);
      yield* server(({ store }) =>
        Effect.gen(function* () {
          yield* store.update("a", (agent) => ({ ...agent, title: "One" }));
          const before = NodeFS.readFileSync(file);
          assert.match(String(yield* Effect.flip(repair)), /in use/);
          assert.deepEqual(NodeFS.readFileSync(file), before);
        }),
      );
    }),
  );

  it.effect("writes the file again when it is gone, with a repair or a normal quit", () =>
    Effect.gen(function* () {
      const { file, inFile, repair, seed, server } = yield* setup;
      const agents = [record("a"), record("b", { queuedSends: [send("m1")] })];
      seed(agents);
      yield* server(({ store }) => store.update("a", (agent) => ({ ...agent, title: "One" })));
      const expected = [record("a", { title: "One" }), agents[1]!];
      NodeFS.rmSync(file);
      assert.include(yield* repair, { agents: 2 });
      assert.deepEqual(inFile(), expected);
      NodeFS.rmSync(file);
      yield* server(() => Effect.void);
      assert.deepEqual(inFile(), expected);
    }),
  );

  it.effect("writes the complete copy on quit after a caller undid the first save", () =>
    Effect.gen(function* () {
      const { inFile, older, seed, server } = yield* setup;
      seed([record("a"), record("b", { queuedSends: [send("m1")] })]);
      yield* server(({ sql, store }) =>
        Effect.gen(function* () {
          const undone = sql.withTransaction(
            store
              .update("a", (agent) => ({ ...agent, title: "Undone" }))
              // Reading the file in the same transaction must not make it look like the old copy.
              .pipe(
                Effect.andThen(store.update("a", (agent) => ({ ...agent, title: "Undone too" }))),
                Effect.andThen(Effect.fail("undone")),
              ),
          );
          assert.strictEqual(yield* Effect.flip(undone), "undone");
          assert.strictEqual((yield* store.list)[0]!.title, "a");
        }),
      );
      assert.deepEqual(inFile(), [record("a"), record("b", { queuedSends: [send("m1")] })]);
      // So an older version that saves something else leaves the message waiting.
      older((agents) => agents.map((agent) => ({ ...agent, title: `${agent.title}!` })));
      yield* server(({ store }) =>
        Effect.gen(function* () {
          assert.deepEqual((yield* store.list)[1]!.queuedSends, [send("m1")]);
          assert.deepEqual(yield* differences(store), []);
        }),
      );
    }),
  );

  it.effect("keeps a file that is newer than the database, and says so once", () =>
    Effect.gen(function* () {
      const { dbPath, file, inFile, seed, server, stateDir } = yield* setup;
      seed([record("a")]);
      yield* server(({ store }) => store.update("a", (agent) => ({ ...agent, title: "Old" })));
      const db = new NodeSqlite.DatabaseSync(dbPath);
      db.exec(`VACUUM INTO '${stateDir}/backup.sqlite'`);
      db.close();
      yield* server(({ store }) =>
        Effect.andThen(
          store.put(record("b")),
          store.update("a", (agent) => ({ ...agent, title: "New" })),
        ),
      );
      const newer = NodeFS.readFileSync(file);
      for (const end of ["-wal", "-shm"]) NodeFS.rmSync(`${dbPath}${end}`, { force: true });
      NodeFS.renameSync(`${stateDir}/backup.sqlite`, dbPath);
      for (let start = 0; start < 2; start++) {
        yield* server(({ store }) =>
          Effect.gen(function* () {
            assert.deepEqual(yield* store.list, [record("a", { title: "Old" })]);
            assert.deepEqual(yield* differences(store), ["needs-check Linked agents"]);
          }),
        );
        assert.deepEqual(NodeFS.readFileSync(`${file}.newer`), newer);
        assert.deepEqual(inFile(), [record("a", { title: "Old" })]);
      }
    }),
  );

  it.effect("compares with what a copy really has when an agent changed while it was made", () =>
    Effect.gen(function* () {
      const { inFile, older, seed, server } = yield* setup;
      seed([record("a"), record("b")]);
      yield* server(({ sql, store }) =>
        Effect.gen(function* () {
          yield* store.update("a", (agent) => ({ ...agent, title: "One" }));
          yield* store.update("a", (agent) => ({ ...agent, title: "Two" }));
          const copy = holdNextCopy();
          yield* TestClock.adjust("1 minute");
          yield* copy.reached;
          yield* store.update("b", (agent) => ({ ...agent, title: "During" }));
          yield* copy.release;
          yield* until(
            Effect.map(
              sql`SELECT 1 FROM linked_agent_store
                WHERE next_copy_kind IS NULL AND copy_revision < revision`,
              (rows) => rows.length === 1 && inFile()[0]!.title === "Two",
            ),
          );
          assert.strictEqual(inFile()[1]!.title, "b");
          older((agents) => [...agents.map(cleared), record("theirs")]);
          yield* TestClock.adjust("1 minute");
          yield* until(Effect.map(store.list, (agents) => agents.length === 3));
          assert.deepEqual(
            (yield* store.list).map((agent) => agent.title),
            ["Two", "During", "theirs"],
          );
          assert.deepEqual(yield* differences(store), []);
        }),
      );
    }),
  );

  it.effect("never puts an older copy over a newer one from another server", () =>
    Effect.gen(function* () {
      const { inFile, leftovers, seed, server } = yield* setup;
      seed([record("a"), record("b")]);
      yield* server(({ sql, store }) =>
        Effect.gen(function* () {
          yield* store.update("a", (agent) => ({ ...agent, title: "One" }));
          yield* store.update("a", (agent) => ({ ...agent, title: "Two" }));
          const copy = holdNextCopy();
          yield* TestClock.adjust("1 minute");
          yield* copy.reached;
          yield* server((other) =>
            other.store.update("b", (agent) => ({ ...agent, stoppingAt: iso(NOW) })),
          );
          const [newest] = yield* sql<{ revision: number }>`SELECT copy_revision AS revision
            FROM linked_agent_store`;
          yield* copy.release;
          // The held copy is over once its temp file is gone.
          yield* until(Effect.sync(() => leftovers().length === 0));
          const [now] = yield* sql<{ revision: number }>`SELECT copy_revision AS revision
            FROM linked_agent_store`;
          assert.isAtLeast(now!.revision, newest!.revision);
          assert.strictEqual(inFile()[1]!.stoppingAt, iso(NOW));
        }),
      );
    }),
  );

  // January: the release that has the tables and saves to them, but writes no copies.
  it.effect("goes back to the January version and forward again without losing anything", () =>
    Effect.gen(function* () {
      const { dbPath, file, inFile, seed, server } = yield* setup;
      seed([record("a", { queuedSends: [send("m1")] }), record("b")]);
      yield* server(({ store }) => store.update("b", (agent) => ({ ...agent, title: "B" })));
      const before = NodeFS.readFileSync(file);
      const expected = [
        record("a", { title: "January" }),
        record("b", { title: "B", resultReceipts: ["r1"] }),
        record("c", { queuedSends: [send("m2")] }),
      ];
      for (const agent of expected) januarySave(dbPath, agent);
      assert.deepEqual(NodeFS.readFileSync(file), before);
      yield* server(({ store }) =>
        Effect.gen(function* () {
          assert.deepEqual(yield* store.list, expected);
          assert.deepEqual(yield* differences(store), []);
          // And this version saves over what January wrote.
          yield* store.update("a", (agent) => ({ ...agent, title: "Again" }));
        }),
      );
      assert.deepEqual(inFile(), [record("a", { title: "Again" }), ...expected.slice(1)]);
    }),
  );

  it.effect("joins an older version that ran after January with the file from before it", () =>
    Effect.gen(function* () {
      const { dbPath, older, seed, server } = yield* setup;
      seed([record("a", { queuedSends: [send("m1")] }), record("b"), record("d")]);
      yield* server(({ store }) => store.update("b", (agent) => ({ ...agent, title: "B" })));
      // January sends m1, gets a result and starts an agent. The file shows none of it.
      januarySave(dbPath, record("a", { peerReceipts: [receipt("p1")] }));
      januarySave(dbPath, record("b", { title: "January", resultReceipts: ["r1"] }));
      januarySave(dbPath, record("c", { queuedSends: [send("m2")] }));
      older((agents) => [
        ...agents.map((agent) =>
          agent.threadId === "a"
            ? { ...agent, queuedSends: [], title: "Older" }
            : agent.threadId === "d"
              ? { ...agent, state: "settled" as const, endedAt: iso(NOW) }
              : agent,
        ),
        record("theirs"),
      ]);
      yield* server(({ store }) =>
        Effect.gen(function* () {
          assert.sameDeepMembers(
            [...(yield* store.list)],
            [
              record("a", { title: "Older", peerReceipts: [receipt("p1")] }),
              record("b", { title: "January", resultReceipts: ["r1"] }),
              record("c", { queuedSends: [send("m2")] }),
              record("d", { state: "settled", endedAt: iso(NOW) }),
              record("theirs"),
            ],
          );
          // The older version sent m1 a second time, and nothing here can tell.
          assert.deepEqual(yield* differences(store), ["kept c"]);
        }),
      );
    }),
  );

  // January's launcher does not read the tables, so for it only the file can tell.
  it.effect.each([
    [false, "this"],
    [true, "this"],
    [false, "January"],
    [true, "January"],
  ] as const)(
    "lets a failed service update go back only if the trial changed nothing (changed: %s, launcher: %s)",
    ([changed, launcher]) =>
      Effect.gen(function* () {
        const { baseDir, file, seed, server, stateDir } = yield* setup;
        const pending = {
          id: "trial",
          status: "pending",
          dbPath: `${stateDir}/state.sqlite`,
          fromVersion: "0.0.149",
          targetVersion: "0.0.151",
        } as const;
        // Two updates in a row: the first one imports, the second finds the database in charge.
        for (const [round, title] of ["First", "Second"].entries()) {
          const update = { ...pending, id: `trial-${round}` };
          if (round === 0) {
            seed([record("a", { state: "settled", endedAt: iso(NOW) })]);
            yield* server(() => Effect.void);
            const db = new NodeSqlite.DatabaseSync(pending.dbPath);
            db.exec(`DELETE FROM linked_agents; UPDATE linked_agent_store SET active = 0,
              revision = 0, imported_hash = NULL, copy_kind = NULL, copy_hash = NULL`);
            db.close();
          }
          yield* Effect.promise(() => backupDatabaseOnce(baseDir, update));
          yield* server(({ store }) =>
            changed ? store.update("a", (agent) => ({ ...agent, title })) : Effect.void,
          );
          const text = NodeFS.readFileSync(file, "utf8");
          const setActive = (active: number) => {
            if (launcher === "this") return;
            const db = new NodeSqlite.DatabaseSync(pending.dbPath);
            db.exec(`UPDATE linked_agent_store SET active = ${active}`);
            db.close();
          };
          setActive(0);
          const restored = yield* Effect.promise(() =>
            restoreDatabaseBackup(baseDir, update).then(
              () => "restored",
              (error: Error) => error.message,
            ),
          );
          if (changed) assert.match(restored, /rollback blocked: placement registry changed/);
          else assert.strictEqual(restored, "restored");
          // A restored database already says what it said before the trial.
          if (changed) setActive(1);
          assert.strictEqual(NodeFS.readFileSync(file, "utf8"), text);
          yield* server(({ store }) =>
            Effect.map(store.list, (agents) =>
              assert.strictEqual(agents[0]!.title, changed ? title : "a"),
            ),
          );
        }
      }),
  );

  it.effect("says so after three failed copies in a row, and stops saying it", () =>
    Effect.gen(function* () {
      const { file, inFile, seed, server } = yield* setup;
      seed([record("a")]);
      yield* server(({ store }) =>
        Effect.gen(function* () {
          yield* store.update("a", (agent) => ({ ...agent, title: "One" }));
          const kept = NodeFS.readFileSync(file);
          NodeFS.rmSync(file);
          NodeFS.mkdirSync(file);
          for (const messageId of ["p1", "p2", "p3"]) {
            assert.isNull(yield* store.notebook!.read);
            yield* store.update("a", (agent) => ({
              ...agent,
              peerReceipts: [...(agent.peerReceipts ?? []), receipt(messageId)],
            }));
          }
          assert.isTrue((yield* store.notebook!.read)!.copyFailing);
          NodeFS.rmdirSync(file);
          NodeFS.writeFileSync(file, kept);
          yield* store.update("a", (agent) => ({ ...agent, stoppingAt: iso(NOW) }));
          assert.isNull(yield* store.notebook!.read);
          assert.lengthOf(inFile()[0]!.peerReceipts!, 3);
        }),
      );
    }),
  );
});

// [step, title in the file an older release finds, title in the database]
it.live.each([
  ["merge/before-commit", "Theirs", "Theirs"],
  ["first/half-written", "Theirs", "Theirs"],
  ["first/before-rename", "Theirs", "Theirs"],
  ["first/after-rename", "Theirs", "Theirs"],
  ["first/before-commit", "Theirs", "Theirs"],
  ["first/after-commit", "Theirs", "First"],
  ["urgent/half-written", "Theirs", "Urgent"],
  ["urgent/before-rename", "Theirs", "Urgent"],
  ["urgent/after-rename", "Urgent", "Urgent"],
  ["urgent/before-commit", "Urgent", "Urgent"],
  ["urgent/after-commit", "Urgent", "Urgent"],
  ["urgent/saved", "Urgent", "Urgent"],
  ["quit/half-written", "Urgent", "Urgent"],
  ["quit/before-rename", "Urgent", "Urgent"],
  ["quit/after-rename", "Urgent", "Urgent"],
  ["quit/before-commit", "Urgent", "Urgent"],
  ["quit/after-commit", "Urgent", "Urgent"],
] as const)(
  "a server killed at %s leaves a file an older version can use, and loses nothing",
  ([step, inOlder, inDatabase]) =>
    Effect.gen(function* () {
      const { baseDir, inFile, leftovers, older, seed, server } = yield* setup;
      seed([record("a"), record("b", { queuedSends: [send("m1")] })]);
      yield* server(({ store }) => store.put(record("c")));
      older((agents) =>
        agents.map((agent) => (agent.threadId === "a" ? { ...agent, title: "Theirs" } : agent)),
      );
      assert.strictEqual(yield* Effect.promise(() => killedAt(baseDir, step)), "SIGKILL");

      const found = inFile();
      assert.deepEqual(
        found.map((agent) => agent.threadId),
        ["a", "b", "c"],
      );
      assert.strictEqual(found[0]!.title, inOlder);
      // Once a change is saved, a message that may have gone out is never listed as waiting,
      // until everything has stopped.
      const complete =
        step.startsWith("merge") ||
        (step.startsWith("first") && /half|before-rename/.test(step)) ||
        (step.startsWith("quit") && !/half|before-rename/.test(step));
      assert.lengthOf(found[1]!.queuedSends, complete ? 1 : 0);
      assert.strictEqual(found[1]!.waitId, complete ? undefined : "b:2");

      yield* server(({ store }) =>
        Effect.gen(function* () {
          const [a, b, c] = yield* store.list;
          assert.strictEqual(a!.title, inDatabase);
          assert.deepEqual(b, record("b", { queuedSends: [send("m1")] }));
          assert.deepEqual(c, record("c"));
          assert.isNull(yield* store.notebook!.read);
          assert.deepEqual(leftovers(), []);
        }),
      );
      // The quit above wrote the complete copy, or found it in place.
      assert.strictEqual(inFile()[0]!.title, inDatabase);
      assert.lengthOf(inFile()[1]!.queuedSends, 1);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, TestClock.layer()))),
  60_000,
);

// What happened to the message that waited for "b". One of two copies: nobody can tell whether
// the older release had it, so it is reported and never sent by itself.
it.live.each([
  ["merge/before-commit", "sent there"],
  ["first/half-written", "unclear"],
  ["first/before-rename", "unclear"],
  ["first/after-rename", "unclear"],
  ["first/before-commit", "unclear"],
  ["first/after-commit", "sent here"],
  ["urgent/half-written", "sent here"],
  ["urgent/before-rename", "sent here"],
  ["urgent/after-rename", "sent here"],
  ["urgent/before-commit", "sent here"],
  ["urgent/after-commit", "sent here"],
  ["urgent/saved", "sent here"],
  ["quit/half-written", "sent here"],
  ["quit/before-rename", "unclear"],
  ["quit/after-rename", "unclear"],
  ["quit/before-commit", "unclear"],
  ["quit/after-commit", "sent there"],
] as const)(
  "a server killed at %s, then an older version that saves: the message was %s",
  ([step, outcome]) =>
    Effect.gen(function* () {
      const { baseDir, inFile, older, seed, server } = yield* setup;
      seed([record("a"), record("b", { queuedSends: [send("m1")] })]);
      yield* server(({ store }) => store.put(record("c")));
      older((agents) =>
        agents.map((agent) => (agent.threadId === "a" ? { ...agent, title: "Theirs" } : agent)),
      );
      assert.strictEqual(yield* Effect.promise(() => killedAt(baseDir, step)), "SIGKILL");

      // The older release clears our holds, sends what is listed, and saves.
      const sentThere = inFile()[1]!.queuedSends.length;
      older((agents) =>
        agents.map(cleared).map((agent) => ({
          ...agent,
          queuedSends: [],
          ...(agent.threadId === "a" ? { title: "After" } : {}),
        })),
      );
      for (let start = 0; start < 2; start++)
        yield* server(({ store }) =>
          Effect.gen(function* () {
            const [a, b, c] = yield* store.list;
            assert.strictEqual(a!.title, "After");
            assert.strictEqual(a!.peerReceipts?.length ?? 0, /^(urgent|quit)/.test(step) ? 1 : 0);
            assert.deepEqual(c, record("c"));
            const waiting = outcome === "sent here" ? [send("m1")] : [];
            assert.deepEqual(b, record("b", { queuedSends: waiting }));
            assert.isAtMost(sentThere + waiting.length, 1);
            assert.deepEqual(
              yield* differences(store),
              {
                "sent there": [],
                "sent here": ["sent-now b"],
                unclear: ["needs-check b"],
              }[outcome],
            );
          }),
        );
      assert.deepEqual(
        inFile()[1],
        record("b", { queuedSends: outcome === "sent here" ? [send("m1")] : [] }),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, TestClock.layer()))),
  60_000,
);
