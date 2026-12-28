// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalRandom:off - breaks the store's own
// synchronous file calls, and kills a real process at a random moment.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, assert, it, vi } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scheduler from "effect/Scheduler";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { layerConfig } from "../persistence/Layers/Sqlite.ts";
import {
  REMOTE_AGENT_RETENTION_MS,
  RemoteAgentRecord,
  RemoteAgentStore,
  RemoteAgentStoreLive,
  remoteAgentStoreLayer,
  type RemoteAgentStoreShape,
} from "./RemoteAgentStore.ts";
import { makeRecord } from "./testFixtures.ts";

const NOW = Date.parse("2026-12-25T12:00:00.000Z");
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const StoreFile = Schema.fromJsonString(
  Schema.Struct({ version: Schema.Literal(1), agents: Schema.Array(RemoteAgentRecord) }),
);
// What every released version does: encode and decode the whole file at once.
const encodeWhole = Schema.encodeSync(StoreFile);
const decodeWhole = Schema.decodeUnknownSync(StoreFile);

const record = (threadId: string, overrides: Partial<RemoteAgentRecord> = {}) =>
  makeRecord({ threadId, createdAt: iso(NOW), ...overrides });

const kinds = ["file", "database"] as const;
type Kind = (typeof kinds)[number];

const setupFor = Effect.fnUntraced(function* (kind: Kind) {
  const fs = yield* FileSystem.FileSystem;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "cp-remote-agent-saves-" });
  const config = ServerConfig.layerTest(process.cwd(), baseDir);
  const { stateDir } = yield* ServerConfig.ServerConfig.pipe(Effect.provide(config));
  yield* TestClock.setTime(NOW);
  const file = `${stateDir}/remote-agents.json`;
  /** A server on this state directory, with its own SQLite connection. */
  const open = Layer.build(
    (kind === "file" ? RemoteAgentStoreLive : remoteAgentStoreLayer({ switchOn: true })).pipe(
      Layer.provideMerge(layerConfig),
      Layer.provide(config),
    ),
  ).pipe(
    Effect.map((context) => ({
      store: Context.get(context, RemoteAgentStore),
      sql: Context.get(context, SqlClient.SqlClient),
    })),
  );
  return {
    baseDir,
    stateDir,
    file,
    open,
    contents: () => NodeFS.readFileSync(file, "utf8"),
    /** Everything saved, as the text of a registry file. */
    saved: (store: RemoteAgentStoreShape) =>
      kind === "file"
        ? Effect.sync(() => NodeFS.readFileSync(file, "utf8"))
        : Effect.map(store.listForMove, (agents) => encodeWhole({ version: 1, agents })),
    seed: (agents: readonly RemoteAgentRecord[]) =>
      NodeFS.writeFileSync(file, encodeWhole({ version: 1, agents })),
  };
});
const setup = setupFor("file");

// The namespace import is read-only. Spies go on the module object behind it.
const mutableFs = NodeModule.createRequire(import.meta.url)("node:fs") as typeof NodeFS;

/** Replaces a node:fs function for named imports as well, until the test ends. */
const replaceFs = <
  K extends
    | "readFileSync"
    | "writeFileSync"
    | "renameSync"
    | "readdirSync"
    | "lstatSync"
    | "rmSync",
>(
  name: K,
  implementation: (original: (typeof NodeFS)[K]) => (typeof NodeFS)[K],
) => {
  const original = mutableFs[name];
  vi.spyOn(mutableFs, name).mockImplementation(implementation(original) as never);
  NodeModule.syncBuiltinESMExports();
};
afterEach(() => {
  vi.restoreAllMocks();
  NodeModule.syncBuiltinESMExports();
});

