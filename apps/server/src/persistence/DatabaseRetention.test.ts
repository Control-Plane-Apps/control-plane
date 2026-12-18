// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { describe, expect } from "vite-plus/test";

import { ServerConfig } from "../config.ts";
import { ThreadId } from "@t3tools/contracts";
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
import {
  DatabaseRetention,
  DatabaseRetentionLive,
  type DatabaseRetentionSweepResult,
} from "./DatabaseRetention.ts";
import {
  ATTACHMENT_CLEANUP_PROJECTOR_NAME,
  hasCompactedLiveThreadHistory,
  readPrunedThroughSequence,
  readRetentionState,
} from "./DatabaseRetentionState.ts";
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
      NULL,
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
        expect(indexes.map((r) => r.name).sort()).toEqual([
          "idx_orchestration_events_occurred_at_seq",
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

  it.effect("default disabled policy performs zero writes and leaves all rows untouched", () => {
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
          "t-pin-admission",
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
        // 2. agent_admission
        yield* sql`
          INSERT INTO agent_admission (
            thread_id, request_id, peak_bytes, peak_millicores, running
          )
          VALUES ('t-pin-admission', 'adm-req-1', 1024, 500, 1)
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
});
