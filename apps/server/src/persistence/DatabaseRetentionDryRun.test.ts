// @effect-diagnostics nodeBuiltinImport:off - tests read-only sqlite files and SHA-256 invariants directly.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Command } from "effect/unstable/cli";
import { dbRetentionDryRunCommand } from "../cli/dbRetentionDryRun.ts";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";

import { ServerConfig } from "../config.ts";
import { ORCHESTRATION_PROJECTOR_NAMES } from "../orchestration/Layers/ProjectionPipeline.ts";
import { DatabaseRetention, DatabaseRetentionLive } from "./DatabaseRetention.ts";
import { resolveDatabaseRetentionPolicy } from "./DatabaseRetentionPolicy.ts";
import {
  analyzeDatabaseRetentionDryRun,
  formatDatabaseRetentionDryRunReport,
} from "./DatabaseRetentionDryRun.ts";
import { ATTACHMENT_CLEANUP_PROJECTOR_NAME } from "./DatabaseRetentionState.ts";
import { makeSqlitePersistenceLive } from "./Layers/Sqlite.ts";

function sha256File(filePath: string): string {
  return NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(filePath)).digest("hex");
}

describe("DatabaseRetentionDryRun", () => {
  const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
  const now = DateTime.toDateUtc(DateTime.makeUnsafe("2026-04-15T12:00:00.000Z"));
  const nowIso = now.toISOString();
  const oldIso = "2026-04-01T12:00:00.000Z";

  it("opens pre-077 database strictly read-only with zero file mutation or WAL creation", () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-dryrun-pre077-"));
    const dbPath = NodePath.join(tmpDir, "legacy.sqlite");
    try {
      const db = new NodeSqlite.DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE projection_state (
          projector TEXT PRIMARY KEY,
          last_applied_sequence INTEGER NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE projection_threads (
          thread_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          worktree_path TEXT,
          latest_turn_id TEXT,
          deleted_at TEXT,
          archived_at TEXT,
          settled_at TEXT
        );
        CREATE TABLE orchestration_events (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT,
          event_id TEXT NOT NULL,
          aggregate_kind TEXT NOT NULL,
          stream_id TEXT NOT NULL,
          stream_version INTEGER NOT NULL,
          event_type TEXT NOT NULL,
          occurred_at TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          metadata_json TEXT NOT NULL
        );
        CREATE TABLE checkpoint_diff_blobs (
          blob_id TEXT PRIMARY KEY,
          diff TEXT NOT NULL
        );
      `);
      for (const p of Object.values(ORCHESTRATION_PROJECTOR_NAMES)) {
        db.prepare("INSERT INTO projection_state VALUES (?, ?, ?)").run(p, 50, nowIso);
      }
      db.prepare("INSERT INTO projection_state VALUES (?, ?, ?)").run(
        ATTACHMENT_CLEANUP_PROJECTOR_NAME,
        50,
        nowIso,
      );
      db.prepare(
        "INSERT INTO projection_threads VALUES ('t-del', 'p-1', NULL, NULL, ?, NULL, NULL)",
      ).run(oldIso);
      db.prepare(
        "INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, payload_json, metadata_json) VALUES ('e1', 'thread', 't-del', 1, 'thread.created', ?, '{}', '{}')",
      ).run(oldIso);
      db.prepare("INSERT INTO checkpoint_diff_blobs VALUES ('b1', ?)").run("d".repeat(4096));
      db.close();

      const hashBefore = sha256File(dbPath);
      const statBefore = NodeFS.statSync(dbPath);

      const report = analyzeDatabaseRetentionDryRun({
        dbPath,
        retentionDays: 5,
        now,
      });

      const hashAfter = sha256File(dbPath);
      const statAfter = NodeFS.statSync(dbPath);

      expect(hashAfter).toBe(hashBefore);
      expect(statAfter.size).toBe(statBefore.size);
      expect(statAfter.mtimeMs).toBe(statBefore.mtimeMs);
      expect(NodeFS.existsSync(`${dbPath}-wal`)).toBe(false);
      expect(NodeFS.existsSync(`${dbPath}-shm`)).toBe(false);

      expect(report.preflight.schemaHasMigration077).toBe(false);
      expect(report.preflight.blocked).toBe(false);
      expect(report.threadSummary.softDeletedEligibleThreads).toBe(1);
      expect(report.tables.find((t) => t.table === "orchestration_events")?.eligibleRows).toBe(1);
      expect(report.tables.find((t) => t.table === "checkpoint_diff_blobs")?.eligibleRows).toBe(1);

      const formatted = formatDatabaseRetentionDryRunReport(report);
      expect(formatted).toContain("Database Retention Dry-Run Report (read-only)");
      expect(formatted).toContain("Schema migration 077 present: no");
      expect(formatted).not.toMatch(/[\u2014\u2013]/);
    } finally {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.effect(
    "matches actual sweep eligibility on a post-077 database and reports pins & blockers accurately",
    () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-dryrun-post077-"));
      const dbPath = NodePath.join(tmpDir, "state.sqlite");
      const dbCopyPath = NodePath.join(tmpDir, "state-copy.sqlite");

      const buildLayer = (targetDb: string) => {
        const sqlLayer = makeSqlitePersistenceLive(targetDb);
        const baseCfgLayer = ServerConfig.layerTest(tmpDir, tmpDir);
        const cfgLayer = Layer.effect(
          ServerConfig,
          Effect.map(ServerConfig, (cfg) => ({
            ...cfg,
            dbPath: targetDb,
            dbRetention: {
              enabled: true,
              retentionDays: 5,
              batchRows: 50,
              backlogBatchRows: 50,
              threadBatchSize: 10,
              batchPauseMs: 0,
              tickBudgetMs: 5_000,
              sweepIntervalMs: 300_000,
              backlogSweepIntervalMs: 5_000,
              vacuumFreelistRatioThreshold: 0.5,
              vacuumFreelistMinBytes: 512 * 1024 * 1024,
              incrementalVacuumPages: 100,
              minFreeDiskMultiplier: 3,
              fullVacuumMaxLiveBytes: 2 * 1024 * 1024 * 1024,
            },
          })),
        ).pipe(Layer.provide(baseCfgLayer));
        return DatabaseRetentionLive.pipe(
          Layer.provideMerge(sqlLayer),
          Layer.provideMerge(cfgLayer),
          Layer.provideMerge(NodeServices.layer),
        );
      };

      return Effect.gen(function* () {
        // Seed post-077 DB
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
            VALUES ('p-1', 'Proj', '/tmp/p', '[]', ${oldIso}, ${oldIso})
          `;
          yield* sql`
            INSERT INTO projection_threads (
              thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
              created_at, updated_at, deleted_at, archived_at, settled_at
            )
            VALUES
              ('t-del', 'p-1', 'Deleted', '{"provider":"claudeAgent","model":"sonnet"}', 'full-access', 'default', ${oldIso}, ${oldIso}, ${oldIso}, NULL, NULL),
              ('t-arch', 'p-1', 'Archived', '{"provider":"claudeAgent","model":"sonnet"}', 'full-access', 'default', ${oldIso}, ${oldIso}, NULL, ${oldIso}, NULL),
              ('t-pinned', 'p-1', 'Pinned', '{"provider":"claudeAgent","model":"sonnet"}', 'full-access', 'default', ${oldIso}, ${oldIso}, NULL, ${oldIso}, NULL)
          `;
          yield* sql`
            INSERT INTO projection_thread_sessions (
              thread_id, status, provider_name, provider_session_id, runtime_mode, updated_at
            )
            VALUES
              ('t-del', 'stopped', 'claudeAgent', 'sess-del', 'full-access', ${oldIso}),
              ('t-pinned', 'running', 'claudeAgent', 'sess-pin', 'full-access', ${nowIso})
          `;
          yield* sql`
            INSERT INTO orchestration_events (
              event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
              actor_kind, payload_json, metadata_json
            )
            VALUES
              ('e-1', 'thread', 't-del', 1, 'thread.created', ${oldIso}, 'client', '{}', '{}'),
              ('e-2', 'thread', 't-arch', 1, 'thread.created', ${oldIso}, 'client', '{}', '{}'),
              ('e-2b', 'thread', 't-arch', 2, 'thread.turn-diff-completed', ${oldIso}, 'client', '{}', '{}'),
              ('e-3', 'thread', 't-pinned', 1, 'thread.created', ${oldIso}, 'client', '{}', '{}')
          `;
          for (const p of [
            ...Object.values(ORCHESTRATION_PROJECTOR_NAMES),
            ATTACHMENT_CLEANUP_PROJECTOR_NAME,
          ]) {
            yield* sql`
              INSERT INTO projection_state (projector, last_applied_sequence, updated_at)
              VALUES (${p}, 100, ${nowIso})
              ON CONFLICT(projector) DO UPDATE SET
                last_applied_sequence = excluded.last_applied_sequence,
                updated_at = excluded.updated_at
            `;
          }
          // Checkpoint WAL cleanly so we can copy & hash single file
          yield* sql.unsafe("PRAGMA wal_checkpoint(TRUNCATE)").pipe(Effect.asVoid);
        }).pipe(Effect.provide(buildLayer(dbPath)));

        NodeFS.copyFileSync(dbPath, dbCopyPath);

        const hashBefore = sha256File(dbPath);
        const report = analyzeDatabaseRetentionDryRun({
          dbPath,
          baseDir: tmpDir,
          retentionDays: 5,
          now,
        });
        const hashAfter = sha256File(dbPath);
        expect(hashAfter).toBe(hashBefore);

        expect(report.preflight.schemaHasMigration077).toBe(true);
        expect(report.preflight.blocked).toBe(false);
        expect(report.threadSummary.totalThreads).toBe(3);
        expect(report.threadSummary.pinnedThreads).toBe(1);
        expect(report.threadSummary.softDeletedEligibleThreads).toBe(1);
        expect(report.threadSummary.archivedOrSettledEligibleThreads).toBe(1);
        expect(report.pinReasons.active_session).toBe(1);
        expect(report.tables.find((t) => t.table === "orchestration_events")?.eligibleRows).toBe(2);
        expect(report.tables.find((t) => t.table === "orchestration_events")?.pinnedRows).toBe(2);
        expect(report.providerHistoryIndex.threadsWithResolvableProviderSession).toBe(1);

        // Run actual sweep on copy and verify exact match!
        const sweep = yield* Effect.gen(function* () {
          const retention = yield* DatabaseRetention;
          return yield* retention.runSweep({ now, drainAll: true, skipReclamation: true });
        }).pipe(Effect.provide(buildLayer(dbCopyPath)));
        expect(sweep.softDeletedThreadsPurged).toBe(
          report.threadSummary.softDeletedEligibleThreads,
        );
        expect(sweep.archivedOrSettledThreadsCompacted).toBe(
          report.threadSummary.archivedOrSettledEligibleThreads,
        );
        expect(sweep.deletedRows.orchestrationEvents).toBe(
          report.tables.find((t) => t.table === "orchestration_events")?.eligibleRows,
        );
      }).pipe(
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true }))),
      );
    },
  );

  it.effect(
    "compacts old raw events of a busy coordinator below its latest turn and keeps its projections",
    () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-dryrun-coord-"));
      const dbPath = NodePath.join(tmpDir, "state.sqlite");
      const dbCopyPath = NodePath.join(tmpDir, "state-copy.sqlite");

      const buildLayer = (targetDb: string) => {
        const sqlLayer = makeSqlitePersistenceLive(targetDb);
        const baseCfgLayer = ServerConfig.layerTest(tmpDir, tmpDir);
        const cfgLayer = Layer.effect(
          ServerConfig,
          Effect.map(ServerConfig, (cfg) => ({
            ...cfg,
            dbPath: targetDb,
            dbRetention: {
              enabled: true,
              retentionDays: 5,
              batchRows: 2,
              backlogBatchRows: 2,
              threadBatchSize: 10,
              batchPauseMs: 0,
              tickBudgetMs: 5_000,
              sweepIntervalMs: 300_000,
              backlogSweepIntervalMs: 5_000,
              vacuumFreelistRatioThreshold: 0.5,
              vacuumFreelistMinBytes: 512 * 1024 * 1024,
              incrementalVacuumPages: 100,
              minFreeDiskMultiplier: 3,
              fullVacuumMaxLiveBytes: 2 * 1024 * 1024 * 1024,
            },
          })),
        ).pipe(Layer.provide(baseCfgLayer));
        return DatabaseRetentionLive.pipe(
          Layer.provideMerge(sqlLayer),
          Layer.provideMerge(cfgLayer),
          Layer.provideMerge(NodeServices.layer),
        );
      };

      return Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            INSERT INTO projection_projects (
              project_id, title, workspace_root, scripts_json, created_at, updated_at, assistant_json
            )
            VALUES
              ('p-1', 'Proj', '/tmp/p', '[]', ${oldIso}, ${oldIso}, '{"coordinatorThreadId":"t-coord"}'),
              ('p-2', 'Proj 2', '/tmp/p2', '[]', ${oldIso}, ${oldIso}, '{"coordinatorThreadId":"t-held"}')
          `;
          yield* sql`
            INSERT INTO projection_threads (
              thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
              created_at, updated_at, deleted_at, archived_at, settled_at
            )
            VALUES
              ('t-coord', 'p-1', 'Coordinator', '{"provider":"claudeAgent","model":"sonnet"}', 'full-access', 'default', ${oldIso}, ${nowIso}, NULL, NULL, NULL),
              ('t-held', 'p-2', 'Held', '{"provider":"claudeAgent","model":"sonnet"}', 'full-access', 'default', ${oldIso}, ${nowIso}, NULL, NULL, NULL)
          `;
          yield* sql`
            INSERT INTO projection_thread_sessions (
              thread_id, status, provider_name, provider_session_id, runtime_mode, updated_at
            )
            VALUES
              ('t-coord', 'running', 'claudeAgent', 'sess-coord', 'full-access', ${nowIso}),
              ('t-held', 'running', 'claudeAgent', 'sess-held', 'full-access', ${nowIso})
          `;
          yield* sql`
            INSERT INTO projection_thread_activities (
              activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at
            )
            VALUES
              ('a-coord-old', 't-coord', NULL, 'tool', 'tool.completed', 'tool', '{}', ${oldIso}),
              ('a-held-ask', 't-held', NULL, 'info', 'user-input.requested', 'ask', '{"requestId":"r-1"}', ${oldIso})
          `;
          yield* sql`
            INSERT INTO orchestration_events (
              event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
              actor_kind, payload_json, metadata_json
            )
            VALUES
              ('c-1', 'thread', 't-coord', 1, 'thread.created', ${oldIso}, 'client', '{}', '{}'),
              ('c-2', 'thread', 't-coord', 2, 'thread.activity-appended', ${oldIso}, 'client', '{"activity":{"kind":"tool.completed"}}', '{}'),
              ('c-3', 'thread', 't-coord', 3, 'thread.message-sent', ${oldIso}, 'client', '{"role":"assistant"}', '{}'),
              ('c-4', 'thread', 't-coord', 4, 'thread.settled', ${oldIso}, 'client', '{}', '{}'),
              ('c-5', 'thread', 't-coord', 5, 'thread.session-set', ${oldIso}, 'client', '{}', '{}'),
              ('c-6', 'thread', 't-coord', 6, 'thread.turn-start-requested', ${oldIso}, 'client', '{"messageId":"gone"}', '{}'),
              ('c-7', 'thread', 't-coord', 7, 'thread.activity-appended', ${oldIso}, 'client', '{"activity":{"kind":"tool.completed"}}', '{}'),
              ('c-8', 'thread', 't-coord', 8, 'thread.activity-appended', ${nowIso}, 'client', '{"activity":{"kind":"tool.completed"}}', '{}'),
              ('h-1', 'thread', 't-held', 1, 'thread.created', ${oldIso}, 'client', '{}', '{}'),
              ('h-2', 'thread', 't-held', 2, 'thread.activity-appended', ${oldIso}, 'client', '{"activity":{"kind":"tool.completed"}}', '{}'),
              ('h-3', 'thread', 't-held', 3, 'thread.turn-start-requested', ${oldIso}, 'client', '{"messageId":"gone"}', '{}')
          `;
          for (const p of [
            ...Object.values(ORCHESTRATION_PROJECTOR_NAMES),
            ATTACHMENT_CLEANUP_PROJECTOR_NAME,
          ]) {
            yield* sql`
              INSERT INTO projection_state (projector, last_applied_sequence, updated_at)
              VALUES (${p}, 100, ${nowIso})
              ON CONFLICT(projector) DO UPDATE SET
                last_applied_sequence = excluded.last_applied_sequence,
                updated_at = excluded.updated_at
            `;
          }
          yield* sql.unsafe("PRAGMA wal_checkpoint(TRUNCATE)").pipe(Effect.asVoid);
        }).pipe(Effect.provide(buildLayer(dbPath)));

        NodeFS.copyFileSync(dbPath, dbCopyPath);

        const report = analyzeDatabaseRetentionDryRun({
          dbPath,
          baseDir: tmpDir,
          retentionDays: 5,
          now,
        });
        expect(report.pinReasons.active_coordinator).toBe(2);
        expect(report.pinReasons.unresolved_user_input).toBe(1);
        const eventsEstimate = report.tables.find((t) => t.table === "orchestration_events");
        // c-2, c-3 and c-5: old, below the latest turn start, not structural or boundary.
        expect(eventsEstimate?.eligibleRows).toBe(3);

        const result = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const retention = yield* DatabaseRetention;
          const sweep = yield* retention.runSweep({ now, drainAll: true, skipReclamation: true });
          const events = yield* sql<{ readonly eventId: string }>`
            SELECT event_id AS "eventId" FROM orchestration_events ORDER BY sequence
          `;
          const activities = yield* sql<{ readonly activityId: string }>`
            SELECT activity_id AS "activityId" FROM projection_thread_activities ORDER BY activity_id
          `;
          return { sweep, events, activities };
        }).pipe(Effect.provide(buildLayer(dbCopyPath)));

        expect(result.sweep.deletedRows.orchestrationEvents).toBe(eventsEstimate?.eligibleRows);
        expect(result.events.map((row) => row.eventId)).toEqual([
          "c-1",
          "c-4",
          "c-6",
          "c-7",
          "c-8",
          "h-1",
          "h-2",
          "h-3",
        ]);
        // Projections of the busy coordinator are never pruned.
        expect(result.activities.map((row) => row.activityId)).toEqual([
          "a-coord-old",
          "a-held-ask",
        ]);
        expect(result.sweep.deletedRows.projectionThreadActivities).toBe(0);
      }).pipe(
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true }))),
      );
    },
  );

  it.effect(
    "runs the db-retention-dry-run CLI subcommand with --db and --json without mutating the database",
    () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-dryrun-cli-"));
      const dbPath = NodePath.join(tmpDir, "cli-test.sqlite");
      return Effect.gen(function* () {
        const db = new NodeSqlite.DatabaseSync(dbPath);
        db.exec(`
        CREATE TABLE projection_state (
          projector TEXT PRIMARY KEY,
          last_applied_sequence INTEGER NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE projection_threads (
          thread_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          worktree_path TEXT,
          latest_turn_id TEXT,
          deleted_at TEXT,
          archived_at TEXT,
          settled_at TEXT
        );
      `);
        db.close();

        const hashBefore = sha256File(dbPath);
        const logged: string[] = [];
        const captureConsoleLayer = Layer.succeed(Console.Console, {
          ...globalThis.console,
          log: (...args: ReadonlyArray<unknown>) => {
            logged.push(args.map(String).join(" "));
          },
        } satisfies Console.Console);

        yield* Command.runWith(dbRetentionDryRunCommand, { version: "0.0.0-test" })([
          "--db",
          dbPath,
          "--retention-days",
          "5",
          "--json",
        ]).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, captureConsoleLayer)));

        expect(sha256File(dbPath)).toBe(hashBefore);
        expect(NodeFS.existsSync(`${dbPath}-wal`)).toBe(false);
        expect(logged.length).toBeGreaterThan(0);
        const parsed = decodeJson(logged[0]!) as {
          readonly preflight: { readonly dbPath: string; readonly schemaHasMigration077: boolean };
          readonly policy: { readonly retentionDays: number };
        };
        expect(parsed.preflight.dbPath).toBe(dbPath);
        expect(parsed.policy.retentionDays).toBe(5);
        expect(parsed.preflight.schemaHasMigration077).toBe(false);
      }).pipe(
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true }))),
      );
    },
  );

  it.effect(
    "opens cold WAL-mode SQLite databases via immutable URI without creating -wal or -shm sidecars, and reads live WAL when -wal exists",
    () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-dryrun-wal #1?%20-"));
      const dbPath = NodePath.join(tmpDir, "wal mode #1.sqlite");
      return Effect.sync(() => {
        // 1. Create a real WAL-mode database, checkpoint, and close cleanly (no -wal / -shm on disk)
        const db = new NodeSqlite.DatabaseSync(dbPath);
        db.exec(`
          PRAGMA journal_mode = WAL;
          CREATE TABLE projection_state (
            projector TEXT PRIMARY KEY,
            last_applied_sequence INTEGER NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE TABLE projection_threads (
            thread_id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            worktree_path TEXT,
            latest_turn_id TEXT,
            updated_at TEXT,
            deleted_at TEXT,
            archived_at TEXT,
            settled_at TEXT
          );
          INSERT INTO projection_threads (
            thread_id, project_id, worktree_path, latest_turn_id, updated_at, deleted_at, archived_at, settled_at
          ) VALUES (
            't-wal-1', 'proj-1', NULL, NULL, '2026-04-01T12:00:00.000Z',
            '2026-04-01T12:00:00.000Z', NULL, NULL
          );
          PRAGMA wal_checkpoint(TRUNCATE);
        `);
        db.close();

        expect(NodeFS.existsSync(`${dbPath}-wal`)).toBe(false);
        expect(NodeFS.existsSync(`${dbPath}-shm`)).toBe(false);

        const hashBefore = sha256File(dbPath);
        const mtimeBefore = NodeFS.statSync(dbPath).mtimeMs;

        const coldReport = analyzeDatabaseRetentionDryRun({
          dbPath,
          retentionDays: 5,
          now,
        });

        // Must NOT create -wal or -shm sidecars and must NOT alter file hash or mtime
        expect(NodeFS.existsSync(`${dbPath}-wal`)).toBe(false);
        expect(NodeFS.existsSync(`${dbPath}-shm`)).toBe(false);
        expect(sha256File(dbPath)).toBe(hashBefore);
        expect(NodeFS.statSync(dbPath).mtimeMs).toBe(mtimeBefore);
        expect(coldReport.preflight.walPresent).toBe(false);
        expect(coldReport.preflight.inspectionMode).toBe("immutable-uri");
        expect(coldReport.threadSummary.totalThreads).toBe(1);
        expect(coldReport.threadSummary.softDeletedEligibleThreads).toBe(1);

        // 2. Open a live WAL writer leaving an uncheckpointed write in -wal
        const liveWriter = new NodeSqlite.DatabaseSync(dbPath);
        try {
          liveWriter.exec(`
            PRAGMA wal_autocheckpoint = 0;
            INSERT INTO projection_threads (
              thread_id, project_id, worktree_path, latest_turn_id, updated_at, deleted_at, archived_at, settled_at
            ) VALUES (
              't-wal-2', 'proj-1', NULL, NULL, '2026-04-01T12:00:00.000Z',
              '2026-04-01T12:00:00.000Z', NULL, NULL
            );
          `);
          expect(NodeFS.existsSync(`${dbPath}-wal`)).toBe(true);

          const liveReport = analyzeDatabaseRetentionDryRun({
            dbPath,
            retentionDays: 5,
            now,
          });
          expect(liveReport.preflight.walPresent).toBe(true);
          expect(liveReport.preflight.inspectionMode).toBe("live-wal-readonly");
          expect(liveReport.threadSummary.totalThreads).toBe(2);
          expect(liveReport.threadSummary.softDeletedEligibleThreads).toBe(2);
        } finally {
          liveWriter.close();
        }
      }).pipe(
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true }))),
      );
    },
  );

  it.effect(
    "maintains exact parity with DatabaseRetention for project_move_receipts phases, nested .restore-pending, held deliveries, and null-timestamp stopped manager_phases",
    () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-dryrun-r2parity-"));
      const dbPath = NodePath.join(tmpDir, "source.sqlite");
      const dbCopyPath = NodePath.join(tmpDir, "copy.sqlite");

      const buildLayer = (targetPath: string) => {
        const baseCfg = ServerConfig.layerTest(tmpDir, tmpDir);
        const cfg = Layer.effect(
          ServerConfig,
          Effect.map(ServerConfig, (c) => ({
            ...c,
            dbPath: targetPath,
            dbRetention: resolveDatabaseRetentionPolicy({
              ...c.dbRetention,
              enabled: true,
              retentionDays: 5,
              batchPauseMs: 0,
            }),
          })),
        ).pipe(Layer.provide(baseCfg));
        return DatabaseRetentionLive.pipe(
          Layer.provideMerge(makeSqlitePersistenceLive(targetPath)),
          Layer.provideMerge(cfg),
          Layer.provideMerge(NodeServices.layer),
        );
      };

      const oldIso = "2026-04-01T12:00:00.000Z";
      const recentIso = "2026-04-14T12:00:00.000Z";

      return Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            INSERT INTO projection_projects (
              project_id, title, workspace_root, scripts_json, created_at, updated_at
            )
            VALUES ('proj-p', 'P', '/tmp/p', '[]', ${oldIso}, ${oldIso})
          `;
          yield* sql`
            INSERT INTO projection_threads (
              thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
              created_at, updated_at, deleted_at, archived_at, settled_at
            )
            VALUES
              ('t-settled', 'proj-p', 'Settled', '{}', 'full-access', 'default', ${oldIso}, ${oldIso}, NULL, NULL, ${oldIso}),
              ('t-held', 'proj-p', 'Held', '{}', 'full-access', 'default', ${oldIso}, ${oldIso}, NULL, NULL, NULL),
              ('t-arch-recent', 'proj-p', 'ArchRecent', '{}', 'full-access', 'default', ${oldIso}, ${recentIso}, NULL, ${recentIso}, NULL),
              ('t-arch-old', 'proj-p', 'ArchOld', '{}', 'full-access', 'default', ${oldIso}, ${oldIso}, NULL, ${oldIso}, NULL),
              ('t-arch-handoff', 'proj-p', 'ArchHandoff', '{}', 'full-access', 'default', ${oldIso}, ${oldIso}, NULL, ${oldIso}, NULL)
          `;

          // Committed active project_move_receipt must NOT block
          yield* sql`
            INSERT INTO project_move_receipts (move_id, project_id, peer_id, peer_project_id, role, phase)
            VALUES ('mv-1', 'proj-p', 'peer-1', 'peer-p', 'source', 'active')
          `;

          // Held delivery on t-held
          const heldMsg = "cp-send:t-held:1";
          yield* sql`
            INSERT INTO projection_thread_messages (
              message_id, thread_id, turn_id, role, text, attachments_json, source_json,
              is_streaming, created_at, updated_at
            )
            VALUES (
              ${heldMsg}, 't-held', NULL, 'user', 'held', NULL, NULL, 0, ${oldIso}, ${oldIso}
            ), (
              'msg-dropped', 't-settled', NULL, 'user', 'dropped', NULL,
              '{"kind":"agent","replyTo":"t-held"}', 0, ${oldIso}, ${oldIso}
            )
          `;
          yield* sql`
            INSERT INTO orchestration_events (
              event_id, aggregate_kind, stream_id, stream_version, event_type,
              occurred_at, command_id, actor_kind, payload_json, metadata_json
            )
            VALUES
              ('ev-held', 'thread', 't-held', 1, 'thread.message-sent', ${oldIso}, ${heldMsg}, 'client', '{}', '{}'),
              ('ev-settled-stop', 'thread', 't-settled', 1, 'thread.settled', ${oldIso}, NULL, 'client', '{}', '{}'),
              ('ev-settled-noise', 'thread', 't-settled', 2, 'thread.turn-diff-completed', ${oldIso}, NULL, 'client', '{}', '{}'),
              ('ev-arch-old-1', 'thread', 't-arch-old', 1, 'thread.turn-diff-completed', ${oldIso}, NULL, 'client', '{}', '{}'),
              ('ev-arch-hf-created-old', 'thread', 't-arch-handoff', 1, 'thread.created', ${oldIso}, NULL, 'client', '{}', '{}'),
              ('ev-arch-hf-created-latest', 'thread', 't-arch-handoff', 2, 'thread.created', ${oldIso}, NULL, 'client', '{}', '{}'),
              ('ev-arch-hf-fenced', 'thread', 't-arch-handoff', 3, 'thread.activity-appended', ${oldIso}, NULL, 'client', '{"activity":{"id":"act-hf-fenced","kind":"agent.handoff.fenced"}}', '{}'),
              ('ev-arch-hf-held', 'thread', 't-arch-handoff', 4, 'thread.activity-appended', ${oldIso}, NULL, 'client', '{"activity":{"id":"act-hf-held","kind":"agent.handoff.held"}}', '{}'),
              ('ev-arch-hf-noise', 'thread', 't-arch-handoff', 5, 'thread.turn-diff-completed', ${oldIso}, NULL, 'client', '{}', '{}')
          `;
          yield* sql`
            INSERT INTO orchestration_command_receipts (
              command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, error
            )
            VALUES (${heldMsg}, 'thread', 't-held', ${oldIso}, 1, 'accepted', NULL)
          `;
          yield* sql`
            INSERT INTO projection_thread_activities (
              activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at
            )
            VALUES
              ('act-dropped', 't-settled', NULL, 'info', 'agent-send.dropped', 'dropped', '{"messageId":"msg-dropped"}', ${oldIso}),
              ('act-noise', 't-settled', NULL, 'info', 'tool.completed', 'noise', '{}', ${oldIso})
          `;
          yield* sql`
            INSERT INTO manager_phases (
              request_id, project_id, manager_id, coordinator_id, assignment_id, phase_id,
              decision_id, destination_id, action, results_json, approved_sequence,
              trigger_completed_at, adopted_at, stopped, accepted
            )
            VALUES
              ('mp-recent', 'proj-p', 't-arch-recent', 't-arch-recent', 'a1', 'p1', 'd1', 't-arch-recent', 'dispatch', '[]', 1, NULL, NULL, 'cancelled', 0),
              ('mp-old', 'proj-p', 't-arch-old', 't-arch-old', 'a2', 'p2', 'd2', 't-arch-old', 'dispatch', '[]', 1, NULL, NULL, 'cancelled', 0)
          `;
          // Linked writers: an open one stays, a completed one is eligible.
          yield* sql`
            INSERT INTO manager_phases (
              request_id, project_id, manager_id, coordinator_id, assignment_id, phase_id,
              decision_id, destination_id, action, results_json, approved_sequence,
              adopted_at, accepted, next_worker_id, linked_grant, linked_route, linked_completed
            )
            VALUES
              ('mp-linked-open', 'proj-p', 't-arch-old', 't-arch-old', 'a3', 'p3', 'd3', 't-arch-old', 'dispatch', '[]', 1, ${oldIso}, 1, 'w-open', 'grant', 'route', NULL),
              ('mp-linked-done', 'proj-p', 't-arch-old', 't-arch-old', 'a4', 'p4', 'd4', 't-arch-old', 'dispatch', '[]', 1, ${oldIso}, 1, 'w-done', 'grant', 'route', 'cp-push:x')
          `;
          for (const projector of [
            ...Object.values(ORCHESTRATION_PROJECTOR_NAMES),
            ATTACHMENT_CLEANUP_PROJECTOR_NAME,
          ]) {
            yield* sql`
              INSERT INTO projection_state (projector, last_applied_sequence, updated_at)
              VALUES (${projector}, 100, ${now.toISOString()})
              ON CONFLICT(projector) DO UPDATE SET
                last_applied_sequence = excluded.last_applied_sequence,
                updated_at = excluded.updated_at
            `;
          }
          yield* sql.unsafe("PRAGMA wal_checkpoint(TRUNCATE)").pipe(Effect.asVoid);
        }).pipe(Effect.provide(buildLayer(dbPath)));

        NodeFS.copyFileSync(dbPath, dbCopyPath);

        // Dry-run check on baseDir with nested .restore-pending -> blocked!
        const nestedRestoreDir = NodePath.join(tmpDir, "runtime", "db-backup", "upd-1");
        NodeFS.mkdirSync(nestedRestoreDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(nestedRestoreDir, ".restore-pending"), "1");
        const blockedReport = analyzeDatabaseRetentionDryRun({
          dbPath,
          baseDir: tmpDir,
          retentionDays: 5,
          now,
        });
        expect(blockedReport.preflight.blocked).toBe(true);
        expect(blockedReport.preflight.blockedReasons).toContain("service_update_restore_pending");

        // Remove restore-pending marker -> clean dry-run must match actual sweep 100%!
        NodeFS.rmSync(nestedRestoreDir, { recursive: true, force: true });
        const report = analyzeDatabaseRetentionDryRun({
          dbPath,
          baseDir: tmpDir,
          retentionDays: 5,
          now,
        });
        expect(report.preflight.blocked).toBe(false);
        expect(report.pinReasons.pending_agent_delivery).toBe(1);
        expect(report.threadSummary.archivedOrSettledEligibleThreads).toBe(2); // t-arch-old + t-arch-handoff, NOT t-settled!
        // Eligible events: ev-settled-noise, ev-arch-old-1, ev-arch-hf-created-old, ev-arch-hf-noise (4 total).
        // Pinned archived handoff events: ev-arch-hf-created-latest, ev-arch-hf-fenced, ev-arch-hf-held.
        expect(report.tables.find((t) => t.table === "orchestration_events")?.eligibleRows).toBe(4);
        expect(
          report.tables.find((t) => t.table === "projection_thread_activities")?.eligibleRows,
        ).toBe(1);
        // mp-old and mp-linked-done; mp-linked-open waits for its linked writer.
        expect(report.tables.find((t) => t.table === "manager_phases")?.eligibleRows).toBe(2);

        const sweep = yield* Effect.gen(function* () {
          const retention = yield* DatabaseRetention;
          return yield* retention.runSweep({ now, drainAll: true, skipReclamation: true });
        }).pipe(Effect.provide(buildLayer(dbCopyPath)));

        expect(sweep.archivedOrSettledThreadsCompacted).toBe(
          report.threadSummary.archivedOrSettledEligibleThreads,
        );
        expect(sweep.deletedRows.orchestrationEvents).toBe(
          report.tables.find((t) => t.table === "orchestration_events")?.eligibleRows,
        );
        expect(sweep.deletedRows.projectionThreadActivities).toBe(
          report.tables.find((t) => t.table === "projection_thread_activities")?.eligibleRows,
        );
        expect(sweep.deletedRows.managerPhases).toBe(
          report.tables.find((t) => t.table === "manager_phases")?.eligibleRows,
        );

        // Verify archived handoff markers and latest thread.created survived in the live-swept copy
        const remainingHandoffEvents = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<{ readonly eventId: string }>`
            SELECT event_id AS "eventId"
            FROM orchestration_events
            WHERE stream_id = 't-arch-handoff'
            ORDER BY sequence ASC
          `;
        }).pipe(Effect.provide(buildLayer(dbCopyPath)));
        expect(remainingHandoffEvents.map((r) => r.eventId)).toEqual([
          "ev-arch-hf-created-latest",
          "ev-arch-hf-fenced",
          "ev-arch-hf-held",
        ]);
      }).pipe(
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true }))),
      );
    },
  );
});
