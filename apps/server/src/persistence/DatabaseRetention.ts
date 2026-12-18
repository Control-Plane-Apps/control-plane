// @effect-diagnostics nodeBuiltinImport:off - statfs and read-only service-seal checks require node:fs helpers.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { type ChatAttachment, type ProjectId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  attachmentRelativePath,
  parseThreadSegmentFromAttachmentId,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import { ServerConfig } from "../config.ts";
import { makeAgentPushQueries } from "../orchestration/agentPushes.ts";
import {
  ORCHESTRATION_PROJECTOR_NAMES,
  runAttachmentSideEffects,
} from "../orchestration/Layers/ProjectionPipeline.ts";
import { ThreadDeletionReactor } from "../orchestration/Services/ThreadDeletionReactor.ts";
import { forkParked } from "../serverActivation.ts";
import {
  computeRetentionCutoffIso,
  resolveDatabaseRetentionPolicy,
  type DatabaseRetentionPolicy,
} from "./DatabaseRetentionPolicy.ts";
import {
  ATTACHMENT_CLEANUP_PROJECTOR_NAME,
  extractClaudeAccountIdFromCursor,
  extractProviderSessionIdFromCursor,
  parseJsonObject,
  readPrunedThroughSequence,
  readRetentionState,
  type ThreadProviderHistorySwitchReason,
} from "./DatabaseRetentionState.ts";

export const HANDOFF_ACTIVITY_KINDS = [
  "agent.handoff.fenced",
  "agent.handoff.held",
  "agent.handoff.released",
] as const;

export const PROTECTED_RECEIPT_PREFIXES = [
  "cp-agent-",
  "cp-handoff-",
  "cp-managed-",
  "cp-manager-phase:",
  "cp-peer-fyi:",
  "cp-push:",
  "cp-registry-retry:",
  "cp-remote-",
  "cp-result-capacity:",
  "cp-retry:",
  "cp-schedule-run:",
  "cp-schedule:",
  "cp-send:",
  "cp-start:",
  "cp-status:",
] as const;

export interface ServiceUpdateHoldCheck {
  readonly blocked: boolean;
  readonly reasons: ReadonlyArray<string>;
}

export function checkServiceUpdateHold(baseDir: string | undefined): ServiceUpdateHoldCheck {
  if (!baseDir) {
    return { blocked: false, reasons: [] };
  }
  const reasons: Array<string> = [];
  const statePath = NodePath.join(baseDir, "runtime", "service-state.json");
  try {
    if (NodeFS.existsSync(statePath)) {
      const raw = NodeFS.readFileSync(statePath, "utf8");
      const parsed = parseJsonObject(raw);
      const update =
        parsed && typeof parsed.update === "object" && parsed.update !== null
          ? (parsed.update as Record<string, unknown>)
          : null;
      if (update && update.status === "pending") {
        reasons.push("service_update_pending");
      }
    }
  } catch {
    // Ignore unreadable state file here; service launcher handles corruption separately.
  }

  const backupDir = NodePath.join(baseDir, "runtime", "db-backup");
  try {
    if (NodeFS.existsSync(backupDir)) {
      const entries = NodeFS.readdirSync(backupDir, { withFileTypes: true });
      if (entries.some((entry) => entry.name.endsWith(".seal"))) {
        reasons.push("service_update_seal_present");
      }
      const hasRestorePending = entries.some(
        (entry) =>
          entry.name.endsWith(".restore-pending") ||
          (entry.isDirectory() &&
            NodeFS.existsSync(NodePath.join(backupDir, entry.name, ".restore-pending"))),
      );
      if (hasRestorePending) {
        reasons.push("service_update_restore_pending");
      }
    }
  } catch {
    // Ignore unreadable backup directory.
  }

  return { blocked: reasons.length > 0, reasons };
}

export function computeFreeDiskBytes(targetPath: string): number | null {
  try {
    const dir = NodeFS.existsSync(targetPath)
      ? NodeFS.statSync(targetPath).isDirectory()
        ? targetPath
        : NodePath.dirname(targetPath)
      : NodePath.dirname(targetPath);
    const stats = NodeFS.statfsSync(dir);
    const free = Number(stats.bavail) * Number(stats.bsize);
    return Number.isFinite(free) && free >= 0 ? free : null;
  } catch {
    return null;
  }
}

export function isProtectedCommandReceiptId(commandId: string): boolean {
  return PROTECTED_RECEIPT_PREFIXES.some((prefix) => commandId.startsWith(prefix));
}

export interface RecordProviderHistorySegmentInput {
  readonly threadId: string;
  readonly projectId: string;
  readonly title?: string | null | undefined;
  readonly modelSelectionJson?: string | null | undefined;
  readonly workingDirectory?: string | null | undefined;
  readonly providerName: string;
  readonly providerInstanceId?: string | null | undefined;
  readonly providerSessionId: string;
  readonly claudeAccountId?: string | null | undefined;
  readonly resumeCursorJson?: string | null | undefined;
  readonly switchReason: ThreadProviderHistorySwitchReason;
  readonly settledAt?: string | null | undefined;
  readonly archivedAt?: string | null | undefined;
  readonly deletedAt?: string | null | undefined;
  readonly pullRequestsJson?: string | null | undefined;
  readonly createdAt: string;
  readonly lastActiveAt: string;
  readonly historyPrunedBeforeAt?: string | null | undefined;
  readonly prunedMessageCountDelta?: number | undefined;
  readonly prunedActivityCountDelta?: number | undefined;
}

export interface DatabaseRetentionRunOptions {
  /** Override wall-clock "now" (useful for deterministic tests and benchmarks). */
  readonly now?: Date | undefined;
  /** Override policy fields for a single invocation (useful for tests/benchmarks). */
  readonly policyOverride?: Partial<DatabaseRetentionPolicy> | undefined;
  /** Keep looping ticks until no more rows are eligible (useful for tests/benchmarks). */
  readonly drainAll?: boolean | undefined;
  /** Skip Stage 2 VACUUM / Stage 3 incremental_vacuum if caller only wants Stage 1 deletes. */
  readonly skipReclamation?: boolean | undefined;
  /** Override free disk bytes check for testing Stage 2 VACUUM disk guard. */
  readonly freeDiskBytesOverride?: number | null | undefined;
}

export interface DatabaseRetentionSweepResult {
  readonly enabled: boolean;
  readonly skippedReason: string | null;
  readonly blockedReasons: ReadonlyArray<string>;
  readonly cutoffIso: string;
  readonly safeMaxSequence: number;
  readonly prunedThroughSequenceBefore: number;
  readonly prunedThroughSequenceAfter: number;
  readonly ticksExecuted: number;
  readonly exhausted: boolean;
  readonly pinnedThreadCount: number;
  readonly softDeletedThreadsPurged: number;
  readonly archivedOrSettledThreadsCompacted: number;
  readonly liveThreadsCompacted: number;
  readonly providerHistoryRowsUpserted: number;
  readonly deletedRows: {
    readonly orchestrationEvents: number;
    readonly orchestrationCommandReceipts: number;
    readonly projectionThreadMessages: number;
    readonly projectionThreadActivities: number;
    readonly projectionTurns: number;
    readonly projectionThreadProposedPlans: number;
    readonly projectionPendingApprovals: number;
    readonly projectionThreadPullRequests: number;
    readonly projectionThreadSessions: number;
    readonly projectionThreads: number;
    readonly providerSessionRuntime: number;
    readonly providerSessionRotation: number;
    readonly authSessions: number;
    readonly authPairingLinks: number;
    readonly managerPhaseClaims: number;
    readonly managerPhases: number;
  };
  readonly strippedImportedTranscripts: number;
  readonly reclamation: {
    readonly autoVacuumModeBefore: number;
    readonly autoVacuumModeAfter: number;
    readonly ranFullVacuum: boolean;
    readonly fullVacuumSkippedReason: string | null;
    readonly ranIncrementalVacuum: boolean;
    readonly incrementalVacuumBatches: number;
    readonly ranWalCheckpoint: boolean;
  };
}

export interface DatabaseRetentionShape {
  readonly start: Effect.Effect<void, never, Scope.Scope>;
  readonly runSweep: (
    options?: DatabaseRetentionRunOptions,
  ) => Effect.Effect<DatabaseRetentionSweepResult>;
  readonly recordProviderHistorySegment: (
    input: RecordProviderHistorySegmentInput,
  ) => Effect.Effect<void>;
}

export class DatabaseRetention extends Context.Service<DatabaseRetention, DatabaseRetentionShape>()(
  "t3/persistence/DatabaseRetention",
) {}

function emptyDeletedRows() {
  return {
    orchestrationEvents: 0,
    orchestrationCommandReceipts: 0,
    projectionThreadMessages: 0,
    projectionThreadActivities: 0,
    projectionTurns: 0,
    projectionThreadProposedPlans: 0,
    projectionPendingApprovals: 0,
    projectionThreadPullRequests: 0,
    projectionThreadSessions: 0,
    projectionThreads: 0,
    providerSessionRuntime: 0,
    providerSessionRotation: 0,
    authSessions: 0,
    authPairingLinks: 0,
    managerPhaseClaims: 0,
    managerPhases: 0,
  };
}

function emptySweepResult(params: {
  readonly enabled: boolean;
  readonly skippedReason: string | null;
  readonly blockedReasons?: ReadonlyArray<string>;
  readonly cutoffIso: string;
  readonly safeMaxSequence?: number;
  readonly prunedThroughSequenceBefore?: number;
  readonly prunedThroughSequenceAfter?: number;
  readonly autoVacuumMode?: number;
}): DatabaseRetentionSweepResult {
  const autoVacuumMode = params.autoVacuumMode ?? 0;
  return {
    enabled: params.enabled,
    skippedReason: params.skippedReason,
    blockedReasons: params.blockedReasons ?? [],
    cutoffIso: params.cutoffIso,
    safeMaxSequence: params.safeMaxSequence ?? 0,
    prunedThroughSequenceBefore: params.prunedThroughSequenceBefore ?? 0,
    prunedThroughSequenceAfter:
      params.prunedThroughSequenceAfter ?? params.prunedThroughSequenceBefore ?? 0,
    ticksExecuted: 0,
    exhausted: false,
    pinnedThreadCount: 0,
    softDeletedThreadsPurged: 0,
    archivedOrSettledThreadsCompacted: 0,
    liveThreadsCompacted: 0,
    providerHistoryRowsUpserted: 0,
    deletedRows: emptyDeletedRows(),
    strippedImportedTranscripts: 0,
    reclamation: {
      autoVacuumModeBefore: autoVacuumMode,
      autoVacuumModeAfter: autoVacuumMode,
      ranFullVacuum: false,
      fullVacuumSkippedReason: null,
      ranIncrementalVacuum: false,
      incrementalVacuumBatches: 0,
      ranWalCheckpoint: false,
    },
  };
}