/** Counts registry work by what is parsed, stringified and moved into place. */
const countWork = (file: string) => {
  const work = { wholeDecodes: 0, recordDecodes: 0, wholeEncodes: 0, recordEncodes: 0, writes: 0 };
  const parse = JSON.parse;
  vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
    if (text.startsWith('{"version":1,"agents"')) work.wholeDecodes++;
    else if (text.includes('"queuedSends"')) work.recordDecodes++;
    return parse(text, reviver);
  });
  const stringify = JSON.stringify as (...args: unknown[]) => string;
  vi.spyOn(JSON, "stringify").mockImplementation((...args: unknown[]) => {
    const value = args[0];
    if (typeof value === "object" && value !== null) {
      if ("agents" in value) work.wholeEncodes++;
      else if ("queuedSends" in value) work.recordEncodes++;
    }
    return stringify(...args);
  });
  replaceFs("renameSync", (original) => (from, to) => {
    if (to === file) work.writes++;
    original(from, to);
  });
  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      for (const key of Object.keys(work) as (keyof typeof work)[]) work[key] = 0;
      return Effect.as(effect, work).pipe(Effect.map((counts) => ({ ...counts })));
    });
};
const none = { wholeDecodes: 0, recordDecodes: 0, wholeEncodes: 0, recordEncodes: 0, writes: 0 };

