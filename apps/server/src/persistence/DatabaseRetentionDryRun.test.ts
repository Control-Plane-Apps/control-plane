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
              threadBatchSize: 10,
              batchPauseMs: 0,
              tickBudgetMs: 5_000,
              sweepIntervalMs: 300_000,
              vacuumFreelistRatioThreshold: 0.5,
              vacuumFreelistMinBytes: 512 * 1024 * 1024,
              incrementalVacuumPages: 100,
              minFreeDiskMultiplier: 3,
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
        expect(report.tables.find((t) => t.table === "orchestration_events")?.pinnedRows).toBe(1);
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
});