export const upsertProviderHistorySegmentSql = (
  sql: SqlClient.SqlClient,
  input: RecordProviderHistorySegmentInput,
): Effect.Effect<void> =>
  sql`
    INSERT INTO thread_provider_history_index (
      thread_id,
      project_id,
      title,
      model_selection_json,
      working_directory,
      provider_name,
      provider_instance_id,
      provider_session_id,
      claude_account_id,
      resume_cursor_json,
      switch_reason,
      settled_at,
      archived_at,
      deleted_at,
      pull_requests_json,
      created_at,
      last_active_at,
      history_pruned_before_at,
      pruned_message_count,
      pruned_activity_count
    )
    VALUES (
      ${input.threadId},
      ${input.projectId},
      ${input.title ?? null},
      ${input.modelSelectionJson ?? null},
      ${input.workingDirectory ?? null},
      ${input.providerName},
      ${input.providerInstanceId ?? null},
      ${input.providerSessionId},
      ${input.claudeAccountId ?? null},
      ${input.resumeCursorJson ?? null},
      ${input.switchReason},
      ${input.settledAt ?? null},
      ${input.archivedAt ?? null},
      ${input.deletedAt ?? null},
      ${input.pullRequestsJson ?? null},
      ${input.createdAt},
      ${input.lastActiveAt},
      ${input.historyPrunedBeforeAt ?? null},
      ${Math.max(0, Math.floor(input.prunedMessageCountDelta ?? 0))},
      ${Math.max(0, Math.floor(input.prunedActivityCountDelta ?? 0))}
    )
    ON CONFLICT(thread_id, provider_name, provider_session_id) DO UPDATE SET
      project_id = excluded.project_id,
      title = COALESCE(excluded.title, thread_provider_history_index.title),
      model_selection_json = COALESCE(
        excluded.model_selection_json,
        thread_provider_history_index.model_selection_json
      ),
      working_directory = COALESCE(
        excluded.working_directory,
        thread_provider_history_index.working_directory
      ),
      provider_instance_id = COALESCE(
        excluded.provider_instance_id,
        thread_provider_history_index.provider_instance_id
      ),
      claude_account_id = COALESCE(
        excluded.claude_account_id,
        thread_provider_history_index.claude_account_id
      ),
      resume_cursor_json = COALESCE(
        excluded.resume_cursor_json,
        thread_provider_history_index.resume_cursor_json
      ),
      settled_at = COALESCE(excluded.settled_at, thread_provider_history_index.settled_at),
      archived_at = COALESCE(excluded.archived_at, thread_provider_history_index.archived_at),
      deleted_at = COALESCE(excluded.deleted_at, thread_provider_history_index.deleted_at),
      pull_requests_json = COALESCE(
        excluded.pull_requests_json,
        thread_provider_history_index.pull_requests_json
      ),
      last_active_at = CASE
        WHEN excluded.last_active_at > thread_provider_history_index.last_active_at
          THEN excluded.last_active_at
        ELSE thread_provider_history_index.last_active_at
      END,
      history_pruned_before_at = CASE
        WHEN excluded.history_pruned_before_at IS NULL
          THEN thread_provider_history_index.history_pruned_before_at
        WHEN thread_provider_history_index.history_pruned_before_at IS NULL
          THEN excluded.history_pruned_before_at
        WHEN excluded.history_pruned_before_at > thread_provider_history_index.history_pruned_before_at
          THEN excluded.history_pruned_before_at
        ELSE thread_provider_history_index.history_pruned_before_at
      END,
      pruned_message_count =
        thread_provider_history_index.pruned_message_count + excluded.pruned_message_count,
      pruned_activity_count =
        thread_provider_history_index.pruned_activity_count + excluded.pruned_activity_count
  `.pipe(Effect.asVoid, Effect.orDie);

function parseAttachments(raw: string | null | undefined): ReadonlyArray<ChatAttachment> {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ReadonlyArray<ChatAttachment>) : [];
  } catch {
    return [];
  }
}

interface ThreadSnapshotForHistoryRow {
  readonly threadId: string;
  readonly projectId: string;
  readonly title: string | null;
  readonly modelSelectionJson: string | null;
  readonly worktreePath: string | null;
  readonly projectWorkspaceRoot: string | null;
  readonly settledAt: string | null;
  readonly archivedAt: string | null;
  readonly deletedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly latestTurnId: string | null;
  readonly sessionProviderName: string | null;
  readonly sessionProviderInstanceId: string | null;
  readonly sessionProviderSessionId: string | null;
  readonly sessionProviderThreadId: string | null;
  readonly runtimeProviderName: string | null;
  readonly runtimeProviderInstanceId: string | null;
  readonly runtimeResumeCursorJson: string | null;
  readonly runtimeLastSeenAt: string | null;
  readonly rotationSessionKey: string | null;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const serverConfig = yield* ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const threadDeletionReactorOption = yield* Effect.serviceOption(ThreadDeletionReactor);

  let sweepInProgress = false;

  const readPragmaInt = (pragma: string): Effect.Effect<number> =>
    sql.unsafe<Record<string, unknown>>(`PRAGMA ${pragma}`).pipe(
      Effect.map((rows) => {
        const first = rows[0];
        if (!first) return 0;
        const firstValue = Object.values(first)[0];
        return typeof firstValue === "number" && Number.isFinite(firstValue) ? firstValue : 0;
      }),
      Effect.catch(() => Effect.succeed(0)),
    );

  const checkGlobalBlockers = (baseDir: string): Effect.Effect<ReadonlyArray<string>> =>
    Effect.gen(function* () {
      const reasons: Array<string> = [];
      const sealCheck = checkServiceUpdateHold(baseDir);
      reasons.push(...sealCheck.reasons);

      const moveFences = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM project_move_fences
      `.pipe(Effect.catch(() => Effect.succeed([{ count: 0 }])));
      if ((moveFences[0]?.count ?? 0) > 0) {
        reasons.push("active_project_move_fence");
      }

      const inFlightMoveReceipts = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count
        FROM project_move_receipts
        WHERE phase NOT IN ('active', 'rolled-back')
      `.pipe(Effect.catch(() => Effect.succeed([{ count: 0 }])));
      if ((inFlightMoveReceipts[0]?.count ?? 0) > 0) {
        reasons.push("in_flight_project_move_receipt");
      }

      return reasons;
    });

  const collectPinnedThreads = (): Effect.Effect<Map<string, Set<string>>> =>
    Effect.gen(function* () {
      const pins = new Map<string, Set<string>>();
      const addPin = (threadId: string | null | undefined, reason: string) => {
        if (!threadId || threadId.trim().length === 0) return;
        let reasons = pins.get(threadId);
        if (!reasons) {
          reasons = new Set<string>();
          pins.set(threadId, reasons);
        }
        reasons.add(reason);
      };

      const activeSessions = yield* sql<{ readonly threadId: string }>`
        SELECT thread_id AS "threadId"
        FROM projection_thread_sessions
        WHERE status IN ('starting', 'running')
           OR active_turn_id IS NOT NULL
      `.pipe(Effect.catch(() => Effect.succeed([])));
      for (const row of activeSessions) addPin(row.threadId, "active_session");

      const activeRuntime = yield* sql<{ readonly threadId: string }>`
        SELECT thread_id AS "threadId"
        FROM provider_session_runtime
        WHERE status IN ('starting', 'running')
      `.pipe(Effect.catch(() => Effect.succeed([])));
      for (const row of activeRuntime) addPin(row.threadId, "active_runtime");

      const admissions = yield* sql<{ readonly threadId: string }>`
        SELECT thread_id AS "threadId" FROM agent_admission
      `.pipe(Effect.catch(() => Effect.succeed([])));
      for (const row of admissions) addPin(row.threadId, "agent_admission");

      const pendingApprovals = yield* sql<{ readonly threadId: string }>`
        SELECT DISTINCT thread_id AS "threadId"
        FROM projection_pending_approvals
        WHERE status = 'pending'
      `.pipe(Effect.catch(() => Effect.succeed([])));
      for (const row of pendingApprovals) addPin(row.threadId, "pending_approval");

      const unresolvedUserInput = yield* sql<{ readonly threadId: string }>`
        SELECT DISTINCT req.thread_id AS "threadId"
        FROM projection_thread_activities AS req
        WHERE req.kind = 'user-input.requested'
          AND NOT EXISTS (
            SELECT 1
            FROM projection_thread_activities AS res
            WHERE res.thread_id = req.thread_id
              AND res.kind = 'user-input.resolved'
              AND json_extract(res.payload_json, '$.requestId') =
                  json_extract(req.payload_json, '$.requestId')
          )
      `.pipe(Effect.catch(() => Effect.succeed([])));
      for (const row of unresolvedUserInput) addPin(row.threadId, "unresolved_user_input");

      const pendingRotations = yield* sql<{ readonly threadId: string }>`
        SELECT thread_id AS "threadId"
        FROM provider_session_rotation
        WHERE handoff IS NOT NULL
      `.pipe(Effect.catch(() => Effect.succeed([])));
      for (const row of pendingRotations) addPin(row.threadId, "pending_rotation_handoff");

      const unresolvedPhases = yield* sql<{
        readonly managerId: string;
        readonly coordinatorId: string;
        readonly destinationId: string;
        readonly triggerWorkerId: string | null;
        readonly nextWorkerId: string | null;
      }>`
        SELECT
          manager_id AS "managerId",
          coordinator_id AS "coordinatorId",
          destination_id AS "destinationId",
          trigger_worker_id AS "triggerWorkerId",
          next_worker_id AS "nextWorkerId"
        FROM manager_phases
        WHERE stopped IS NULL
          AND (accepted = 0 OR adopted_at IS NULL)
      `.pipe(Effect.catch(() => Effect.succeed([])));
      for (const row of unresolvedPhases) {
        addPin(row.managerId, "unresolved_manager_phase");
        addPin(row.coordinatorId, "unresolved_manager_phase");
        addPin(row.destinationId, "unresolved_manager_phase");
        addPin(row.triggerWorkerId, "unresolved_manager_phase");
        addPin(row.nextWorkerId, "unresolved_manager_phase");
      }

      const openClaims = yield* sql<{
        readonly managerId: string;
        readonly destinationId: string;
        readonly targetId: string;
      }>`
        SELECT
          manager_id AS "managerId",
          destination_id AS "destinationId",
          target_id AS "targetId"
        FROM manager_phase_claims
        WHERE not_delivered IS NULL
      `.pipe(Effect.catch(() => Effect.succeed([])));
      for (const row of openClaims) {
        addPin(row.managerId, "open_manager_phase_claim");
        addPin(row.destinationId, "open_manager_phase_claim");
        addPin(row.targetId, "open_manager_phase_claim");
      }

      const returnRoutes = yield* sql<{ readonly threadId: string }>`
        SELECT thread_id AS "threadId" FROM worker_return_routes
      `.pipe(Effect.catch(() => Effect.succeed([])));
      for (const row of returnRoutes) addPin(row.threadId, "worker_return_route");

      const moveRestarts = yield* sql<{ readonly threadId: string }>`
        SELECT thread_id AS "threadId" FROM project_move_provider_restarts
      `.pipe(Effect.catch(() => Effect.succeed([])));
      for (const row of moveRestarts) addPin(row.threadId, "project_move_provider_restart");

      const moveRelays = yield* sql<{
        readonly threadId: string;
        readonly workerId: string;
      }>`
        SELECT thread_id AS "threadId", worker_id AS "workerId"
        FROM project_move_agent_relays
      `.pipe(Effect.catch(() => Effect.succeed([])));
      for (const row of moveRelays) {
        addPin(row.threadId, "project_move_agent_relay");
        addPin(row.workerId, "project_move_agent_relay");
      }

      const coordinators = yield* sql<{ readonly threadId: string | null }>`
        SELECT json_extract(assistant_json, '$.coordinatorThreadId') AS "threadId"
        FROM projection_projects
        WHERE assistant_json IS NOT NULL
      `.pipe(Effect.catch(() => Effect.succeed([])));
      for (const row of coordinators) addPin(row.threadId, "active_coordinator");

      const pushQueries = makeAgentPushQueries(sql);
      const nonArchivedProjects = yield* sql<{ readonly projectId: ProjectId }>`
        SELECT DISTINCT project_id AS "projectId"
        FROM projection_threads
        WHERE deleted_at IS NULL
          AND archived_at IS NULL
      `.pipe(Effect.catch(() => Effect.succeed([])));
      for (const { projectId } of nonArchivedProjects) {
        const owed = yield* pushQueries
          .listOwedResults(projectId)
          .pipe(Effect.catch(() => Effect.succeed([])));
        for (const row of owed) {
          addPin(row.agentThreadId, "owed_agent_result");
          addPin(row.replyTo, "owed_agent_result");
          if (row.replyPath) {
            for (const hop of row.replyPath) addPin(hop, "owed_agent_result");
          }
        }
        const continuations = yield* pushQueries
          .listOwedContinuations(projectId)
          .pipe(Effect.catch(() => Effect.succeed([])));
        for (const row of continuations) {
          addPin(row.agentThreadId, "owed_agent_result");
          addPin(row.replyTo, "owed_agent_result");
          if (row.replyPath) {
            for (const hop of row.replyPath) addPin(hop, "owed_agent_result");
          }
        }
        const deliveries = yield* pushQueries
          .listDeliveries(projectId)
          .pipe(Effect.catch(() => Effect.succeed([])));
        for (const row of deliveries) {
          addPin(row.threadId, "pending_agent_delivery");
        }
      }

      return pins;
    });