it.layer(NodeServices.layer)("RemoteAgentStore saves", (it) => {
  it.effect("does work only for the record that changed", () =>
    Effect.gen(function* () {
      const { file, open, seed } = yield* setup;
      seed(Array.from({ length: 20 }, (_, index) => record(`a${index}`)));
      const { store } = yield* open;
      const count = countWork(file);
      assert.deepEqual(yield* count(store.list), { ...none, wholeDecodes: 1 });
      assert.deepEqual(yield* count(store.list), none);
      assert.deepEqual(yield* count(store.listForStatus), none);
      assert.deepEqual(yield* count(store.listForMove), none);
      // The first save encodes what another version may have written. Later ones do not.
      yield* store.update("a1", (agent) => ({ ...agent, title: "First" }));
      const one = { ...none, recordDecodes: 1, recordEncodes: 1, writes: 1 };
      assert.deepEqual(
        yield* count(store.update("a2", (agent) => ({ ...agent, title: "Second" }))),
        one,
      );
      assert.deepEqual(yield* count(store.put(record("new"))), one);
      assert.deepEqual(yield* count(store.remove("new")), { ...none, writes: 1 });
      // Nothing changed, whether or not the caller copied the record.
      assert.deepEqual(yield* count(store.update("a2", (agent) => agent)), none);
      assert.deepEqual(yield* count(store.update("a2", (agent) => ({ ...agent }))), {
        ...none,
        recordEncodes: 1,
      });
    }),
  );

  it.effect("sees a replaced file even when its size, time and inode are the same", () =>
    Effect.gen(function* () {
      const { file, open, contents } = yield* setup;
      const { store } = yield* open;
      yield* store.put(record("a", { title: "AAAA" }));
      yield* store.list;
      const before = NodeFS.statSync(file);
      NodeFS.writeFileSync(file, contents().replace("AAAA", "BBBB"));
      NodeFS.utimesSync(file, before.atime, before.mtime);
      assert.strictEqual(NodeFS.statSync(file).size, before.size);
      assert.strictEqual(Option.getOrThrow(yield* store.get("a")).title, "BBBB");
      yield* store.put(record("b"));
      assert.deepEqual(
        decodeWhole(contents()).agents.map((agent) => agent.title),
        ["BBBB", record("b").title],
      );
    }),
  );

  it.effect("writes again after the file disappeared, even with the same records", () =>
    Effect.gen(function* () {
      const { file, open, contents } = yield* setup;
      const { store } = yield* open;
      yield* store.put(record("a"));
      const saved = contents();
      NodeFS.rmSync(file);
      assert.deepEqual(yield* store.listForMove, []);
      yield* store.put(record("a"));
      assert.strictEqual(contents(), saved);
      NodeFS.rmSync(file);
      yield* store.put(record("a"));
      assert.strictEqual(contents(), saved);
    }),
  );

  for (const kind of kinds)
    it.effect(`alternating ${kind} servers never lose or repeat each other's updates`, () =>
      Effect.gen(function* () {
        const { open } = yield* setupFor(kind);
        const servers = [yield* open, yield* open];
        yield* servers[0]!.store.put(record("a", { title: "0" }));
        for (let index = 0; index < 20; index++) {
          const { store } = servers[index % 3 === 0 ? 0 : 1]!;
          yield* store.update("a", (agent) => ({ ...agent, title: String(+agent.title + 1) }));
        }
        for (const { store } of servers)
          assert.strictEqual(Option.getOrThrow(yield* store.get("a")).title, "20");
      }),
    );

  it.effect("saves a change back to an older state while a paused reader still holds it", () =>
    Effect.gen(function* () {
      const { file, open, contents } = yield* setup;
      const { store } = yield* open;
      yield* store.put(record("a", { title: "A" }));
      yield* store.update("a", (agent) => ({ ...agent, title: "B" }));
      yield* store.update("a", (agent) => ({ ...agent, title: "A" }));
      const older = contents();

      let reads = 0;
      replaceFs(
        "readFileSync",
        (original) =>
          ((...args: Parameters<typeof original>) => {
            if (args[0] === file) reads++;
            return original(...args);
          }) as typeof original,
      );
      // The status reader pauses once, at its first operation after it read the older file.
      // It goes on only when the test runs the next step.
      const steps: (() => void)[] = [];
      let paused = false;
      const pauseAfterRead: Scheduler.Scheduler = {
        executionMode: "async",
        shouldYield: () => !paused && reads > 0 && (paused = true),
        makeDispatcher: () => ({ scheduleTask: (task) => void steps.push(task), flush: () => {} }),
      };
      const reader = yield* store.listForStatus.pipe(
        Effect.provideService(Scheduler.Scheduler, pauseAfterRead),
        Effect.forkChild({ startImmediately: true }),
      );
      assert.isTrue(paused);
      assert.isUndefined(reader.pollUnsafe());
      yield* store.update("a", (agent) => ({ ...agent, title: "B" }));
      assert.notStrictEqual(contents(), older);

      // It finishes after the next writer loaded the newer file and before that writer saves.
      yield* store.update("a", (agent) => {
        assert.strictEqual(agent.title, "B");
        while (steps.length > 0) steps.shift()!();
        assert.isDefined(reader.pollUnsafe());
        return { ...agent, title: "A" };
      });
      assert.strictEqual(contents(), older);
      assert.strictEqual(Option.getOrThrow(yield* store.get("a")).title, "A");
    }),
  );

  for (const failure of ["full disk", "failed replace"] as const)
    it.effect(`fails the update and keeps the old state on a ${failure}`, () =>
      Effect.gen(function* () {
        const { file, stateDir, open, contents } = yield* setup;
        const { store } = yield* open;
        yield* store.put(record("a", { title: "Before" }));
        const saved = contents();
        let broken = true;
        const refuse = () => {
          throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
        };
        if (failure === "full disk")
          replaceFs("writeFileSync", (original) => (path, data, options) => {
            if (!broken || !String(path).startsWith(file)) return original(path, data, options);
            original(path, (data as Buffer).subarray(0, 40), options);
            refuse();
          });
        else
          replaceFs("renameSync", (original) => (from, to) => {
            if (broken && to === file) refuse();
            original(from, to);
          });
        const change = store.update("a", (agent) => ({ ...agent, title: "After" }));
        assert.strictEqual((yield* Effect.flip(change))._tag, "RemoteAgentStoreError");
        yield* Effect.flip(store.put(record("b")));
        yield* Effect.flip(store.remove("a"));
        assert.strictEqual(contents(), saved);
        assert.deepEqual(
          (yield* store.list).map((agent) => agent.title),
          ["Before"],
        );
        assert.deepEqual(
          NodeFS.readdirSync(stateDir).filter((name) => name.endsWith(".tmp")),
          [],
        );
        broken = false;
        yield* change;
        assert.strictEqual(decodeWhole(contents()).agents[0]!.title, "After");
      }),
    );

  it.effect("sets aside a file that becomes unreadable after a good read", () =>
    Effect.gen(function* () {
      const { file, open, contents } = yield* setup;
      const { store } = yield* open;
      yield* store.put(record("a"));
      const saved = contents();
      NodeFS.writeFileSync(file, saved.slice(0, -10));
      assert.match((yield* Effect.flip(store.listForStatus)).detail, /Could not read/);
      assert.match((yield* Effect.flip(store.listForMove)).detail, /unreadable/);
      yield* store.put(record("a"));
      assert.strictEqual(contents(), saved);
      assert.strictEqual(NodeFS.readFileSync(`${file}.unreadable`, "utf8"), saved.slice(0, -10));
    }),
  );

  for (const kind of kinds)
    it.effect(`removes expired ${kind} records when an update changes nothing else`, () =>
      Effect.gen(function* () {
        const { open, saved } = yield* setupFor(kind);
        const { store } = yield* open;
        yield* store.put(record("open"));
        yield* store.put(record("done", { state: "settled", endedAt: iso(NOW) }));
        yield* TestClock.setTime(NOW + REMOTE_AGENT_RETENTION_MS - 1);
        yield* store.update("open", (agent) => agent);
        assert.strictEqual(decodeWhole(yield* saved(store)).agents.length, 2);
        yield* TestClock.setTime(NOW + REMOTE_AGENT_RETENTION_MS);
        yield* store.update("open", (agent) => agent);
        assert.deepEqual(
          decodeWhole(yield* saved(store)).agents.map((agent) => agent.threadId),
          ["open"],
        );
      }),
    );

  for (const kind of kinds)
    it.effect(`keeps callers from changing what the ${kind} store believes is saved`, () =>
      Effect.gen(function* () {
        const { open } = yield* setupFor(kind);
        const { store } = yield* open;
        const receipts = ["one"];
        yield* store.put(record("a", { resultReceipts: receipts }));
        receipts.push("two");
        yield* store.update("a", (agent) => ({ ...agent, resultReceipts: receipts }));
        receipts.push("three");
        const listed = Option.getOrThrow(yield* store.get("a"));
        assert.deepEqual(listed.resultReceipts, ["one", "two"]);
        assert.throws(() => (listed.resultReceipts as string[]).push("four"), TypeError);
      }),
    );

  for (const kind of kinds)
    it.effect(`replaces a moving Project's ${kind} records and leaves the others alone`, () =>
      Effect.gen(function* () {
        const { file, open, saved } = yield* setupFor(kind);
        const { store, sql } = yield* open;
        const expired = { state: "settled", endedAt: iso(0) } as const;
        yield* store.put(record("mine", { homeProjectId: "moving" }));
        yield* store.put(record("other", { homeProjectId: "staying" }));
        const next = [record("moved", { homeProjectId: "moving", ...expired })];
        const missing = yield* Effect.flip(store.replaceForMove("moving", "move", next, false));
        assert.match(missing.detail, /fence is missing/);
        yield* sql`INSERT INTO project_move_fences (project_id, move_id) VALUES ('moving', 'move')`;
        const before = yield* saved(store);
        yield* store.replaceForMove("moving", "move", next, true);
        assert.strictEqual(yield* saved(store), before);
        const collision = [record("other", { homeProjectId: "moving" })];
        const refused = yield* Effect.flip(
          store.replaceForMove("moving", "move", collision, false),
        );
        assert.match(refused.detail, /collides/);
        assert.strictEqual(yield* saved(store), before);
        yield* store.replaceForMove("moving", "move", next, false);
        // A move carries every record over, expired ones included.
        assert.deepEqual(
          (yield* store.listForMove).map((agent) => agent.threadId),
          ["other", "moved"],
        );
        const count = countWork(file);
        const revision = sql`SELECT revision FROM linked_agent_store`;
        const unchanged = yield* revision;
        const again = yield* count(store.replaceForMove("moving", "move", next, false));
        assert.strictEqual(again.writes, 0);
        assert.deepEqual(yield* revision, unchanged);
        const fenced = yield* Effect.flip(store.update("moved", (agent) => agent));
        assert.match(fenced.detail, /update agent/);
      }),
    );

  for (const kind of kinds)
    it.effect(
      `saves the same ${kind} records as the released versions over random operations`,
      () =>
        Effect.gen(function* () {
          const { open, saved, seed } = yield* setupFor(kind);
          const servers = [yield* open, yield* open];
          let state = 7;
          const random = (limit: number) => {
            state = (state * 1103515245 + 12345) % 2147483648;
            return Math.floor((state / 2147483648) * limit);
          };
          let model: readonly RemoteAgentRecord[] = [];
          let now = NOW;
          const save = (next: readonly RemoteAgentRecord[]) => {
            const kept = next.filter(
              (agent) =>
                agent.waitId != null ||
                (agent.manager === true && agent.state === "settled") ||
                agent.endedAt === null ||
                now - Date.parse(agent.endedAt) < REMOTE_AGENT_RETENTION_MS,
            );
            model = decodeWhole(encodeWhole({ version: 1, agents: kept })).agents;
          };
          // Growing, shrinking, reordered, repeated and empty lists of received results.
          const results = (): Partial<RemoteAgentRecord> => {
            const receipts = Array.from({ length: random(6) }, () => `r${random(8)}`);
            const ids = random(4) === 0 ? receipts : [...new Set(receipts)];
            const placed = ids.filter(() => random(2) === 0);
            const placement = {
              threadId: "child",
              machineId: "mini",
              peerProjectId: "peer",
              createdAt: iso(now),
              peerCreatedAt: iso(now),
            };
            return {
              resultReceipts: ids,
              resultAssignments: Object.fromEntries(
                ids.map((id) => [id, { assignment: `"${random(3)}"`, child: "c" as never }]),
              ),
              resultPlacements: Object.fromEntries(placed.map((id) => [id, placement])),
            };
          };
          const values = (): Partial<RemoteAgentRecord> => {
            const ended = random(3) === 0;
            return {
              title: `"${random(9)}" \u2028 \ud83d\ude00 \ud800 \\`,
              ...(ended
                ? { state: "settled", endedAt: iso(now) }
                : { state: "open", endedAt: null }),
              ...(random(4) === 0 ? { manager: true } : {}),
              ...(random(4) === 0 ? { waitId: random(2) ? "wait" : null } : {}),
              ...(random(3) === 0
                ? {
                    resultAssignments: {
                      b: { assignment: "x", child: "c" as never },
                      1: { child: "d" as never, assignment: "y" },
                    },
                  }
                : {}),
              ...(random(3) === 0 ? results() : {}),
              queuedSends: Array.from({ length: random(3) }, (_, index) => ({
                text: "Continue\n",
                messageId: `m${index}`,
                queuedAt: iso(now),
                replyTo: "coordinator",
              })),
            };
          };
          for (let step = 0; step < 600; step++) {
            const { store } = servers[random(2)]!;
            const id = `a${random(12)}`;
            const existing = model.find((agent) => agent.threadId === id);
            const change = random(3) === 0 ? {} : values();
            switch (random(6)) {
              case 0:
              case 1: {
                const next = record(id, values());
                yield* store.put(next);
                save([...model.filter((agent) => agent.threadId !== id), next]);
                break;
              }
              case 2:
                yield* store.remove(id);
                if (existing) save(model.filter((agent) => agent !== existing));
                break;
              case 3:
                now += random(3 * 24 * 60 * 60 * 1000);
                yield* TestClock.setTime(now);
                break;
              default:
                yield* store.update(id, (agent) => ({ ...agent, ...change }));
                if (existing)
                  save(
                    model.map((agent) => (agent === existing ? { ...agent, ...change } : agent)),
                  );
            }
            if (kind === "file" && step === 300) seed(model);
            assert.deepEqual(yield* store.list, model);
            if (step > 20)
              assert.strictEqual(yield* saved(store), encodeWhole({ version: 1, agents: model }));
          }
        }),
    );
});

