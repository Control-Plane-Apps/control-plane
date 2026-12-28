import { ThreadId } from "@cp/contracts";
import { SqlitePersistenceMemory, layerConfig } from "../persistence/Layers/Sqlite.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as NodeCrypto from "node:crypto";

import * as ServerConfig from "../config.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../orchestration/Layers/ProjectionSnapshotQuery.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ThreadBackgroundLiveness from "../orchestration/ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../orchestration/ThreadPlanProgress.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import {
  REMOTE_AGENT_RETENTION_MS,
  RemoteAgentRecord,
  RemoteAgentStore,
  RemoteAgentStoreLive,
  remoteAgentStoreLayer,
  type RemoteAgentStoreShape,
} from "./RemoteAgentStore.ts";

const NOW = Date.parse("2026-09-29T12:00:00.000Z");
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const DAY_MS = 24 * 60 * 60 * 1000;

const record = (
  threadId: string,
  overrides: Partial<RemoteAgentRecord> = {},
): RemoteAgentRecord => ({
  threadId,
  machineId: "env-mini",
  machineLabel: "Mac Mini",
  peerProjectId: "peer-project",
  homeProjectId: "home-project",
  title: `Agent ${threadId}`,
  creatorThreadId: "coordinator",
  runtimeMode: "approval-required",
  createdAt: iso(NOW - DAY_MS),
  state: "open",
  endedAt: null,
  inFlight: null,
  queuedSends: [],
  lastPhase: "idle",
  lastActivityAt: null,
  ...overrides,
});

/** What every store must do, whether the records are in the file or in the database. */
const stores = [
  { kind: "file", layer: RemoteAgentStoreLive, sqlite: SqlitePersistenceMemory },
  { kind: "database", layer: remoteAgentStoreLayer({ switchOn: true }), sqlite: layerConfig },
] as const;

/** A store over a fixed base dir, so a second instance re-reads the same records. */
const withStore = <A, E>(
  baseDir: string,
  body: (store: RemoteAgentStoreShape) => Effect.Effect<A, E>,
  { layer, sqlite }: (typeof stores)[number] = stores[0],
) =>
  Effect.gen(function* () {
    const store = yield* RemoteAgentStore;
    return yield* body(store);
  }).pipe(
    Effect.provide(
      layer.pipe(
        Layer.provide(sqlite),
        Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
      ),
    ),
  );

/** A temp base dir, its state dir and the store file path. */
const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "cp-remote-agent-store-test-" });
  const stateDir = yield* ServerConfig.ServerConfig.pipe(
    Effect.map((config) => config.stateDir),
    Effect.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
  );
  yield* TestClock.setTime(NOW);
  return { fs, baseDir, stateDir, filePath: path.join(stateDir, "remote-agents.json") };
});

const decodeFile = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ version: Schema.Literal(1), agents: Schema.Array(RemoteAgentRecord) }),
  ),
);

