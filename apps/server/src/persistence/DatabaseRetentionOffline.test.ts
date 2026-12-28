// @effect-diagnostics nodeBuiltinImport:off - tests seed and inspect sqlite files directly.
// @effect-diagnostics globalDate:off - rows are seeded relative to the real clock the CLI sweeps with.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { Command } from "effect/unstable/cli";
import { describe, expect } from "vite-plus/test";

import * as NetService from "@cp/shared/Net";
import { dbPruneCommand } from "../cli/dbPrune.ts";
import { ServerConfig } from "../config.ts";
import { ORCHESTRATION_PROJECTOR_NAMES } from "../orchestration/Layers/ProjectionPipeline.ts";
import {
  DatabaseRetention,
  DatabaseRetentionLive,
  type DatabaseRetentionSweepResult,
  emptyDeletedRows,
  nextSweepBatchRows,
  nextSweepDelayMs,
} from "./DatabaseRetention.ts";
import {
  makeOfflineDatabaseRetentionLayer,
  OfflinePruneDatabaseInUseError,
  runOfflinePrune,
} from "./DatabaseRetentionOffline.ts";
import {
  DEFAULT_DATABASE_RETENTION_POLICY,
  MAX_DATABASE_RETENTION_BATCH_ROWS,
  resolveDatabaseRetentionPolicy,
} from "./DatabaseRetentionPolicy.ts";
import { ATTACHMENT_CLEANUP_PROJECTOR_NAME } from "./DatabaseRetentionState.ts";
import { makeSqlitePersistenceLive } from "./Layers/Sqlite.ts";

const DAY = 86_400_000;
// Seeded relative to the real clock because the CLI tests sweep with it.
const now = new Date();
const iso = (ms: number) => new Date(ms).toISOString();
const oldMs = now.getTime() - 20 * DAY;
const recentMs = now.getTime() - DAY;

const makeHome = (prefix: string) => {
  const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  const stateDir = NodePath.join(baseDir, "userdata");
  NodeFS.mkdirSync(stateDir, { recursive: true });
  return { baseDir, stateDir, dbPath: NodePath.join(stateDir, "state.sqlite") };
};

const migrate = (dbPath: string) =>
  Effect.void.pipe(
    Effect.provide(makeSqlitePersistenceLive(dbPath).pipe(Layer.provideMerge(NodeServices.layer))),
  );

/** Live, archived and soft-deleted threads with old and recent events, receipts and activities. */
const seed = (dbPath: string) => {
  const db = new NodeSqlite.DatabaseSync(dbPath);
  db.exec("BEGIN");
  db.prepare(
    `INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
     VALUES ('project-1', 'P', '/tmp/offline-prune-project', '[]', ?, ?)`,
  ).run(iso(oldMs), iso(oldMs));
  const threads = [
    { id: "thread-live", deletedAt: null, archivedAt: null, old: 120, recent: 15 },
    { id: "thread-arch", deletedAt: null, archivedAt: iso(oldMs), old: 60, recent: 0 },
    { id: "thread-del", deletedAt: iso(oldMs), archivedAt: null, old: 40, recent: 0 },
  ];
  const insThread = db.prepare(
    `INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at, deleted_at, archived_at)
     VALUES (?, 'project-1', 'T', ?, ?, ?, ?)`,
  );
  const insEvent = db.prepare(
    `INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, stream_version, event_type,
       occurred_at, command_id, actor_kind, payload_json, metadata_json)
     VALUES (?, 'thread', ?, ?, ?, ?, ?, 'server', ?, '{}')`,
  );
  const insReceipt = db.prepare(
    `INSERT INTO orchestration_command_receipts (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status)
     VALUES (?, 'thread', ?, ?, ?, 'accepted')`,
  );
  const insActivity = db.prepare(
    `INSERT INTO projection_thread_activities (activity_id, thread_id, tone, kind, summary, payload_json, created_at, sequence)
     VALUES (?, ?, 'info', 'tool.completed', 's', '{}', ?, ?)`,
  );
  let seq = 0;
  for (const thread of threads) {
    insThread.run(thread.id, iso(oldMs), iso(recentMs), thread.deletedAt, thread.archivedAt);
    for (let i = 0; i < thread.old + thread.recent; i += 1) {
      seq += 1;
      const at = iso(i < thread.old ? oldMs + i * 1000 : recentMs + i * 1000);
      const type = i === 0 ? "thread.created" : "thread.activity-appended";
      insEvent.run(
        `evt-${seq}`,
        thread.id,
        i + 1,
        type,
        at,
        `cmd-${seq}`,
        JSON.stringify({ activity: { id: `act-${seq}`, kind: "tool.completed" } }),
      );
      insReceipt.run(`cmd-${seq}`, thread.id, at, seq);
      if (i % 3 === 0) insActivity.run(`act-${seq}`, thread.id, at, seq);
    }
  }
  // A protected receipt is never deleted.
  insReceipt.run("cp-agent-create:keep", "thread-live", iso(oldMs), 1);
  const insState = db.prepare(
    `INSERT INTO projection_state (projector, last_applied_sequence, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(projector) DO UPDATE SET last_applied_sequence = excluded.last_applied_sequence`,
  );
  for (const name of [
    ...Object.values(ORCHESTRATION_PROJECTOR_NAMES),
    ATTACHMENT_CLEANUP_PROJECTOR_NAME,
  ]) {
    insState.run(name, seq, iso(now.getTime()));
  }
  db.exec("COMMIT");
  db.close();
};