  const collectPinnedManagerPhaseSequences = (): Effect.Effect<Set<number>> =>
    sql<{
      readonly approvedSequence: number | null;
      readonly triggerSequence: number | null;
      readonly adoptedSequence: number | null;
      readonly attemptSequence: number | null;
    }>`
      SELECT
        approved_sequence AS "approvedSequence",
        trigger_sequence AS "triggerSequence",
        adopted_sequence AS "adoptedSequence",
        attempt_sequence AS "attemptSequence"
      FROM manager_phases
    `.pipe(
      Effect.map((rows) => {
        const sequences = new Set<number>();
        for (const row of rows) {
          if (typeof row.approvedSequence === "number") sequences.add(row.approvedSequence);
          if (typeof row.triggerSequence === "number") sequences.add(row.triggerSequence);
          if (typeof row.adoptedSequence === "number") sequences.add(row.adoptedSequence);
          if (typeof row.attemptSequence === "number") sequences.add(row.attemptSequence);
        }
        return sequences;
      }),
      Effect.catch(() => Effect.succeed(new Set<number>())),
    );

  const computeProjectorSafeMaxSequence = (): Effect.Effect<{
    readonly safeMaxSequence: number;
    readonly cleanupSequence: number;
    readonly missingProjectors: ReadonlyArray<string>;
  }> =>
    Effect.gen(function* () {
      const requiredProjectors = Object.values(ORCHESTRATION_PROJECTOR_NAMES);
      const rows = yield* sql<{
        readonly projector: string;
        readonly lastAppliedSequence: number;
      }>`
        SELECT
          projector,
          last_applied_sequence AS "lastAppliedSequence"
        FROM projection_state
      `.pipe(Effect.catch(() => Effect.succeed([])));

      const byName = new Map(rows.map((row) => [row.projector, row.lastAppliedSequence]));
      const missingProjectors: Array<string> = [];
      let minProjectorSeq = Number.POSITIVE_INFINITY;
      for (const name of requiredProjectors) {
        const seq = byName.get(name);
        if (seq === undefined) {
          missingProjectors.push(name);
        } else {
          minProjectorSeq = Math.min(minProjectorSeq, seq);
        }
      }
      const cleanupSequence = byName.get(ATTACHMENT_CLEANUP_PROJECTOR_NAME) ?? 0;
      const safeMaxSequence =
        missingProjectors.length > 0 || !Number.isFinite(minProjectorSeq)
          ? 0
          : Math.max(0, Math.floor(minProjectorSeq));
      return { safeMaxSequence, cleanupSequence, missingProjectors };
    });

  const drainAttachmentCleanupThrough = (
    fromSequenceExclusive: number,
    toSequenceInclusive: number,
    nowIso: string,
  ): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      if (toSequenceInclusive <= fromSequenceExclusive) {
        return true;
      }
      const events = yield* sql<{
        readonly sequence: number;
        readonly eventType: string;
        readonly streamId: string;
      }>`
        SELECT
          sequence,
          event_type AS "eventType",
          stream_id AS "streamId"
        FROM orchestration_events
        WHERE sequence > ${fromSequenceExclusive}
          AND sequence <= ${toSequenceInclusive}
          AND event_type IN ('thread.deleted', 'thread.reverted')
        ORDER BY sequence ASC
      `.pipe(Effect.catch(() => Effect.succeed([])));

      const deletedThreadIds = new Set<string>();
      const revertedThreadIds = new Set<string>();
      for (const event of events) {
        if (event.eventType === "thread.deleted") {
          deletedThreadIds.add(event.streamId);
        } else if (event.eventType === "thread.reverted") {
          revertedThreadIds.add(event.streamId);
        }
      }

