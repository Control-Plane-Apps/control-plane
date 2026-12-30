// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodePath from "node:path";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { describe, expect } from "vite-plus/test";

import { ServerConfig } from "../config.ts";
import { ProjectId, ThreadId } from "@cp/contracts";
import * as Option from "effect/Option";
import {
  ORCHESTRATION_PROJECTOR_NAMES,
  OrchestrationProjectionPipelineLive,
} from "../orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionPipeline } from "../orchestration/Services/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../orchestration/Layers/ProjectionSnapshotQuery.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ThreadBackgroundLiveness from "../orchestration/ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../orchestration/ThreadPlanProgress.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { OrchestrationEventStoreLive } from "./Layers/OrchestrationEventStore.ts";
import { ProjectionStateRepositoryLive } from "./Layers/ProjectionState.ts";
import { makeAgentPushQueries } from "../orchestration/agentPushes.ts";
import {
  checkFullVacuumDiskSpace,
  checkServiceUpdateHold,
  DatabaseRetention,
  DatabaseRetentionLive,
  type DatabaseRetentionSweepResult,
  nextStepSize,
  nextSweepDelayMs,
  paceSweeps,
  resolveSqliteTempDir,
} from "./DatabaseRetention.ts";
import {
  DEFAULT_DATABASE_RETENTION_POLICY,
  resolveDatabaseRetentionPolicy,
} from "./DatabaseRetentionPolicy.ts";
import {
  ATTACHMENT_CLEANUP_PROJECTOR_NAME,
  hasCompactedLiveThreadHistory,
  readPrunedThroughSequence,
  readRetentionState,
} from "./DatabaseRetentionState.ts";
import { analyzeDatabaseRetentionDryRun } from "./DatabaseRetentionDryRun.ts";
import { makeSqlitePersistenceLive, SqlitePersistenceMemory } from "./Layers/Sqlite.ts";