const snapshotRows = (dbPath: string) => {
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  const column = (query: string) =>
    db
      .prepare(query)
      .all()
      .map((row) => Object.values(row)[0]);
  const snapshot = {
    events: column("SELECT sequence FROM orchestration_events ORDER BY sequence"),
    receipts: column("SELECT command_id FROM orchestration_command_receipts ORDER BY command_id"),
    activities: column("SELECT activity_id FROM projection_thread_activities ORDER BY activity_id"),
    threads: column("SELECT thread_id FROM projection_threads ORDER BY thread_id"),
    history: column("SELECT thread_id FROM thread_provider_history_index ORDER BY thread_id"),
  };
  db.close();
  return snapshot;
};

const configFor = (home: ReturnType<typeof makeHome>) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    return { ...config, dbPath: home.dbPath };
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(home.baseDir, home.baseDir).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );

const sweepResult = (
  overrides: Partial<DatabaseRetentionSweepResult>,
): DatabaseRetentionSweepResult => ({
  enabled: true,
  skippedReason: null,
  blockedReasons: [],
  cutoffIso: now.toISOString(),
  safeMaxSequence: 0,
  prunedThroughSequenceBefore: 0,
  prunedThroughSequenceAfter: 0,
  ticksExecuted: 1,
  exhausted: false,
  moreToDelete: false,
  pinnedThreadCount: 0,
  softDeletedThreadsPurged: 0,
  archivedOrSettledThreadsCompacted: 0,
  liveThreadsCompacted: 0,
  providerHistoryRowsUpserted: 0,
  deletedRows: emptyDeletedRows(),
  strippedImportedTranscripts: 0,
  reclamation: {
    autoVacuumModeBefore: 0,
    autoVacuumModeAfter: 0,
    ranFullVacuum: false,
    fullVacuumSkippedReason: null,
    ranIncrementalVacuum: false,
    incrementalVacuumBatches: 0,
    ranWalCheckpoint: false,
  },
  ...overrides,
});