      if (deletedThreadIds.size > 0 || revertedThreadIds.size > 0) {
        const prunedThreadRelativePaths = new Map<string, Set<string>>();
        for (const threadId of revertedThreadIds) {
          if (deletedThreadIds.has(threadId)) continue;
          const threadSegment = toSafeThreadAttachmentSegment(threadId);
          if (!threadSegment) continue;
          const messageRows = yield* sql<{ readonly attachmentsJson: string | null }>`
            SELECT attachments_json AS "attachmentsJson"
            FROM projection_thread_messages
            WHERE thread_id = ${threadId}
              AND attachments_json IS NOT NULL
          `.pipe(Effect.catch(() => Effect.succeed([])));
          const retained = new Set<string>();
          for (const row of messageRows) {
            for (const attachment of parseAttachments(row.attachmentsJson)) {
              const segment = parseThreadSegmentFromAttachmentId(attachment.id);
              if (!segment || segment !== threadSegment) continue;
              const rel = attachmentRelativePath(attachment);
              if (rel) retained.add(rel);
            }
          }
          prunedThreadRelativePaths.set(threadId, retained);
        }

        const ok = yield* runAttachmentSideEffects({
          deletedThreadIds,
          prunedThreadRelativePaths,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.provideService(ServerConfig, serverConfig),
          Effect.as(true),
          Effect.catch((cause) =>
            Effect.logWarning("database retention failed attachment cleanup drain", {
              fromSequenceExclusive,
              toSequenceInclusive,
              cause,
            }).pipe(Effect.as(false)),
          ),
        );
        if (!ok) {
          return false;
        }
      }

      yield* sql`
        INSERT INTO projection_state (projector, last_applied_sequence, updated_at)
        VALUES (${ATTACHMENT_CLEANUP_PROJECTOR_NAME}, ${toSequenceInclusive}, ${nowIso})
        ON CONFLICT(projector) DO UPDATE SET
          last_applied_sequence = MAX(projection_state.last_applied_sequence, excluded.last_applied_sequence),
          updated_at = excluded.updated_at
      `.pipe(Effect.orDie);

      return true;
    });

  const loadThreadSnapshotForHistory = (
    threadId: string,
  ): Effect.Effect<ThreadSnapshotForHistoryRow | null> =>
    sql<ThreadSnapshotForHistoryRow>`
      SELECT
        t.thread_id AS "threadId",
        t.project_id AS "projectId",
        t.title AS "title",
        t.model_selection_json AS "modelSelectionJson",
        t.worktree_path AS "worktreePath",
        p.workspace_root AS "projectWorkspaceRoot",
        t.settled_at AS "settledAt",
        t.archived_at AS "archivedAt",
        t.deleted_at AS "deletedAt",
        t.created_at AS "createdAt",
        t.updated_at AS "updatedAt",
        t.latest_turn_id AS "latestTurnId",
        s.provider_name AS "sessionProviderName",
        s.provider_instance_id AS "sessionProviderInstanceId",
        s.provider_session_id AS "sessionProviderSessionId",
        s.provider_thread_id AS "sessionProviderThreadId",
        r.provider_name AS "runtimeProviderName",
        r.provider_instance_id AS "runtimeProviderInstanceId",
        r.resume_cursor_json AS "runtimeResumeCursorJson",
        r.last_seen_at AS "runtimeLastSeenAt",
        rot.session_key AS "rotationSessionKey"
      FROM projection_threads AS t
      LEFT JOIN projection_projects AS p ON p.project_id = t.project_id
      LEFT JOIN projection_thread_sessions AS s ON s.thread_id = t.thread_id
      LEFT JOIN provider_session_runtime AS r ON r.thread_id = t.thread_id
      LEFT JOIN provider_session_rotation AS rot ON rot.thread_id = t.thread_id
      WHERE t.thread_id = ${threadId}
      LIMIT 1
    `.pipe(
      Effect.map((rows) => rows[0] ?? null),
      Effect.catch(() => Effect.succeed(null)),
    );

  const loadPullRequestsJson = (threadId: string): Effect.Effect<string | null> =>
    sql<{
      readonly host: string;
      readonly repository: string;
      readonly number: number;
      readonly url: string;
      readonly source: string;
      readonly linkedAt: string;
      readonly snapshotJson: string | null;
    }>`
      SELECT
        host,
        repository,
        number,
        url,
        source,
        linked_at AS "linkedAt",
        snapshot_json AS "snapshotJson"
      FROM projection_thread_pull_requests
      WHERE thread_id = ${threadId}
      ORDER BY linked_at ASC, number ASC
    `.pipe(
      Effect.map((rows) => {
        if (rows.length === 0) return null;
        const summaries = rows.map((row) => {
          const snapshot = parseJsonObject(row.snapshotJson);
          const title = typeof snapshot?.title === "string" ? snapshot.title : null;
          const state = typeof snapshot?.state === "string" ? snapshot.state : null;
          return {
            host: row.host,
            repository: row.repository,
            number: row.number,
            url: row.url,
            source: row.source,
            linkedAt: row.linkedAt,
            ...(title !== null ? { title } : {}),
            ...(state !== null ? { state } : {}),
          };
        });
        return JSON.stringify(summaries);
      }),
      Effect.catch(() => Effect.succeed(null)),
    );

  const upsertHistorySnapshotFromThread = (
    snapshot: ThreadSnapshotForHistoryRow,
    options: {
      readonly switchReason: ThreadProviderHistorySwitchReason;
      readonly historyPrunedBeforeAt?: string | null;
      readonly prunedMessageCountDelta?: number;
      readonly prunedActivityCountDelta?: number;
      readonly pullRequestsJson: string | null;
    },
  ): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const providerName =
        snapshot.runtimeProviderName ?? snapshot.sessionProviderName ?? "unknown";
      const providerSessionId =
        extractProviderSessionIdFromCursor(snapshot.runtimeResumeCursorJson) ??
        snapshot.sessionProviderSessionId ??
        snapshot.sessionProviderThreadId ??
        snapshot.rotationSessionKey ??
        `thread:${snapshot.threadId}`;
      const claudeAccountId = extractClaudeAccountIdFromCursor(snapshot.runtimeResumeCursorJson);
      const workingDirectory = snapshot.worktreePath ?? snapshot.projectWorkspaceRoot ?? null;
      const lastActiveAt =
        snapshot.runtimeLastSeenAt && snapshot.runtimeLastSeenAt > snapshot.updatedAt
          ? snapshot.runtimeLastSeenAt
          : snapshot.updatedAt;

      yield* upsertProviderHistorySegmentSql(sql, {
        threadId: snapshot.threadId,
        projectId: snapshot.projectId,
        title: snapshot.title,
        modelSelectionJson: snapshot.modelSelectionJson,
        workingDirectory,
        providerName,
        providerInstanceId:
          snapshot.runtimeProviderInstanceId ?? snapshot.sessionProviderInstanceId,
        providerSessionId,
        claudeAccountId,
        resumeCursorJson: snapshot.runtimeResumeCursorJson,
        switchReason: options.switchReason,
        settledAt: snapshot.settledAt,
        archivedAt: snapshot.archivedAt,
        deletedAt: snapshot.deletedAt,
        pullRequestsJson: options.pullRequestsJson,
        createdAt: snapshot.createdAt,
        lastActiveAt,
        historyPrunedBeforeAt: options.historyPrunedBeforeAt ?? null,
        prunedMessageCountDelta: options.prunedMessageCountDelta ?? 0,
        prunedActivityCountDelta: options.prunedActivityCountDelta ?? 0,
      });
      return true;
    });

  const advanceWatermarkTx = (maxDeletedSequence: number, nowIso: string): Effect.Effect<void> =>
    maxDeletedSequence > 0
      ? sql`
          INSERT INTO orchestration_retention_state (
            id,
            pruned_through_sequence,
            last_pruned_at,
            last_vacuum_at,
            auto_vacuum_migrated_at,
            updated_at
          )
          VALUES (1, ${maxDeletedSequence}, ${nowIso}, NULL, NULL, ${nowIso})
          ON CONFLICT(id) DO UPDATE SET
            pruned_through_sequence = MAX(
              orchestration_retention_state.pruned_through_sequence,
              excluded.pruned_through_sequence
            ),
            last_pruned_at = excluded.last_pruned_at,
            updated_at = excluded.updated_at
        `.pipe(Effect.asVoid, Effect.orDie)
      : Effect.void;

  const deleteEventsBatchWithWatermark = (
    sequences: ReadonlyArray<number>,
    nowIso: string,
  ): Effect.Effect<number> => {
    if (sequences.length === 0) return Effect.succeed(0);
    const maxSeq = sequences.reduce((acc, s) => (s > acc ? s : acc), 0);
    return sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
            DELETE FROM orchestration_events
            WHERE sequence IN ${sql.in(sequences)}
          `;
          yield* advanceWatermarkTx(maxSeq, nowIso);
        }),
      )
      .pipe(Effect.as(sequences.length), Effect.orDie);
  };

  const collectPinnedLiveThreadEventSequences = (
    threadId: string,
    cutoffIso: string,
    managerPhaseSequences: ReadonlySet<number>,
  ): Effect.Effect<Set<number>> =>
    Effect.gen(function* () {
      const pinned = new Set<number>(managerPhaseSequences);

      const latestCreated = yield* sql<{ readonly sequence: number }>`
        SELECT MAX(sequence) AS sequence
        FROM orchestration_events
        WHERE aggregate_kind = 'thread'
          AND stream_id = ${threadId}
          AND event_type = 'thread.created'
      `.pipe(Effect.catch(() => Effect.succeed([])));
      const latestCreatedSeq = latestCreated[0]?.sequence ?? null;
      if (typeof latestCreatedSeq === "number") {
        pinned.add(latestCreatedSeq);
      }

      const agentCreated = yield* sql<{ readonly sequence: number }>`
        SELECT sequence
        FROM orchestration_events
        WHERE aggregate_kind = 'thread'
          AND stream_id = ${threadId}
          AND event_type = 'thread.created'
          AND command_id GLOB 'cp-agent-create:*'
      `.pipe(Effect.catch(() => Effect.succeed([])));
      for (const row of agentCreated) pinned.add(row.sequence);

      const latestRestored = yield* sql<{ readonly sequence: number }>`
        SELECT MAX(sequence) AS sequence
        FROM orchestration_events
        WHERE aggregate_kind = 'thread'
          AND stream_id = ${threadId}
          AND event_type = 'thread.history-restored'
      `.pipe(Effect.catch(() => Effect.succeed([])));
      if (typeof latestRestored[0]?.sequence === "number") {
        pinned.add(latestRestored[0].sequence);
      }

      const unpinnedAfterCreate = yield* sql<{ readonly sequence: number }>`
        SELECT sequence
        FROM orchestration_events
        WHERE aggregate_kind = 'thread'
          AND stream_id = ${threadId}
          AND event_type = 'thread.unpinned'
          AND sequence >= ${latestCreatedSeq ?? 0}
      `.pipe(Effect.catch(() => Effect.succeed([])));
      for (const row of unpinnedAfterCreate) pinned.add(row.sequence);

      const pinnedActivityEvents = yield* sql<{ readonly sequence: number }>`
        SELECT sequence
        FROM orchestration_events
        WHERE aggregate_kind = 'thread'
          AND stream_id = ${threadId}
          AND event_type = 'thread.activity-appended'
          AND json_extract(payload_json, '$.activity.kind') IN (
            'agent.handoff.fenced',
            'agent.handoff.held',
            'agent.handoff.released',
            'provider.turn.start.failed'
          )
      `.pipe(Effect.catch(() => Effect.succeed([])));
      for (const row of pinnedActivityEvents) pinned.add(row.sequence);

      // Delivery and stop/settlement boundary events read by agentPushes.ts and
      // agentResultReconciliation.ts (isDelivery, pendingDelivery, resultMayWake).
      const boundaryEvents = yield* sql<{ readonly sequence: number }>`
        SELECT sequence
        FROM orchestration_events
        WHERE aggregate_kind = 'thread'
          AND stream_id = ${threadId}
          AND event_type IN (
            'thread.settled',
            'thread.session-stop-requested',
            'thread.turn-interrupt-requested'
          )
      `.pipe(Effect.catch(() => Effect.succeed([])));
      for (const row of boundaryEvents) pinned.add(row.sequence);

      // Pin every orchestration_events.sequence referenced by a retained command receipt
      // for this thread (e.g. cp-managed-send:* result_sequence join in isDelivery).
      const receiptReferencedEvents = yield* sql<{
        readonly sequence: number;
        readonly commandId: string;
        readonly acceptedAt: string;
      }>`
        SELECT
          e.sequence AS sequence,
          r.command_id AS "commandId",
          r.accepted_at AS "acceptedAt"
        FROM orchestration_command_receipts AS r
        JOIN orchestration_events AS e
          ON e.sequence = r.result_sequence
        WHERE e.aggregate_kind = 'thread'
          AND e.stream_id = ${threadId}
      `.pipe(Effect.catch(() => Effect.succeed([])));
      for (const row of receiptReferencedEvents) {
        if (row.acceptedAt >= cutoffIso || isProtectedCommandReceiptId(row.commandId)) {
          pinned.add(row.sequence);
        }
      }

      // Pin latest turn start (and first-agent-turn guard for OrchestrationEngine.ts)
      // plus every turn-start-requested referencing an existing message (followsDeliveryStart).
      const latestTurnStart = yield* sql<{ readonly sequence: number }>`
        SELECT MAX(sequence) AS sequence
        FROM orchestration_events
        WHERE aggregate_kind = 'thread'
          AND stream_id = ${threadId}
          AND event_type = 'thread.turn-start-requested'
      `.pipe(Effect.catch(() => Effect.succeed([])));
      if (typeof latestTurnStart[0]?.sequence === "number") {
        pinned.add(latestTurnStart[0].sequence);
      }

      const messageTurnStarts = yield* sql<{ readonly sequence: number }>`
        SELECT e.sequence AS sequence
        FROM orchestration_events AS e
        WHERE e.aggregate_kind = 'thread'
          AND e.stream_id = ${threadId}
          AND e.event_type = 'thread.turn-start-requested'
          AND EXISTS (
            SELECT 1
            FROM projection_thread_messages AS m
            WHERE m.thread_id = e.stream_id
              AND m.message_id = json_extract(e.payload_json, '$.messageId')
          )
      `.pipe(Effect.catch(() => Effect.succeed([])));
      for (const row of messageTurnStarts) pinned.add(row.sequence);

      const latestUserMessage = yield* sql<{ readonly sequence: number }>`
        SELECT MAX(sequence) AS sequence
        FROM orchestration_events
        WHERE aggregate_kind = 'thread'
          AND stream_id = ${threadId}
          AND event_type = 'thread.message-sent'
          AND json_extract(payload_json, '$.role') = 'user'
      `.pipe(Effect.catch(() => Effect.succeed([])));
      if (typeof latestUserMessage[0]?.sequence === "number") {
        pinned.add(latestUserMessage[0].sequence);
      }

      return pinned;
    });

  const maybeStripImportedTranscripts = (
    threadId: string,
    cutoffIso: string,
  ): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const rows = yield* sql<{
        readonly runtimePayloadJson: string | null;
      }>`
        SELECT runtime_payload_json AS "runtimePayloadJson"
        FROM provider_session_runtime
        WHERE thread_id = ${threadId}
          AND status = 'stopped'
          AND last_seen_at < ${cutoffIso}
          AND runtime_payload_json IS NOT NULL
          AND json_type(runtime_payload_json, '$.importedTranscripts') IS NOT NULL
        LIMIT 1
      `.pipe(Effect.catch(() => Effect.succeed([])));
      if (rows.length === 0) return false;
      yield* sql`
        UPDATE provider_session_runtime
        SET runtime_payload_json = json_remove(runtime_payload_json, '$.importedTranscripts')
        WHERE thread_id = ${threadId}
          AND status = 'stopped'
          AND last_seen_at < ${cutoffIso}
      `.pipe(Effect.orDie);
      return true;
    });

  const runSweep: DatabaseRetentionShape["runSweep"] = Effect.fn("DatabaseRetention.runSweep")(
    function* (options: DatabaseRetentionRunOptions = {}) {
      const basePolicy = resolveDatabaseRetentionPolicy(serverConfig.dbRetention);
      const policy = resolveDatabaseRetentionPolicy({
        ...basePolicy,
        ...options.policyOverride,
      });
      const nowUtc = options.now ? DateTime.makeUnsafe(options.now.getTime()) : yield* DateTime.now;
      const nowIso = DateTime.formatIso(nowUtc);
      const cutoffIso = computeRetentionCutoffIso(policy.retentionDays, nowUtc);

      if (!policy.enabled) {
        const autoVacuumMode = yield* readPragmaInt("auto_vacuum");
        const currentWatermark = yield* readPrunedThroughSequence(sql);
        return emptySweepResult({
          enabled: false,
          skippedReason: "disabled",
          cutoffIso,
          prunedThroughSequenceBefore: currentWatermark,
          prunedThroughSequenceAfter: currentWatermark,
          autoVacuumMode,
        });
      }

      if (sweepInProgress) {
        const autoVacuumMode = yield* readPragmaInt("auto_vacuum");
        const currentWatermark = yield* readPrunedThroughSequence(sql);
        return emptySweepResult({
          enabled: true,
          skippedReason: "sweep_already_in_progress",
          cutoffIso,
          prunedThroughSequenceBefore: currentWatermark,
          prunedThroughSequenceAfter: currentWatermark,
          autoVacuumMode,
        });
      }

      sweepInProgress = true;
      return yield* Effect.ensuring(
        Effect.gen(function* () {
          const prunedBefore = yield* readPrunedThroughSequence(sql);
          const autoVacuumModeBefore = yield* readPragmaInt("auto_vacuum");

          const globalBlockers = yield* checkGlobalBlockers(serverConfig.baseDir);
          if (globalBlockers.length > 0) {
            return emptySweepResult({
              enabled: true,
              skippedReason: "blocked_by_safety_fence",
              blockedReasons: globalBlockers,
              cutoffIso,
              prunedThroughSequenceBefore: prunedBefore,
              prunedThroughSequenceAfter: prunedBefore,
              autoVacuumMode: autoVacuumModeBefore,
            });
          }

          const projectorFloor = yield* computeProjectorSafeMaxSequence();
          if (projectorFloor.missingProjectors.length > 0) {
            return emptySweepResult({
              enabled: true,
              skippedReason: "missing_projector_state",
              blockedReasons: projectorFloor.missingProjectors.map((p) => `missing_projector:${p}`),
              cutoffIso,
              safeMaxSequence: 0,
              prunedThroughSequenceBefore: prunedBefore,
              prunedThroughSequenceAfter: prunedBefore,
              autoVacuumMode: autoVacuumModeBefore,
            });
          }

          const targetSafeMaxSequence = projectorFloor.safeMaxSequence;
          if (Option.isSome(threadDeletionReactorOption) && targetSafeMaxSequence > 0) {
            const drained = yield* threadDeletionReactorOption.value
              .drainThrough(targetSafeMaxSequence)
              .pipe(Effect.timeoutOption(Duration.seconds(5)));
            if (Option.isNone(drained)) {
              return emptySweepResult({
                enabled: true,
                skippedReason: "thread_deletion_reactor_not_drained",
                blockedReasons: ["thread_deletion_reactor_not_drained"],
                cutoffIso,
                safeMaxSequence: targetSafeMaxSequence,
                prunedThroughSequenceBefore: prunedBefore,
                prunedThroughSequenceAfter: prunedBefore,
                autoVacuumMode: autoVacuumModeBefore,
              });
            }
          }

          if (targetSafeMaxSequence > projectorFloor.cleanupSequence) {
            const drainedCleanup = yield* drainAttachmentCleanupThrough(
              projectorFloor.cleanupSequence,
              targetSafeMaxSequence,
              nowIso,
            );
            if (!drainedCleanup) {
              return emptySweepResult({
                enabled: true,
                skippedReason: "attachment_cleanup_drain_failed",
                blockedReasons: ["attachment_cleanup_drain_failed"],
                cutoffIso,
                safeMaxSequence: projectorFloor.cleanupSequence,
                prunedThroughSequenceBefore: prunedBefore,
                prunedThroughSequenceAfter: prunedBefore,
                autoVacuumMode: autoVacuumModeBefore,
              });
            }
          }

          const verifiedProjectorFloor = yield* computeProjectorSafeMaxSequence();
          const safeMaxSequence = Math.min(
            verifiedProjectorFloor.safeMaxSequence,
            verifiedProjectorFloor.cleanupSequence,
          );

          const pinnedThreads = yield* collectPinnedThreads();
          const managerPhaseSequences = yield* collectPinnedManagerPhaseSequences();
          const skippedSoftDeletedThreads = new Set<string>(pinnedThreads.keys());
          const skippedArchivedThreads = new Set<string>(pinnedThreads.keys());
          const skippedLiveThreads = new Set<string>(pinnedThreads.keys());

          const deletedRows = emptyDeletedRows();
          let ticksExecuted = 0;
          let softDeletedThreadsPurged = 0;
          let archivedOrSettledThreadsCompacted = 0;
          let liveThreadsCompacted = 0;
          let providerHistoryRowsUpserted = 0;
          let strippedImportedTranscripts = 0;
          let exhausted = false;

          const pauseBetweenBatches = () =>
            policy.batchPauseMs > 0
              ? Effect.sleep(Duration.millis(policy.batchPauseMs))
              : Effect.void;

          const runOneTick = (): Effect.Effect<{ readonly didWork: boolean }> =>
            Effect.gen(function* () {
              const tickStartedMs = yield* Clock.currentTimeMillis;
              let didWork = false;

              const budgetExceeded = () =>
                Clock.currentTimeMillis.pipe(
                  Effect.map((nowMs) => nowMs - tickStartedMs >= policy.tickBudgetMs),
                );

              // 1. Ephemeral auth_sessions cleanup
              if (!(yield* budgetExceeded())) {
                const expiredSessions = yield* sql<{ readonly sessionId: string }>`
                  SELECT session_id AS "sessionId"
                  FROM auth_sessions
                  WHERE (revoked_at IS NOT NULL AND revoked_at < ${cutoffIso})
                     OR expires_at < ${cutoffIso}
                  LIMIT ${policy.batchRows}
                `.pipe(Effect.catch(() => Effect.succeed([])));
                if (expiredSessions.length > 0) {
                  const ids = expiredSessions.map((r) => r.sessionId);
                  yield* sql`DELETE FROM auth_sessions WHERE session_id IN ${sql.in(ids)}`.pipe(
                    Effect.orDie,
                  );
                  deletedRows.authSessions += ids.length;
                  didWork = true;
                  yield* pauseBetweenBatches();
                }
              }

              // 2. Ephemeral auth_pairing_links cleanup
              if (!(yield* budgetExceeded())) {
                const expiredLinks = yield* sql<{ readonly id: string }>`
                  SELECT id
                  FROM auth_pairing_links
                  WHERE (revoked_at IS NOT NULL AND revoked_at < ${cutoffIso})
                     OR (consumed_at IS NOT NULL AND consumed_at < ${cutoffIso})
                     OR expires_at < ${cutoffIso}
                  LIMIT ${policy.batchRows}
                `.pipe(Effect.catch(() => Effect.succeed([])));
                if (expiredLinks.length > 0) {
                  const ids = expiredLinks.map((r) => r.id);
                  yield* sql`DELETE FROM auth_pairing_links WHERE id IN ${sql.in(ids)}`.pipe(
                    Effect.orDie,
                  );
                  deletedRows.authPairingLinks += ids.length;
                  didWork = true;
                  yield* pauseBetweenBatches();
                }
              }

              // 3. Terminal manager_phases & manager_phase_claims cleanup (claims first due to FK)
              if (!(yield* budgetExceeded())) {
                const terminalPhases = yield* sql<{
                  readonly requestId: string;
                  readonly managerId: string;
                  readonly coordinatorId: string;
                  readonly destinationId: string;
                  readonly triggerWorkerId: string | null;
                  readonly nextWorkerId: string | null;
                  readonly adoptedAt: string | null;
                  readonly triggerCompletedAt: string | null;
                }>`
                  SELECT
                    mp.request_id AS "requestId",
                    mp.manager_id AS "managerId",
                    mp.coordinator_id AS "coordinatorId",
                    mp.destination_id AS "destinationId",
                    mp.trigger_worker_id AS "triggerWorkerId",
                    mp.next_worker_id AS "nextWorkerId",
                    mp.adopted_at AS "adoptedAt",
                    mp.trigger_completed_at AS "triggerCompletedAt"
                  FROM manager_phases AS mp
                  WHERE (
                    mp.stopped IS NOT NULL
                    OR (mp.accepted = 1 AND mp.adopted_at IS NOT NULL)
                  )
                    AND (
                      (
                        COALESCE(mp.adopted_at, mp.trigger_completed_at) IS NOT NULL
                        AND COALESCE(mp.adopted_at, mp.trigger_completed_at) < ${cutoffIso}
                      )
                      OR (
                        mp.stopped IS NOT NULL
                        AND mp.adopted_at IS NULL
                        AND mp.trigger_completed_at IS NULL
                      )
                    )
                    AND NOT EXISTS (
                      SELECT 1
                      FROM manager_phase_claims AS c
                      WHERE c.request_id = mp.request_id
                        AND c.not_delivered IS NULL
                    )
                  LIMIT ${policy.batchRows}
                `.pipe(Effect.catch(() => Effect.succeed([])));

                const eligiblePhaseIds: Array<string> = [];
                for (const phase of terminalPhases) {
                  const refThreadIds = [
                    phase.managerId,
                    phase.coordinatorId,
                    phase.destinationId,
                    phase.triggerWorkerId,
                    phase.nextWorkerId,
                  ].filter((id): id is string => Boolean(id));
                  if (refThreadIds.some((id) => pinnedThreads.has(id))) {
                    continue;
                  }
                  const refRows = yield* sql<{
                    readonly deletedAt: string | null;
                    readonly archivedAt: string | null;
                    readonly settledAt: string | null;
                    readonly updatedAt: string;
                  }>`
                    SELECT
                      deleted_at AS "deletedAt",
                      archived_at AS "archivedAt",
                      settled_at AS "settledAt",
                      updated_at AS "updatedAt"
                    FROM projection_threads
                    WHERE thread_id IN ${sql.in(refThreadIds)}
                  `.pipe(
                    Effect.catch(() =>
                      Effect.succeed([
                        { deletedAt: null, archivedAt: null, settledAt: null, updatedAt: nowIso },
                      ]),
                    ),
                  );
                  const hasActiveRef = refRows.some(
                    (row) =>
                      row.deletedAt === null && row.archivedAt === null && row.settledAt === null,
                  );
                  if (hasActiveRef) {
                    continue;
                  }
                  const hasNullTerminalTimestamp =
                    phase.adoptedAt === null && phase.triggerCompletedAt === null;
                  if (
                    hasNullTerminalTimestamp &&
                    refRows.some((row) => row.updatedAt >= cutoffIso)
                  ) {
                    continue;
                  }
                  eligiblePhaseIds.push(phase.requestId);
                }

                if (eligiblePhaseIds.length > 0) {
                  const claimCountRows = yield* sql<{ readonly count: number }>`
                    SELECT COUNT(*) AS count
                    FROM manager_phase_claims
                    WHERE request_id IN ${sql.in(eligiblePhaseIds)}
                  `.pipe(Effect.catch(() => Effect.succeed([{ count: 0 }])));
                  const claimsCount = claimCountRows[0]?.count ?? 0;

                  yield* sql
                    .withTransaction(
                      Effect.gen(function* () {
                        yield* sql`
                          DELETE FROM manager_phase_claims
                          WHERE request_id IN ${sql.in(eligiblePhaseIds)}
                        `;
                        yield* sql`
                          DELETE FROM manager_phases
                          WHERE request_id IN ${sql.in(eligiblePhaseIds)}
                        `;
                      }),
                    )
                    .pipe(Effect.orDie);

                  deletedRows.managerPhaseClaims += claimsCount;
                  deletedRows.managerPhases += eligiblePhaseIds.length;
                  didWork = true;
                  yield* pauseBetweenBatches();
                }
              }

              // 4. Sweep A1: Soft-deleted threads (deleted_at < cutoffIso)
              if (!(yield* budgetExceeded())) {
                const excludedSoftDeleted = Array.from(skippedSoftDeletedThreads);
                const softDeletedCandidates =
                  excludedSoftDeleted.length > 0
                    ? yield* sql<{
                        readonly threadId: string;
                        readonly worktreePath: string | null;
                      }>`
                        SELECT
                          thread_id AS "threadId",
                          worktree_path AS "worktreePath"
                        FROM projection_threads
                        WHERE deleted_at IS NOT NULL
                          AND deleted_at < ${cutoffIso}
                          AND thread_id NOT IN ${sql.in(excludedSoftDeleted)}
                        ORDER BY deleted_at ASC
                        LIMIT ${policy.threadBatchSize}
                      `.pipe(Effect.catch(() => Effect.succeed([])))
                    : yield* sql<{
                        readonly threadId: string;
                        readonly worktreePath: string | null;
                      }>`
                        SELECT
                          thread_id AS "threadId",
                          worktree_path AS "worktreePath"
                        FROM projection_threads
                        WHERE deleted_at IS NOT NULL
                          AND deleted_at < ${cutoffIso}
                        ORDER BY deleted_at ASC
                        LIMIT ${policy.threadBatchSize}
                      `.pipe(Effect.catch(() => Effect.succeed([])));

                for (const candidate of softDeletedCandidates) {
                  if (yield* budgetExceeded()) break;
                  if (pinnedThreads.has(candidate.threadId)) {
                    skippedSoftDeletedThreads.add(candidate.threadId);
                    continue;
                  }
                  // Skip soft-deleted threads whose worktree still exists on disk.
                  if (candidate.worktreePath && NodeFS.existsSync(candidate.worktreePath)) {
                    skippedSoftDeletedThreads.add(candidate.threadId);
                    continue;
                  }

                  const snapshot = yield* loadThreadSnapshotForHistory(candidate.threadId);
                  if (!snapshot) continue;

                  // First drain this thread's orchestration_events <= safeMaxSequence in batches.
                  const eventRows =
                    safeMaxSequence > 0
                      ? yield* sql<{ readonly sequence: number }>`
                          SELECT sequence
                          FROM orchestration_events
                          WHERE aggregate_kind = 'thread'
                            AND stream_id = ${candidate.threadId}
                            AND sequence <= ${safeMaxSequence}
                          ORDER BY sequence ASC
                          LIMIT ${policy.batchRows}
                        `.pipe(Effect.catch(() => Effect.succeed([])))
                      : [];
                  const filteredEventSeqs = eventRows
                    .map((r) => r.sequence)
                    .filter((seq) => !managerPhaseSequences.has(seq));
                  if (filteredEventSeqs.length > 0) {
                    const count = yield* deleteEventsBatchWithWatermark(filteredEventSeqs, nowIso);
                    deletedRows.orchestrationEvents += count;
                    didWork = true;
                    yield* pauseBetweenBatches();
                    // If a full batch was deleted, let the next pass finish remaining events before removing the shell.
                    if (eventRows.length >= policy.batchRows) {
                      continue;
                    }
                  }

                  // Verify no unprojected events remain for this thread before purging projection rows.
                  const remainingEvents = yield* sql<{ readonly count: number }>`
                    SELECT COUNT(*) AS count
                    FROM orchestration_events
                    WHERE aggregate_kind = 'thread'
                      AND stream_id = ${candidate.threadId}
                  `.pipe(Effect.catch(() => Effect.succeed([{ count: 1 }])));
                  if ((remainingEvents[0]?.count ?? 0) > 0) {
                    skippedSoftDeletedThreads.add(candidate.threadId);
                    continue;
                  }

                  const counts = yield* sql<{
                    readonly msgCount: number;
                    readonly actCount: number;
                    readonly turnCount: number;
                    readonly planCount: number;
                    readonly approvalCount: number;
                    readonly prCount: number;
                    readonly sessionCount: number;
                    readonly runtimeCount: number;
                    readonly rotationCount: number;
                  }>`
                    SELECT
                      (SELECT COUNT(*) FROM projection_thread_messages WHERE thread_id = ${candidate.threadId}) AS "msgCount",
                      (SELECT COUNT(*) FROM projection_thread_activities WHERE thread_id = ${candidate.threadId}) AS "actCount",
                      (SELECT COUNT(*) FROM projection_turns WHERE thread_id = ${candidate.threadId}) AS "turnCount",
                      (SELECT COUNT(*) FROM projection_thread_proposed_plans WHERE thread_id = ${candidate.threadId}) AS "planCount",
                      (SELECT COUNT(*) FROM projection_pending_approvals WHERE thread_id = ${candidate.threadId}) AS "approvalCount",
                      (SELECT COUNT(*) FROM projection_thread_pull_requests WHERE thread_id = ${candidate.threadId}) AS "prCount",
                      (SELECT COUNT(*) FROM projection_thread_sessions WHERE thread_id = ${candidate.threadId}) AS "sessionCount",
                      (SELECT COUNT(*) FROM provider_session_runtime WHERE thread_id = ${candidate.threadId}) AS "runtimeCount",
                      (SELECT COUNT(*) FROM provider_session_rotation WHERE thread_id = ${candidate.threadId}) AS "rotationCount"
                  `.pipe(Effect.orDie);
                  const c = counts[0]!;
                  const pullRequestsJson = yield* loadPullRequestsJson(candidate.threadId);

                  // Delete non-protected receipts for this soft-deleted thread.
                  const receiptRows = yield* sql<{ readonly commandId: string }>`
                    SELECT command_id AS "commandId"
                    FROM orchestration_command_receipts
                    WHERE aggregate_kind = 'thread'
                      AND aggregate_id = ${candidate.threadId}
                      AND accepted_at < ${cutoffIso}
                  `.pipe(Effect.catch(() => Effect.succeed([])));
                  const deletableReceiptIds = receiptRows
                    .map((r) => r.commandId)
                    .filter((id) => !isProtectedCommandReceiptId(id));

                  yield* sql
                    .withTransaction(
                      Effect.gen(function* () {
                        yield* upsertHistorySnapshotFromThread(snapshot, {
                          switchReason: "prune-snapshot",
                          historyPrunedBeforeAt: cutoffIso,
                          prunedMessageCountDelta: c.msgCount,
                          prunedActivityCountDelta: c.actCount,
                          pullRequestsJson,
                        });
                        if (deletableReceiptIds.length > 0) {
                          yield* sql`
                            DELETE FROM orchestration_command_receipts
                            WHERE command_id IN ${sql.in(deletableReceiptIds)}
                          `;
                        }
                        yield* sql`DELETE FROM projection_thread_messages WHERE thread_id = ${candidate.threadId}`;
                        yield* sql`DELETE FROM projection_thread_activities WHERE thread_id = ${candidate.threadId}`;
                        yield* sql`DELETE FROM projection_turns WHERE thread_id = ${candidate.threadId}`;
                        yield* sql`DELETE FROM projection_thread_proposed_plans WHERE thread_id = ${candidate.threadId}`;
                        yield* sql`DELETE FROM projection_pending_approvals WHERE thread_id = ${candidate.threadId}`;
                        yield* sql`DELETE FROM projection_thread_pull_requests WHERE thread_id = ${candidate.threadId}`;
                        yield* sql`DELETE FROM projection_thread_sessions WHERE thread_id = ${candidate.threadId}`;
                        yield* sql`DELETE FROM provider_session_runtime WHERE thread_id = ${candidate.threadId}`;
                        yield* sql`DELETE FROM provider_session_rotation WHERE thread_id = ${candidate.threadId}`;
                        yield* sql`DELETE FROM projection_threads WHERE thread_id = ${candidate.threadId}`;
                      }),
                    )
                    .pipe(Effect.orDie);

                  providerHistoryRowsUpserted += 1;
                  deletedRows.orchestrationCommandReceipts += deletableReceiptIds.length;
                  deletedRows.projectionThreadMessages += c.msgCount;
                  deletedRows.projectionThreadActivities += c.actCount;
                  deletedRows.projectionTurns += c.turnCount;
                  deletedRows.projectionThreadProposedPlans += c.planCount;
                  deletedRows.projectionPendingApprovals += c.approvalCount;
                  deletedRows.projectionThreadPullRequests += c.prCount;
                  deletedRows.projectionThreadSessions += c.sessionCount;
                  deletedRows.providerSessionRuntime += c.runtimeCount;
                  deletedRows.providerSessionRotation += c.rotationCount;
                  deletedRows.projectionThreads += 1;
                  softDeletedThreadsPurged += 1;
                  didWork = true;
                  yield* pauseBetweenBatches();
                }
              }

              // 5. Sweep A2: Archived threads (older than cutoffIso).
              // Settled non-archived threads stay in Sweep B because agentPushes.ts
              // scans all rows with deleted_at IS NULL AND archived_at IS NULL.
              if (!(yield* budgetExceeded())) {
                const excludedArchived = Array.from(skippedArchivedThreads);
                const archivedCandidates =
                  excludedArchived.length > 0
                    ? yield* sql<{ readonly threadId: string }>`
                        SELECT thread_id AS "threadId"
                        FROM projection_threads
                        WHERE deleted_at IS NULL
                          AND archived_at IS NOT NULL
                          AND archived_at < ${cutoffIso}
                          AND thread_id NOT IN ${sql.in(excludedArchived)}
                        ORDER BY archived_at ASC
                        LIMIT ${policy.threadBatchSize}
                      `.pipe(Effect.catch(() => Effect.succeed([])))
                    : yield* sql<{ readonly threadId: string }>`
                        SELECT thread_id AS "threadId"
                        FROM projection_threads
                        WHERE deleted_at IS NULL
                          AND archived_at IS NOT NULL
                          AND archived_at < ${cutoffIso}
                        ORDER BY archived_at ASC
                        LIMIT ${policy.threadBatchSize}
                      `.pipe(Effect.catch(() => Effect.succeed([])));

                for (const candidate of archivedCandidates) {
                  if (yield* budgetExceeded()) break;
                  if (pinnedThreads.has(candidate.threadId)) continue;

                  const snapshot = yield* loadThreadSnapshotForHistory(candidate.threadId);
                  if (!snapshot) continue;

                  let threadDidWork = false;
                  let threadPrunedMessages = 0;
                  let threadPrunedActivities = 0;

                  // Prune events <= safeMaxSequence older than cutoffIso while preserving:
                  // - the latest thread.created sequence (ID-reuse boundary for getHandoffActivities),
                  // - handoff marker activity events (agent.handoff.fenced/held/released) so
                  //   execution fences on archived handed-off source threads stay active, and
                  // - any manager_phases pinned sequences.
                  // Filter all exclusions in SQL before LIMIT so batches cannot stall on pinned rows.
                  let latestCreatedSeq: number | null = null;
                  if (safeMaxSequence > 0) {
                    const latestCreatedRow = yield* sql<{ readonly latestCreated: number | null }>`
                      SELECT MAX(sequence) AS "latestCreated"
                      FROM orchestration_events
                      WHERE aggregate_kind = 'thread'
                        AND stream_id = ${candidate.threadId}
                        AND event_type = 'thread.created'
                    `.pipe(Effect.catch(() => Effect.succeed([])));
                    const candidateSeq = latestCreatedRow[0]?.latestCreated;
                    if (typeof candidateSeq === "number" && Number.isFinite(candidateSeq)) {
                      latestCreatedSeq = candidateSeq;
                    }
                  }
                  const archivedPinnedSeqs = new Set<number>(managerPhaseSequences);
                  if (latestCreatedSeq !== null) {
                    archivedPinnedSeqs.add(latestCreatedSeq);
                  }
                  const archivedPinnedSeqList = Array.from(archivedPinnedSeqs);
                  const eventRows =
                    safeMaxSequence > 0
                      ? archivedPinnedSeqList.length > 0 && archivedPinnedSeqList.length <= 10_000
                        ? yield* sql<{ readonly sequence: number }>`
                            SELECT sequence
                            FROM orchestration_events
                            WHERE aggregate_kind = 'thread'
                              AND stream_id = ${candidate.threadId}
                              AND sequence <= ${safeMaxSequence}
                              AND occurred_at < ${cutoffIso}
                              AND sequence NOT IN ${sql.in(archivedPinnedSeqList)}
                              AND NOT (
                                event_type = 'thread.activity-appended'
                                AND COALESCE(json_extract(payload_json, '$.activity.kind'), '') IN (
                                  'agent.handoff.fenced',
                                  'agent.handoff.held',
                                  'agent.handoff.released'
                                )
                              )
                            ORDER BY sequence ASC
                            LIMIT ${policy.batchRows}
                          `.pipe(Effect.catch(() => Effect.succeed([])))
                        : yield* sql<{ readonly sequence: number }>`
                            SELECT sequence
                            FROM orchestration_events
                            WHERE aggregate_kind = 'thread'
                              AND stream_id = ${candidate.threadId}
                              AND sequence <= ${safeMaxSequence}
                              AND occurred_at < ${cutoffIso}
                              AND sequence != ${latestCreatedSeq ?? -1}
                              AND NOT (
                                event_type = 'thread.activity-appended'
                                AND COALESCE(json_extract(payload_json, '$.activity.kind'), '') IN (
                                  'agent.handoff.fenced',
                                  'agent.handoff.held',
                                  'agent.handoff.released'
                                )
                              )
                            ORDER BY sequence ASC
                            LIMIT ${policy.batchRows}
                          `.pipe(Effect.catch(() => Effect.succeed([])))
                      : [];
                  const deletableSeqs = eventRows
                    .map((r) => r.sequence)
                    .filter((seq) => !archivedPinnedSeqs.has(seq));
                  if (deletableSeqs.length > 0) {
                    const count = yield* deleteEventsBatchWithWatermark(deletableSeqs, nowIso);
                    deletedRows.orchestrationEvents += count;
                    threadDidWork = true;
                    didWork = true;
                  }

                  // Keep the latest assistant message (for sidebar notice excerpt) and any message
                  // newer than cutoffIso.
                  const latestAssistantRow = yield* sql<{ readonly messageId: string }>`
                    SELECT message_id AS "messageId"
                    FROM projection_thread_messages
                    WHERE thread_id = ${candidate.threadId}
                      AND role = 'assistant'
                    ORDER BY created_at DESC, message_id DESC
                    LIMIT 1
                  `.pipe(Effect.catch(() => Effect.succeed([])));
                  const keepAssistantMessageId = latestAssistantRow[0]?.messageId ?? null;

                  // Keep the latest turn row (for sidebar latestTurn summary).
                  const latestTurnRow = yield* sql<{
                    readonly rowId: number;
                    readonly pendingMessageId: string | null;
                    readonly assistantMessageId: string | null;
                  }>`
                    SELECT
                      row_id AS "rowId",
                      pending_message_id AS "pendingMessageId",
                      assistant_message_id AS "assistantMessageId"
                    FROM projection_turns
                    WHERE thread_id = ${candidate.threadId}
                    ORDER BY
                      CASE WHEN turn_id = ${snapshot.latestTurnId ?? ""} THEN 0 ELSE 1 END ASC,
                      row_id DESC
                    LIMIT 1
                  `.pipe(Effect.catch(() => Effect.succeed([])));
                  const keepTurnRowId = latestTurnRow[0]?.rowId ?? null;
                  const keepMessageIds = [
                    keepAssistantMessageId,
                    latestTurnRow[0]?.assistantMessageId ?? null,
                  ].filter((id): id is string => Boolean(id));

                  const oldMsgRows =
                    keepMessageIds.length > 0
                      ? yield* sql<{ readonly messageId: string }>`
                          SELECT message_id AS "messageId"
                          FROM projection_thread_messages
                          WHERE thread_id = ${candidate.threadId}
                            AND created_at < ${cutoffIso}
                            AND message_id NOT IN ${sql.in(keepMessageIds)}
                          ORDER BY created_at ASC
                          LIMIT ${policy.batchRows}
                        `.pipe(Effect.catch(() => Effect.succeed([])))
                      : yield* sql<{ readonly messageId: string }>`
                          SELECT message_id AS "messageId"
                          FROM projection_thread_messages
                          WHERE thread_id = ${candidate.threadId}
                            AND created_at < ${cutoffIso}
                          ORDER BY created_at ASC
                          LIMIT ${policy.batchRows}
                        `.pipe(Effect.catch(() => Effect.succeed([])));
                  if (oldMsgRows.length > 0) {
                    const ids = oldMsgRows.map((r) => r.messageId);
                    yield* sql`
                      DELETE FROM projection_thread_messages
                      WHERE message_id IN ${sql.in(ids)}
                    `.pipe(Effect.orDie);
                    deletedRows.projectionThreadMessages += ids.length;
                    threadPrunedMessages += ids.length;
                    threadDidWork = true;
                    didWork = true;
                  }

                  const oldActivityRows = yield* sql<{ readonly activityId: string }>`
                    SELECT activity_id AS "activityId"
                    FROM projection_thread_activities
                    WHERE thread_id = ${candidate.threadId}
                      AND created_at < ${cutoffIso}
                      AND kind NOT IN (
                        'agent.handoff.fenced',
                        'agent.handoff.held',
                        'agent.handoff.released'
                      )
                    ORDER BY created_at ASC
                    LIMIT ${policy.batchRows}
                  `.pipe(Effect.catch(() => Effect.succeed([])));
                  if (oldActivityRows.length > 0) {
                    const ids = oldActivityRows.map((r) => r.activityId);
                    yield* sql`
                      DELETE FROM projection_thread_activities
                      WHERE activity_id IN ${sql.in(ids)}
                    `.pipe(Effect.orDie);
                    deletedRows.projectionThreadActivities += ids.length;
                    threadPrunedActivities += ids.length;
                    threadDidWork = true;
                    didWork = true;
                  }

                  const oldTurnRows =
                    keepTurnRowId !== null
                      ? yield* sql<{ readonly rowId: number }>`
                          SELECT row_id AS "rowId"
                          FROM projection_turns
                          WHERE thread_id = ${candidate.threadId}
                            AND requested_at < ${cutoffIso}
                            AND row_id != ${keepTurnRowId}
                          ORDER BY row_id ASC
                          LIMIT ${policy.batchRows}
                        `.pipe(Effect.catch(() => Effect.succeed([])))
                      : [];
                  if (oldTurnRows.length > 0) {
                    const ids = oldTurnRows.map((r) => r.rowId);
                    yield* sql`
                      DELETE FROM projection_turns
                      WHERE row_id IN ${sql.in(ids)}
                    `.pipe(Effect.orDie);
                    deletedRows.projectionTurns += ids.length;
                    threadDidWork = true;
                    didWork = true;
                  }

                  const oldPlanRows = yield* sql<{ readonly planId: string }>`
                    SELECT plan_id AS "planId"
                    FROM projection_thread_proposed_plans
                    WHERE thread_id = ${candidate.threadId}
                      AND updated_at < ${cutoffIso}
                    LIMIT ${policy.batchRows}
                  `.pipe(Effect.catch(() => Effect.succeed([])));
                  if (oldPlanRows.length > 0) {
                    const ids = oldPlanRows.map((r) => r.planId);
                    yield* sql`
                      DELETE FROM projection_thread_proposed_plans
                      WHERE plan_id IN ${sql.in(ids)}
                    `.pipe(Effect.orDie);
                    deletedRows.projectionThreadProposedPlans += ids.length;
                    threadDidWork = true;
                    didWork = true;
                  }

                  const oldApprovalRows = yield* sql<{ readonly requestId: string }>`
                    SELECT request_id AS "requestId"
                    FROM projection_pending_approvals
                    WHERE thread_id = ${candidate.threadId}
                      AND status != 'pending'
                      AND COALESCE(resolved_at, created_at) < ${cutoffIso}
                    LIMIT ${policy.batchRows}
                  `.pipe(Effect.catch(() => Effect.succeed([])));
                  if (oldApprovalRows.length > 0) {
                    const ids = oldApprovalRows.map((r) => r.requestId);
                    yield* sql`
                      DELETE FROM projection_pending_approvals
                      WHERE request_id IN ${sql.in(ids)}
                    `.pipe(Effect.orDie);
                    deletedRows.projectionPendingApprovals += ids.length;
                    threadDidWork = true;
                    didWork = true;
                  }

                  const stripped = yield* maybeStripImportedTranscripts(
                    candidate.threadId,
                    cutoffIso,
                  );
                  if (stripped) {
                    strippedImportedTranscripts += 1;
                    threadDidWork = true;
                    didWork = true;
                  }

                  if (threadDidWork) {
                    const pullRequestsJson = yield* loadPullRequestsJson(candidate.threadId);
                    yield* upsertHistorySnapshotFromThread(snapshot, {
                      switchReason: "prune-snapshot",
                      historyPrunedBeforeAt: cutoffIso,
                      prunedMessageCountDelta: threadPrunedMessages,
                      prunedActivityCountDelta: threadPrunedActivities,
                      pullRequestsJson,
                    });
                    providerHistoryRowsUpserted += 1;
                    archivedOrSettledThreadsCompacted += 1;
                    yield* pauseBetweenBatches();
                  } else {
                    skippedArchivedThreads.add(candidate.threadId);
                  }
                }
              }

              // 6. Sweep B: Live & non-archived settled thread compaction
              if (!(yield* budgetExceeded()) && safeMaxSequence > 0) {
                const excludedLive = Array.from(skippedLiveThreads);
                const liveThreadCandidates =
                  excludedLive.length > 0
                    ? yield* sql<{ readonly threadId: string }>`
                        SELECT DISTINCT t.thread_id AS "threadId"
                        FROM projection_threads AS t
                        WHERE t.deleted_at IS NULL
                          AND t.archived_at IS NULL
                          AND t.thread_id NOT IN ${sql.in(excludedLive)}
                          AND (
                            EXISTS (
                              SELECT 1
                              FROM orchestration_events AS e
                              WHERE e.aggregate_kind = 'thread'
                                AND e.stream_id = t.thread_id
                                AND e.sequence <= ${safeMaxSequence}
                                AND e.occurred_at < ${cutoffIso}
                            )
                            OR EXISTS (
                              SELECT 1
                              FROM projection_thread_activities AS a
                              WHERE a.thread_id = t.thread_id
                                AND a.created_at < ${cutoffIso}
                                AND a.kind NOT IN (
                                  'agent.handoff.fenced',
                                  'agent.handoff.held',
                                  'agent.handoff.released'
                                )
                                AND NOT (
                                  a.kind = 'agent-send.dropped'
                                  AND EXISTS (
                                    SELECT 1
                                    FROM projection_thread_messages AS m
                                    WHERE m.thread_id = a.thread_id
                                      AND m.message_id = json_extract(a.payload_json, '$.messageId')
                                  )
                                )
                                AND NOT (
                                  a.kind = 'provider.turn.start.failed'
                                  AND EXISTS (
                                    SELECT 1
                                    FROM projection_thread_messages AS m
                                    WHERE m.thread_id = a.thread_id
                                      AND m.message_id = json_extract(a.payload_json, '$.requestId')
                                  )
                                )
                            )
                            OR EXISTS (
                              SELECT 1
                              FROM provider_session_runtime AS r
                              WHERE r.thread_id = t.thread_id
                                AND r.status = 'stopped'
                                AND r.last_seen_at < ${cutoffIso}
                                AND r.runtime_payload_json IS NOT NULL
                                AND json_type(r.runtime_payload_json, '$.importedTranscripts') IS NOT NULL
                            )
                          )
                        LIMIT ${policy.threadBatchSize}
                      `.pipe(Effect.catch(() => Effect.succeed([])))
                    : yield* sql<{ readonly threadId: string }>`
                        SELECT DISTINCT t.thread_id AS "threadId"
                        FROM projection_threads AS t
                        WHERE t.deleted_at IS NULL
                          AND t.archived_at IS NULL
                          AND (
                            EXISTS (
                              SELECT 1
                              FROM orchestration_events AS e
                              WHERE e.aggregate_kind = 'thread'
                                AND e.stream_id = t.thread_id
                                AND e.sequence <= ${safeMaxSequence}
                                AND e.occurred_at < ${cutoffIso}
                            )
                            OR EXISTS (
                              SELECT 1
                              FROM projection_thread_activities AS a
                              WHERE a.thread_id = t.thread_id
                                AND a.created_at < ${cutoffIso}
                                AND a.kind NOT IN (
                                  'agent.handoff.fenced',
                                  'agent.handoff.held',
                                  'agent.handoff.released'
                                )
                                AND NOT (
                                  a.kind = 'agent-send.dropped'
                                  AND EXISTS (
                                    SELECT 1
                                    FROM projection_thread_messages AS m
                                    WHERE m.thread_id = a.thread_id
                                      AND m.message_id = json_extract(a.payload_json, '$.messageId')
                                  )
                                )
                                AND NOT (
                                  a.kind = 'provider.turn.start.failed'
                                  AND EXISTS (
                                    SELECT 1
                                    FROM projection_thread_messages AS m
                                    WHERE m.thread_id = a.thread_id
                                      AND m.message_id = json_extract(a.payload_json, '$.requestId')
                                  )
                                )
                            )
                            OR EXISTS (
                              SELECT 1
                              FROM provider_session_runtime AS r
                              WHERE r.thread_id = t.thread_id
                                AND r.status = 'stopped'
                                AND r.last_seen_at < ${cutoffIso}
                                AND r.runtime_payload_json IS NOT NULL
                                AND json_type(r.runtime_payload_json, '$.importedTranscripts') IS NOT NULL
                            )
                          )
                        LIMIT ${policy.threadBatchSize}
                      `.pipe(Effect.catch(() => Effect.succeed([])));

                for (const candidate of liveThreadCandidates) {
                  if (yield* budgetExceeded()) break;
                  if (pinnedThreads.has(candidate.threadId)) continue;

                  const snapshot = yield* loadThreadSnapshotForHistory(candidate.threadId);
                  if (!snapshot) continue;

                  let threadDidWork = false;
                  let threadPrunedActivities = 0;

                  const pinnedSeqs = yield* collectPinnedLiveThreadEventSequences(
                    candidate.threadId,
                    cutoffIso,
                    managerPhaseSequences,
                  );

                  const pinnedSeqList = Array.from(pinnedSeqs);
                  const candidateEventRows =
                    pinnedSeqList.length > 0 && pinnedSeqList.length <= 10_000
                      ? yield* sql<{ readonly sequence: number }>`
                          SELECT sequence
                          FROM orchestration_events
                          WHERE aggregate_kind = 'thread'
                            AND stream_id = ${candidate.threadId}
                            AND sequence <= ${safeMaxSequence}
                            AND occurred_at < ${cutoffIso}
                            AND sequence NOT IN ${sql.in(pinnedSeqList)}
                          ORDER BY sequence ASC
                          LIMIT ${policy.batchRows}
                        `.pipe(Effect.catch(() => Effect.succeed([])))
                      : yield* sql<{ readonly sequence: number }>`
                          SELECT sequence
                          FROM orchestration_events
                          WHERE aggregate_kind = 'thread'
                            AND stream_id = ${candidate.threadId}
                            AND sequence <= ${safeMaxSequence}
                            AND occurred_at < ${cutoffIso}
                          ORDER BY sequence ASC
                          LIMIT ${policy.batchRows}
                        `.pipe(Effect.catch(() => Effect.succeed([])));
                  const deletableSeqs = candidateEventRows
                    .map((r) => r.sequence)
                    .filter((seq) => !pinnedSeqs.has(seq));

                  if (deletableSeqs.length > 0) {
                    const count = yield* deleteEventsBatchWithWatermark(deletableSeqs, nowIso);
                    deletedRows.orchestrationEvents += count;
                    threadDidWork = true;
                    didWork = true;
                  }

                  // Prune old non-handoff, non-unresolved-user-input, non-suppression activities.
                  const oldActivities = yield* sql<{ readonly activityId: string }>`
                    SELECT a.activity_id AS "activityId"
                    FROM projection_thread_activities AS a
                    WHERE a.thread_id = ${candidate.threadId}
                      AND a.created_at < ${cutoffIso}
                      AND a.kind NOT IN (
                        'agent.handoff.fenced',
                        'agent.handoff.held',
                        'agent.handoff.released'
                      )
                      AND NOT (
                        a.kind = 'user-input.requested'
                        AND NOT EXISTS (
                          SELECT 1
                          FROM projection_thread_activities AS res
                          WHERE res.thread_id = a.thread_id
                            AND res.kind = 'user-input.resolved'
                            AND json_extract(res.payload_json, '$.requestId') =
                                json_extract(a.payload_json, '$.requestId')
                        )
                      )
                      AND NOT (
                        a.kind = 'agent-send.dropped'
                        AND EXISTS (
                          SELECT 1
                          FROM projection_thread_messages AS m
                          WHERE m.thread_id = a.thread_id
                            AND m.message_id = json_extract(a.payload_json, '$.messageId')
                        )
                      )
                      AND NOT (
                        a.kind = 'provider.turn.start.failed'
                        AND EXISTS (
                          SELECT 1
                          FROM projection_thread_messages AS m
                          WHERE m.thread_id = a.thread_id
                            AND m.message_id = json_extract(a.payload_json, '$.requestId')
                        )
                      )
                    ORDER BY a.created_at ASC
                    LIMIT ${policy.batchRows}
                  `.pipe(Effect.catch(() => Effect.succeed([])));
                  if (oldActivities.length > 0) {
                    const ids = oldActivities.map((r) => r.activityId);
                    yield* sql`
                      DELETE FROM projection_thread_activities
                      WHERE activity_id IN ${sql.in(ids)}
                    `.pipe(Effect.orDie);
                    deletedRows.projectionThreadActivities += ids.length;
                    threadPrunedActivities += ids.length;
                    threadDidWork = true;
                    didWork = true;
                  }

                  const stripped = yield* maybeStripImportedTranscripts(
                    candidate.threadId,
                    cutoffIso,
                  );
                  if (stripped) {
                    strippedImportedTranscripts += 1;
                    threadDidWork = true;
                    didWork = true;
                  }

                  if (threadDidWork) {
                    const pullRequestsJson = yield* loadPullRequestsJson(candidate.threadId);
                    yield* upsertHistorySnapshotFromThread(snapshot, {
                      switchReason: "prune-snapshot",
                      historyPrunedBeforeAt: cutoffIso,
                      prunedActivityCountDelta: threadPrunedActivities,
                      pullRequestsJson,
                    });
                    providerHistoryRowsUpserted += 1;
                    liveThreadsCompacted += 1;
                    yield* pauseBetweenBatches();
                  } else {
                    skippedLiveThreads.add(candidate.threadId);
                  }
                }
              }

              // 7. Command receipts cleanup (non-protected prefixes older than cutoffIso)
              if (!(yield* budgetExceeded())) {
                const pinnedIds = Array.from(pinnedThreads.keys());
                const candidateReceipts =
                  pinnedIds.length > 0
                    ? yield* sql<{
                        readonly commandId: string;
                        readonly aggregateKind: string;
                        readonly aggregateId: string;
                      }>`
                        SELECT
                          command_id AS "commandId",
                          aggregate_kind AS "aggregateKind",
                          aggregate_id AS "aggregateId"
                        FROM orchestration_command_receipts
                        WHERE accepted_at < ${cutoffIso}
                          AND aggregate_kind = 'thread'
                          AND aggregate_id NOT IN ${sql.in(pinnedIds)}
                          AND command_id NOT GLOB 'cp-agent-*'
                          AND command_id NOT GLOB 'cp-handoff-*'
                          AND command_id NOT GLOB 'cp-managed-*'
                          AND command_id NOT GLOB 'cp-manager-phase:*'
                          AND command_id NOT GLOB 'cp-peer-fyi:*'
                          AND command_id NOT GLOB 'cp-push:*'
                          AND command_id NOT GLOB 'cp-registry-retry:*'
                          AND command_id NOT GLOB 'cp-remote-*'
                          AND command_id NOT GLOB 'cp-result-capacity:*'
                          AND command_id NOT GLOB 'cp-retry:*'
                          AND command_id NOT GLOB 'cp-schedule-run:*'
                          AND command_id NOT GLOB 'cp-schedule:*'
                          AND command_id NOT GLOB 'cp-send:*'
                          AND command_id NOT GLOB 'cp-start:*'
                          AND command_id NOT GLOB 'cp-status:*'
                        ORDER BY accepted_at ASC
                        LIMIT ${policy.batchRows}
                      `.pipe(Effect.catch(() => Effect.succeed([])))
                    : yield* sql<{
                        readonly commandId: string;
                        readonly aggregateKind: string;
                        readonly aggregateId: string;
                      }>`
                        SELECT
                          command_id AS "commandId",
                          aggregate_kind AS "aggregateKind",
                          aggregate_id AS "aggregateId"
                        FROM orchestration_command_receipts
                        WHERE accepted_at < ${cutoffIso}
                          AND aggregate_kind = 'thread'
                          AND command_id NOT GLOB 'cp-agent-*'
                          AND command_id NOT GLOB 'cp-handoff-*'
                          AND command_id NOT GLOB 'cp-managed-*'
                          AND command_id NOT GLOB 'cp-manager-phase:*'
                          AND command_id NOT GLOB 'cp-peer-fyi:*'
                          AND command_id NOT GLOB 'cp-push:*'
                          AND command_id NOT GLOB 'cp-registry-retry:*'
                          AND command_id NOT GLOB 'cp-remote-*'
                          AND command_id NOT GLOB 'cp-result-capacity:*'
                          AND command_id NOT GLOB 'cp-retry:*'
                          AND command_id NOT GLOB 'cp-schedule-run:*'
                          AND command_id NOT GLOB 'cp-schedule:*'
                          AND command_id NOT GLOB 'cp-send:*'
                          AND command_id NOT GLOB 'cp-start:*'
                          AND command_id NOT GLOB 'cp-status:*'
                        ORDER BY accepted_at ASC
                        LIMIT ${policy.batchRows}
                      `.pipe(Effect.catch(() => Effect.succeed([])));

                const deletableReceiptIds = candidateReceipts
                  .filter(
                    (row) =>
                      !pinnedThreads.has(row.aggregateId) &&
                      !isProtectedCommandReceiptId(row.commandId),
                  )
                  .map((row) => row.commandId);

                if (deletableReceiptIds.length > 0) {
                  yield* sql`
                    DELETE FROM orchestration_command_receipts
                    WHERE command_id IN ${sql.in(deletableReceiptIds)}
                  `.pipe(Effect.orDie);
                  deletedRows.orchestrationCommandReceipts += deletableReceiptIds.length;
                  didWork = true;
                  yield* pauseBetweenBatches();
                }
              }

              return { didWork };
            });

          const maxTicks = options.drainAll ? 10_000 : 1;
          for (let i = 0; i < maxTicks; i += 1) {
            const { didWork } = yield* runOneTick();
            ticksExecuted += 1;
            if (!didWork) {
              exhausted = true;
              break;
            }
            if (!options.drainAll) {
              break;
            }
          }

          // Stage 2 & Stage 3: Space reclamation
          let autoVacuumModeAfter = autoVacuumModeBefore;
          let ranFullVacuum = false;
          let fullVacuumSkippedReason: string | null = null;
          let ranIncrementalVacuum = false;
          let incrementalVacuumBatches = 0;
          let ranWalCheckpoint = false;

          if (!options.skipReclamation) {
            const pageSize = yield* readPragmaInt("page_size");
            const pageCount = yield* readPragmaInt("page_count");
            const freelistCount = yield* readPragmaInt("freelist_count");
            const totalBytes = pageSize * pageCount;
            const freelistBytes = pageSize * freelistCount;
            const liveBytes = Math.max(pageSize, totalBytes - freelistBytes);
            const freelistRatio = pageCount > 0 ? freelistCount / pageCount : 0;

            const retentionState = yield* readRetentionState(sql);
            const needsAutoVacuumMigration =
              autoVacuumModeBefore !== 2 && retentionState?.autoVacuumMigratedAt == null;
            const exceedsVacuumThreshold =
              freelistRatio >= policy.vacuumFreelistRatioThreshold &&
              freelistBytes >= policy.vacuumFreelistMinBytes;

            if (needsAutoVacuumMigration || exceedsVacuumThreshold) {
              const freeBytes =
                options.freeDiskBytesOverride !== undefined
                  ? options.freeDiskBytesOverride
                  : computeFreeDiskBytes(serverConfig.dbPath);
              const requiredFreeBytes = Math.ceil(liveBytes * policy.minFreeDiskMultiplier);
              if (freeBytes === null) {
                fullVacuumSkippedReason = "free_disk_space_unknown";
              } else if (freeBytes < requiredFreeBytes) {
                fullVacuumSkippedReason = "insufficient_free_disk_space";
              } else {
                const postVacuumBlockers = yield* checkGlobalBlockers(serverConfig.baseDir);
                if (postVacuumBlockers.length > 0) {
                  fullVacuumSkippedReason = `blocked:${postVacuumBlockers[0]}`;
                } else {
                  yield* sql.unsafe("PRAGMA auto_vacuum = INCREMENTAL").pipe(Effect.orDie);
                  yield* sql.unsafe("VACUUM").pipe(Effect.orDie);
                  ranFullVacuum = true;
                  autoVacuumModeAfter = yield* readPragmaInt("auto_vacuum");
                  yield* sql`
                    INSERT INTO orchestration_retention_state (
                      id,
                      pruned_through_sequence,
                      last_pruned_at,
                      last_vacuum_at,
                      auto_vacuum_migrated_at,
                      updated_at
                    )
                    VALUES (1, 0, NULL, ${nowIso}, ${nowIso}, ${nowIso})
                    ON CONFLICT(id) DO UPDATE SET
                      last_vacuum_at = excluded.last_vacuum_at,
                      auto_vacuum_migrated_at = COALESCE(
                        orchestration_retention_state.auto_vacuum_migrated_at,
                        excluded.auto_vacuum_migrated_at
                      ),
                      updated_at = excluded.updated_at
                  `.pipe(Effect.orDie);
                }
              }
            }

            // Stage 3: Steady-state incremental_vacuum + wal_checkpoint
            if (autoVacuumModeAfter === 2) {
              const currentFreelist = yield* readPragmaInt("freelist_count");
              if (currentFreelist > 0) {
                const maxBatches = options.drainAll
                  ? Math.min(200, Math.ceil(currentFreelist / policy.incrementalVacuumPages) + 1)
                  : 1;
                for (let b = 0; b < maxBatches; b += 1) {
                  const beforeFree = yield* readPragmaInt("freelist_count");
                  if (beforeFree <= 0) break;
                  yield* sql
                    .unsafe(`PRAGMA incremental_vacuum(${policy.incrementalVacuumPages})`)
                    .pipe(Effect.orDie);
                  ranIncrementalVacuum = true;
                  incrementalVacuumBatches += 1;
                  const afterFree = yield* readPragmaInt("freelist_count");
                  if (afterFree >= beforeFree) break;
                  if (b + 1 < maxBatches) {
                    yield* pauseBetweenBatches();
                  }
                }
              }
            }

            if (ranFullVacuum || ranIncrementalVacuum || ticksExecuted > 0) {
              const checkpointMode = exhausted ? "TRUNCATE" : "PASSIVE";
              yield* sql
                .unsafe(`PRAGMA wal_checkpoint(${checkpointMode})`)
                .pipe(Effect.catch(() => Effect.void));
              ranWalCheckpoint = true;
            }
          }

          const prunedAfter = yield* readPrunedThroughSequence(sql);
          return {
            enabled: true,
            skippedReason: null,
            blockedReasons: [],
            cutoffIso,
            safeMaxSequence,
            prunedThroughSequenceBefore: prunedBefore,
            prunedThroughSequenceAfter: prunedAfter,
            ticksExecuted,
            exhausted,
            pinnedThreadCount: pinnedThreads.size,
            softDeletedThreadsPurged,
            archivedOrSettledThreadsCompacted,
            liveThreadsCompacted,
            providerHistoryRowsUpserted,
            deletedRows,
            strippedImportedTranscripts,
            reclamation: {
              autoVacuumModeBefore,
              autoVacuumModeAfter,
              ranFullVacuum,
              fullVacuumSkippedReason,
              ranIncrementalVacuum,
              incrementalVacuumBatches,
              ranWalCheckpoint,
            },
          } satisfies DatabaseRetentionSweepResult;
        }),
        Effect.sync(() => {
          sweepInProgress = false;
        }),
      );
    },
  );

  const start: DatabaseRetentionShape["start"] = Effect.gen(function* () {
    const policy = resolveDatabaseRetentionPolicy(serverConfig.dbRetention);
    if (!policy.enabled) {
      return;
    }

    const tick = runSweep().pipe(
      Effect.tap((result) =>
        result.deletedRows.orchestrationEvents > 0 ||
        result.softDeletedThreadsPurged > 0 ||
        result.archivedOrSettledThreadsCompacted > 0 ||
        result.liveThreadsCompacted > 0 ||
        result.reclamation.ranFullVacuum ||
        result.reclamation.ranIncrementalVacuum
          ? Effect.logInfo("database retention sweep completed", {
              cutoffIso: result.cutoffIso,
              prunedThroughSequenceAfter: result.prunedThroughSequenceAfter,
              deletedEvents: result.deletedRows.orchestrationEvents,
              softDeletedThreadsPurged: result.softDeletedThreadsPurged,
              archivedOrSettledThreadsCompacted: result.archivedOrSettledThreadsCompacted,
              liveThreadsCompacted: result.liveThreadsCompacted,
              ranFullVacuum: result.reclamation.ranFullVacuum,
              ranIncrementalVacuum: result.reclamation.ranIncrementalVacuum,
            })
          : Effect.void,
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.failCause(cause);
        }
        return Effect.logWarning("database retention sweep failed", {
          cause: Cause.pretty(cause),
        });
      }),
    );

    yield* forkParked(
      Effect.repeat(
        Effect.sleep(Duration.millis(policy.sweepIntervalMs)).pipe(Effect.andThen(tick)),
        Schedule.forever,
      ).pipe(Effect.asVoid),
    );
  });

  const recordProviderHistorySegment: DatabaseRetentionShape["recordProviderHistorySegment"] = (
    input,
  ) => upsertProviderHistorySegmentSql(sql, input);

  return {
    start,
    runSweep,
    recordProviderHistorySegment,
  } satisfies DatabaseRetentionShape;
});

export const DatabaseRetentionLive = Layer.effect(DatabaseRetention, make);