const LEFTOVER = "remote-agents.json.4242.1766664000000.tmp";
const cleanupFailed = /could not remove leftover/;
/** Starts a store and returns it with the cleanup warnings it logged. */
const startWithWarnings = <A, E, R>(start: Effect.Effect<A, E, R>) => {
  const warnings: string[] = [];
  const logger = Logger.make(({ message }) => {
    const parts = Array.isArray(message) ? message : [message];
    if (cleanupFailed.test(String(parts[0]))) warnings.push(String(parts[1]?.path));
  });
  return start.pipe(
    Effect.map((started) => ({ started, warnings })),
    Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
  );
};

/** A second server whose database is open, ready to start its store without any async work. */
const secondServer = Effect.fn(function* (baseDir: string) {
  const config = ServerConfig.layerTest(process.cwd(), baseDir);
  const context = yield* Layer.build(layerConfig.pipe(Layer.provideMerge(config)));
  // Give up on a held write lock at once. The tests hold it until the start returns.
  yield* Context.get(context, SqlClient.SqlClient)`PRAGMA busy_timeout = 0`;
  return startWithWarnings(Layer.build(RemoteAgentStoreLive).pipe(Effect.provideContext(context)));
});

it.layer(NodeServices.layer)("RemoteAgentStore leftovers", (it) => {
  it.effect("removes leftover temp files at start and nothing else", () =>
    Effect.gen(function* () {
      const { file, stateDir, open, contents, seed } = yield* setup;
      seed([record("a")]);
      const saved = contents();
      const second = "remote-agents.json.7.1.tmp";
      for (const name of [LEFTOVER, second]) NodeFS.writeFileSync(`${stateDir}/${name}`, "{");
      const lookAlikes = [
        "remote-agents.json.unreadable",
        "remote-agents.json.tmp",
        "remote-agents.json.42.tmp",
        "remote-agents.json.42.x1.tmp",
        "remote-agents.json.-42.1.tmp",
        "remote-agents.json.42.1.2.tmp",
        "remote-agents.json.42.1.tmp.unreadable",
        "remote-agents.json.42.1.copy.tmp",
        "remote-agentsXjson.42.1.tmp",
        "old-remote-agents.json.42.1.tmp",
        "other.json.42.1.tmp",
      ];
      for (const name of lookAlikes) NodeFS.writeFileSync(`${stateDir}/${name}`, name);
      const folder = `${file}.42.2.tmp`;
      NodeFS.mkdirSync(folder);
      NodeFS.writeFileSync(`${folder}/${LEFTOVER}`, "inside");
      const target = `${stateDir}/link-target`;
      NodeFS.writeFileSync(target, "target");
      NodeFS.symlinkSync(target, `${file}.42.3.tmp`);
      NodeFS.symlinkSync(`${stateDir}/missing`, `${file}.42.4.tmp`);

      const { started, warnings } = yield* startWithWarnings(open);
      const names = NodeFS.readdirSync(stateDir);
      assert.notInclude(names, LEFTOVER);
      assert.notInclude(names, second);
      for (const name of lookAlikes)
        assert.strictEqual(NodeFS.readFileSync(`${stateDir}/${name}`, "utf8"), name);
      assert.strictEqual(NodeFS.readFileSync(`${folder}/${LEFTOVER}`, "utf8"), "inside");
      assert.strictEqual(NodeFS.readFileSync(target, "utf8"), "target");
      assert.isTrue(NodeFS.lstatSync(`${file}.42.3.tmp`).isSymbolicLink());
      assert.isTrue(NodeFS.lstatSync(`${file}.42.4.tmp`).isSymbolicLink());
      assert.strictEqual(contents(), saved);
      assert.deepEqual(warnings, []);
      assert.strictEqual((yield* started.store.list).length, 1);
    }),
  );

  it.effect("keeps the temp file of a server that is in the middle of a save", () =>
    Effect.gen(function* () {
      const { baseDir, file, stateDir, open, contents } = yield* setup;
      const first = yield* open;
      yield* first.store.put(record("a", { title: "Before" }));
      const start = yield* secondServer(baseDir);
      const temps = () => NodeFS.readdirSync(stateDir).filter((name) => name.endsWith(".tmp"));

      // The second server pauses at its first operation. The first server's save then runs the
      // whole start between writing its temp file and moving it into place.
      const steps: (() => void)[] = [];
      let paused = false;
      const pauseAtStart: Scheduler.Scheduler = {
        executionMode: "async",
        shouldYield: () => !paused && (paused = true),
        makeDispatcher: () => ({ scheduleTask: (task) => void steps.push(task), flush: () => {} }),
      };
      const starting = yield* start.pipe(
        Effect.provideService(Scheduler.Scheduler, pauseAtStart),
        Effect.forkChild({ startImmediately: true }),
      );
      assert.isTrue(paused);
      assert.isUndefined(starting.pollUnsafe());

      const saves: { before: string[]; after: string[]; started: boolean }[] = [];
      replaceFs("renameSync", (original) => (from, to) => {
        if (to === file) {
          const before = temps();
          while (steps.length > 0) steps.shift()!();
          saves.push({ before, after: temps(), started: starting.pollUnsafe() !== undefined });
        }
        original(from, to);
      });
      yield* first.store.update("a", (agent) => ({ ...agent, title: "After" }));
      const temp = `remote-agents.json.${process.pid}.${NOW}.tmp`;
      assert.deepEqual(saves, [{ before: [temp], after: [temp], started: true }]);
      assert.deepEqual((yield* Fiber.join(starting)).warnings, [stateDir]);
      assert.strictEqual(decodeWhole(contents()).agents[0]!.title, "After");
      assert.deepEqual(temps(), []);
    }),
  );

  it.effect("starts and removes the others when one leftover cannot be deleted", () =>
    Effect.gen(function* () {
      const { file, stateDir, open } = yield* setup;
      const stuck = `${file}.1.1.tmp`;
      for (const path of [stuck, `${stateDir}/${LEFTOVER}`]) NodeFS.writeFileSync(path, "{");
      replaceFs("rmSync", (original) => (path, options) => {
        if (path === stuck) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        original(path, options);
      });
      const { started, warnings } = yield* startWithWarnings(open);
      assert.deepEqual(warnings, [stuck]);
      assert.isTrue(NodeFS.existsSync(stuck));
      assert.isFalse(NodeFS.existsSync(`${stateDir}/${LEFTOVER}`));
      yield* started.store.put(record("a"));
      assert.strictEqual((yield* started.store.list).length, 1);
    }),
  );

  it.effect("starts when the cleanup cannot commit", () =>
    Effect.gen(function* () {
      const { baseDir, stateDir } = yield* setup;
      const start = yield* secondServer(baseDir);
      NodeFS.writeFileSync(`${stateDir}/${LEFTOVER}`, "{");
      let failures = 0;
      const run = NodeSqlite.StatementSync.prototype.run;
      vi.spyOn(NodeSqlite.StatementSync.prototype, "run").mockImplementation(function (
        this: NodeSqlite.StatementSync,
        ...params: unknown[]
      ) {
        if (this.sourceSQL === "COMMIT" && failures++ === 0) throw new Error("disk I/O error");
        return Reflect.apply(run, this, params);
      } as never);
      const { warnings } = yield* start;
      assert.strictEqual(failures, 1);
      assert.deepEqual(warnings, [stateDir]);
    }),
  );

  it.effect("starts when the folder cannot be listed", () =>
    Effect.gen(function* () {
      const { stateDir, open } = yield* setup;
      replaceFs(
        "readdirSync",
        (original) =>
          ((...args: Parameters<typeof original>) => {
            if (args[0] === stateDir) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
            return original(...args);
          }) as typeof original,
      );
      const { started, warnings } = yield* startWithWarnings(open);
      assert.deepEqual(warnings, [stateDir]);
      yield* started.store.put(record("a"));
      assert.strictEqual((yield* started.store.list).length, 1);
    }),
  );

  it.effect("only lists the folder when there is nothing to remove", () =>
    Effect.gen(function* () {
      const { baseDir, file, stateDir, open, seed } = yield* setup;
      seed([record("a")]);
      const first = yield* open;
      const start = yield* secondServer(baseDir);
      const calls: string[] = [];
      for (const name of ["readdirSync", "lstatSync", "readFileSync", "rmSync"] as const)
        replaceFs(
          name,
          (original) =>
            ((...args: unknown[]) => {
              if (String(args[0]).startsWith(stateDir)) calls.push(`${name} ${args[0]}`);
              return (original as (...args: unknown[]) => unknown)(...args);
            }) as never,
        );
      // Another server holds the write lock, so needing it here would fail and be logged.
      const { warnings } = yield* first.sql.withTransaction(
        first.sql`UPDATE project_move_fences SET move_id=move_id WHERE 0`.pipe(
          Effect.andThen(start),
        ),
      );
      assert.deepEqual(warnings, []);
      assert.deepEqual(calls, [`readdirSync ${stateDir}`]);
      assert.isTrue(NodeFS.existsSync(file));
    }),
  );
});