describe("DatabaseRetentionOffline", () => {
  it("uses backlog batches only while a backlog drains", () => {
    const policy = resolveDatabaseRetentionPolicy({ batchRows: 500, backlogBatchRows: 5_000 });
    const draining = sweepResult({ moreToDelete: true });
    const drained = sweepResult({ exhausted: true });
    const blocked = sweepResult({ skippedReason: "blocked_by_safety_fence", ticksExecuted: 0 });

    expect(nextSweepBatchRows(policy, draining)).toBe(5_000);
    expect(nextSweepDelayMs(policy, draining)).toBe(policy.backlogSweepIntervalMs);
    expect(nextSweepBatchRows(policy, drained)).toBe(500);
    expect(nextSweepDelayMs(policy, drained)).toBe(policy.sweepIntervalMs);
    expect(nextSweepBatchRows(policy, blocked)).toBe(500);
    expect(nextSweepBatchRows(policy, null)).toBe(500);
  });

  it("defaults to small steady batches, larger backlog batches, and caps both", () => {
    expect(DEFAULT_DATABASE_RETENTION_POLICY.batchRows).toBe(500);
    expect(DEFAULT_DATABASE_RETENTION_POLICY.backlogBatchRows).toBe(2_000);
    const capped = resolveDatabaseRetentionPolicy({ batchRows: 1e9, backlogBatchRows: 1e9 });
    expect(capped.batchRows).toBe(MAX_DATABASE_RETENTION_BATCH_ROWS);
    expect(capped.backlogBatchRows).toBe(MAX_DATABASE_RETENTION_BATCH_ROWS);
  });

  it.effect(
    "offline prune deletes exactly what the runtime sweep deletes, with large batches",
    () => {
      const runtimeHome = makeHome("cp-offline-runtime-");
      const offlineHome = makeHome("cp-offline-prune-");
      return Effect.gen(function* () {
        yield* migrate(runtimeHome.dbPath);
        seed(runtimeHome.dbPath);
        NodeFS.copyFileSync(runtimeHome.dbPath, offlineHome.dbPath);
        const before = snapshotRows(runtimeHome.dbPath);

        // Runtime: background sweeps with a small batch, drained to exhaustion.
        const runtimeConfig = yield* configFor(runtimeHome);
        const runtime = yield* Effect.gen(function* () {
          const retention = yield* DatabaseRetention;
          return yield* retention.runSweep({
            now,
            drainAll: true,
            skipReclamation: true,
            policyOverride: { batchRows: 7, batchPauseMs: 0, tickBudgetMs: 60_000 },
          });
        }).pipe(
          Effect.provide(
            DatabaseRetentionLive.pipe(
              Layer.provideMerge(makeSqlitePersistenceLive(runtimeHome.dbPath)),
              Layer.provide(Layer.succeed(ServerConfig, runtimeConfig)),
              Layer.provideMerge(NodeServices.layer),
            ),
          ),
        );
        expect(runtime.exhausted).toBe(true);

        // Offline: the same rules through the offline layer with 5,000-row batches.
        const offlineConfig = yield* configFor(offlineHome);
        const offline = yield* runOfflinePrune({
          dbPath: offlineHome.dbPath,
          batchRows: 5_000,
          vacuum: false,
          now,
        }).pipe(
          Effect.provide(
            makeOfflineDatabaseRetentionLayer({
              config: offlineConfig,
              dbPath: offlineHome.dbPath,
            }).pipe(Layer.provideMerge(NodeServices.layer)),
          ),
        );
        expect(offline.exhausted).toBe(true);
        expect(offline.skippedReason).toBeNull();

        const afterRuntime = snapshotRows(runtimeHome.dbPath);
        const afterOffline = snapshotRows(offlineHome.dbPath);
        expect(afterOffline).toEqual(afterRuntime);
        expect(offline.deletedRows.orchestrationEvents).toBe(
          runtime.deletedRows.orchestrationEvents,
        );
        // Something was actually pruned, and the window and protected rows survived.
        expect(afterOffline.events.length).toBeLessThan(before.events.length);
        expect(afterOffline.receipts).toContain("cp-agent-create:keep");
        expect(afterOffline.threads).not.toContain("thread-del");
        expect(afterOffline.events.length).toBeGreaterThanOrEqual(15);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            NodeFS.rmSync(runtimeHome.baseDir, { recursive: true, force: true });
            NodeFS.rmSync(offlineHome.baseDir, { recursive: true, force: true });
          }),
        ),
      );
    },
  );

  it.effect("refuses to run while another connection holds the database open", () => {
    const home = makeHome("cp-offline-busy-");
    return Effect.gen(function* () {
      yield* migrate(home.dbPath);
      seed(home.dbPath);
      const before = snapshotRows(home.dbPath);
      // An idle server: WAL mode, has read once, no open transaction.
      const holder = new NodeSqlite.DatabaseSync(home.dbPath);
      holder.exec("PRAGMA journal_mode = WAL");
      holder.prepare("SELECT COUNT(*) FROM orchestration_events").get();
      const config = yield* configFor(home);
      const exit = yield* runOfflinePrune({
        dbPath: home.dbPath,
        batchRows: 5_000,
        vacuum: false,
        now,
      }).pipe(
        Effect.provide(
          makeOfflineDatabaseRetentionLayer({ config, dbPath: home.dbPath }).pipe(
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
        Effect.exit,
      );
      holder.close();
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(String(exit.cause)).toContain("OfflinePruneDatabaseInUseError");
      }
      expect(snapshotRows(home.dbPath)).toEqual(before);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => NodeFS.rmSync(home.baseDir, { recursive: true, force: true })),
      ),
    );
  });

  // The CLI reads the real clock, so these run on the live clock (it.effect uses TestClock).
  describe("db-prune CLI", () => {
    const runCli = (args: ReadonlyArray<string>) => {
      const logged: Array<string> = [];
      const captureConsoleLayer = Layer.succeed(Console.Console, {
        ...globalThis.console,
        log: (...items: ReadonlyArray<unknown>) => {
          logged.push(items.map(String).join(" "));
        },
      } satisfies Console.Console);
      return Command.runWith(dbPruneCommand, { version: "0.0.0-test" })(args).pipe(
        Effect.provide(Layer.mergeAll(NodeServices.layer, NetService.layer, captureConsoleLayer)),
        Effect.exit,
        Effect.map((exit) => ({ exit, logged })),
      );
    };

    it.live("dry run reports eligible rows and deletes nothing", () => {
      const home = makeHome("cp-offline-cli-dry-");
      return Effect.gen(function* () {
        yield* migrate(home.dbPath);
        seed(home.dbPath);
        const before = snapshotRows(home.dbPath);
        const { exit, logged } = yield* runCli([
          "--offline",
          "--dry-run",
          "--base-dir",
          home.baseDir,
        ]);
        expect(Exit.isSuccess(exit)).toBe(true);
        const output = logged.join("\n");
        expect(output).toContain("dry run: database is not in use");
        expect(output).toMatch(/orchestration_events: total=\d+, eligible=[1-9]\d*/);
        expect(snapshotRows(home.dbPath)).toEqual(before);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(home.baseDir, { recursive: true, force: true })),
        ),
      );
    });

    it.live("refuses without --offline and when the server process is running", () => {
      const home = makeHome("cp-offline-cli-live-");
      return Effect.gen(function* () {
        yield* migrate(home.dbPath);
        seed(home.dbPath);
        const before = snapshotRows(home.dbPath);

        const withoutFlag = yield* runCli(["--base-dir", home.baseDir]);
        expect(Exit.isFailure(withoutFlag.exit)).toBe(true);

        // The parent of this test process stands in for a running server.
        NodeFS.writeFileSync(
          NodePath.join(home.stateDir, "server-runtime.json"),
          // @effect-diagnostics-next-line preferSchemaOverJson:off - fixed runtime state document
          JSON.stringify({
            version: 1,
            pid: process.ppid,
            host: "127.0.0.1",
            port: 3773,
            origin: "http://127.0.0.1:3773",
            startedAt: now.toISOString(),
          }),
        );
        const live = yield* runCli(["--offline", "--base-dir", home.baseDir]);
        expect(Exit.isFailure(live.exit)).toBe(true);
        if (Exit.isFailure(live.exit)) {
          expect(String(live.exit.cause)).toContain(OfflinePruneDatabaseInUseError.name);
        }
        expect(snapshotRows(home.dbPath)).toEqual(before);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(home.baseDir, { recursive: true, force: true })),
        ),
      );
    });

    it.live("prunes and vacuums a stopped database", () => {
      const home = makeHome("cp-offline-cli-run-");
      return Effect.gen(function* () {
        yield* migrate(home.dbPath);
        seed(home.dbPath);
        const before = snapshotRows(home.dbPath);
        const { exit, logged } = yield* runCli([
          "--offline",
          "--vacuum",
          "--base-dir",
          home.baseDir,
        ]);
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(logged.join("\n")).toContain("vacuum: full=true");
        expect(snapshotRows(home.dbPath).events.length).toBeLessThan(before.events.length);
        const db = new NodeSqlite.DatabaseSync(home.dbPath, { readOnly: true });
        expect(db.prepare("PRAGMA auto_vacuum").get()).toEqual({ auto_vacuum: 2 });
        db.close();
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(home.baseDir, { recursive: true, force: true })),
        ),
      );
    });

    it.live("--vacuum rewrites an INCREMENTAL database and leaves no free pages", () => {
      const home = makeHome("cp-offline-cli-revac-");
      return Effect.gen(function* () {
        yield* migrate(home.dbPath);
        seed(home.dbPath);
        const first = yield* runCli(["--offline", "--vacuum", "--base-dir", home.baseDir]);
        expect(Exit.isSuccess(first.exit)).toBe(true);

        // Free some pages below the full-VACUUM threshold, as a running server would.
        const writer = new NodeSqlite.DatabaseSync(home.dbPath);
        writer.exec("CREATE TABLE scratch(body TEXT)");
        const insert = writer.prepare("INSERT INTO scratch(body) VALUES (?)");
        for (let i = 0; i < 200; i += 1) insert.run("x".repeat(8_000));
        writer.exec("DROP TABLE scratch");
        expect(
          (writer.prepare("PRAGMA freelist_count").get() as { freelist_count: number })
            .freelist_count,
        ).toBeGreaterThan(100);
        writer.close();

        const second = yield* runCli(["--offline", "--vacuum", "--base-dir", home.baseDir]);
        expect(Exit.isSuccess(second.exit)).toBe(true);
        expect(second.logged.join("\n")).toContain("vacuum: full=true");
        const db = new NodeSqlite.DatabaseSync(home.dbPath, { readOnly: true });
        expect(db.prepare("PRAGMA freelist_count").get()).toEqual({ freelist_count: 0 });
        expect(db.prepare("PRAGMA auto_vacuum").get()).toEqual({ auto_vacuum: 2 });
        db.close();
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(home.baseDir, { recursive: true, force: true })),
        ),
      );
    });
  });
});