it.layer(NodeServices.layer)("RemoteAgentStore", (it) => {
  it.effect("starts empty without a file", () =>
    Effect.gen(function* () {
      const { fs, baseDir, filePath } = yield* setup;
      const listed = yield* withStore(baseDir, (store) => store.list);
      assert.deepEqual(listed, []);
      assert.isFalse(yield* fs.exists(filePath));
    }),
  );

  for (const storage of stores)
    it.effect(
      `serializes ${storage.kind} updates from separate runtimes and preserves immutable agent identities`,
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const { baseDir } = yield* setup;
            const open = () =>
              Layer.build(
                storage.layer.pipe(
                  Layer.provide(layerConfig),
                  Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
                ),
              ).pipe(Effect.map((ctx) => Context.get(ctx, RemoteAgentStore)));
            const first = yield* open(),
              second = yield* open();
            assert.deepEqual(yield* first.list, []);
            assert.deepEqual(yield* second.list, []);
            yield* first.put(record("first"));
            yield* second.put(record("second", { homeProjectId: "another-project" }));
            const rename = yield* Effect.flip(
              first.update("first", (agent) => ({ ...agent, threadId: "second" })),
            );
            assert.match(rename.detail, /preserve its thread/);
            yield* second.update("second", (agent) => ({ ...agent, title: "New title" }));
            yield* first.put(record("third"));
            assert.deepEqual(
              (yield* first.listForMove).map((agent) => [agent.threadId, agent.title]),
              [
                ["first", record("first").title],
                ["second", "New title"],
                ["third", record("third").title],
              ],
            );
            assert.deepEqual(yield* second.list, yield* first.list);
          }),
        ),
    );

  for (const storage of stores)
    it.effect(`puts, gets, lists, updates and removes records in the ${storage.kind}`, () =>
      Effect.gen(function* () {
        const { baseDir } = yield* setup;
        yield* withStore(
          baseDir,
          (store) =>
            Effect.gen(function* () {
              yield* store.put(record("a"));
              yield* store.put(record("b", { state: "pending" }));
              assert.deepEqual(
                (yield* store.list).map((r) => r.threadId),
                ["a", "b"],
              );
              assert.deepEqual(yield* store.get("a"), Option.some(record("a")));
              assert.isTrue(Option.isNone(yield* store.get("missing")));

              // put replaces a record with the same thread id instead of adding one.
              yield* store.put(record("a", { title: "Renamed" }));
              assert.strictEqual((yield* store.list).length, 2);
              assert.strictEqual(Option.getOrThrow(yield* store.get("a")).title, "Renamed");

              const updated = yield* store.update("b", (r) => ({
                ...r,
                state: "open",
                lastPhase: "running",
              }));
              assert.deepEqual(
                updated,
                Option.some(record("b", { state: "open", lastPhase: "running" })),
              );
              assert.strictEqual(Option.getOrThrow(yield* store.get("b")).lastPhase, "running");

              yield* store.remove("a");
              yield* store.remove("never-there");
              assert.deepEqual(
                (yield* store.list).map((r) => r.threadId),
                ["b"],
              );
            }),
          storage,
        );
      }),
    );

  it.effect("drops the unconfirmed start time when a record ends", () =>
    Effect.gen(function* () {
      const { fs, baseDir, filePath } = yield* setup;
      const pending = record("a", { state: "pending", startUnconfirmedAt: iso(NOW) });
      yield* withStore(baseDir, (store) =>
        Effect.gen(function* () {
          yield* store.put(pending);
          assert.deepEqual(yield* store.get("a"), Option.some(pending));
          const ended = record("a", { state: "settled", endedAt: iso(NOW) });
          assert.deepEqual(
            yield* store.update("a", (current) => ({
              ...current,
              state: "settled",
              endedAt: iso(NOW),
            })),
            Option.some(ended),
          );
          assert.deepEqual(yield* store.list, [ended]);
        }),
      );
      assert.notInclude(yield* fs.readFileString(filePath), "startUnconfirmedAt");
    }),
  );

  it.effect("update on a missing record returns none and writes nothing", () =>
    Effect.gen(function* () {
      const { fs, baseDir, filePath } = yield* setup;
      let called = false;
      const result = yield* withStore(baseDir, (store) =>
        store.update("missing", (r) => {
          called = true;
          return r;
        }),
      );
      assert.isTrue(Option.isNone(result));
      assert.isFalse(called);
      assert.isFalse(yield* fs.exists(filePath));
    }),
  );

  it.effect("writes a decodable file that a fresh store instance reads back", () =>
    Effect.gen(function* () {
      const { fs, baseDir, stateDir, filePath } = yield* setup;
      const inFlight = {
        messageId: "cp-remote:req-1",
        replyTo: "coordinator",
        sentAt: iso(NOW - 1_000),
        baselineTurnId: null,
        suppressed: false,
      };
      const queued = {
        capacityDeferred: true as const,
        managedOneOff: true,
        managedPeerCreatedAt: iso(NOW - DAY_MS),
        managedMachineId: "env-mini",
        managedPeerProjectId: "peer-project",
        managedManagerCreatedAt: iso(NOW - 2 * DAY_MS),
        managedManagerPeerCreatedAt: iso(NOW - 2 * DAY_MS + 500),
        managedManagerMachineId: "manager-machine",
        managedManagerPeerProjectId: "manager-project",
        messageId: "cp-remote:req-2",
        text: "Then run the tests",
        replyTo: "coordinator",
        queuedAt: iso(NOW),
      };
      const full = record("a", {
        inFlight,
        queuedSends: [queued],
        resultReceipts: ["result-1", "result-2"],
        recoveredRequestId: "cp-remote:req-1",
        statusFollowUp: {
          assignment: "root",
          coordinator: "coordinator",
          requestId: "cp-remote-send:a:followup",
          replyPath: [ThreadId.make("coordinator")],
        },
        resultAssignments: { "result-1": { assignment: "root", child: ThreadId.make("reviewer") } },
        lastPhase: "running",
        peerReceipts: [
          {
            messageId: "cp-remote-send:a:peer:refused",
            senderThreadId: "peer",
            text: "Run tests",
            refusal: "The linked machine refused the command.",
          },
        ],
      });
      yield* withStore(baseDir, (store) =>
        Effect.gen(function* () {
          yield* store.put(full);
          yield* store.put(record("b"));
          yield* store.remove("b");
        }),
      );

      const onDisk = decodeFile(yield* fs.readFileString(filePath));
      assert.deepEqual(onDisk, { version: 1, agents: [full] });
      // Atomic writes leave no temp files next to the store.
      assert.deepEqual(
        (yield* fs.readDirectory(stateDir)).filter((name) => name.startsWith("remote-agents.json")),
        ["remote-agents.json"],
      );

      const reread = yield* withStore(baseDir, (store) => store.list);
      assert.deepEqual(reread, [full]);
    }),
  );

  const legacySend = {
    messageId: "cp-remote:req-legacy",
    text: "Continue",
    replyTo: "coordinator",
    queuedAt: iso(NOW),
  };

  it.effect("reopens legacy queued sends without inventing management or receipt fields", () =>
    Effect.gen(function* () {
      const { fs, baseDir, filePath } = yield* setup;
      const legacy = record("legacy", { queuedSends: [legacySend] });
      yield* fs.writeFileString(filePath, encodeJson({ version: 1, agents: [legacy] }));
      yield* withStore(baseDir, (store) => store.put(record("new")));
      assert.deepEqual(
        yield* withStore(baseDir, (store) => store.get("legacy")),
        Option.some(legacy),
      );
    }),
  );

  it.effect(
    "refuses malformed result receipts and managed send fields without rewriting the file",
    () =>
      Effect.gen(function* () {
        const { fs, baseDir, filePath } = yield* setup;
        const original = record("worker", { queuedSends: [legacySend] });
        const invalid = [
          { ...original, resultReceipts: "result-1" },
          { ...original, resultReceipts: ["result-1", 2] },
          ...[
            { managedOneOff: "true" },
            { managedPeerCreatedAt: 123 },
            { managedMachineId: false },
            { managedPeerProjectId: null },
            { managedManagerCreatedAt: 123 },
            { managedManagerPeerCreatedAt: false },
            { managedManagerMachineId: null },
            { managedManagerPeerProjectId: [] },
          ].map((fields) => ({ ...original, queuedSends: [{ ...legacySend, ...fields }] })),
        ];
        for (const agent of invalid) {
          const contents = encodeJson({ version: 1, agents: [agent] });
          yield* fs.writeFileString(filePath, contents);
          const error = yield* withStore(baseDir, (store) => Effect.flip(store.listForMove));
          assert.match(error.detail, /unreadable/);
          assert.strictEqual(yield* fs.readFileString(filePath), contents);
        }
      }),
  );

  for (const storage of stores)
    it.effect(
      `prunes settled and lost records older than the retention on the next ${storage.kind} write`,
      () =>
        Effect.gen(function* () {
          const { fs, baseDir, filePath } = yield* setup;
          const expired = iso(NOW - REMOTE_AGENT_RETENTION_MS - 1);
          const recent = iso(NOW - REMOTE_AGENT_RETENTION_MS + 60_000);
          const seeded = [
            record("held", { state: "settled", endedAt: expired, waitId: "held:1234" }),
            record("manager", { state: "settled", manager: true, endedAt: expired }),
            record("old-settled", { state: "settled", endedAt: expired }),
            record("old-lost", { state: "lost", endedAt: iso(NOW - 30 * DAY_MS) }),
            record("new-settled", { state: "settled", endedAt: recent }),
            record("open", { createdAt: iso(NOW - 60 * DAY_MS) }),
          ];
          yield* fs.writeFileString(filePath, encodeJson({ version: 1, agents: seeded }));

          yield* withStore(
            baseDir,
            (store) =>
              Effect.gen(function* () {
                // Reading does not prune; the next write does.
                assert.strictEqual((yield* store.list).length, 6);
                yield* store.put(record("fresh"));
                assert.deepEqual(
                  (yield* store.list).map((r) => r.threadId),
                  ["held", "manager", "new-settled", "open", "fresh"],
                );
              }),
            storage,
          );
          if (storage.kind === "database") return;
          assert.deepEqual(
            decodeFile(yield* fs.readFileString(filePath)).agents.map((r) => r.threadId),
            ["held", "manager", "new-settled", "open", "fresh"],
          );
        }),
    );

  it.effect("sets an unreadable file aside and starts empty", () =>
    Effect.gen(function* () {
      const { fs, baseDir, filePath } = yield* setup;
      yield* fs.writeFileString(filePath, "{ not json");

      const strictFailure = yield* withStore(baseDir, (store) => Effect.flip(store.listForMove));
      assert.match(strictFailure.detail, /unreadable/);
      assert.strictEqual(yield* fs.readFileString(filePath), "{ not json");
      const listed = yield* withStore(baseDir, (store) => store.list);
      assert.deepEqual(listed, []);
      assert.isFalse(yield* fs.exists(filePath));
      const legacyFailure = yield* withStore(baseDir, (store) => Effect.flip(store.listForMove));
      assert.match(legacyFailure.detail, /unreadable/);

      assert.strictEqual(yield* fs.readFileString(`${filePath}.unreadable`), "{ not json");

      // A file from a newer build with an unknown version is set aside too.
      yield* fs.writeFileString(filePath, encodeJson({ version: 2, agents: [] }));
      yield* withStore(baseDir, (store) =>
        Effect.gen(function* () {
          assert.deepEqual(yield* store.list, []);
          yield* store.put(record("a"));
        }),
      );
      assert.deepEqual(
        decodeFile(yield* fs.readFileString(filePath)).agents.map((r) => r.threadId),
        ["a"],
      );
      assert.strictEqual(
        yield* fs.readFileString(`${filePath}.unreadable`),
        encodeJson({ version: 2, agents: [] }),
      );
    }),
  );
});