const helper = NodeURL.fileURLToPath(
  new URL("./remoteAgentStoreWriter.testHelper.ts", import.meta.url),
);
/** Runs a writer process and kills it once it has acknowledged `kill` saves, plus a random moment. */
const runWriter = (baseDir: string, name: string, kill: number, kind: Kind) =>
  new Promise<Map<string, number>>((resolve, reject) => {
    const child = NodeChildProcess.spawn(process.execPath, [helper, baseDir, name, kind], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const lines: string[] = [];
    let output = "";
    let errors = "";
    let killed = false;
    child.stderr.on("data", (chunk) => (errors += chunk));
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const parts = output.split("\n");
      output = parts.pop()!;
      // Startup logs share stdout.
      lines.push(...parts.filter((line) => /^(own-[ab]|shared) \d+$/.test(line)));
      if (killed || lines.length < kill) return;
      killed = true;
      setTimeout(() => child.kill("SIGKILL"), Math.random() * 8);
    });
    child.on("error", reject);
    child.on("close", () =>
      killed
        ? resolve(new Map(lines.map((line) => [line.split(" ")[0]!, Number(line.split(" ")[1])])))
        : reject(new Error(`The writer stopped by itself: ${errors}`)),
    );
  });

// CP_STORE_KILL_ROUNDS raises the number of kills for a longer local run.
const rounds = Number(process.env.CP_STORE_KILL_ROUNDS ?? 6);
it.live.each(kinds)(
  "keeps every acknowledged save when servers sharing the %s are killed",
  (kind) =>
    Effect.gen(function* () {
      const { baseDir, open, saved, seed } = yield* setupFor(kind);
      const large = "Queued work. ".repeat(4_000);
      const queuedSends = [
        { messageId: "m", text: large, replyTo: "coordinator", queuedAt: iso(NOW) },
      ];
      seed([
        ...["own-a", "own-b", "shared"].map((id) => record(id, { title: "0" })),
        ...Array.from({ length: 20 }, (_, index) => record(`big-${index}`, { queuedSends })),
      ]);
      // Create the database first. Two processes creating it at once can fail before any save.
      const { store } = yield* open;
      let killed = 0;
      let shared = 0;
      for (let round = 0; round < rounds; round++) {
        const acknowledged = yield* Effect.promise(() =>
          Promise.all(["a", "b"].map((name) => runWriter(baseDir, name, 2 + (round % 7), kind))),
        );
        killed += acknowledged.length;
        const agents = new Map(
          decodeWhole(yield* saved(store)).agents.map((agent) => [agent.threadId, agent] as const),
        );
        assert.strictEqual(agents.size, 23);
        assert.strictEqual(agents.get("big-7")!.queuedSends[0]!.text, large);
        for (const [index, name] of ["a", "b"].entries())
          assert.isAtLeast(
            Number(agents.get(`own-${name}`)!.title),
            acknowledged[index]!.get(`own-${name}`)!,
          );
        const current = Number(agents.get("shared")!.title);
        assert.isAtLeast(current, Math.max(shared, ...acknowledged.map((a) => a.get("shared")!)));
        shared = current;
      }
      assert.strictEqual(killed, rounds * 2);
      assert.strictEqual((yield* store.list).length, 23);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, TestClock.layer()))),
  60_000,
);