const makeTestLayer = (baseDir: string, dbPath?: string, enabled = true) => {
  const sqlLayer = dbPath ? makeSqlitePersistenceLive(dbPath) : SqlitePersistenceMemory;
  const baseConfigLayer = ServerConfig.layerTest(baseDir, baseDir);
  const configLayer = Layer.effect(
    ServerConfig,
    Effect.map(ServerConfig, (cfg) => ({
      ...cfg,
      ...(dbPath ? { dbPath } : {}),
      dbRetention: {
        enabled,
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
  ).pipe(Layer.provide(baseConfigLayer));

  return DatabaseRetentionLive.pipe(
    Layer.provideMerge(sqlLayer),
    Layer.provideMerge(configLayer),
    Layer.provideMerge(NodeServices.layer),
  );
};

const seedProjectorStates = (sql: SqlClient.SqlClient, seq: number, nowIso: string) =>
  Effect.forEach(
    [...Object.values(ORCHESTRATION_PROJECTOR_NAMES), ATTACHMENT_CLEANUP_PROJECTOR_NAME],
    (projector) =>
      sql`
        INSERT INTO projection_state (projector, last_applied_sequence, updated_at)
        VALUES (${projector}, ${seq}, ${nowIso})
        ON CONFLICT(projector) DO UPDATE SET
          last_applied_sequence = excluded.last_applied_sequence,
          updated_at = excluded.updated_at
      `,
    { discard: true },
  );

const seedProject = (
  sql: SqlClient.SqlClient,
  projectId: string,
  nowIso: string,
  assistantJson: string | null = null,
) =>
  sql`
    INSERT INTO projection_projects (
      project_id,
      title,
      workspace_root,
      scripts_json,
      assistant_json,
      created_at,
      updated_at
    )
    VALUES (
      ${projectId},
      'Test Project',
      '/tmp/test-project',
      '[]',
      ${assistantJson},
      ${nowIso},
      ${nowIso}
    )
  `.pipe(Effect.asVoid);

const seedThread = (
  sql: SqlClient.SqlClient,
  params: {
    readonly threadId: string;
    readonly projectId: string;
    readonly createdAt: string;
    readonly updatedAt: string;
    readonly deletedAt?: string | null;
    readonly archivedAt?: string | null;
    readonly settledAt?: string | null;
    readonly worktreePath?: string | null;
    readonly latestTurnId?: string | null;
  },
) =>
  sql`
    INSERT INTO projection_threads (
      thread_id,
      project_id,
      title,
      model_selection_json,
      runtime_mode,
      interaction_mode,
      branch,
      worktree_path,
      latest_turn_id,
      created_at,
      updated_at,
      archived_at,
      settled_at,
      deleted_at
    )
    VALUES (
      ${params.threadId},
      ${params.projectId},
      ${`Thread ${params.threadId}`},
      '{"provider":"claudeAgent","model":"claude-sonnet-4-6"}',
      'full-access',
      'default',
      NULL,
      ${params.worktreePath ?? null},
      ${params.latestTurnId ?? null},
      ${params.createdAt},
      ${params.updatedAt},
      ${params.archivedAt ?? null},
      ${params.settledAt ?? null},
      ${params.deletedAt ?? null}
    )
  `.pipe(Effect.asVoid);

const seedEvent = (
  sql: SqlClient.SqlClient,
  params: {
    readonly eventId: string;
    readonly aggregateKind?: string;
    readonly streamId: string;
    readonly streamVersion: number;
    readonly eventType: string;
    readonly occurredAt: string;
    readonly commandId?: string | null;
    readonly payloadJson?: string;
  },
) =>
  sql`
    INSERT INTO orchestration_events (
      event_id,
      aggregate_kind,
      stream_id,
      stream_version,
      event_type,
      occurred_at,
      command_id,
      causation_event_id,
      correlation_id,
      actor_kind,
      payload_json,
      metadata_json
    )
    VALUES (
      ${params.eventId},
      ${params.aggregateKind ?? "thread"},
      ${params.streamId},
      ${params.streamVersion},
      ${params.eventType},
      ${params.occurredAt},
      ${params.commandId ?? null},
      NULL,
      NULL,
      'client',
      ${params.payloadJson ?? "{}"},
      '{}'
    )
  `.pipe(Effect.asVoid);

describe("DatabaseRetention", () => {
  const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
  const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
  const now = DateTime.toDateUtc(DateTime.makeUnsafe("2026-04-15T12:00:00.000Z"));
  const nowIso = now.toISOString();
  const oldIso = "2026-04-01T12:00:00.000Z"; // 14 days old (> 5d)
  const recentIso = "2026-04-14T12:00:00.000Z"; // 1 day old (< 5d)

  it.effect(
    "migration 077 seeds retention state, history index, and clears checkpoint_diff_blobs",
    () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-ret-m077-"));
      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const state = yield* readRetentionState(sql);
        expect(state).not.toBeNull();
        expect(state?.prunedThroughSequence).toBe(0);

        const indexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (
          'idx_thread_provider_history_unique_segment',
          'idx_thread_provider_history_thread_active',
          'idx_thread_provider_history_project_active',
          'idx_orchestration_events_occurred_at_seq'
        )
      `;
        // The unused occurred_at index is intentionally not created.
        expect(indexes.map((r) => r.name).sort()).toEqual([
          "idx_thread_provider_history_project_active",
          "idx_thread_provider_history_thread_active",
          "idx_thread_provider_history_unique_segment",
        ]);

        const blobs = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM checkpoint_diff_blobs
      `;
        expect(blobs[0]?.count).toBe(0);
      }).pipe(
        Effect.provide(makeTestLayer(tmpDir, undefined, false)),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true }))),
      );
    },
  );

  it.effect(
    "opted-out policy (enabled: false) performs zero writes and leaves all rows untouched",
    () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-ret-disabled-"));
      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const retention = yield* DatabaseRetention;

        yield* seedProject(sql, "proj-1", oldIso);
        yield* seedThread(sql, {
          threadId: "thread-del",
          projectId: "proj-1",
          createdAt: oldIso,
          updatedAt: oldIso,
          deletedAt: oldIso,
        });
        yield* seedEvent(sql, {
          eventId: "ev-1",
          streamId: "thread-del",
          streamVersion: 1,
          eventType: "thread.created",
          occurredAt: oldIso,
        });
        yield* seedProjectorStates(sql, 100, nowIso);

        const result = yield* retention.runSweep({ now, drainAll: true });
        expect(result.enabled).toBe(false);
        expect(result.skippedReason).toBe("disabled");
        expect(result.deletedRows.orchestrationEvents).toBe(0);
        expect(result.deletedRows.projectionThreads).toBe(0);
        expect(result.reclamation.ranFullVacuum).toBe(false);
        expect(result.reclamation.ranIncrementalVacuum).toBe(false);

        const remaining = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM projection_threads
      `;
        expect(remaining[0]?.count).toBe(1);
      }).pipe(
        Effect.provide(makeTestLayer(tmpDir, undefined, false)),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true }))),
      );
    },
  );

  it.effect("keeps an expired session for five days even when retention is one day", () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "retention-session-grace-"));
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const retention = yield* DatabaseRetention;
      yield* seedProjectorStates(sql, 100, nowIso);
      const expired = (days: number, minutes = 0) =>
        DateTime.formatIso(
          DateTime.subtract(DateTime.makeUnsafe(now.getTime()), { days, minutes }),
        );
      yield* sql`
        INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at, revoked_at)
        VALUES
          ('at-the-limit', 'one-time-token', '[]', 'bearer-access-token', ${expired(35)}, ${expired(5)}, NULL),
          ('past-the-limit', 'one-time-token', '[]', 'bearer-access-token', ${expired(35)}, ${expired(5, 1)}, NULL),
          ('revoked', 'one-time-token', '[]', 'bearer-access-token', ${expired(35)}, ${expired(3)}, ${expired(2)})
      `;
      yield* retention.runSweep({
        now,
        skipReclamation: true,
        policyOverride: { retentionDays: 1 },
      });
      const kept = yield* sql<{ readonly id: string }>`SELECT session_id AS id FROM auth_sessions`;
      expect(kept.map((row) => row.id)).toEqual(["at-the-limit"]);
    }).pipe(
      Effect.provide(makeTestLayer(tmpDir)),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true }))),
    );
  });

  it.effect("blocks sweep when project move fences or service update seals exist", () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-ret-fences-"));
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const retention = yield* DatabaseRetention;
      yield* seedProjectorStates(sql, 100, nowIso);

      // 1. project_move_fences
      yield* sql`
        INSERT INTO project_move_fences (project_id, move_id)
        VALUES ('proj-1', 'move-1')
      `;
      const blockedByFence = yield* retention.runSweep({ now });
      expect(blockedByFence.skippedReason).toBe("blocked_by_safety_fence");
      expect(blockedByFence.blockedReasons).toContain("active_project_move_fence");

      yield* sql`DELETE FROM project_move_fences`;

      // 2. pending service update state + seal file
      NodeFS.mkdirSync(NodePath.join(tmpDir, "runtime", "db-backup"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(tmpDir, "runtime", "service-state.json"),
        encodeJson({ update: { status: "pending" } }),
      );
      NodeFS.writeFileSync(NodePath.join(tmpDir, "runtime", "db-backup", "backup.seal"), "sealed");
      const blockedBySeal = yield* retention.runSweep({ now });
      expect(blockedBySeal.skippedReason).toBe("blocked_by_safety_fence");
      expect(blockedBySeal.blockedReasons).toContain("service_update_pending");
      expect(blockedBySeal.blockedReasons).toContain("service_update_seal_present");
    }).pipe(
      Effect.provide(makeTestLayer(tmpDir, undefined, true)),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true }))),
    );
  });

  it.effect(
    "enforces tiered pruning (soft-deleted, archived/settled, live), pins, history index, receipts, and ephemeral tables",
    () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-ret-tiered-"));
      const existingWorktree = NodePath.join(tmpDir, "existing-wt");
      NodeFS.mkdirSync(existingWorktree, { recursive: true });

      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const retention = yield* DatabaseRetention;

        // Project with coordinator thread pinned
        yield* seedProject(
          sql,
          "proj-1",
          oldIso,
          encodeJson({ coordinatorThreadId: "thread-coordinator" }),
        );
        // Project event must NEVER be pruned
        yield* seedEvent(sql, {
          eventId: "ev-proj-1",
          aggregateKind: "project",
          streamId: "proj-1",
          streamVersion: 1,
          eventType: "project.created",
          occurredAt: oldIso,
        });

        // A1: Soft-deleted thread (no worktree on disk) -> fully purged + indexed
        yield* seedThread(sql, {
          threadId: "thread-del-ok",
          projectId: "proj-1",
          createdAt: oldIso,
          updatedAt: oldIso,
          deletedAt: oldIso,
        });
        yield* seedEvent(sql, {
          eventId: "ev-del-1",
          streamId: "thread-del-ok",
          streamVersion: 1,
          eventType: "thread.created",
          occurredAt: oldIso,
        });
        yield* sql`
          INSERT INTO projection_thread_messages (
            message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at
          )
          VALUES ('msg-del-1', 'thread-del-ok', 'turn-del-1', 'assistant', 'goodbye', 0, ${oldIso}, ${oldIso})
        `;
        yield* sql`
          INSERT INTO provider_session_runtime (
            thread_id, provider_name, adapter_key, runtime_mode, status, last_seen_at, resume_cursor_json, runtime_payload_json
          )
          VALUES (
            'thread-del-ok',
            'claudeAgent',
            'claudeAgent',
            'full-access',
            'stopped',
            ${oldIso},
            '{"sessionId":"claude-sess-del-1","claudeAccountId":"acct-1"}',
            '{"importedTranscripts":["huge"]}'
          )
        `;

        // A1-pinned: Soft-deleted thread with existing worktree on disk -> preserved!
        yield* seedThread(sql, {
          threadId: "thread-del-wt",
          projectId: "proj-1",
          createdAt: oldIso,
          updatedAt: oldIso,
          deletedAt: oldIso,
          worktreePath: existingWorktree,
        });

        // A2: Archived thread -> keep shell, latest assistant msg, latest turn, session, PR link; prune older messages/turns/plans/events; strip importedTranscripts
        yield* seedThread(sql, {
          threadId: "thread-arch",
          projectId: "proj-1",
          createdAt: oldIso,
          updatedAt: oldIso,
          archivedAt: oldIso,
          latestTurnId: "turn-arch-2",
        });
        yield* seedEvent(sql, {
          eventId: "ev-arch-1",
          streamId: "thread-arch",
          streamVersion: 1,
          eventType: "thread.created",
          occurredAt: oldIso,
        });
        yield* sql`
          INSERT INTO projection_thread_messages (
            message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at
          )
          VALUES
            ('msg-arch-1', 'thread-arch', 'turn-arch-1', 'user', 'first', 0, '2026-04-01T10:00:00.000Z', '2026-04-01T10:00:00.000Z'),
            ('msg-arch-2', 'thread-arch', 'turn-arch-1', 'assistant', 'older answer', 0, '2026-04-01T10:01:00.000Z', '2026-04-01T10:01:00.000Z'),
            ('msg-arch-3', 'thread-arch', 'turn-arch-2', 'assistant', 'latest notice excerpt', 0, '2026-04-01T10:05:00.000Z', '2026-04-01T10:05:00.000Z')
        `;
        yield* sql`
          INSERT INTO projection_turns (
            thread_id, turn_id, assistant_message_id, state, requested_at, checkpoint_files_json
          )
          VALUES
            ('thread-arch', 'turn-arch-1', 'msg-arch-2', 'completed', '2026-04-01T10:00:00.000Z', '[]'),
            ('thread-arch', 'turn-arch-2', 'msg-arch-3', 'completed', '2026-04-01T10:04:00.000Z', '[]')
        `;
        yield* sql`
          INSERT INTO projection_thread_proposed_plans (
            plan_id, thread_id, turn_id, plan_markdown, created_at, updated_at
          )
          VALUES ('plan-arch-1', 'thread-arch', 'turn-arch-1', '# old plan', ${oldIso}, ${oldIso})
        `;
        yield* sql`
          INSERT INTO provider_session_runtime (
            thread_id, provider_name, adapter_key, runtime_mode, status, last_seen_at, resume_cursor_json, runtime_payload_json
          )
          VALUES (
            'thread-arch',
            'codex',
            'codex',
            'full-access',
            'stopped',
            ${oldIso},
            '{"threadId":"codex-thr-arch"}',
            '{"keepMe":true,"importedTranscripts":["blob1","blob2"]}'
          )
        `;

        // B: Live thread -> keep messages, turns, structural events (created, handoff, latest turn-start, latest user msg), prune old non-pinned events & non-pinned activities
        yield* seedThread(sql, {
          threadId: "thread-live",
          projectId: "proj-1",
          createdAt: oldIso,
          updatedAt: recentIso,
        });
        yield* seedEvent(sql, {
          eventId: "ev-live-1",
          streamId: "thread-live",
          streamVersion: 1,
          eventType: "thread.created",
          occurredAt: oldIso,
        });
        yield* seedEvent(sql, {
          eventId: "ev-live-2",
          streamId: "thread-live",
          streamVersion: 2,
          eventType: "thread.activity-appended",
          occurredAt: oldIso,
          payloadJson: encodeJson({
            activity: { id: "act-handoff", kind: "agent.handoff.fenced" },
          }),
        });
        yield* seedEvent(sql, {
          eventId: "ev-live-3",
          streamId: "thread-live",
          streamVersion: 3,
          eventType: "thread.activity-appended",
          occurredAt: oldIso,
          payloadJson: encodeJson({
            activity: { id: "act-noise", kind: "tool.completed" },
          }),
        });
        yield* seedEvent(sql, {
          eventId: "ev-live-4",
          streamId: "thread-live",
          streamVersion: 4,
          eventType: "thread.message-sent",
          occurredAt: oldIso,
          payloadJson: encodeJson({ messageId: "msg-live-u1", role: "user" }),
        });
        yield* seedEvent(sql, {
          eventId: "ev-live-5",
          streamId: "thread-live",
          streamVersion: 5,
          eventType: "thread.turn-start-requested",
          occurredAt: oldIso,
          payloadJson: encodeJson({ messageId: "msg-live-u1" }),
        });
        yield* sql`
          INSERT INTO projection_thread_messages (
            message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at
          )
          VALUES ('msg-live-u1', 'thread-live', 'turn-live-1', 'user', 'keep live message', 0, ${oldIso}, ${oldIso})
        `;
        yield* sql`
          INSERT INTO projection_thread_activities (
            activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at
          )
          VALUES
            ('act-handoff', 'thread-live', 'turn-live-1', 'info', 'agent.handoff.fenced', 'handoff', '{}', ${oldIso}),
            ('act-noise', 'thread-live', 'turn-live-1', 'info', 'tool.completed', 'tool', '{}', ${oldIso})
        `;

        // Pinned coordinator thread -> NEVER compacted
        yield* seedThread(sql, {
          threadId: "thread-coordinator",
          projectId: "proj-1",
          createdAt: oldIso,
          updatedAt: oldIso,
          archivedAt: oldIso,
        });
        yield* seedEvent(sql, {
          eventId: "ev-coord-1",
          streamId: "thread-coordinator",
          streamVersion: 1,
          eventType: "thread.activity-appended",
          occurredAt: oldIso,
          payloadJson: encodeJson({ activity: { id: "act-c1", kind: "tool.completed" } }),
        });

        // Receipts: normal vs protected
        yield* sql`
          INSERT INTO orchestration_command_receipts (
            command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status
          )
          VALUES
            ('cmd-normal-old', 'thread', 'thread-arch', ${oldIso}, 1, 'accepted'),
            ('cp-agent-old', 'thread', 'thread-arch', ${oldIso}, 2, 'accepted'),
            ('cp-managed-old', 'thread', 'thread-arch', ${oldIso}, 3, 'accepted'),
            ('cp-manager-phase:old', 'thread', 'thread-arch', ${oldIso}, 4, 'accepted'),
            ('cp-remote-old', 'thread', 'thread-arch', ${oldIso}, 5, 'accepted')
        `;

        // Ephemeral auth sessions & pairing links
        yield* sql`
          INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at, revoked_at)
          VALUES
            ('sess-expired', 'u1', 'owner', 'token', ${oldIso}, ${oldIso}, NULL),
            ('sess-active', 'u2', 'owner', 'token', ${recentIso}, '2026-05-01T00:00:00.000Z', NULL)
        `;
        yield* sql`
          INSERT INTO auth_pairing_links (id, credential, method, scopes, subject, created_at, expires_at, consumed_at, revoked_at)
          VALUES
            ('pair-old', 'cred-1', 'one-time-token', 'client', 'u1', ${oldIso}, ${oldIso}, NULL, NULL),
            ('pair-fresh', 'cred-2', 'one-time-token', 'client', 'u2', ${recentIso}, '2026-05-01T00:00:00.000Z', NULL, NULL)
        `;

        // Terminal manager_phases + manager_phase_claims (FK order!)
        yield* sql`
          INSERT INTO manager_phases (
            request_id, project_id, manager_id, coordinator_id, assignment_id, phase_id,
            decision_id, destination_id, action, results_json, approved_sequence,
            adopted_at, accepted
          )
          VALUES (
            'mp-done', 'proj-1', 'thread-arch', 'thread-arch', 'asgn-1', 'phase-1',
            'dec-1', 'thread-arch', 'dispatch', '[]', 1, ${oldIso}, 1
          )
        `;
        yield* sql`
          INSERT INTO manager_phase_claims (
            request_id, attempt, project_id, assignment_id, phase_id,
            manager_id, decision_id, destination_id, target_id, not_delivered
          )
          VALUES (
            'mp-done', 1, 'proj-1', 'asgn-1', 'phase-1',
            'thread-arch', 'dec-1', 'thread-arch', 'thread-arch', 'timed-out'
          )
        `;

        // Set all projectors past our highest sequence, with attachment-cleanup lagging at 0 so retention must drain it!
        yield* seedProjectorStates(sql, 100, nowIso);
        yield* sql`
          UPDATE projection_state
          SET last_applied_sequence = 0
          WHERE projector = ${ATTACHMENT_CLEANUP_PROJECTOR_NAME}
        `;

        const result: DatabaseRetentionSweepResult = yield* retention.runSweep({
          now,
          drainAll: true,
          skipReclamation: true,
        });

        expect(result.enabled).toBe(true);
        expect(result.skippedReason).toBeNull();
        expect(result.exhausted).toBe(true);
        expect(result.softDeletedThreadsPurged).toBe(1);
        expect(result.archivedOrSettledThreadsCompacted).toBe(1);
        expect(result.liveThreadsCompacted).toBe(1);
        expect(result.deletedRows.authSessions).toBe(1);
        expect(result.deletedRows.authPairingLinks).toBe(1);
        expect(result.deletedRows.managerPhaseClaims).toBe(1);
        expect(result.deletedRows.managerPhases).toBe(1);
        expect(result.strippedImportedTranscripts).toBe(1);

        // Attachment cleanup projector advanced to safe max sequence
        const cleanupRows = yield* sql<{ readonly seq: number }>`
          SELECT last_applied_sequence AS seq
          FROM projection_state
          WHERE projector = ${ATTACHMENT_CLEANUP_PROJECTOR_NAME}
        `;
        expect(cleanupRows[0]?.seq).toBe(100);

        // Monotonic pruned_through_sequence advanced
        const prunedThrough = yield* readPrunedThroughSequence(sql);
        expect(prunedThrough).toBeGreaterThan(0);

        // Project event untouched
        const projEvents = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM orchestration_events WHERE aggregate_kind = 'project'
        `;
        expect(projEvents[0]?.count).toBe(1);

        // Soft-deleted thread without worktree purged; soft-deleted with existing worktree preserved
        const remainingThreads = yield* sql<{ readonly threadId: string }>`
          SELECT thread_id AS "threadId" FROM projection_threads ORDER BY thread_id ASC
        `;
        expect(remainingThreads.map((r) => r.threadId)).toEqual([
          "thread-arch",
          "thread-coordinator",
          "thread-del-wt",
          "thread-live",
        ]);

        // Archived thread kept latest assistant message & latest turn, stripped importedTranscripts, kept keepMe
        const archMsgs = yield* sql<{ readonly messageId: string }>`
          SELECT message_id AS "messageId" FROM projection_thread_messages WHERE thread_id = 'thread-arch'
        `;
        expect(archMsgs.map((r) => r.messageId)).toEqual(["msg-arch-3"]);
        const archTurns = yield* sql<{ readonly turnId: string }>`
          SELECT turn_id AS "turnId" FROM projection_turns WHERE thread_id = 'thread-arch'
        `;
        expect(archTurns.map((r) => r.turnId)).toEqual(["turn-arch-2"]);
        const archRuntime = yield* sql<{ readonly payload: string }>`
          SELECT runtime_payload_json AS payload FROM provider_session_runtime WHERE thread_id = 'thread-arch'
        `;
        expect(decodeJson(archRuntime[0]!.payload)).toEqual({ keepMe: true });

        // Live thread kept messages, structural events, handoff activity, pruned noise event & noise activity
        const liveEvents = yield* sql<{ readonly eventId: string }>`
          SELECT event_id AS "eventId" FROM orchestration_events WHERE stream_id = 'thread-live' ORDER BY sequence ASC
        `;
        expect(liveEvents.map((r) => r.eventId)).toEqual([
          "ev-live-1",
          "ev-live-2",
          "ev-live-4",
          "ev-live-5",
        ]);
        const liveActs = yield* sql<{ readonly activityId: string }>`
          SELECT activity_id AS "activityId" FROM projection_thread_activities WHERE thread_id = 'thread-live'
        `;
        expect(liveActs.map((r) => r.activityId)).toEqual(["act-handoff"]);
        const liveCompactedBefore = yield* hasCompactedLiveThreadHistory(sql, "thread-live");
        expect(liveCompactedBefore).not.toBeNull();

        // Coordinator thread untouched
        const coordEvents = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM orchestration_events WHERE stream_id = 'thread-coordinator'
        `;
        expect(coordEvents[0]?.count).toBe(1);

        // Protected receipts kept, normal old receipt deleted
        const receipts = yield* sql<{ readonly commandId: string }>`
          SELECT command_id AS "commandId" FROM orchestration_command_receipts ORDER BY command_id ASC
        `;
        expect(receipts.map((r) => r.commandId)).toEqual([
          "cp-agent-old",
          "cp-managed-old",
          "cp-manager-phase:old",
          "cp-remote-old",
        ]);

        // Provider history index captured Claude session & account from resume_cursor_json
        const historyRows = yield* sql<{
          readonly threadId: string;
          readonly providerName: string;
          readonly providerSessionId: string;
          readonly claudeAccountId: string | null;
          readonly prunedMessageCount: number;
        }>`
          SELECT
            thread_id AS "threadId",
            provider_name AS "providerName",
            provider_session_id AS "providerSessionId",
            claude_account_id AS "claudeAccountId",
            pruned_message_count AS "prunedMessageCount"
          FROM thread_provider_history_index
          ORDER BY thread_id ASC
        `;
        expect(historyRows.map((r) => r.threadId)).toEqual([
          "thread-arch",
          "thread-del-ok",
          "thread-live",
        ]);
        const delHistory = historyRows.find((r) => r.threadId === "thread-del-ok")!;
        expect(delHistory.providerSessionId).toBe("claude-sess-del-1");
        expect(delHistory.claudeAccountId).toBe("acct-1");
        expect(delHistory.prunedMessageCount).toBe(1);
      }).pipe(
        Effect.provide(makeTestLayer(tmpDir, undefined, true)),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true }))),
      );
    },
  );

  // Creating a file can block the server for a second when the disk is busy. Only Linux lists the
  // files a process has open, SQLite's unnamed temporary ones included.
  it.effect.skipIf(!NodeFS.existsSync("/proc/self/fd"))(
    "deletes old events without a temporary file and keeps the watermark with them",
    () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-ret-tempfile-"));
      const temporaryFiles = () =>
        NodeFS.readdirSync("/proc/self/fd").flatMap((descriptor) => {
          try {
            const target = NodeFS.readlinkSync(`/proc/self/fd/${descriptor}`);
            return /etilqs_|#\d+ \(deleted\)$/.test(target) ? [target] : [];
          } catch {
            return [];
          }
        });
      const prototype = NodeSqlite.StatementSync.prototype;
      const run = prototype.run;
      const atCommit: Array<string> = [];
      let commits = 0;

      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const retention = yield* DatabaseRetention;
        yield* seedProject(sql, "proj-1", oldIso);
        yield* seedThread(sql, {
          threadId: "thread-large",
          projectId: "proj-1",
          createdAt: oldIso,
          updatedAt: oldIso,
          deletedAt: oldIso,
        });
        yield* seedThread(sql, {
          threadId: "thread-kept",
          projectId: "proj-1",
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        // Two events fill a page. Each page keeps one, so it is changed and not just freed, and a
        // step of 20 rows changes more than 64 KB.
        const payloadJson = encodeJson({ blob: "x".repeat(1_500) });
        for (let i = 1; i <= 120; i += 1) {
          for (const [streamId, occurredAt] of [
            ["thread-large", oldIso],
            ["thread-kept", nowIso],
          ] as const) {
            yield* seedEvent(sql, {
              eventId: `ev-${streamId}-${i}`,
              streamId,
              streamVersion: i,
              eventType: "thread.activity-appended",
              occurredAt,
              payloadJson,
            });
          }
        }
        yield* seedProjectorStates(sql, 1000, nowIso);

        prototype.run = function (this: NodeSqlite.StatementSync, ...args: Array<unknown>) {
          if (this.sourceSQL === "COMMIT") {
            commits += 1;
            atCommit.push(...temporaryFiles());
          }
          return Reflect.apply(run, this, args);
        } as typeof run;
        const result = yield* retention.runSweep({ now, drainAll: true, skipReclamation: true });

        expect(result.deletedRows.orchestrationEvents).toBe(120);
        const kept = yield* sql<{ readonly stream: string; readonly events: number }>`
          SELECT stream_id AS stream, COUNT(*) AS events FROM orchestration_events GROUP BY stream_id
        `;
        expect(kept).toEqual([{ stream: "thread-kept", events: 120 }]);
        // The last deleted event is the one before the last kept event.
        expect(yield* readPrunedThroughSequence(sql)).toBe(239);
        expect(commits).toBeGreaterThan(0);
        expect(atCommit).toEqual([]);
      }).pipe(
        Effect.provide(makeTestLayer(tmpDir, NodePath.join(tmpDir, "state.sqlite"), true)),
        Effect.ensuring(
          Effect.sync(() => {
            prototype.run = run;
            NodeFS.rmSync(tmpDir, { recursive: true, force: true });
          }),
        ),
      );
    },
  );

  it.effect(
    "Stage 2 & Stage 3 space reclamation enforces free-disk guard, migrates auto_vacuum to INCREMENTAL once, shrinks DB, and uses incremental_vacuum thereafter",
    () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-ret-vacuum-"));
      const dbPath = NodePath.join(tmpDir, "state.sqlite");

      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const retention = yield* DatabaseRetention;

        yield* seedProject(sql, "proj-1", oldIso);
        yield* seedThread(sql, {
          threadId: "thread-bulk-1",
          projectId: "proj-1",
          createdAt: oldIso,
          updatedAt: oldIso,
          deletedAt: oldIso,
        });

        // Insert ~2 MB of old event payload so shrinking is measurable on disk
        const bigPayload = encodeJson({ blob: "x".repeat(32_000) });
        for (let i = 1; i <= 60; i += 1) {
          yield* seedEvent(sql, {
            eventId: `ev-bulk-${i}`,
            streamId: "thread-bulk-1",
            streamVersion: i,
            eventType: "thread.activity-appended",
            occurredAt: oldIso,
            payloadJson: bigPayload,
          });
        }
        yield* seedProjectorStates(sql, 1000, nowIso);

        // First: verify free-disk guard blocks VACUUM when free disk is too small
        const guardedResult = yield* retention.runSweep({
          now,
          drainAll: true,
          freeDiskBytesOverride: 1024, // far below 3x live bytes
        });
        expect(guardedResult.reclamation.ranFullVacuum).toBe(false);
        expect(guardedResult.reclamation.fullVacuumSkippedReason).toBe(
          "insufficient_free_disk_space",
        );

        const sizeBeforeVacuum = NodeFS.statSync(dbPath).size;

        // Second: allow VACUUM with sufficient free space -> migrates auto_vacuum to INCREMENTAL (2) and shrinks DB
        const vacuumResult = yield* retention.runSweep({
          now,
          drainAll: true,
          freeDiskBytesOverride: 10 * 1024 * 1024 * 1024,
        });
        expect(vacuumResult.reclamation.ranFullVacuum).toBe(true);
        expect(vacuumResult.reclamation.autoVacuumModeAfter).toBe(2);

        const sizeAfterVacuum = NodeFS.statSync(dbPath).size;
        expect(sizeAfterVacuum).toBeLessThan(sizeBeforeVacuum);

        const state = yield* readRetentionState(sql);
        expect(state?.autoVacuumMigratedAt).not.toBeNull();
        expect(state?.lastVacuumAt).not.toBeNull();

        // Third: insert & prune another batch -> should use Stage 3 incremental_vacuum, NOT full VACUUM!
        yield* seedThread(sql, {
          threadId: "thread-bulk-2",
          projectId: "proj-1",
          createdAt: oldIso,
          updatedAt: oldIso,
          deletedAt: oldIso,
        });
        for (let i = 1; i <= 20; i += 1) {
          yield* seedEvent(sql, {
            eventId: `ev-bulk2-${i}`,
            streamId: "thread-bulk-2",
            streamVersion: i,
            eventType: "thread.activity-appended",
            occurredAt: oldIso,
            payloadJson: bigPayload,
          });
        }
        yield* seedProjectorStates(sql, 2000, nowIso);

        const stage3Result = yield* retention.runSweep({
          now,
          drainAll: true,
          freeDiskBytesOverride: 10 * 1024 * 1024 * 1024,
        });
        expect(stage3Result.reclamation.ranFullVacuum).toBe(false);
        expect(stage3Result.reclamation.ranIncrementalVacuum).toBe(true);
        expect(stage3Result.reclamation.incrementalVacuumBatches).toBeGreaterThan(0);
        expect(stage3Result.reclamation.ranWalCheckpoint).toBe(true);
      }).pipe(
        Effect.provide(makeTestLayer(tmpDir, dbPath, true)),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true }))),
      );
    },
  );

  it.effect(
    "pins threads across every active runtime, approval, rotation, manager phase, claim, return route, and move relay table",
    () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-ret-pins-"));
      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const retention = yield* DatabaseRetention;

        yield* seedProject(sql, "proj-pins", oldIso);
        const pinnedIds = [
          "t-pin-runtime",
          "t-pin-approval",
          "t-pin-user-input",
          "t-pin-rotation",
          "t-pin-phase",
          "t-pin-claim",
          "t-pin-return-route",
          "t-pin-move-restart",
          "t-pin-move-relay-thread",
          "t-pin-move-relay-worker",
        ] as const;

        for (const tid of pinnedIds) {
          yield* seedThread(sql, {
            threadId: tid,
            projectId: "proj-pins",
            createdAt: oldIso,
            updatedAt: oldIso,
            deletedAt: oldIso,
          });
          yield* seedEvent(sql, {
            eventId: `ev-${tid}`,
            streamId: tid,
            streamVersion: 1,
            eventType: "thread.created",
            occurredAt: oldIso,
          });
        }

        // 1. active_runtime
        yield* sql`
          INSERT INTO provider_session_runtime (
            thread_id, provider_name, adapter_key, runtime_mode, status, last_seen_at
          )
          VALUES ('t-pin-runtime', 'claudeAgent', 'claudeAgent', 'full-access', 'running', ${nowIso})
        `;
        // 3. pending_approval
        yield* sql`
          INSERT INTO projection_pending_approvals (
            request_id, thread_id, turn_id, status, decision, created_at
          )
          VALUES ('req-1', 't-pin-approval', 'turn-1', 'pending', NULL, ${oldIso})
        `;
        // 4. unresolved user-input.requested
        yield* sql`
          INSERT INTO projection_thread_activities (
            activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at
          )
          VALUES ('act-ui-1', 't-pin-user-input', 'turn-1', 'info', 'user-input.requested', 'ask', '{"requestId":"ui-1"}', ${oldIso})
        `;
        // 5. provider_session_rotation
        yield* sql`
          INSERT INTO provider_session_rotation (
            thread_id, session_key, started_at, handoff, prepared_at
          )
          VALUES ('t-pin-rotation', 'sk-1', ${oldIso}, 'pending-handoff', ${oldIso})
        `;
        // 6. unresolved manager_phases
        yield* sql`
          INSERT INTO manager_phases (
            request_id, project_id, manager_id, coordinator_id, assignment_id, phase_id,
            decision_id, destination_id, action, results_json, approved_sequence, accepted
          )
          VALUES (
            'mp-open', 'proj-pins', 't-pin-phase', 't-pin-phase', 'a1', 'p1',
            'd1', 't-pin-phase', 'dispatch', '[]', 1, 0
          )
        `;
        // 7. open manager_phase_claims (linked to an accepted phase so ONLY the open claim pins t-pin-claim)
        yield* sql`
          INSERT INTO manager_phases (
            request_id, project_id, manager_id, coordinator_id, assignment_id, phase_id,
            decision_id, destination_id, action, results_json, approved_sequence, adopted_at, accepted
          )
          VALUES (
            'mp-for-claim', 'proj-pins', 't-pin-phase', 't-pin-phase', 'a2', 'p2',
            'd2', 't-pin-phase', 'dispatch', '[]', 1, ${oldIso}, 1
          )
        `;
        yield* sql`
          INSERT INTO manager_phase_claims (
            request_id, attempt, project_id, assignment_id, phase_id,
            manager_id, decision_id, destination_id, target_id, not_delivered
          )
          VALUES (
            'mp-for-claim', 1, 'proj-pins', 'a2', 'p2',
            't-pin-phase', 'd2', 't-pin-phase', 't-pin-claim', NULL
          )
        `;
        // 8. worker_return_routes
        yield* sql`
          INSERT INTO worker_return_routes (
            thread_id, worker_project, origin, home, destination, target, move_id
          )
          VALUES ('t-pin-return-route', 'proj-pins', 'orig', 'home', 'dest', 'target', 'move-x')
        `;
        // 9. project_move_provider_restarts
        yield* sql`
          INSERT INTO project_move_provider_restarts (thread_id, move_id)
          VALUES ('t-pin-move-restart', 'move-x')
        `;
        // 10. project_move_agent_relays (pins BOTH thread_id and worker_id)
        yield* sql`
          INSERT INTO project_move_agent_relays (
            home_project_id, move_id, worker_id, worker_project_id, thread_id
          )
          VALUES ('proj-pins', 'move-x', 't-pin-move-relay-worker', 'proj-pins', 't-pin-move-relay-thread')
        `;

        yield* seedProjectorStates(sql, 200, nowIso);

        const res = yield* retention.runSweep({ now, drainAll: true, skipReclamation: true });
        expect(res.softDeletedThreadsPurged).toBe(0);
        expect(res.deletedRows.orchestrationEvents).toBe(0);

        const count = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM projection_threads
        `;
        expect(count[0]?.count).toBe(pinnedIds.length);
      }).pipe(
        Effect.provide(makeTestLayer(tmpDir, undefined, true)),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true }))),
      );
    },
  );

  it.effect(
    "clamps ProjectionPipeline bootstrap and invalidates ProjectionSnapshotQuery handoffMarkerCache on watermark advance",
    () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-ret-livefix-"));
      const baseCfgLayer = ServerConfig.layerTest(tmpDir, tmpDir);
      const snapshotAndPipelineLayer = Layer.mergeAll(
        OrchestrationProjectionSnapshotQueryLive.pipe(
          Layer.provide(ThreadBackgroundLiveness.layer),
          Layer.provide(ThreadPlanProgress.layer),
          Layer.provide(
            Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
              resolve: () => Effect.succeed(null),
            }),
          ),
        ),
        OrchestrationProjectionPipelineLive.pipe(
          Layer.provide(OrchestrationEventStoreLive),
          Layer.provide(ProjectionStateRepositoryLive),
        ),
      ).pipe(
        Layer.provideMerge(SqlitePersistenceMemory),
        Layer.provideMerge(baseCfgLayer),
        Layer.provideMerge(NodeServices.layer),
      );

      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const snapshotQuery = yield* ProjectionSnapshotQuery;
        const pipeline = yield* OrchestrationProjectionPipeline;

        yield* seedProject(sql, "proj-fix", oldIso);
        yield* seedThread(sql, {
          threadId: "thread-cache",
          projectId: "proj-fix",
          createdAt: oldIso,
          updatedAt: oldIso,
        });
        yield* seedEvent(sql, {
          eventId: "ev-hf-1",
          streamId: "thread-cache",
          streamVersion: 1,
          eventType: "thread.activity-appended",
          occurredAt: oldIso,
          commandId: "cp-handoff-hf-1",
          payloadJson: encodeJson({
            activity: {
              id: "act-hf-1",
              tone: "info",
              kind: "agent.handoff.fenced",
              summary: "fenced",
              payload: {},
              turnId: null,
              createdAt: oldIso,
            },
          }),
        });
        yield* seedEvent(sql, {
          eventId: "ev-hf-2",
          streamId: "thread-cache",
          streamVersion: 2,
          eventType: "thread.activity-appended",
          occurredAt: oldIso,
          payloadJson: encodeJson({
            activity: {
              id: "act-hf-2",
              tone: "info",
              kind: "tool.completed",
              summary: "tail",
              payload: {},
              turnId: null,
              createdAt: oldIso,
            },
          }),
        });

        // Warm handoffMarkerCache while pruned_through_sequence = 0
        const firstHandoffs = yield* snapshotQuery.getHandoffActivities(
          ThreadId.make("thread-cache"),
        );
        expect(firstHandoffs.map((a) => a.id)).toEqual(["act-hf-1"]);

        // Simulate retention pruning the earlier event and advancing pruned_through_sequence
        // while keeping head sequence unchanged (ev-hf-2 is still the head!)
        yield* sql`DELETE FROM orchestration_events WHERE event_id = 'ev-hf-1'`;
        yield* sql`
          UPDATE orchestration_retention_state
          SET pruned_through_sequence = 50
          WHERE id = 1
        `;

        // handoffMarkerCache MUST invalidate because pruned_through_sequence advanced
        const secondHandoffs = yield* snapshotQuery.getHandoffActivities(
          ThreadId.make("thread-cache"),
        );
        expect(secondHandoffs).toEqual([]);

        // Verify NULL -> 0 watermark handling when ALL thread events are pruned
        yield* sql`DELETE FROM orchestration_events WHERE stream_id = 'thread-cache'`;
        const detail = yield* snapshotQuery.getThreadDetailById(ThreadId.make("thread-cache"));
        expect(Option.isSome(detail)).toBe(true);

        // Verify ProjectionPipeline.bootstrap clamps missing/lagging projectors to pruned_through_sequence (50)
        yield* sql`DELETE FROM projection_state`;
        yield* pipeline.bootstrap;
        const clampedStates = yield* sql<{ readonly projector: string; readonly seq: number }>`
          SELECT projector, last_applied_sequence AS seq FROM projection_state
        `;
        expect(clampedStates.length).toBeGreaterThan(0);
        for (const row of clampedStates) {
          expect(row.seq).toBeGreaterThanOrEqual(50);
        }
      }).pipe(
        Effect.provide(snapshotAndPipelineLayer),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true }))),
      );
    },
  );

  it.effect(
    "preserves agentPushes.ts receipt-to-event joins, delivery ledgers, suppression activities, and held deliveries across sweeps",
    () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-ret-agent-pushes-"));
      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const retention = yield* DatabaseRetention;
        const pushQueries = makeAgentPushQueries(sql);
        const projectId = ProjectId.make("proj-ap");

        yield* seedProject(sql, projectId, oldIso);

        // Live recipient + settled non-archived worker + held delivery recipient
        const liveRecipient = "t-live-recipient";
        const settledWorker = "t-settled-worker";
        const heldRecipient = "t-held-recipient";

        yield* seedThread(sql, {
          threadId: liveRecipient,
          projectId,
          createdAt: oldIso,
          updatedAt: oldIso,
        });
        yield* seedThread(sql, {
          threadId: settledWorker,
          projectId,
          createdAt: oldIso,
          updatedAt: oldIso,
          settledAt: oldIso,
        });
        yield* seedThread(sql, {
          threadId: heldRecipient,
          projectId,
          createdAt: oldIso,
          updatedAt: oldIso,
        });

        // Helper to insert a command receipt tied to a specific event sequence
        const seedReceipt = (commandId: string, threadId: string, resultSequence: number) =>
          sql`
            INSERT INTO orchestration_command_receipts (
              command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, error
            )
            VALUES (${commandId}, 'thread', ${threadId}, ${oldIso}, ${resultSequence}, 'accepted', NULL)
          `.pipe(Effect.asVoid);

        const getSeq = (eventId: string) =>
          sql<{ readonly sequence: number }>`
            SELECT sequence FROM orchestration_events WHERE event_id = ${eventId}
          `.pipe(Effect.map((rows) => rows[0]!.sequence));

        // 1. Completed cp-push result delivered >5 days ago on settledWorker -> liveRecipient
        const workerReqId = "req-completed-1";
        const pushMsgId = `cp-push:${settledWorker}:${workerReqId}`;
        yield* sql`
          INSERT INTO projection_thread_messages (
            message_id, thread_id, turn_id, role, text, attachments_json, source_json,
            is_streaming, created_at, updated_at
          )
          VALUES (
            ${workerReqId}, ${settledWorker}, 'turn-w-1', 'user', 'do work', NULL,
            ${encodeJson({ kind: "agent", replyTo: liveRecipient })},
            0, ${oldIso}, ${oldIso}
          ),
          (
            ${pushMsgId}, ${liveRecipient}, NULL, 'user', 'work done', NULL,
            ${encodeJson({ kind: "agent", threadId: settledWorker })},
            0, ${oldIso}, ${oldIso}
          )
        `;
        yield* sql`
          INSERT INTO projection_turns (
            thread_id, turn_id, pending_message_id, assistant_message_id, state,
            checkpoint_files_json, requested_at, started_at, completed_at
          )
          VALUES (
            ${settledWorker}, 'turn-w-1', ${workerReqId}, NULL, 'completed',
            '[]', ${oldIso}, ${oldIso}, ${oldIso}
          ),
          (
            ${liveRecipient}, 'turn-r-1', ${pushMsgId}, NULL, 'completed',
            '[]', ${oldIso}, ${oldIso}, ${oldIso}
          )
        `;
        yield* seedEvent(sql, {
          eventId: "ev-push-append",
          streamId: liveRecipient,
          streamVersion: 1,
          eventType: "thread.message-sent",
          commandId: pushMsgId,
          occurredAt: oldIso,
          payloadJson: encodeJson({ threadId: liveRecipient, messageId: pushMsgId, role: "user" }),
        });
        const pushAppendSeq = yield* getSeq("ev-push-append");
        yield* seedReceipt(pushMsgId, liveRecipient, pushAppendSeq);
        yield* seedEvent(sql, {
          eventId: "ev-push-start",
          streamId: liveRecipient,
          streamVersion: 2,
          eventType: "thread.turn-start-requested",
          commandId: `cp-start:${pushMsgId}`,
          occurredAt: oldIso,
          payloadJson: encodeJson({ threadId: liveRecipient, messageId: pushMsgId }),
        });
        yield* seedReceipt(`cp-start:${pushMsgId}`, liveRecipient, yield* getSeq("ev-push-start"));

        // 2. Completed managed-v2 delivery (cp-send:<t>:managed-v2:cp-managed-send:done)
        const managedDoneCmd = "cp-managed-send:done";
        const managedDoneMsgId = `cp-send:${liveRecipient}:managed-v2:${managedDoneCmd}`;
        yield* sql`
          INSERT INTO projection_thread_messages (
            message_id, thread_id, turn_id, role, text, attachments_json, source_json,
            is_streaming, created_at, updated_at
          )
          VALUES (
            ${managedDoneMsgId}, ${liveRecipient}, NULL, 'user', 'managed done', NULL, NULL,
            0, ${oldIso}, ${oldIso}
          )
        `;
        yield* seedEvent(sql, {
          eventId: "ev-managed-done",
          streamId: liveRecipient,
          streamVersion: 3,
          eventType: "thread.message-sent",
          commandId: managedDoneCmd,
          occurredAt: oldIso,
          payloadJson: encodeJson({
            threadId: liveRecipient,
            messageId: managedDoneMsgId,
            role: "user",
          }),
        });
        yield* seedReceipt(managedDoneCmd, liveRecipient, yield* getSeq("ev-managed-done"));
        yield* seedEvent(sql, {
          eventId: "ev-managed-done-start",
          streamId: liveRecipient,
          streamVersion: 4,
          eventType: "thread.turn-start-requested",
          commandId: `cp-start:${managedDoneMsgId}`,
          occurredAt: oldIso,
          payloadJson: encodeJson({ threadId: liveRecipient, messageId: managedDoneMsgId }),
        });
        yield* seedReceipt(
          `cp-start:${managedDoneMsgId}`,
          liveRecipient,
          yield* getSeq("ev-managed-done-start"),
        );

        // 3. Cancelled/stopped managed-v2 delivery (suppressed ONLY by thread.session-stop-requested boundary!)
        const managedStoppedCmd = "cp-managed-send:stopped";
        const managedStoppedMsgId = `cp-send:${liveRecipient}:managed-v2:${managedStoppedCmd}`;
        yield* sql`
          INSERT INTO projection_thread_messages (
            message_id, thread_id, turn_id, role, text, attachments_json, source_json,
            is_streaming, created_at, updated_at
          )
          VALUES (
            ${managedStoppedMsgId}, ${liveRecipient}, NULL, 'user', 'managed stopped', NULL, NULL,
            0, ${oldIso}, ${oldIso}
          )
        `;
        yield* seedEvent(sql, {
          eventId: "ev-managed-stopped",
          streamId: liveRecipient,
          streamVersion: 5,
          eventType: "thread.message-sent",
          commandId: managedStoppedCmd,
          occurredAt: oldIso,
          payloadJson: encodeJson({
            threadId: liveRecipient,
            messageId: managedStoppedMsgId,
            role: "user",
          }),
        });
        yield* seedReceipt(managedStoppedCmd, liveRecipient, yield* getSeq("ev-managed-stopped"));
        yield* seedEvent(sql, {
          eventId: "ev-managed-stop-boundary",
          streamId: liveRecipient,
          streamVersion: 6,
          eventType: "thread.session-stop-requested",
          commandId: "mcp-agent-session-stop:1",
          occurredAt: oldIso,
          payloadJson: encodeJson({ threadId: liveRecipient }),
        });

        // 4. Dropped request on settledWorker suppressed ONLY by agent-send.dropped activity
        const droppedReqId = "req-dropped-1";
        yield* sql`
          INSERT INTO projection_thread_messages (
            message_id, thread_id, turn_id, role, text, attachments_json, source_json,
            is_streaming, created_at, updated_at
          )
          VALUES (
            ${droppedReqId}, ${settledWorker}, 'turn-w-dropped', 'user', 'dropped req', NULL,
            ${encodeJson({ kind: "agent", replyTo: liveRecipient })},
            0, ${oldIso}, ${oldIso}
          )
        `;
        yield* sql`
          INSERT INTO projection_turns (
            thread_id, turn_id, pending_message_id, assistant_message_id, state,
            checkpoint_files_json, requested_at, started_at, completed_at
          )
          VALUES (
            ${settledWorker}, 'turn-w-dropped', ${droppedReqId}, NULL, 'interrupted',
            '[]', ${oldIso}, ${oldIso}, ${oldIso}
          )
        `;
        yield* sql`
          INSERT INTO projection_thread_activities (
            activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at
          )
          VALUES (
            'act-dropped-1', ${settledWorker}, NULL, 'info', 'agent-send.dropped',
            'dropped', ${encodeJson({ messageId: droppedReqId })}, ${oldIso}
          ),
          (
            'act-noise-worker', ${settledWorker}, NULL, 'info', 'tool.completed',
            'old noise', '{}', ${oldIso}
          )
        `;

        // 5. Uncertain provider.turn.start.failed on liveRecipient (suppresses retry delivery)
        const uncertainPushId = `cp-push:${settledWorker}:req-uncertain`;
        yield* sql`
          INSERT INTO projection_thread_messages (
            message_id, thread_id, turn_id, role, text, attachments_json, source_json,
            is_streaming, created_at, updated_at
          )
          VALUES (
            ${uncertainPushId}, ${liveRecipient}, NULL, 'user', 'uncertain push', NULL,
            ${encodeJson({ kind: "agent", threadId: settledWorker })},
            0, ${oldIso}, ${oldIso}
          )
        `;
        yield* seedEvent(sql, {
          eventId: "ev-uncertain-append",
          streamId: liveRecipient,
          streamVersion: 7,
          eventType: "thread.message-sent",
          commandId: uncertainPushId,
          occurredAt: oldIso,
          payloadJson: encodeJson({
            threadId: liveRecipient,
            messageId: uncertainPushId,
            role: "user",
          }),
        });
        yield* seedReceipt(uncertainPushId, liveRecipient, yield* getSeq("ev-uncertain-append"));
        yield* seedEvent(sql, {
          eventId: "ev-uncertain-start",
          streamId: liveRecipient,
          streamVersion: 8,
          eventType: "thread.turn-start-requested",
          commandId: `cp-start:${uncertainPushId}`,
          occurredAt: oldIso,
          payloadJson: encodeJson({ threadId: liveRecipient, messageId: uncertainPushId }),
        });
        yield* seedReceipt(
          `cp-start:${uncertainPushId}`,
          liveRecipient,
          yield* getSeq("ev-uncertain-start"),
        );
        yield* seedEvent(sql, {
          eventId: "ev-uncertain-fail",
          streamId: liveRecipient,
          streamVersion: 9,
          eventType: "thread.activity-appended",
          occurredAt: oldIso,
          payloadJson: encodeJson({
            activity: {
              kind: "provider.turn.start.failed",
              payload: { requestId: uncertainPushId, resultDelivery: "uncertain" },
            },
          }),
        });
        yield* sql`
          INSERT INTO projection_thread_activities (
            activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at
          )
          VALUES (
            'act-uncertain-fail', ${liveRecipient}, NULL, 'error', 'provider.turn.start.failed',
            'uncertain', ${encodeJson({ requestId: uncertainPushId, resultDelivery: "uncertain" })}, ${oldIso}
          ),
          (
            'act-noise-live', ${liveRecipient}, NULL, 'info', 'tool.completed',
            'old noise', '{}', ${oldIso}
          )
        `;

        // Noisy old events on liveRecipient and settledWorker that SHOULD be pruned
        yield* seedEvent(sql, {
          eventId: "ev-noise-live",
          streamId: liveRecipient,
          streamVersion: 10,
          eventType: "thread.turn-diff-completed",
          occurredAt: oldIso,
        });
        yield* seedEvent(sql, {
          eventId: "ev-noise-worker",
          streamId: settledWorker,
          streamVersion: 1,
          eventType: "thread.turn-diff-completed",
          occurredAt: oldIso,
        });

        // 6. Held/pending delivery on heldRecipient (MUST pin heldRecipient and survive untouched!)
        const heldMsgId = `cp-send:${heldRecipient}:held-1`;
        yield* sql`
          INSERT INTO projection_thread_messages (
            message_id, thread_id, turn_id, role, text, attachments_json, source_json,
            is_streaming, created_at, updated_at
          )
          VALUES (
            ${heldMsgId}, ${heldRecipient}, NULL, 'user', 'held delivery', NULL, NULL,
            0, ${oldIso}, ${oldIso}
          )
        `;
        yield* seedEvent(sql, {
          eventId: "ev-held-append",
          streamId: heldRecipient,
          streamVersion: 1,
          eventType: "thread.message-sent",
          commandId: heldMsgId,
          occurredAt: oldIso,
          payloadJson: encodeJson({ threadId: heldRecipient, messageId: heldMsgId, role: "user" }),
        });
        yield* seedReceipt(heldMsgId, heldRecipient, yield* getSeq("ev-held-append"));
        yield* seedEvent(sql, {
          eventId: "ev-held-noise",
          streamId: heldRecipient,
          streamVersion: 2,
          eventType: "thread.turn-diff-completed",
          occurredAt: oldIso,
        });

        // Extra protected receipt prefixes (must survive Step 7!)
        const extraProtectedCmds = [
          "cp-retry:msg-1",
          "cp-registry-retry:42",
          "cp-schedule:sched-1",
          "cp-schedule-run:run-1",
          "cp-status:status-1",
          "cp-handoff-1",
          "cp-peer-fyi:peer-1",
          "cp-result-capacity:cap-1",
        ] as const;
        for (const cmdId of extraProtectedCmds) {
          yield* seedReceipt(cmdId, liveRecipient, pushAppendSeq);
        }
        yield* seedReceipt("unprotected-old-cmd-1", liveRecipient, pushAppendSeq);

        yield* seedProjectorStates(sql, 500, nowIso);

        const owedBefore = yield* pushQueries.listOwedResults(projectId);
        const deliveriesBefore = yield* pushQueries.listDeliveries(projectId);
        expect(owedBefore).toEqual([]);
        expect(deliveriesBefore.map((d) => d.messageId)).toEqual([heldMsgId]);

        const sweep = yield* retention.runSweep({
          now,
          drainAll: true,
          skipReclamation: true,
        });

        // Confirm real pruning happened on non-pinned threads while heldRecipient was pinned
        expect(sweep.deletedRows.orchestrationEvents).toBe(2); // ev-noise-live + ev-noise-worker
        expect(sweep.deletedRows.projectionThreadActivities).toBe(2); // act-noise-live + act-noise-worker
        expect(sweep.deletedRows.orchestrationCommandReceipts).toBe(1); // unprotected-old-cmd-1 only

        // Confirm ZERO resurrected owed results or duplicate deliveries, and held delivery preserved!
        const owedAfter = yield* pushQueries.listOwedResults(projectId);
        const deliveriesAfter = yield* pushQueries.listDeliveries(projectId);
        expect(owedAfter).toEqual(owedBefore);
        expect(deliveriesAfter).toEqual(deliveriesBefore);

        // Held thread was pinned so even its old noisy event survived untouched
        const heldNoiseCount = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM orchestration_events WHERE event_id = 'ev-held-noise'
        `;
        expect(heldNoiseCount[0]?.count).toBe(1);

        // Suppression activities survived
        const keptActivities = yield* sql<{ readonly activityId: string }>`
          SELECT activity_id AS "activityId" FROM projection_thread_activities ORDER BY activity_id
        `;
        expect(keptActivities.map((r) => r.activityId)).toEqual([
          "act-dropped-1",
          "act-uncertain-fail",
        ]);
      }).pipe(
        Effect.provide(makeTestLayer(tmpDir, undefined, true)),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true }))),
      );
    },
  );

  it.effect(
    "preserves OrchestrationEngine first-agent-turn guard (cp-agent-create thread.created + later thread.turn-start-requested)",
    () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-ret-first-turn-"));
      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const retention = yield* DatabaseRetention;

        yield* seedProject(sql, "proj-ft", oldIso);
        yield* seedThread(sql, {
          threadId: "t-agent-ft",
          projectId: "proj-ft",
          createdAt: oldIso,
          updatedAt: oldIso,
        });
        yield* sql`
          INSERT INTO projection_thread_messages (
            message_id, thread_id, turn_id, role, text, attachments_json, source_json,
            is_streaming, created_at, updated_at
          )
          VALUES (
            'msg-ft-1', 't-agent-ft', NULL, 'user', 'hello agent', NULL, NULL,
            0, ${oldIso}, ${oldIso}
          )
        `;
        yield* seedEvent(sql, {
          eventId: "ev-ft-create",
          streamId: "t-agent-ft",
          streamVersion: 1,
          eventType: "thread.created",
          commandId: "cp-agent-create:req-1",
          occurredAt: oldIso,
        });
        yield* seedEvent(sql, {
          eventId: "ev-ft-start",
          streamId: "t-agent-ft",
          streamVersion: 2,
          eventType: "thread.turn-start-requested",
          occurredAt: oldIso,
          payloadJson: encodeJson({ threadId: "t-agent-ft", messageId: "msg-ft-1" }),
        });
        yield* seedEvent(sql, {
          eventId: "ev-ft-noise",
          streamId: "t-agent-ft",
          streamVersion: 3,
          eventType: "thread.turn-diff-completed",
          occurredAt: oldIso,
        });
        yield* seedProjectorStates(sql, 100, nowIso);

        const sweep = yield* retention.runSweep({
          now,
          drainAll: true,
          skipReclamation: true,
        });
        expect(sweep.deletedRows.orchestrationEvents).toBe(1); // only ev-ft-noise

        // Exact OrchestrationEngine.ts:826 first-agent-turn guard check:
        // must return 0 (NOT a first agent turn, because turn-start-requested after created survived)
        const guardRows = yield* sql<{ readonly isFirstTurn: number }>`
          SELECT EXISTS (
            SELECT 1
            FROM orchestration_events AS created
            WHERE created.aggregate_kind = 'thread'
              AND created.stream_id = 't-agent-ft'
              AND created.event_type = 'thread.created'
              AND created.command_id LIKE 'cp-agent-create:%'
              AND NOT EXISTS (
                SELECT 1
                FROM orchestration_events AS started
                WHERE started.aggregate_kind = 'thread'
                  AND started.stream_id = created.stream_id
                  AND started.event_type = 'thread.turn-start-requested'
                  AND started.sequence > created.sequence
              )
          ) AS "isFirstTurn"
        `;
        expect(guardRows[0]?.isFirstTurn).toBe(0);
      }).pipe(
        Effect.provide(makeTestLayer(tmpDir, undefined, true)),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true }))),
      );
    },
  );

  it.effect(
    "allows committed project_move_receipts (active / rolled-back) and blocks in-flight phases",
    () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-ret-move-phases-"));
      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const retention = yield* DatabaseRetention;

        yield* seedProject(sql, "proj-mv", oldIso);
        yield* seedThread(sql, {
          threadId: "t-mv-1",
          projectId: "proj-mv",
          createdAt: oldIso,
          updatedAt: oldIso,
          deletedAt: oldIso,
        });
        yield* seedProjectorStates(sql, 100, nowIso);

        // Steady-state committed ("active") and rolled-back receipts must NOT block retention
        yield* sql`
          INSERT INTO project_move_receipts (move_id, project_id, peer_id, peer_project_id, role, phase)
          VALUES
            ('move-active', 'proj-mv', 'peer-1', 'peer-proj-1', 'source', 'active'),
            ('move-rb', 'proj-mv', 'peer-1', 'peer-proj-1', 'source', 'rolled-back')
        `;
        const allowedSweep = yield* retention.runSweep({
          now,
          drainAll: true,
          skipReclamation: true,
        });
        expect(allowedSweep.blockedReasons).toEqual([]);
        expect(allowedSweep.softDeletedThreadsPurged).toBe(1);

        // In-flight phases MUST block retention
        for (const phase of ["preparing", "fenced", "staging", "rolling-back", "returning"]) {
          yield* sql`DELETE FROM project_move_receipts`;
          yield* sql`
            INSERT INTO project_move_receipts (move_id, project_id, peer_id, peer_project_id, role, phase)
            VALUES ('move-inflight', 'proj-mv', 'peer-1', 'peer-proj-1', 'source', ${phase})
          `;
          const blockedSweep = yield* retention.runSweep({
            now,
            drainAll: true,
            skipReclamation: true,
          });
          expect(blockedSweep.blockedReasons).toContain("in_flight_project_move_receipt");
        }
      }).pipe(
        Effect.provide(makeTestLayer(tmpDir, undefined, true)),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true }))),
      );
    },
  );

  it.effect(
    "populates thread_provider_history_index.pull_requests_json from real projection_thread_pull_requests columns",
    () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-ret-prs-"));
      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const retention = yield* DatabaseRetention;

        yield* seedProject(sql, "proj-pr", oldIso);
        yield* seedThread(sql, {
          threadId: "t-pr-1",
          projectId: "proj-pr",
          createdAt: oldIso,
          updatedAt: oldIso,
          deletedAt: oldIso,
        });
        yield* sql`
          INSERT INTO projection_thread_pull_requests (
            thread_id, host, repository, number, url, source, linked_at, snapshot_json, stack_json
          )
          VALUES (
            't-pr-1',
            'github.com',
            'Control-Plane-Apps/control-plane',
            1234,
            'https://github.com/Control-Plane-Apps/control-plane/pull/1234',
            'manual',
            ${oldIso},
            ${encodeJson({ title: "Database retention compaction", state: "open" })},
            NULL
          )
        `;
        yield* seedProjectorStates(sql, 100, nowIso);

        const sweep = yield* retention.runSweep({
          now,
          drainAll: true,
          skipReclamation: true,
        });
        expect(sweep.softDeletedThreadsPurged).toBe(1);

        const rows = yield* sql<{ readonly pullRequestsJson: string | null }>`
          SELECT pull_requests_json AS "pullRequestsJson"
          FROM thread_provider_history_index
          WHERE thread_id = 't-pr-1'
        `;
        expect(rows.length).toBe(1);
        expect(rows[0]?.pullRequestsJson).not.toBeNull();
        const parsed = decodeJson(rows[0]!.pullRequestsJson!) as ReadonlyArray<
          Record<string, unknown>
        >;
        expect(parsed).toEqual([
          {
            host: "github.com",
            repository: "Control-Plane-Apps/control-plane",
            number: 1234,
            url: "https://github.com/Control-Plane-Apps/control-plane/pull/1234",
            source: "manual",
            linkedAt: oldIso,
            title: "Database retention compaction",
            state: "open",
          },
        ]);
      }).pipe(
        Effect.provide(makeTestLayer(tmpDir, undefined, true)),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true }))),
      );
    },
  );

  it.effect(
    "detects nested runtime/db-backup/<updateId>/.restore-pending marker in checkServiceUpdateHold",
    () =>
      Effect.sync(() => {
        const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-ret-nested-rp-"));
        try {
          const updateBackupDir = NodePath.join(tmpDir, "runtime", "db-backup", "upd-2026-04-15");
          NodeFS.mkdirSync(updateBackupDir, { recursive: true });
          expect(checkServiceUpdateHold(tmpDir)).toEqual({ blocked: false, reasons: [] });

          NodeFS.writeFileSync(NodePath.join(updateBackupDir, ".restore-pending"), "pending");
          const hold = checkServiceUpdateHold(tmpDir);
          expect(hold.blocked).toBe(true);
          expect(hold.reasons).toContain("service_update_restore_pending");
        } finally {
          NodeFS.rmSync(tmpDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "gates null-timestamp stopped manager_phases on referenced thread updated_at age",
    () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-ret-mp-nullts-"));
      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const retention = yield* DatabaseRetention;

        yield* seedProject(sql, "proj-mp", oldIso);
        yield* seedThread(sql, {
          threadId: "t-mp-recent",
          projectId: "proj-mp",
          createdAt: oldIso,
          updatedAt: recentIso,
          archivedAt: recentIso,
        });
        yield* seedThread(sql, {
          threadId: "t-mp-old",
          projectId: "proj-mp",
          createdAt: oldIso,
          updatedAt: oldIso,
          archivedAt: oldIso,
        });

        yield* sql`
          INSERT INTO manager_phases (
            request_id, project_id, manager_id, coordinator_id, assignment_id, phase_id,
            decision_id, destination_id, action, results_json, approved_sequence,
            trigger_completed_at, adopted_at, stopped, accepted
          )
          VALUES (
            'mp-nullts-recent', 'proj-mp', 't-mp-recent', 't-mp-recent', 'a1', 'p1',
            'd1', 't-mp-recent', 'dispatch', '[]', 1,
            NULL, NULL, 'cancelled', 0
          ),
          (
            'mp-nullts-old', 'proj-mp', 't-mp-old', 't-mp-old', 'a2', 'p2',
            'd2', 't-mp-old', 'dispatch', '[]', 1,
            NULL, NULL, 'cancelled', 0
          )
        `;
        yield* seedProjectorStates(sql, 100, nowIso);

        const sweep = yield* retention.runSweep({
          now,
          drainAll: true,
          skipReclamation: true,
        });
        expect(sweep.deletedRows.managerPhases).toBe(1);

        const remaining = yield* sql<{ readonly requestId: string }>`
          SELECT request_id AS "requestId" FROM manager_phases
        `;
        expect(remaining.map((r) => r.requestId)).toEqual(["mp-nullts-recent"]);
      }).pipe(
        Effect.provide(makeTestLayer(tmpDir, undefined, true)),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true }))),
      );
    },
  );

  it.effect(
    "Sweep A2 preserves latest thread.created and handoff marker events on archived threads without stalling batches",
    () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-ret-arch-handoff-"));
      const baseConfigLayer = ServerConfig.layerTest(tmpDir, tmpDir);
      const configLayer = Layer.effect(
        ServerConfig,
        Effect.map(ServerConfig, (cfg) => ({
          ...cfg,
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
      ).pipe(Layer.provide(baseConfigLayer), Layer.provide(NodeServices.layer));
      const fullLayer = Layer.mergeAll(
        DatabaseRetentionLive,
        OrchestrationProjectionSnapshotQueryLive.pipe(
          Layer.provide(ThreadBackgroundLiveness.layer),
          Layer.provide(ThreadPlanProgress.layer),
          Layer.provide(
            Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
              resolve: () => Effect.succeed(null),
            }),
          ),
        ),
      ).pipe(
        Layer.provideMerge(SqlitePersistenceMemory),
        Layer.provideMerge(configLayer),
        Layer.provideMerge(NodeServices.layer),
      );

      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const retention = yield* DatabaseRetention;
        const snapshotQuery = yield* ProjectionSnapshotQuery;

        yield* seedProject(sql, "proj-ah", oldIso);
        yield* seedThread(sql, {
          threadId: "t-arch-fenced",
          projectId: "proj-ah",
          createdAt: oldIso,
          updatedAt: oldIso,
          archivedAt: oldIso,
        });
        yield* seedThread(sql, {
          threadId: "t-arch-held",
          projectId: "proj-ah",
          createdAt: oldIso,
          updatedAt: oldIso,
          archivedAt: oldIso,
        });

        // Archived thread 1: earlier use of ID (stale created + stale released), then latest
        // thread.created ID-reuse boundary, then agent.handoff.fenced, plus prunable noise
        // exceeding batchRows=2 to prove SQL exclusion before LIMIT does not stall batches.
        yield* seedEvent(sql, {
          eventId: "ev-af-created-old",
          streamId: "t-arch-fenced",
          streamVersion: 1,
          eventType: "thread.created",
          occurredAt: oldIso,
        });
        yield* seedEvent(sql, {
          eventId: "ev-af-stale-released",
          streamId: "t-arch-fenced",
          streamVersion: 2,
          eventType: "thread.activity-appended",
          occurredAt: oldIso,
          commandId: "cp-handoff-af-stale-released",
          payloadJson: encodeJson({
            activity: {
              id: "act-af-stale-released",
              tone: "info",
              kind: "agent.handoff.released",
              summary: "stale released before ID reuse",
              payload: {},
              turnId: null,
              createdAt: oldIso,
            },
          }),
        });
        yield* seedEvent(sql, {
          eventId: "ev-af-created-latest",
          streamId: "t-arch-fenced",
          streamVersion: 3,
          eventType: "thread.created",
          occurredAt: oldIso,
        });
        yield* seedEvent(sql, {
          eventId: "ev-af-fenced",
          streamId: "t-arch-fenced",
          streamVersion: 4,
          eventType: "thread.activity-appended",
          occurredAt: oldIso,
          commandId: "cp-handoff-af-fenced",
          payloadJson: encodeJson({
            activity: {
              id: "act-af-fenced",
              tone: "info",
              kind: "agent.handoff.fenced",
              summary: "fenced after handoff",
              payload: {},
              turnId: null,
              createdAt: oldIso,
            },
          }),
        });
        yield* seedEvent(sql, {
          eventId: "ev-af-noise-1",
          streamId: "t-arch-fenced",
          streamVersion: 5,
          eventType: "thread.turn-diff-completed",
          occurredAt: oldIso,
        });
        yield* seedEvent(sql, {
          eventId: "ev-af-noise-2",
          streamId: "t-arch-fenced",
          streamVersion: 6,
          eventType: "thread.turn-diff-completed",
          occurredAt: oldIso,
        });
        yield* seedEvent(sql, {
          eventId: "ev-af-noise-3",
          streamId: "t-arch-fenced",
          streamVersion: 7,
          eventType: "thread.turn-diff-completed",
          occurredAt: oldIso,
        });

        // Archived thread 2: thread.created + agent.handoff.held + prunable noise
        yield* seedEvent(sql, {
          eventId: "ev-ah-created",
          streamId: "t-arch-held",
          streamVersion: 1,
          eventType: "thread.created",
          occurredAt: oldIso,
        });
        yield* seedEvent(sql, {
          eventId: "ev-ah-held",
          streamId: "t-arch-held",
          streamVersion: 2,
          eventType: "thread.activity-appended",
          occurredAt: oldIso,
          commandId: "cp-handoff-ah-held",
          payloadJson: encodeJson({
            activity: {
              id: "act-ah-held",
              tone: "info",
              kind: "agent.handoff.held",
              summary: "held on archived source",
              payload: {},
              turnId: null,
              createdAt: oldIso,
            },
          }),
        });
        yield* seedEvent(sql, {
          eventId: "ev-ah-noise-1",
          streamId: "t-arch-held",
          streamVersion: 3,
          eventType: "thread.turn-diff-completed",
          occurredAt: oldIso,
        });

        yield* seedProjectorStates(sql, 100, nowIso);

        // Warm handoffMarkerCache before sweep to also verify cache stays accurate post-sweep
        const beforeFenced = yield* snapshotQuery.getHandoffActivities(
          ThreadId.make("t-arch-fenced"),
        );
        expect(beforeFenced.map((a) => a.id)).toEqual(["act-af-fenced"]);

        const sweep = yield* retention.runSweep({
          now,
          drainAll: true,
          skipReclamation: true,
        });
        // Pruned: ev-af-created-old + ev-af-noise-1/2/3 + ev-ah-noise-1 = 5 events
        expect(sweep.deletedRows.orchestrationEvents).toBe(5);

        const afterFenced = yield* snapshotQuery.getHandoffActivities(
          ThreadId.make("t-arch-fenced"),
        );
        expect(afterFenced.map((a) => a.id)).toEqual(["act-af-fenced"]);
        expect(afterFenced.map((a) => a.kind)).toEqual(["agent.handoff.fenced"]);

        const afterHeld = yield* snapshotQuery.getHandoffActivities(ThreadId.make("t-arch-held"));
        expect(afterHeld.map((a) => a.id)).toEqual(["act-ah-held"]);
        expect(afterHeld.map((a) => a.kind)).toEqual(["agent.handoff.held"]);
      }).pipe(
        Effect.provide(fullLayer),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true }))),
      );
    },
  );

  it("ships retention switched on with a 5-day window and incremental vacuum", () => {
    expect(DEFAULT_DATABASE_RETENTION_POLICY.enabled).toBe(true);
    expect(DEFAULT_DATABASE_RETENTION_POLICY.retentionDays).toBe(5);
    expect(DEFAULT_DATABASE_RETENTION_POLICY.incrementalVacuumPages).toBeGreaterThan(0);
    expect(DEFAULT_DATABASE_RETENTION_POLICY.backlogSweepIntervalMs).toBe(15_000);
    expect(resolveDatabaseRetentionPolicy(undefined).enabled).toBe(true);
    expect(resolveDatabaseRetentionPolicy({ enabled: false }).enabled).toBe(false);
  });

  it("uses the backlog interval only while a sweep is draining", () => {
    const policy = { sweepIntervalMs: 300_000, backlogSweepIntervalMs: 5_000 };
    const base = {
      enabled: true,
      skippedReason: null,
      ticksExecuted: 1,
      exhausted: false,
      moreToDelete: true,
    } as DatabaseRetentionSweepResult;
    expect(nextSweepDelayMs(policy, base)).toBe(5_000);
    // Not exhausted, but only because the search ran out of time.
    expect(nextSweepDelayMs(policy, { ...base, moreToDelete: false })).toBe(300_000);
    expect(nextSweepDelayMs(policy, { ...base, skippedReason: "blocked_by_safety_fence" })).toBe(
      300_000,
    );
    expect(nextSweepDelayMs(policy, { ...base, enabled: false, skippedReason: "disabled" })).toBe(
      300_000,
    );
    expect(nextSweepDelayMs(policy, null)).toBe(300_000);
    // A slow sweep earns a longer rest, up to a minute.
    expect(nextSweepDelayMs(policy, base, 1_000)).toBe(20_000);
    expect(nextSweepDelayMs(policy, base, 60_000)).toBe(60_000);
    expect(nextSweepDelayMs(policy, { ...base, moreToDelete: false }, 60_000)).toBe(300_000);
  });

  it("halves slow steps and grows quick ones", () => {
    expect(nextStepSize(50, 400)).toBe(25);
    expect(nextStepSize(50, 20)).toBe(50);
    expect(nextStepSize(20, 2)).toBe(40);
    // A cold disk may be next, so quick steps stop growing.
    expect(nextStepSize(40, 2)).toBe(50);
    expect(nextStepSize(5, 400)).toBe(5);
  });

  it.effect("waits for a busy server while draining, but only for so long", () =>
    Effect.gen(function* () {
      const draining = {
        enabled: true,
        skippedReason: null,
        ticksExecuted: 1,
        exhausted: false,
        moreToDelete: true,
      } as DatabaseRetentionSweepResult;
      let load = 0;
      const sweeps: Array<number> = [];
      yield* Effect.forkScoped(
        paceSweeps(
          DEFAULT_DATABASE_RETENTION_POLICY,
          () => load,
          () => Effect.map(Clock.currentTimeMillis, (ms) => (sweeps.push(ms / 1_000), draining)),
        ),
      );
      yield* TestClock.adjust("330 seconds");
      expect(sweeps).toEqual([300, 315, 330]);
      load = 0.5;
      yield* TestClock.adjust("150 seconds");
      // 15 seconds of rest and 60 of waiting, each time.
      expect(sweeps.slice(3)).toEqual([405, 480]);
      yield* TestClock.adjust("20 seconds");
      load = 0;
      yield* TestClock.adjust("5 seconds");
      expect(sweeps.slice(5)).toEqual([505]);
    }),
  );

  it.effect("a held delivery keeps its whole thread, and only that thread", () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-ret-held-"));
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const retention = yield* DatabaseRetention;
      yield* seedProject(sql, "proj-1", oldIso);
      let version = 0;
      for (const threadId of ["held", "idle"]) {
        yield* seedThread(sql, {
          threadId,
          projectId: "proj-1",
          createdAt: oldIso,
          updatedAt: oldIso,
        });
        for (const eventType of ["thread.created", "thread.meta-updated", "thread.meta-updated"]) {
          version += 1;
          yield* seedEvent(sql, {
            eventId: `ev-${version}`,
            streamId: threadId,
            streamVersion: version,
            eventType,
            occurredAt: oldIso,
          });
        }
        yield* sql`INSERT INTO orchestration_command_receipts
          (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status)
          VALUES (${`old-${threadId}`}, 'thread', ${threadId}, ${oldIso}, 999, 'accepted')`;
      }
      yield* sql`INSERT INTO projection_thread_messages
        (message_id, thread_id, role, text, is_streaming, created_at, updated_at)
        VALUES ('cp-push:worker:1', 'held', 'user', 'result', 0, ${oldIso}, ${oldIso})`;
      yield* sql`INSERT INTO orchestration_command_receipts
        (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status)
        VALUES ('cp-push:worker:1', 'thread', 'held', ${oldIso}, 998, 'accepted')`;
      yield* seedProjectorStates(sql, 100, nowIso);

      const result = yield* retention.runSweep({ now, drainAll: true });
      expect(result.exhausted).toBe(true);
      const events = yield* sql`SELECT stream_id AS id, COUNT(*) AS n
        FROM orchestration_events GROUP BY stream_id ORDER BY stream_id`;
      expect(events).toEqual([
        { id: "held", n: 3 },
        { id: "idle", n: 1 },
      ]);
      const receipts = yield* sql`SELECT command_id AS id
        FROM orchestration_command_receipts ORDER BY command_id`;
      expect(receipts).toEqual([{ id: "cp-push:worker:1" }, { id: "old-held" }]);
    }).pipe(
      Effect.provide(makeTestLayer(tmpDir)),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true }))),
    );
  });

  it("checks SQLite's temp dir as well as the database filesystem before a full VACUUM", () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-ret-tmpdir-"));
    try {
      expect(resolveSqliteTempDir({ SQLITE_TMPDIR: tmpDir, TMPDIR: "/nonexistent" })).toBe(tmpDir);
      expect(resolveSqliteTempDir({ SQLITE_TMPDIR: "/nonexistent-cp", TMPDIR: tmpDir })).toBe(
        tmpDir,
      );
      const check = checkFullVacuumDiskSpace({
        dbPath: NodePath.join(tmpDir, "state.sqlite"),
        liveBytes: 1_000,
        walBytes: 500,
        multiplier: 3,
        freeDiskBytesOverride: 4_000,
        tempDir: tmpDir,
      });
      expect(check.requiredFreeBytes).toBe(4_500);
      expect(check.skippedReason).toBe("insufficient_free_disk_space");
      const real = checkFullVacuumDiskSpace({
        dbPath: NodePath.join(tmpDir, "state.sqlite"),
        liveBytes: 1,
        walBytes: 0,
        multiplier: 1,
        tempDir: tmpDir,
      });
      expect(real.tempDir).toBe(tmpDir);
      expect(real.tempFreeBytes).not.toBeNull();
      expect(real.skippedReason).toBeNull();
    } finally {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.effect(
    "full VACUUM waits for a drained backlog, idle sessions, and the live-size limit",
    () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-ret-vacgate-"));
      const dbPath = NodePath.join(tmpDir, "state.sqlite");
      const plenty = 10 * 1024 * 1024 * 1024;

      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const retention = yield* DatabaseRetention;

        yield* seedProject(sql, "proj-1", oldIso);
        yield* seedThread(sql, {
          threadId: "thread-gate-del",
          projectId: "proj-1",
          createdAt: oldIso,
          updatedAt: oldIso,
          deletedAt: oldIso,
        });
        for (let i = 1; i <= 120; i += 1) {
          yield* seedEvent(sql, {
            eventId: `ev-gate-${i}`,
            streamId: "thread-gate-del",
            streamVersion: i,
            eventType: "thread.activity-appended",
            occurredAt: oldIso,
          });
        }
        yield* seedThread(sql, {
          threadId: "thread-gate-live",
          projectId: "proj-1",
          createdAt: recentIso,
          updatedAt: recentIso,
        });
        yield* sql`
          INSERT INTO projection_thread_sessions (thread_id, status, active_turn_id, updated_at)
          VALUES ('thread-gate-live', 'running', 'turn-live', ${nowIso})
        `;
        yield* seedProjectorStates(sql, 1000, nowIso);

        // (a) A tick that still has backlog never runs the full VACUUM.
        const first = yield* retention.runSweep({ now, freeDiskBytesOverride: plenty });
        expect(first.exhausted).toBe(false);
        expect(first.deletedRows.orchestrationEvents).toBeGreaterThan(0);
        expect(first.reclamation.ranFullVacuum).toBe(false);
        expect(first.reclamation.fullVacuumSkippedReason).toBe("backlog_not_drained");
        expect(first.reclamation.autoVacuumModeAfter).toBe(0);

        // (b) Drained, but a provider session is running.
        const busy = yield* retention.runSweep({
          now,
          drainAll: true,
          freeDiskBytesOverride: plenty,
        });
        expect(busy.exhausted).toBe(true);
        expect(busy.reclamation.ranFullVacuum).toBe(false);
        expect(busy.reclamation.fullVacuumSkippedReason).toBe("active_sessions_in_progress");

        yield* sql`
          UPDATE projection_thread_sessions
          SET status = 'stopped', active_turn_id = NULL
          WHERE thread_id = 'thread-gate-live'
        `;

        // Live data above the limit: freed pages are reused, no full rewrite.
        const tooBig = yield* retention.runSweep({
          now,
          drainAll: true,
          freeDiskBytesOverride: plenty,
          policyOverride: { fullVacuumMaxLiveBytes: 1 },
        });
        expect(tooBig.reclamation.ranFullVacuum).toBe(false);
        expect(tooBig.reclamation.fullVacuumSkippedReason).toBe(
          "live_bytes_exceed_full_vacuum_limit",
        );

        // Idle, drained, small: the one-time migration runs after a TRUNCATE checkpoint.
        const ready = yield* retention.runSweep({
          now,
          drainAll: true,
          freeDiskBytesOverride: plenty,
        });
        expect(ready.reclamation.ranFullVacuum).toBe(true);
        expect(ready.reclamation.autoVacuumModeAfter).toBe(2);
        expect(ready.reclamation.ranWalCheckpoint).toBe(true);
      }).pipe(
        Effect.provide(makeTestLayer(tmpDir, dbPath, true)),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true }))),
      );
    },
  );

  it.effect("keeps a moved thread's restored Stops and turn starts", () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-ret-moved-"));
    const dbPath = NodePath.join(tmpDir, "moved.sqlite");
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const retention = yield* DatabaseRetention;
      yield* seedProject(sql, "proj-1", oldIso);
      yield* seedThread(sql, {
        threadId: "moved",
        projectId: "proj-1",
        createdAt: oldIso,
        updatedAt: oldIso,
      });
      const restored = [
        "thread.created",
        "thread.activity-appended",
        "thread.turn-start-requested",
        "thread.turn-interrupt-requested",
        "thread.session-stop-requested",
        "thread.activity-appended",
        "thread.meta-updated",
      ];
      for (const [index, type] of restored.entries())
        yield* seedEvent(sql, {
          eventId: `${index}:${type}`,
          streamId: "moved",
          streamVersion: index + 1,
          eventType: "thread.history-restored",
          occurredAt: oldIso,
          payloadJson: encodeJson({ event: { type, commandId: null, payload: {} } }),
        });
      yield* seedProjectorStates(sql, 1000, nowIso);
      const planned = analyzeDatabaseRetentionDryRun({ dbPath, retentionDays: 5, now });
      expect(
        planned.tables.find((table) => table.table === "orchestration_events")?.eligibleRows,
      ).toBe(3);
      yield* retention.runSweep({ now, skipReclamation: true });
      const kept = yield* sql<{ readonly id: string }>`
        SELECT event_id AS id FROM orchestration_events ORDER BY sequence`;
      expect(kept.map((row) => row.id)).toEqual([
        "2:thread.turn-start-requested",
        "3:thread.turn-interrupt-requested",
        "4:thread.session-stop-requested",
        "6:thread.meta-updated",
      ]);
    }).pipe(
      Effect.provide(makeTestLayer(tmpDir, dbPath, true)),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true }))),
    );
  });

  it.effect.each([
    { name: "within one tick", clockStepMs: 0 },
    { name: "when the budget runs out during every search", clockStepMs: 50 },
  ])("finds the same old rows in short searches $name", ({ clockStepMs }) => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-ret-search-"));
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const retention = yield* DatabaseRetention;
      yield* seedProject(sql, "proj-1", oldIso);
      // Old work sits on both sides of the search steps, among threads with nothing old.
      const withOldWork = new Set([0, 9, 10, 27, 34]);
      for (let i = 0; i < 35; i += 1) {
        const threadId = `thread-${String(i).padStart(2, "0")}`;
        const at = withOldWork.has(i) ? oldIso : recentIso;
        yield* seedThread(sql, {
          threadId,
          projectId: "proj-1",
          createdAt: at,
          updatedAt: at,
          archivedAt: null,
        });
        for (const [index, eventType] of [
          "thread.created",
          "thread.activity-appended",
          "thread.activity-appended",
        ].entries())
          yield* seedEvent(sql, {
            eventId: `${threadId}-${index}`,
            streamId: threadId,
            streamVersion: index + 1,
            eventType,
            occurredAt: at,
            payloadJson: encodeJson({ activity: { kind: "tool.completed" } }),
          });
      }
      yield* seedProjectorStates(sql, 1000, nowIso);

      const clock = yield* Clock.Clock;
      let elapsedMs = 0;
      const sweep = retention
        .runSweep({ now, skipReclamation: true, policyOverride: { tickBudgetMs: 500 } })
        .pipe(
          Effect.provideService(Clock.Clock, {
            ...clock,
            currentTimeMillis: Effect.sync(() => (elapsedMs += clockStepMs)),
          }),
        );
      let sweeps = 0;
      let exhausted = false;
      while (!exhausted && sweeps < 60) {
        exhausted = (yield* sweep).exhausted;
        sweeps += 1;
      }
      expect(exhausted).toBe(true);

      const kept = yield* sql<{ readonly eventId: string }>`
        SELECT event_id AS "eventId" FROM orchestration_events ORDER BY event_id
      `;
      const expected = Array.from({ length: 35 }, (_, i) =>
        [0, 1, 2]
          .filter((index) => index === 0 || !withOldWork.has(i))
          .map((index) => `thread-${String(i).padStart(2, "0")}-${index}`),
      ).flat();
      expect(kept.map((row) => row.eventId)).toEqual(expected);
    }).pipe(
      Effect.provide(makeTestLayer(tmpDir, undefined, true)),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true }))),
    );
  });

  it.effect("a search that never fits the budget rests, resumes and reaches every thread", () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-ret-slow-search-"));
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const retention = yield* DatabaseRetention;
      yield* seedProject(sql, "proj-1", oldIso);
      const threadIds = Array.from(
        { length: 61 },
        (_, index) => `thread-${String(index).padStart(2, "0")}`,
      );
      let version = 0;
      const event = (threadId: string, eventType: string, occurredAt: string) => {
        version += 1;
        return seedEvent(sql, {
          eventId: `ev-${version}`,
          streamId: threadId,
          streamVersion: version,
          eventType,
          occurredAt,
        });
      };
      for (const [index, threadId] of threadIds.entries()) {
        yield* seedThread(sql, {
          threadId,
          projectId: "proj-1",
          createdAt: oldIso,
          updatedAt: oldIso,
        });
        // The first 25 always look like candidates, for one old event that has to stay.
        yield* event(threadId, "thread.created", index < 25 || index === 60 ? oldIso : nowIso);
      }
      yield* event("thread-60", "thread.meta-updated", oldIso);
      yield* event("thread-60", "thread.meta-updated", oldIso);
      yield* sql`INSERT INTO orchestration_command_receipts
        (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status)
        VALUES ('old-receipt', 'thread', 'thread-59', ${oldIso}, 999, 'accepted')`;
      yield* seedProjectorStates(sql, 1000, nowIso);

      // Every look at the clock costs more than the whole budget.
      let nowMs = 0;
      const clock = yield* Clock.Clock;
      const sweep = retention
        .runSweep({ now, skipReclamation: true, policyOverride: { tickBudgetMs: 1 } })
        .pipe(
          Effect.provideService(Clock.Clock, {
            ...clock,
            currentTimeMillisUnsafe: () => (nowMs += 10),
            currentTimeMillis: Effect.sync(() => (nowMs += 10)),
          }),
        );
      const delay = (result: DatabaseRetentionSweepResult) =>
        nextSweepDelayMs(DEFAULT_DATABASE_RETENTION_POLICY, result);

      // The slow search does not keep receipts from being cleaned.
      const first = yield* sweep;
      expect(first.deletedRows.orchestrationCommandReceipts).toBe(1);
      expect(first.exhausted).toBe(false);

      // Ten threads per sweep at worst, so 61 threads take seven.
      const later: Array<DatabaseRetentionSweepResult> = [];
      for (let count = 0; count < 6; count += 1) later.push(yield* sweep);
      expect(later.map((result) => result.deletedRows.orchestrationEvents)).toEqual([
        0, 0, 0, 0, 0, 2,
      ]);
      expect(later.slice(0, 5).map(delay)).toEqual([300_000, 300_000, 300_000, 300_000, 300_000]);
    }).pipe(
      Effect.provide(makeTestLayer(tmpDir, undefined, true)),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true }))),
    );
  });

  it.effect("rows that turned old since the last sweep are not a backlog", () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-ret-trickle-"));
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const retention = yield* DatabaseRetention;
      yield* seedProject(sql, "proj-1", oldIso);
      yield* seedThread(sql, {
        threadId: "thread-1",
        projectId: "proj-1",
        createdAt: oldIso,
        updatedAt: oldIso,
      });
      for (let version = 1; version <= 120; version += 1) {
        yield* seedEvent(sql, {
          eventId: `ev-${version}`,
          streamId: "thread-1",
          streamVersion: version,
          eventType: version === 1 ? "thread.created" : "thread.meta-updated",
          occurredAt: oldIso,
        });
      }
      yield* seedProjectorStates(sql, 1000, nowIso);
      const result = yield* retention.runSweep({ now, skipReclamation: true });
      expect(result.deletedRows.orchestrationEvents).toBe(119);
      expect(nextSweepDelayMs(DEFAULT_DATABASE_RETENTION_POLICY, result)).toBe(300_000);
    }).pipe(
      Effect.provide(makeTestLayer(tmpDir, undefined, true)),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true }))),
    );
  });

  it.effect("single-tick sweeps advance past live threads whose old events are all pinned", () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-ret-cursor-"));
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const retention = yield* DatabaseRetention;

      yield* seedProject(sql, "proj-1", oldIso);
      // 25 threads (more than threadBatchSize = 10) whose only old event is the pinned
      // latest thread.created. They sort before the thread with real work.
      for (let i = 0; i < 25; i += 1) {
        const threadId = `thread-a-${String(i).padStart(2, "0")}`;
        yield* seedThread(sql, {
          threadId,
          projectId: "proj-1",
          createdAt: oldIso,
          updatedAt: oldIso,
        });
        yield* seedEvent(sql, {
          eventId: `ev-${threadId}-created`,
          streamId: threadId,
          streamVersion: 1,
          eventType: "thread.created",
          occurredAt: oldIso,
        });
      }
      yield* seedThread(sql, {
        threadId: "thread-z-work",
        projectId: "proj-1",
        createdAt: oldIso,
        updatedAt: oldIso,
      });
      yield* seedEvent(sql, {
        eventId: "ev-z-created",
        streamId: "thread-z-work",
        streamVersion: 1,
        eventType: "thread.created",
        occurredAt: oldIso,
      });
      for (let i = 2; i <= 130; i += 1) {
        yield* seedEvent(sql, {
          eventId: `ev-z-${i}`,
          streamId: "thread-z-work",
          streamVersion: i,
          eventType: "thread.activity-appended",
          occurredAt: oldIso,
          payloadJson: encodeJson({ activity: { kind: "tool.completed" } }),
        });
      }
      yield* seedProjectorStates(sql, 1000, nowIso);

      let exhausted = false;
      let sweeps = 0;
      while (!exhausted && sweeps < 20) {
        const result = yield* retention.runSweep({ now, skipReclamation: true });
        exhausted = result.exhausted;
        sweeps += 1;
      }
      expect(exhausted).toBe(true);

      const remaining = yield* sql<{ readonly eventId: string }>`
          SELECT event_id AS "eventId"
          FROM orchestration_events
          WHERE stream_id = 'thread-z-work'
          ORDER BY sequence
        `;
      expect(remaining.map((row) => row.eventId)).toEqual(["ev-z-created"]);
      const pinnedCreates = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM orchestration_events WHERE stream_id GLOB 'thread-a-*'
        `;
      expect(pinnedCreates[0]?.count).toBe(25);
    }).pipe(
      Effect.provide(makeTestLayer(tmpDir, undefined, true)),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true }))),
    );
  });

  it.effect(
    "purges a soft-deleted thread larger than batchRows in bounded batches with exact history counts",
    () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-ret-a1batch-"));
      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const retention = yield* DatabaseRetention;

        yield* seedProject(sql, "proj-1", oldIso);
        yield* seedThread(sql, {
          threadId: "thread-big-del",
          projectId: "proj-1",
          createdAt: oldIso,
          updatedAt: oldIso,
          deletedAt: oldIso,
        });
        for (let i = 0; i < 130; i += 1) {
          yield* sql`
            INSERT INTO projection_thread_messages (
              message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at
            )
            VALUES (${`msg-big-${i}`}, 'thread-big-del', NULL, 'user', 'hi', 0, ${oldIso}, ${oldIso})
          `;
          yield* sql`
            INSERT INTO projection_thread_activities (
              activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at
            )
            VALUES (${`act-big-${i}`}, 'thread-big-del', NULL, 'info', 'tool.completed', 's', '{}', ${oldIso})
          `;
          yield* sql`
            INSERT INTO orchestration_command_receipts (
              command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, error
            )
            VALUES (${`cmd-big-${i}`}, 'thread', 'thread-big-del', ${oldIso}, ${i + 1}, 'accepted', NULL)
          `;
        }
        yield* sql`
          INSERT INTO orchestration_command_receipts (
            command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, error
          )
          VALUES ('cp-push:keep', 'thread', 'thread-big-del', ${oldIso}, 999, 'accepted', NULL)
        `;
        yield* seedProjectorStates(sql, 1000, nowIso);

        const result = yield* retention.runSweep({ now, drainAll: true, skipReclamation: true });
        expect(result.exhausted).toBe(true);
        expect(result.softDeletedThreadsPurged).toBe(1);
        expect(result.deletedRows.projectionThreadMessages).toBe(130);
        expect(result.deletedRows.projectionThreadActivities).toBe(130);

        const history = yield* sql<{
          readonly prunedMessageCount: number;
          readonly prunedActivityCount: number;
        }>`
          SELECT
            pruned_message_count AS "prunedMessageCount",
            pruned_activity_count AS "prunedActivityCount"
          FROM thread_provider_history_index
          WHERE thread_id = 'thread-big-del'
        `;
        expect(history[0]?.prunedMessageCount).toBe(130);
        expect(history[0]?.prunedActivityCount).toBe(130);

        const receipts = yield* sql<{ readonly commandId: string }>`
          SELECT command_id AS "commandId" FROM orchestration_command_receipts
          WHERE aggregate_id = 'thread-big-del'
        `;
        expect(receipts.map((row) => row.commandId)).toEqual(["cp-push:keep"]);
      }).pipe(
        Effect.provide(makeTestLayer(tmpDir, undefined, true)),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true }))),
      );
    },
  );

  it.effect("keeps a terminal manager phase whose linked writer has not completed", () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-ret-linked-"));
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const retention = yield* DatabaseRetention;

      yield* seedProject(sql, "proj-mp", oldIso);
      yield* seedThread(sql, {
        threadId: "t-linked",
        projectId: "proj-mp",
        createdAt: oldIso,
        updatedAt: oldIso,
        archivedAt: oldIso,
      });
      yield* sql`
        INSERT INTO manager_phases (
          request_id, project_id, manager_id, coordinator_id, assignment_id, phase_id,
          decision_id, destination_id, action, results_json, approved_sequence,
          adopted_at, accepted, next_worker_id, linked_grant, linked_route, linked_completed
        )
        VALUES
          ('mp-linked-open', 'proj-mp', 't-linked', 't-linked', 'a1', 'p1',
           'd1', 't-linked', 'dispatch', '[]', 1, ${oldIso}, 1, 'w-open', 'grant', 'route', NULL),
          ('mp-linked-done', 'proj-mp', 't-linked', 't-linked', 'a2', 'p2',
           'd2', 't-linked', 'dispatch', '[]', 1, ${oldIso}, 1, 'w-done', 'grant', 'route', 'cp-push:x')
      `;
      yield* seedProjectorStates(sql, 1000, nowIso);

      yield* retention.runSweep({ now, drainAll: true, skipReclamation: true });
      const phases = yield* sql<{ readonly requestId: string }>`
        SELECT request_id AS "requestId" FROM manager_phases ORDER BY request_id
      `;
      expect(phases.map((row) => row.requestId)).toEqual(["mp-linked-open"]);
    }).pipe(
      Effect.provide(makeTestLayer(tmpDir, undefined, true)),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true }))),
    );
  });
});