it.live(
  "keeps thread and shell reads responsive while a registry write meets a busy thread pool",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({
          prefix: "cp-remote-agent-store-pool-",
        });
        // The registry and the reads behind subscribeShell, subscribeThread and the
        // thread GET share the server's one SQLite connection, as in production.
        const services = yield* Layer.build(
          Layer.mergeAll(
            RemoteAgentStoreLive.pipe(
              Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
            ),
            OrchestrationProjectionSnapshotQueryLive.pipe(
              Layer.provide(ThreadBackgroundLiveness.layer),
              Layer.provide(ThreadPlanProgress.layer),
              Layer.provide(RepositoryIdentityResolver.layer),
            ),
          ).pipe(Layer.provideMerge(SqlitePersistenceMemory)),
        );
        const store = Context.get(services, RemoteAgentStore);
        const snapshots = Context.get(services, ProjectionSnapshotQuery);
        yield* store.put(record("warm"));
        const reads = Effect.all([
          snapshots.getShellSnapshot(),
          snapshots.getThreadDetailSnapshot(ThreadId.make("warm")),
        ]);
        yield* reads;
        // Occupy every libuv pool thread for about two seconds, as slow DNS or a
        // stalled disk would, then write the registry under the SQLite lock.
        const probe = performance.now();
        NodeCrypto.pbkdf2Sync("x", "y", 20_000, 64, "sha512");
        const iterations = Math.ceil((20_000 * 2_000) / Math.max(1, performance.now() - probe));
        const threads = Number(process.env.UV_THREADPOOL_SIZE ?? 4);
        const busy = Promise.all(
          Array.from(
            { length: threads },
            () =>
              new Promise((resolve) =>
                NodeCrypto.pbkdf2("x", "y", iterations, 64, "sha512", resolve),
              ),
          ),
        );
        const write = yield* store.put(record("during")).pipe(Effect.forkChild);
        yield* Effect.sleep("50 millis");
        const started = performance.now();
        yield* reads;
        const readMs = performance.now() - started;
        yield* Effect.promise(() => busy);
        yield* Fiber.join(write);
        assert.isBelow(readMs, 500);
        assert.isTrue(Option.isSome(yield* store.get("during")));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
