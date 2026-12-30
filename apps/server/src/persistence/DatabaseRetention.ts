// @effect-diagnostics nodeBuiltinImport:off - statfs and read-only service-seal checks require node:fs helpers.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { ProjectId } from "@cp/contracts";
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
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerConfig } from "../config.ts";
import { makeAgentPushQueries } from "../orchestration/agentPushes.ts";
import {
  isMoveCleanupDeletion,
  ORCHESTRATION_PROJECTOR_NAMES,
  readKeptAttachmentPaths,
  runAttachmentSideEffects,
} from "../orchestration/Layers/ProjectionPipeline.ts";
import { ThreadDeletionReactor } from "../orchestration/Services/ThreadDeletionReactor.ts";
import { MainThreadLoad } from "../observability/mainThreadGauge.ts";
import { forkParked } from "../serverActivation.ts";
import {
  computeRetentionCutoffIso,
  computeSessionExpiryCutoffIso,
  resolveDatabaseRetentionPolicy,
  type DatabaseRetentionPolicy,
  allowsPinnedEventCompaction,
  pinnedEventCompactionCeiling,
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

const LIVE_PINNED_ACTIVITY_KINDS: ReadonlySet<string> = new Set([
  ...HANDOFF_ACTIVITY_KINDS,
  "agent.assignment.receipt",
  "provider.turn.start.failed",
]);

const LIVE_BOUNDARY_EVENT_TYPES: ReadonlySet<string> = new Set([
  "thread.settled",
  "thread.session-stop-requested",
  "thread.turn-interrupt-requested",
]);

// A moved thread carries these inside thread.history-restored. They tell a
// sleeping agent from a stopped one until it runs a turn here (sessionStop.ts).
const RESTORED_STOP_EVENT_TYPES: ReadonlySet<string> = new Set([
  "thread.turn-start-requested",
  "thread.session-stop-requested",
  "thread.turn-interrupt-requested",
]);

interface LiveThreadEventAnchors {
  readonly latestCreated: number | null;
  readonly latestRestored: number | null;
  readonly latestTurnStart: number | null;
  readonly latestUserMessage: number | null;
}

/**
 * Position of one sweep in its pass over candidates (ordered by a stable key).
 * `lastPassClean` is true once a whole pass found nothing to delete.
 */
interface SweepPassCursor {
  after: string;
  dirty: boolean;
  lastPassClean: boolean;
}

const makeSweepPassCursor = (): SweepPassCursor => ({
  after: "",
  dirty: false,
  lastPassClean: false,
});

const markSweepWork = (cursor: SweepPassCursor): void => {
  cursor.dirty = true;
  cursor.lastPassClean = false;
};

const wrapSweepPass = (cursor: SweepPassCursor): void => {
  cursor.lastPassClean = !cursor.dirty;
  cursor.dirty = false;
  cursor.after = "";
};

type DeletedRowCounterKey = keyof ReturnType<typeof emptyDeletedRows>;

/** Projection rows of a purged soft-deleted thread, deleted in bounded batches before the shell. */
const SOFT_DELETED_CHILD_TABLES: ReadonlyArray<readonly [string, DeletedRowCounterKey]> = [
  ["projection_thread_messages", "projectionThreadMessages"],
  ["projection_thread_activities", "projectionThreadActivities"],
  ["projection_turns", "projectionTurns"],
  ["projection_thread_proposed_plans", "projectionThreadProposedPlans"],
  ["projection_pending_approvals", "projectionPendingApprovals"],
  ["projection_thread_pull_requests", "projectionThreadPullRequests"],
  ["projection_thread_sessions", "projectionThreadSessions"],
  ["provider_session_runtime", "providerSessionRuntime"],
  ["provider_session_rotation", "providerSessionRotation"],
];

/**
 * A reverted thread whose files could not be cleaned has a `projection_state` row under this
 * prefix. It outlives a restart and the revert event, which retention may delete.
 */
const ATTACHMENT_CLEANUP_RETRY_PREFIX = `${ATTACHMENT_CLEANUP_PROJECTOR_NAME}:`;

/** Rows scanned per receipts window (receipts are paged by rowid; accepted_at has no index). */
const RECEIPT_SCAN_WINDOW_MULTIPLIER = 4;

/**
 * SQLite runs on the server's main thread, so one statement is one freeze. Deletes and
 * incremental vacuum are cut into steps that adjust themselves towards this length: the
 * same rows cost milliseconds from memory and far more from a cold disk.
 */
const STEP_TARGET_MS = 25;
const FIRST_STEP_SIZE = 10;
const MIN_STEP_SIZE = 5;
/**
 * A row costs about 5 ms when none of its pages or index entries are in memory. Quick
 * steps must not grow so far that the first cold one freezes the server.
 */
const MAX_STEP_SIZE = 50;

/**
 * The next step's size, from how long a step of `size` took. It only halves after a slow
 * step, because SQLite's automatic checkpoint lands in some steps and says nothing about size.
 */
export function nextStepSize(size: number, tookMs: number): number {
  if (tookMs > STEP_TARGET_MS) return Math.max(MIN_STEP_SIZE, Math.floor(size / 2));
  return tookMs < STEP_TARGET_MS / 2 ? Math.min(MAX_STEP_SIZE, size * 2) : size;
}

/** While a backlog drains, rest this many times as long as the sweep took... */
const REST_PER_SWEEP_MS = 20;
/** ...but no longer than this, so a slow machine still drains. */
const MAX_BACKLOG_REST_MS = 60_000;
/** The main thread counts as busy when recent work held it for this share of the time. */
const BUSY_SHARE = 0.1;
const BUSY_RECHECK_MS = 5_000;
/** A server that is always busy still sweeps after waiting this long, or its database would only grow. */
const MAX_BUSY_WAIT_MS = 60_000;

/** Old events read per statement, payloads included, to decide which can go. */
const EVENT_WINDOW_ROWS = 200;
/**
 * Old events a thread gets through per turn even when the budget is spent. A server that
 * is always busy, on a slow disk, then still deletes faster than new events arrive.
 */
const MIN_EVENTS_PER_TURN = 500;
/** Live threads searched for old rows per statement. */
const LIVE_SEARCH_THREADS = 10;
/**
 * Archived threads, and live threads, that a sweep gets through even when its budget is
 * spent, unless it deletes rows. Otherwise slow threads early in a pass could use up every
 * sweep and the later ones would never be reached.
 */
const MIN_THREADS_PER_SWEEP = 10;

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

/**
 * Directory SQLite uses for VACUUM's temporary copy on unix: SQLITE_TMPDIR, then
 * TMPDIR, then the platform default (os.tmpdir()).
 */
export function resolveSqliteTempDir(env: NodeJS.ProcessEnv = process.env): string {
  for (const candidate of [env.SQLITE_TMPDIR, env.TMPDIR]) {
    if (candidate && candidate.trim().length > 0) {
      try {
        if (NodeFS.statSync(candidate).isDirectory()) return candidate;
      } catch {
        // SQLite skips unusable candidates too.
      }
    }
  }
  return NodeOS.tmpdir();
}

export function fileSizeOrZero(filePath: string): number {
  try {
    return NodeFS.statSync(filePath).size;
  } catch {
    return 0;
  }
}

export interface FullVacuumDiskCheck {
  readonly requiredFreeBytes: number;
  readonly dbFreeBytes: number | null;
  readonly tempDir: string;
  readonly tempFreeBytes: number | null;
  readonly skippedReason: string | null;
}

/**
 * VACUUM writes a temporary copy of the live pages to SQLite's temp dir and then
 * rewrites the database through the WAL. Both the database filesystem and the
 * temp dir must hold `(liveBytes + walBytes) * multiplier`.
 */
export function checkFullVacuumDiskSpace(input: {
  readonly dbPath: string;
  readonly liveBytes: number;
  readonly walBytes: number;
  readonly multiplier: number;
  readonly freeDiskBytesOverride?: number | null | undefined;
  readonly tempDir?: string | undefined;
}): FullVacuumDiskCheck {
  const requiredFreeBytes = Math.ceil(
    (Math.max(0, input.liveBytes) + Math.max(0, input.walBytes)) * input.multiplier,
  );
  const tempDir = input.tempDir ?? resolveSqliteTempDir();
  const dbFreeBytes =
    input.freeDiskBytesOverride !== undefined
      ? input.freeDiskBytesOverride
      : computeFreeDiskBytes(input.dbPath);
  const tempFreeBytes =
    input.freeDiskBytesOverride !== undefined
      ? input.freeDiskBytesOverride
      : computeFreeDiskBytes(tempDir);
  let skippedReason: string | null = null;
  if (dbFreeBytes === null || tempFreeBytes === null) {
    skippedReason = "free_disk_space_unknown";
  } else if (dbFreeBytes < requiredFreeBytes) {
    skippedReason = "insufficient_free_disk_space";
  } else if (tempFreeBytes < requiredFreeBytes) {
    skippedReason = "insufficient_temp_dir_free_space";
  }
  return { requiredFreeBytes, dbFreeBytes, tempDir, tempFreeBytes, skippedReason };
}

/**
 * True while a backlog is still draining: the sweep deleted rows, and the pass it deleted
 * them in is not finished. A sweep that only ran out of time searching is no backlog, and
 * neither are the few rows that turn old between two sweeps.
 */
export function isBacklogDraining(result: DatabaseRetentionSweepResult | null): boolean {
  return result !== null && result.enabled && result.skippedReason === null && result.moreToDelete;
}

/**
 * Delay before the next background sweep: at least the backlog interval while a
 * backlog is still draining, longer when the sweep itself was slow, and the regular
 * interval once a sweep deleted nothing, finished its passes, was blocked or failed.
 */
export function nextSweepDelayMs(
  policy: Pick<DatabaseRetentionPolicy, "sweepIntervalMs" | "backlogSweepIntervalMs">,
  result: DatabaseRetentionSweepResult | null,
  sweepMs = 0,
): number {
  if (!isBacklogDraining(result)) return policy.sweepIntervalMs;
  return Math.max(
    policy.backlogSweepIntervalMs,
    Math.min(MAX_BACKLOG_REST_MS, sweepMs * REST_PER_SWEEP_MS),
  );
}

/**
 * Batch size for the next background sweep: backlogBatchRows while a backlog is
 * draining, batchRows in steady state.
 */
export function nextSweepBatchRows(
  policy: Pick<DatabaseRetentionPolicy, "batchRows" | "backlogBatchRows">,
  result: DatabaseRetentionSweepResult | null,
): number {
  return isBacklogDraining(result) ? policy.backlogBatchRows : policy.batchRows;
}

/**
 * Sweep every sweepIntervalMs with batchRows. While a backlog drains, sweep with
 * backlogBatchRows after a rest of `nextSweepDelayMs`. Either way a busy server goes
 * first, for up to `MAX_BUSY_WAIT_MS`. Retention is idle when it asks, so `load` is
 * other work.
 */
export const paceSweeps = <E, R>(
  policy: DatabaseRetentionPolicy,
  load: () => number,
  sweep: (batchRows: number) => Effect.Effect<DatabaseRetentionSweepResult | null, E, R>,
): Effect.Effect<never, E, R> =>
  Effect.gen(function* () {
    let delayMs = policy.sweepIntervalMs;
    let batchRows = policy.batchRows;
    for (;;) {
      yield* Effect.sleep(Duration.millis(delayMs));
      for (
        let waitedMs = 0;
        waitedMs < MAX_BUSY_WAIT_MS && load() >= BUSY_SHARE;
        waitedMs += BUSY_RECHECK_MS
      ) {
        yield* Effect.sleep(Duration.millis(BUSY_RECHECK_MS));
      }
      const startedMs = yield* Clock.currentTimeMillis;
      const result = yield* sweep(batchRows);
      const sweepMs = (yield* Clock.currentTimeMillis) - startedMs;
      delayMs = nextSweepDelayMs(policy, result, sweepMs);
      batchRows = nextSweepBatchRows(policy, result);
    }
  });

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
  /**
   * The caller holds the database exclusively with the server stopped (offline prune).
   * Reclamation then drops the gates that only protect a running server: the live-size
   * limit and the active provider work check for the full VACUUM, and the batch cap on
   * incremental_vacuum. Deletion eligibility is unchanged.
   */
  readonly offline?: boolean | undefined;
  /**
   * Run the full VACUUM even when auto_vacuum is already INCREMENTAL and the freelist
   * is under the threshold (offline `db-prune --vacuum`). It rewrites partially empty
   * pages that incremental_vacuum cannot return. All disk and blocker gates still apply.
   */
  readonly forceFullVacuum?: boolean | undefined;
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
  /** Rows were deleted, and the pass that found them still has threads or rows to go. */
  readonly moreToDelete: boolean;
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

export function emptyDeletedRows() {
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
    moreToDelete: false,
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
  // Pass state survives across sweeps so a single-tick background sweep keeps
  // advancing instead of revisiting the same head-of-list candidates forever.
  const passCursors = {
    managerPhases: makeSweepPassCursor(),
    softDeleted: makeSweepPassCursor(),
    archived: makeSweepPassCursor(),
    live: makeSweepPassCursor(),
    receipts: makeSweepPassCursor(),
  };
  // Soft-deleted purge counts carried across ticks while one thread drains.
  // The pull request summary is read before its rows are deleted.
  const softDeletePurgeCarry = new Map<
    string,
    {
      /** Which deletion this is about, because the ID can be created and deleted again. */
      readonly deletedAt: string | null;
      messages: number;
      activities: number;
      pullRequestsJson: string | null;
    }
  >();
  // Sweep B resume point for a live thread interrupted by the tick budget.
  let liveEventResume: {
    readonly threadId: string;
    readonly afterSequence: number;
    readonly anchors: LiveThreadEventAnchors;
  } | null = null;

  // Step sizes carry over between sweeps, so only the first steps after a start are guesses.
  let deleteStepRows = FIRST_STEP_SIZE;
  let vacuumStepPages = FIRST_STEP_SIZE;

  const timed = <A, E, R>(step: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const startedMs = yield* Clock.currentTimeMillis;
      yield* step;
      const tookMs = (yield* Clock.currentTimeMillis) - startedMs;
      // Waiting requests run here.
      yield* Effect.yieldNow;
      return tookMs;
    });

  /**
   * Delete `rows` in short steps, in order, and return how many went. Requests run between
   * steps, so `remove` repeats in its own statement or transaction whatever made the rows
   * deletable, and returns the rows it deleted. The first step that falls short ends the
   * work: the rows are no longer what they were when they were picked.
   */
  const deleteInSteps = <A, E>(
    rows: ReadonlyArray<A>,
    remove: (step: ReadonlyArray<A>) => Effect.Effect<ReadonlyArray<unknown>, E>,
  ): Effect.Effect<number, E> =>
    Effect.gen(function* () {
      let removed = 0;
      for (let at = 0; at < rows.length;) {
        const step = rows.slice(at, at + deleteStepRows);
        at += step.length;
        let gone = 0;
        const tookMs = yield* timed(
          Effect.map(remove(step), (deleted) => {
            gone = deleted.length;
          }),
        );
        removed += gone;
        if (gone < step.length) break;
        const next = nextStepSize(step.length, tookMs);
        // A short last step says nothing about whether a full one could be larger.
        if (next < deleteStepRows && next < step.length) deleteStepRows = next;
        else if (step.length === deleteStepRows) deleteStepRows = next;
      }
      return removed;
    });

  /** Conditions for a delete statement: the thread is still what the sweep picked it as. */
  const stillArchived = (threadId: string, cutoffIso: string) => sql`EXISTS (
    SELECT 1 FROM projection_threads
    WHERE thread_id = ${threadId}
      AND deleted_at IS NULL
      AND archived_at IS NOT NULL
      AND archived_at < ${cutoffIso}
  )`;
  const stillSoftDeleted = (threadId: string, cutoffIso: string) => sql`EXISTS (
    SELECT 1 FROM projection_threads
    WHERE thread_id = ${threadId}
      AND deleted_at IS NOT NULL
      AND deleted_at < ${cutoffIso}
  )`;
  const stillLive = (threadId: string) => sql`EXISTS (
    SELECT 1 FROM projection_threads
    WHERE thread_id = ${threadId}
      AND deleted_at IS NULL
      AND archived_at IS NULL
  )`;
  type StillDue = ReturnType<typeof stillLive>;

  /** Delete the rows of one thread with these ids, for as long as the thread is `due`. */
  const deleteRows = (
    table: string,
    idColumn: string,
    ids: ReadonlyArray<string | number>,
    due: StillDue,
  ): Effect.Effect<number> =>
    deleteInSteps(
      ids,
      (step) => sql`
        DELETE FROM ${sql(table)}
        WHERE ${sql(idColumn)} IN ${sql.in(step)} AND ${due}
        RETURNING 1 AS deleted
      `,
    ).pipe(Effect.orDie);

  /** Return up to `pages` free pages to the file system in short steps. */
  const vacuumInSteps = (pages: number): Effect.Effect<void> =>
    Effect.gen(function* () {
      for (let left = pages; left > 0;) {
        const step = Math.min(left, vacuumStepPages);
        left -= step;
        const tookMs = yield* timed(
          sql.unsafe(`PRAGMA incremental_vacuum(${step})`).pipe(Effect.orDie),
        );
        const next = nextStepSize(step, tookMs);
        if (next < step || step === vacuumStepPages) vacuumStepPages = next;
        if ((yield* readPragmaInt("freelist_count")) <= 0) break;
      }
    });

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

  const pushQueries = makeAgentPushQueries(sql);

  /**
   * Every pinned thread except those holding a delivery, which `pinHeldDeliveries` adds
   * per Project just before one of its threads would lose rows.
   */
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

      const pendingApprovals = yield* sql<{ readonly threadId: string }>`
        SELECT DISTINCT thread_id AS "threadId"
        FROM projection_pending_approvals
        WHERE status = 'pending'
      `.pipe(Effect.catch(() => Effect.succeed([])));
      for (const row of pendingApprovals) addPin(row.threadId, "pending_approval");

      // Few activities are questions. Seek to them thread by thread instead of reading the
      // whole index, which holds every activity of every thread.
      const unresolvedUserInput = yield* sql<{ readonly threadId: string }>`
        WITH RECURSIVE threads(id) AS (
          SELECT MIN(thread_id) FROM projection_thread_activities
          UNION ALL
          SELECT (SELECT MIN(thread_id) FROM projection_thread_activities WHERE thread_id > threads.id)
          FROM threads
          WHERE threads.id IS NOT NULL
        )
        SELECT DISTINCT req.thread_id AS "threadId"
        FROM threads
        CROSS JOIN projection_thread_activities AS req
          ON req.thread_id = threads.id AND req.kind = 'user-input.requested'
        WHERE NOT EXISTS (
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

      const nonArchivedProjects = yield* sql<{ readonly projectId: ProjectId }>`
        SELECT DISTINCT project_id AS "projectId"
        FROM projection_threads
        WHERE deleted_at IS NULL
          AND archived_at IS NULL
      `.pipe(Effect.catch(() => Effect.succeed([])));
      for (const { projectId } of nonArchivedProjects) {
        yield* Effect.yieldNow;
        const owed = yield* pushQueries
          .listOwedResults(projectId)
          .pipe(
            Effect.catch((cause) =>
              Effect.as(pinLiveThreads(pins, projectId, "owed_results_unreadable", cause), []),
            ),
          );
        for (const row of owed) {
          addPin(row.agentThreadId, "owed_agent_result");
          addPin(row.replyTo, "owed_agent_result");
          if (row.replyPath) {
            for (const hop of row.replyPath) addPin(hop, "owed_agent_result");
          }
        }
        yield* Effect.yieldNow;
        const continuations = yield* pushQueries
          .listOwedContinuations(projectId)
          .pipe(
            Effect.catch((cause) =>
              Effect.as(pinLiveThreads(pins, projectId, "owed_results_unreadable", cause), []),
            ),
          );
        for (const row of continuations) {
          addPin(row.agentThreadId, "owed_agent_result");
          addPin(row.replyTo, "owed_agent_result");
          if (row.replyPath) {
            for (const hop of row.replyPath) addPin(hop, "owed_agent_result");
          }
        }
      }

      return pins;
    });

  /** For a Project whose pins could not be read: keep all of its live threads this sweep. */
  const pinLiveThreads = (
    pins: Map<string, Set<string>>,
    projectId: ProjectId,
    reason: string,
    cause: unknown,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* Effect.logWarning("database retention skipped a project", {
        projectId,
        reason,
        cause,
      });
      const threads = yield* sql<{ readonly threadId: string }>`
        SELECT thread_id AS "threadId"
        FROM projection_threads
        WHERE project_id = ${projectId}
          AND deleted_at IS NULL
          AND archived_at IS NULL
      `.pipe(Effect.orDie);
      for (const { threadId } of threads) {
        pins.set(threadId, (pins.get(threadId) ?? new Set<string>()).add(reason));
      }
    });

  /**
   * Pins the threads of one Project that hold a delivery. `listDeliveries` reads every
   * agent message of the Project and only names that Project's own live threads, so a
   * sweep asks once, and only for a Project it is about to delete from.
   */
  const pinHeldDeliveries = (
    pins: Map<string, Set<string>>,
    checkedProjects: Set<string>,
    projectId: ProjectId,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (checkedProjects.has(projectId)) return;
      const deliveries = yield* pushQueries
        .listDeliveries(projectId)
        .pipe(
          Effect.catch((cause) =>
            Effect.as(pinLiveThreads(pins, projectId, "deliveries_unreadable", cause), []),
          ),
        );
      for (const { threadId } of deliveries) {
        const reasons = pins.get(threadId) ?? new Set<string>();
        pins.set(threadId, reasons.add("pending_agent_delivery"));
      }
      checkedProjects.add(projectId);
      yield* Effect.yieldNow;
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

  /** Remove the files a reverted thread no longer shows. False when that has to be tried again. */
  const cleanRevertedThread = (threadId: string): Effect.Effect<boolean> =>
    readKeptAttachmentPaths(sql, threadId).pipe(
      Effect.flatMap((kept) =>
        runAttachmentSideEffects({
          deletedThreadIds: new Set(),
          prunedThreadRelativePaths: new Map([[threadId, kept]]),
        }),
      ),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ServerConfig, serverConfig),
      Effect.as(true),
      Effect.catch((cause) =>
        Effect.logWarning("database retention kept the files of a reverted thread", {
          threadId,
          cause,
        }).pipe(Effect.as(false)),
      ),
    );

  const retryAttachmentCleanup = (): Effect.Effect<void> =>
    Effect.gen(function* () {
      const waiting = yield* sql<{ readonly projector: string }>`
        SELECT projector
        FROM projection_state
        WHERE projector GLOB ${`${ATTACHMENT_CLEANUP_RETRY_PREFIX}*`}
      `.pipe(Effect.catch(() => Effect.succeed([])));
      for (const { projector } of waiting) {
        const threadId = projector.slice(ATTACHMENT_CLEANUP_RETRY_PREFIX.length);
        if (!(yield* cleanRevertedThread(threadId))) continue;
        yield* sql`DELETE FROM projection_state WHERE projector = ${projector}`.pipe(Effect.orDie);
      }
    });

  /** False when the range has to be drained again. One unreadable thread does not do that. */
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
        readonly commandId: string | null;
        readonly historyImport: number | null;
      }>`
        SELECT
          sequence,
          event_type AS "eventType",
          stream_id AS "streamId",
          command_id AS "commandId",
          CASE
            WHEN json_valid(metadata_json) THEN json_extract(metadata_json, '$.historyImport')
          END AS "historyImport"
        FROM orchestration_events
        WHERE sequence > ${fromSequenceExclusive}
          AND sequence <= ${toSequenceInclusive}
          AND event_type IN ('thread.deleted', 'thread.reverted')
          -- A thread ID can be created again, and the files then belong to the new thread.
          AND NOT (event_type = 'thread.deleted' AND EXISTS (
            SELECT 1 FROM projection_threads AS t
            WHERE t.thread_id = stream_id AND t.deleted_at IS NULL
          ))
        ORDER BY sequence ASC
      `.pipe(Effect.catch(() => Effect.succeed(null)));
      if (events === null) return false;

      const deletedThreadIds = new Set<string>();
      const revertedThreadIds = new Set<string>();
      for (const event of events) {
        if (event.eventType === "thread.deleted") {
          const { commandId } = event;
          if (!isMoveCleanupDeletion({ commandId, historyImport: event.historyImport === 1 }))
            deletedThreadIds.add(event.streamId);
        } else if (event.eventType === "thread.reverted") {
          revertedThreadIds.add(event.streamId);
        }
      }

      if (deletedThreadIds.size > 0) {
        const ok = yield* runAttachmentSideEffects({
          deletedThreadIds,
          prunedThreadRelativePaths: new Map(),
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

      const done = [ATTACHMENT_CLEANUP_PROJECTOR_NAME];
      for (const threadId of revertedThreadIds) {
        if (deletedThreadIds.has(threadId) || (yield* cleanRevertedThread(threadId))) continue;
        done.push(ATTACHMENT_CLEANUP_RETRY_PREFIX + threadId);
      }

      // One statement, so the range is never done without the retries it still needs.
      yield* sql`
        INSERT INTO projection_state ${sql.insert(
          done.map((projector) => ({
            projector,
            last_applied_sequence: toSequenceInclusive,
            updated_at: nowIso,
          })),
        )}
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

  // Delete up to `limit` rows of `table` belonging to one thread. Table names come
  // from SOFT_DELETED_CHILD_TABLES only. `stopped` when the thread is no longer due.
  const deleteThreadRowsBatch = (
    table: string,
    threadId: string,
    limit: number,
    due: StillDue,
  ): Effect.Effect<{ readonly removed: number; readonly stopped: boolean }> =>
    Effect.gen(function* () {
      const rows = yield* sql<{ readonly rowId: number }>`
        SELECT rowid AS "rowId" FROM ${sql(table)} WHERE thread_id = ${threadId} LIMIT ${limit}
      `;
      const removed = yield* deleteRows(
        table,
        "rowid",
        rows.map((row) => row.rowId),
        due,
      );
      return { removed, stopped: removed < rows.length };
    }).pipe(Effect.orDie);

  // Provider sessions or turns that are starting or running. Fails closed.
  const countActiveProviderWork = (): Effect.Effect<number> =>
    sql<{ readonly count: number }>`
      SELECT
        (SELECT COUNT(*) FROM projection_thread_sessions
          WHERE status IN ('starting', 'running') OR active_turn_id IS NOT NULL)
        + (SELECT COUNT(*) FROM provider_session_runtime
          WHERE status IN ('starting', 'running'))
        + (SELECT COUNT(*) FROM projection_turns WHERE state = 'running')
        AS count
    `.pipe(
      Effect.map((rows) => rows[0]?.count ?? 1),
      Effect.catch(() => Effect.succeed(1)),
    );

  // Returns true when the checkpoint could not complete (SQLITE_BUSY or error).
  const runWalCheckpoint = (mode: "PASSIVE" | "TRUNCATE"): Effect.Effect<boolean> =>
    sql.unsafe<Record<string, unknown>>(`PRAGMA wal_checkpoint(${mode})`).pipe(
      Effect.map((rows) => {
        const busy = rows[0] ? Object.values(rows[0])[0] : 0;
        return typeof busy === "number" && busy !== 0;
      }),
      Effect.catch(() => Effect.succeed(true)),
    );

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
    due: StillDue,
  ): Effect.Effect<number> =>
    deleteInSteps(sequences, (step) =>
      sql.withTransaction(
        Effect.gen(function* () {
          // One row per statement and no RETURNING. Otherwise SQLite, inside a transaction, saves
          // what a statement changes in a temporary file once that is over 64 KB, and creating
          // the file can block the server for a second when the disk is busy.
          const deleted: Array<number> = [];
          for (const sequence of step) {
            yield* sql`DELETE FROM orchestration_events WHERE sequence = ${sequence} AND ${due}`;
            const [changed] = yield* sql<{ readonly rows: number }>`SELECT changes() AS rows`;
            if (changed?.rows === 1) deleted.push(sequence);
          }
          yield* advanceWatermarkTx(Math.max(0, ...deleted), nowIso);
          return deleted;
        }),
      ),
    ).pipe(Effect.orDie);

  // Per-thread anchors read once per Sweep B visit. Each is a single MAX lookup.
  // Cached anchors can only go stale towards over-pinning (a newer anchor is
  // inside the retention window and never deletable), so reusing them while a
  // visit resumes across ticks is safe.
  const loadLiveThreadEventAnchors = (threadId: string): Effect.Effect<LiveThreadEventAnchors> =>
    Effect.gen(function* () {
      const maxSequenceFor = (eventType: string) =>
        sql<{ readonly sequence: number | null }>`
          SELECT MAX(sequence) AS sequence
          FROM orchestration_events
          WHERE aggregate_kind = 'thread'
            AND stream_id = ${threadId}
            AND event_type = ${eventType}
        `.pipe(
          Effect.map((rows) => {
            const value = rows[0]?.sequence;
            return typeof value === "number" && Number.isFinite(value) ? value : null;
          }),
          Effect.catch(() => Effect.succeed(null)),
        );
      const latestCreated = yield* maxSequenceFor("thread.created");
      const latestRestored = yield* maxSequenceFor("thread.history-restored");
      const latestTurnStart = yield* maxSequenceFor("thread.turn-start-requested");
      const latestUserMessage = yield* sql<{ readonly sequence: number | null }>`
        SELECT MAX(sequence) AS sequence
        FROM orchestration_events
        WHERE aggregate_kind = 'thread'
          AND stream_id = ${threadId}
          AND event_type = 'thread.message-sent'
          AND json_extract(payload_json, '$.role') = 'user'
      `.pipe(
        Effect.map((rows) => {
          const value = rows[0]?.sequence;
          return typeof value === "number" && Number.isFinite(value) ? value : null;
        }),
        Effect.catch(() => Effect.succeed(null)),
      );
      return { latestCreated, latestRestored, latestTurnStart, latestUserMessage };
    });

  // Read one bounded window of a live thread's old events (ordered by sequence,
  // strictly after `afterSequence`) and split it into deletable and pinned rows.
  // The pin rules match the former whole-thread pin set exactly:
  // - latest thread.created, every cp-agent-create:* thread.created, latest
  //   thread.history-restored, thread.unpinned at or after the latest create;
  // - handoff marker and provider.turn.start.failed activity events;
  // - delivery and stop/settlement boundary events (thread.settled,
  //   thread.session-stop-requested, thread.turn-interrupt-requested);
  // - the same Stop events and turn starts restored by a Project move;
  // - events referenced by a retained command receipt (recent or protected);
  // - the latest turn start, every turn start whose message still exists
  //   (followsDeliveryStart), and the latest user message;
  // - manager phase sequences.
  const readLiveThreadEventWindow = (input: {
    readonly threadId: string;
    readonly afterSequence: number;
    readonly safeMaxSequence: number;
    readonly cutoffIso: string;
    readonly limit: number;
    readonly anchors: LiveThreadEventAnchors;
    readonly managerPhaseSequences: ReadonlySet<number>;
  }): Effect.Effect<{
    readonly scanned: number;
    readonly lastSequence: number | null;
    readonly deletable: ReadonlyArray<number>;
  }> =>
    Effect.gen(function* () {
      const rows = yield* sql<{
        readonly sequence: number;
        readonly eventType: string;
        readonly commandId: string | null;
        readonly activityKind: string | null;
        readonly turnStartMessageId: string | null;
        readonly restoredType: string | null;
      }>`
        SELECT
          sequence,
          event_type AS "eventType",
          command_id AS "commandId",
          CASE
            WHEN event_type = 'thread.activity-appended'
              THEN json_extract(payload_json, '$.activity.kind')
          END AS "activityKind",
          CASE
            WHEN event_type = 'thread.turn-start-requested'
              THEN json_extract(payload_json, '$.messageId')
          END AS "turnStartMessageId",
          CASE
            WHEN event_type = 'thread.history-restored'
              THEN json_extract(payload_json, '$.event.type')
          END AS "restoredType"
        FROM orchestration_events
        WHERE aggregate_kind = 'thread'
          AND stream_id = ${input.threadId}
          AND sequence > ${input.afterSequence}
          AND sequence <= ${input.safeMaxSequence}
          AND occurred_at < ${input.cutoffIso}
        ORDER BY sequence ASC
        LIMIT ${input.limit}
      `.pipe(Effect.catch(() => Effect.succeed([])));
      if (rows.length === 0) {
        return { scanned: 0, lastSequence: null, deletable: [] };
      }

      const { anchors } = input;
      const pinned = new Set<number>();
      for (const row of rows) {
        const seq = row.sequence;
        if (
          input.managerPhaseSequences.has(seq) ||
          seq === anchors.latestCreated ||
          seq === anchors.latestRestored ||
          seq === anchors.latestTurnStart ||
          seq === anchors.latestUserMessage ||
          (row.eventType === "thread.created" &&
            (row.commandId ?? "").startsWith("cp-agent-create:")) ||
          (row.eventType === "thread.unpinned" && seq >= (anchors.latestCreated ?? 0)) ||
          LIVE_BOUNDARY_EVENT_TYPES.has(row.eventType) ||
          (row.restoredType !== null && RESTORED_STOP_EVENT_TYPES.has(row.restoredType)) ||
          (row.activityKind !== null && LIVE_PINNED_ACTIVITY_KINDS.has(row.activityKind))
        ) {
          pinned.add(seq);
        }
      }

      const sequences = rows.map((row) => row.sequence);
      const receiptRows = yield* sql<{
        readonly sequence: number;
        readonly commandId: string;
        readonly acceptedAt: string;
      }>`
        SELECT
          result_sequence AS sequence,
          command_id AS "commandId",
          accepted_at AS "acceptedAt"
        FROM orchestration_command_receipts
        WHERE result_sequence IN ${sql.in(sequences)}
      `.pipe(Effect.catch(() => Effect.succeed(null)));
      if (receiptRows === null) {
        // Fail closed: without receipt data nothing in this window is deletable.
        return { scanned: rows.length, lastSequence: sequences.at(-1) ?? null, deletable: [] };
      }
      for (const row of receiptRows) {
        if (row.acceptedAt >= input.cutoffIso || isProtectedCommandReceiptId(row.commandId)) {
          pinned.add(row.sequence);
        }
      }

      const turnStartMessageIds = Array.from(
        new Set(
          rows
            .map((row) => row.turnStartMessageId)
            .filter((id): id is string => typeof id === "string" && id.length > 0),
        ),
      );
      if (turnStartMessageIds.length > 0) {
        const existing = yield* sql<{ readonly messageId: string }>`
          SELECT message_id AS "messageId"
          FROM projection_thread_messages
          WHERE thread_id = ${input.threadId}
            AND message_id IN ${sql.in(turnStartMessageIds)}
        `.pipe(Effect.catch(() => Effect.succeed(null)));
        if (existing === null) {
          return { scanned: rows.length, lastSequence: sequences.at(-1) ?? null, deletable: [] };
        }
        const existingIds = new Set(existing.map((row) => row.messageId));
        for (const row of rows) {
          if (row.turnStartMessageId !== null && existingIds.has(row.turnStartMessageId)) {
            pinned.add(row.sequence);
          }
        }
      }

      return {
        scanned: rows.length,
        lastSequence: sequences.at(-1) ?? null,
        deletable: sequences.filter((seq) => !pinned.has(seq)),
      };
    });

  const maybeStripImportedTranscripts = (
    threadId: string,
    cutoffIso: string,
    due: StillDue,
    isHeld: Effect.Effect<boolean>,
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
      if (rows.length === 0 || (yield* isHeld)) return false;
      const stripped = yield* sql`
        UPDATE provider_session_runtime
        SET runtime_payload_json = json_remove(runtime_payload_json, '$.importedTranscripts')
        WHERE thread_id = ${threadId}
          AND status = 'stopped'
          AND last_seen_at < ${cutoffIso}
          AND ${due}
        RETURNING 1 AS stripped
      `.pipe(Effect.orDie);
      return stripped.length > 0;
    });

  /** Record what a sweep pruned from a kept thread, as the thread is now. */
  const recordPrunedHistory = (
    threadId: string,
    cutoffIso: string,
    pruned: { readonly messages: number; readonly activities: number },
  ): Effect.Effect<void> =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const snapshot = yield* loadThreadSnapshotForHistory(threadId);
          if (!snapshot) return;
          yield* upsertHistorySnapshotFromThread(snapshot, {
            switchReason: "prune-snapshot",
            historyPrunedBeforeAt: cutoffIso,
            prunedMessageCountDelta: pruned.messages,
            prunedActivityCountDelta: pruned.activities,
            pullRequestsJson: yield* loadPullRequestsJson(threadId),
          });
        }),
      )
      .pipe(Effect.orDie);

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

          yield* retryAttachmentCleanup();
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

          // Pins are read once, so a thread that is reopened or created again after this
          // sits out the rest of the sweep.
          const liveAtStart = new Set(
            (yield* sql<{ readonly threadId: string }>`
              SELECT thread_id AS "threadId"
              FROM projection_threads
              WHERE deleted_at IS NULL AND archived_at IS NULL
            `.pipe(Effect.orDie)).map((row) => row.threadId),
          );
          const pinnedThreads = yield* collectPinnedThreads();
          const keepChanged = (threadId: string) =>
            pinnedThreads.set(threadId, new Set(["changed_during_sweep"]));
          const managerPhaseSequences = yield* collectPinnedManagerPhaseSequences();
          const deliveryCheckedProjects = new Set<string>();
          const pinDeliveriesFor = (projectId: ProjectId) =>
            pinHeldDeliveries(pinnedThreads, deliveryCheckedProjects, projectId);
          /** The same for the live threads among `threadIds`. Others cannot hold a delivery. */
          const pinDeliveriesOfThreads = (threadIds: ReadonlyArray<string>) =>
            Effect.gen(function* () {
              if (threadIds.length === 0) return;
              const projects = yield* sql<{ readonly projectId: ProjectId }>`
                SELECT DISTINCT project_id AS "projectId"
                FROM projection_threads
                WHERE thread_id IN ${sql.in(threadIds)}
                  AND deleted_at IS NULL
                  AND archived_at IS NULL
              `.pipe(Effect.orDie);
              for (const { projectId } of projects) yield* pinDeliveriesFor(projectId);
            });

          const deletedRows = emptyDeletedRows();
          let ticksExecuted = 0;
          let softDeletedThreadsPurged = 0;
          let archivedOrSettledThreadsCompacted = 0;
          let liveThreadsCompacted = 0;
          let providerHistoryRowsUpserted = 0;
          let strippedImportedTranscripts = 0;
          let exhausted = false;

          let holds: ReadonlyArray<string> = [];
          /** Whether a Project move or server update started since the sweep did. Ends the sweep. */
          const onHold = () =>
            Effect.map(checkGlobalBlockers(serverConfig.baseDir), (reasons) => {
              holds = reasons;
              return reasons.length > 0;
            });

          const pauseBetweenBatches = () =>
            policy.batchPauseMs > 0
              ? Effect.sleep(Duration.millis(policy.batchPauseMs))
              : Effect.yieldNow;

          const runOneTick = (): Effect.Effect<{
            readonly didWork: boolean;
            readonly cutShort: boolean;
          }> =>
            Effect.gen(function* () {
              const tickStartedMs = yield* Clock.currentTimeMillis;
              let didWork = false;
              let cutShort = false;
              const eventBatchRows = Math.min(policy.batchRows, MIN_EVENTS_PER_TURN);

              // True (and records that work was left for a later tick) once the tick budget is spent.
              // Every step asks first, so this is also where waiting requests get a turn.
              const overBudget = () =>
                Effect.yieldNow.pipe(
                  Effect.andThen(Clock.currentTimeMillis),
                  Effect.map((nowMs) => {
                    const exceeded = nowMs - tickStartedMs >= policy.tickBudgetMs;
                    if (exceeded) cutShort = true;
                    return exceeded;
                  }),
                );

              // Whether to leave the thread at `index` of a step, and the rest, for a later tick.
              const stopBefore = (index: number, stepDeleted: boolean) =>
                index === 0 || (index < MIN_THREADS_PER_SWEEP && !stepDeleted)
                  ? Effect.as(Effect.yieldNow, false)
                  : overBudget();

              // 1. Ephemeral auth_sessions cleanup
              if (!(yield* overBudget())) {
                const expired = sql`(
                  (revoked_at IS NOT NULL AND revoked_at < ${cutoffIso})
                  OR expires_at < ${computeSessionExpiryCutoffIso(policy.retentionDays, nowUtc)}
                )`;
                const expiredSessions = yield* sql<{ readonly sessionId: string }>`
                  SELECT session_id AS "sessionId"
                  FROM auth_sessions
                  WHERE ${expired}
                  LIMIT ${policy.batchRows}
                `.pipe(Effect.catch(() => Effect.succeed([])));
                if (expiredSessions.length > 0) {
                  const ids = expiredSessions.map((r) => r.sessionId);
                  deletedRows.authSessions += yield* deleteInSteps(
                    ids,
                    (step) => sql`
                      DELETE FROM auth_sessions
                      WHERE session_id IN ${sql.in(step)} AND ${expired}
                      RETURNING 1 AS deleted
                    `,
                  ).pipe(Effect.orDie);
                  didWork = true;
                  yield* pauseBetweenBatches();
                }
              }

              // 2. Ephemeral auth_pairing_links cleanup
              if (!(yield* overBudget())) {
                const expired = sql`(
                  (revoked_at IS NOT NULL AND revoked_at < ${cutoffIso})
                  OR (consumed_at IS NOT NULL AND consumed_at < ${cutoffIso})
                  OR expires_at < ${cutoffIso}
                )`;
                const expiredLinks = yield* sql<{ readonly id: string }>`
                  SELECT id
                  FROM auth_pairing_links
                  WHERE ${expired}
                  LIMIT ${policy.batchRows}
                `.pipe(Effect.catch(() => Effect.succeed([])));
                if (expiredLinks.length > 0) {
                  const ids = expiredLinks.map((r) => r.id);
                  deletedRows.authPairingLinks += yield* deleteInSteps(
                    ids,
                    (step) => sql`
                      DELETE FROM auth_pairing_links
                      WHERE id IN ${sql.in(step)} AND ${expired}
                      RETURNING 1 AS deleted
                    `,
                  ).pipe(Effect.orDie);
                  didWork = true;
                  yield* pauseBetweenBatches();
                }
              }

              // 3. Terminal manager_phases & manager_phase_claims cleanup (claims first due to FK).
              // Paged by request_id so ineligible phases cannot hold the head of the list.
              // A linked writer that has not completed stays (linkedBacklog reconciles it).
              // A few phases get their turn even when the budget is spent.
              {
                const phaseCursor = passCursors.managerPhases;
                const terminal = sql`
                  (mp.stopped IS NOT NULL OR (mp.accepted = 1 AND mp.adopted_at IS NOT NULL))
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
                  AND NOT (mp.linked_grant IS NOT NULL AND mp.linked_completed IS NULL)
                  AND NOT EXISTS (
                    SELECT 1
                    FROM manager_phase_claims AS c
                    WHERE c.request_id = mp.request_id
                      AND c.not_delivered IS NULL
                  )
                `;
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
                  WHERE mp.request_id > ${phaseCursor.after}
                    AND ${terminal}
                  ORDER BY mp.request_id ASC
                  LIMIT ${policy.batchRows}
                `.pipe(Effect.catch(() => Effect.succeed([])));

                const eligiblePhaseIds: Array<string> = [];
                let lastPhase: string | undefined;
                let phasesStopped = false;
                for (const [index, phase] of terminalPhases.entries()) {
                  if (yield* stopBefore(index, false)) {
                    phasesStopped = true;
                    break;
                  }
                  lastPhase = phase.requestId;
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
                  yield* pinDeliveriesOfThreads(refThreadIds);
                  if (refThreadIds.some((id) => pinnedThreads.has(id))) {
                    continue;
                  }
                  eligiblePhaseIds.push(phase.requestId);
                }

                if (eligiblePhaseIds.length > 0) {
                  if (yield* onHold()) return { didWork, cutShort };
                  // Nothing it names was reopened or, without a date of its own, touched since.
                  const unreferenced = sql`NOT EXISTS (
                    SELECT 1
                    FROM projection_threads AS t
                    WHERE t.thread_id IN (
                        mp.manager_id, mp.coordinator_id, mp.destination_id,
                        mp.trigger_worker_id, mp.next_worker_id
                      )
                      AND (
                        (t.deleted_at IS NULL AND t.archived_at IS NULL AND t.settled_at IS NULL)
                        OR (
                          mp.adopted_at IS NULL
                          AND mp.trigger_completed_at IS NULL
                          AND t.updated_at >= ${cutoffIso}
                        )
                      )
                  )`;
                  const removedPhases = yield* deleteInSteps(eligiblePhaseIds, (step) =>
                    sql.withTransaction(
                      Effect.gen(function* () {
                        const due = yield* sql<{ readonly requestId: string }>`
                          SELECT mp.request_id AS "requestId"
                          FROM manager_phases AS mp
                          WHERE mp.request_id IN ${sql.in(step)}
                            AND ${terminal}
                            AND ${unreferenced}
                        `;
                        if (due.length === 0) return due;
                        const ids = due.map((row) => row.requestId);
                        const claims = yield* sql`
                          DELETE FROM manager_phase_claims
                          WHERE request_id IN ${sql.in(ids)}
                          RETURNING 1 AS deleted
                        `;
                        yield* sql`DELETE FROM manager_phases WHERE request_id IN ${sql.in(ids)}`;
                        deletedRows.managerPhaseClaims += claims.length;
                        return due;
                      }),
                    ),
                  ).pipe(Effect.orDie);
                  deletedRows.managerPhases += removedPhases;
                  didWork = true;
                  markSweepWork(phaseCursor);
                  yield* pauseBetweenBatches();
                }
                if (
                  lastPhase === undefined ||
                  (!phasesStopped && terminalPhases.length < policy.batchRows)
                ) {
                  wrapSweepPass(phaseCursor);
                } else {
                  phaseCursor.after = lastPhase;
                }
              }

              // 4. Sweep A1: Soft-deleted threads (deleted_at < cutoffIso).
              // Every statement touches at most batchRows rows; a thread may take several ticks.
              // Like archived threads, they get a turn even when the budget is spent.
              {
                const a1Cursor = passCursors.softDeleted;
                const pinnedIdList = Array.from(pinnedThreads.keys());
                const softDeletedCandidates =
                  pinnedIdList.length > 0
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
                          AND thread_id > ${a1Cursor.after}
                          AND thread_id NOT IN ${sql.in(pinnedIdList)}
                        ORDER BY thread_id ASC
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
                          AND thread_id > ${a1Cursor.after}
                        ORDER BY thread_id ASC
                        LIMIT ${policy.threadBatchSize}
                      `.pipe(Effect.catch(() => Effect.succeed([])));

                let a1Stopped = false;
                let a1Deleted = false;
                for (const [index, candidate] of softDeletedCandidates.entries()) {
                  if (yield* stopBefore(index, a1Deleted)) {
                    a1Stopped = true;
                    break;
                  }
                  if (yield* onHold()) return { didWork, cutShort };
                  const skipThread =
                    pinnedThreads.has(candidate.threadId) ||
                    // Skip soft-deleted threads whose worktree still exists on disk.
                    (candidate.worktreePath !== null && NodeFS.existsSync(candidate.worktreePath));
                  const snapshot = skipThread
                    ? null
                    : yield* loadThreadSnapshotForHistory(candidate.threadId);
                  if (!snapshot) {
                    a1Cursor.after = candidate.threadId;
                    continue;
                  }

                  const due = stillSoftDeleted(candidate.threadId, cutoffIso);
                  // Set when its ID was created again. The rows left belong to the new thread.
                  let createdAgain = false;
                  const leaveThread = () => {
                    softDeletePurgeCarry.delete(candidate.threadId);
                    a1Cursor.after = candidate.threadId;
                  };

                  // a. Drain this thread's orchestration_events <= safeMaxSequence in batches.
                  let afterSequence = 0;
                  let eventsDrained = safeMaxSequence <= 0;
                  while (!eventsDrained) {
                    const eventRows = yield* sql<{ readonly sequence: number }>`
                      SELECT sequence
                      FROM orchestration_events
                      WHERE aggregate_kind = 'thread'
                        AND stream_id = ${candidate.threadId}
                        AND sequence > ${afterSequence}
                        AND sequence <= ${safeMaxSequence}
                      ORDER BY sequence ASC
                      LIMIT ${eventBatchRows}
                    `.pipe(Effect.catch(() => Effect.succeed([])));
                    const filteredEventSeqs = eventRows
                      .map((r) => r.sequence)
                      .filter((seq) => !managerPhaseSequences.has(seq));
                    if (filteredEventSeqs.length > 0) {
                      const count = yield* deleteEventsBatchWithWatermark(
                        filteredEventSeqs,
                        nowIso,
                        due,
                      );
                      if (count > 0) {
                        deletedRows.orchestrationEvents += count;
                        didWork = true;
                        a1Deleted = true;
                        markSweepWork(a1Cursor);
                      }
                      if (count < filteredEventSeqs.length) {
                        createdAgain = true;
                        break;
                      }
                      yield* pauseBetweenBatches();
                    }
                    afterSequence = eventRows.at(-1)?.sequence ?? afterSequence;
                    if (eventRows.length < eventBatchRows) {
                      eventsDrained = true;
                    } else if ((yield* overBudget()) && filteredEventSeqs.length > 0) {
                      // Only after deleting some, or a later tick would stop here again.
                      break;
                    }
                  }
                  if (createdAgain) {
                    keepChanged(candidate.threadId);
                    leaveThread();
                    continue;
                  }
                  if (!eventsDrained) {
                    a1Stopped = true;
                    break;
                  }

                  // b. Verify no unprojected or pinned events remain before purging projection rows.
                  const remainingEvents = yield* sql<{ readonly found: number }>`
                    SELECT EXISTS (
                      SELECT 1
                      FROM orchestration_events
                      WHERE aggregate_kind = 'thread'
                        AND stream_id = ${candidate.threadId}
                    ) AS found
                  `.pipe(Effect.catch(() => Effect.succeed([{ found: 1 }])));
                  if ((remainingEvents[0]?.found ?? 0) !== 0) {
                    a1Cursor.after = candidate.threadId;
                    continue;
                  }

                  // c. Delete receipts and projection rows in bounded batches.
                  let carry = softDeletePurgeCarry.get(candidate.threadId);
                  if (carry === undefined || carry.deletedAt !== snapshot.deletedAt) {
                    carry = {
                      deletedAt: snapshot.deletedAt,
                      messages: 0,
                      activities: 0,
                      pullRequestsJson: yield* loadPullRequestsJson(candidate.threadId),
                    };
                    softDeletePurgeCarry.set(candidate.threadId, carry);
                  }
                  const purgeCarry = carry;
                  let childrenDrained = true;
                  let receiptAfter = "";
                  for (;;) {
                    const receiptRows = yield* sql<{ readonly commandId: string }>`
                      SELECT command_id AS "commandId"
                      FROM orchestration_command_receipts
                      WHERE aggregate_kind = 'thread'
                        AND aggregate_id = ${candidate.threadId}
                        AND accepted_at < ${cutoffIso}
                        AND command_id > ${receiptAfter}
                      ORDER BY command_id ASC
                      LIMIT ${policy.batchRows}
                    `.pipe(Effect.catch(() => Effect.succeed([])));
                    const deletableReceiptIds = receiptRows
                      .map((r) => r.commandId)
                      .filter((id) => !isProtectedCommandReceiptId(id));
                    if (deletableReceiptIds.length > 0) {
                      const count = yield* deleteRows(
                        "orchestration_command_receipts",
                        "command_id",
                        deletableReceiptIds,
                        due,
                      );
                      if (count > 0) {
                        deletedRows.orchestrationCommandReceipts += count;
                        didWork = true;
                        a1Deleted = true;
                        markSweepWork(a1Cursor);
                      }
                      if (count < deletableReceiptIds.length) {
                        createdAgain = true;
                        break;
                      }
                      yield* pauseBetweenBatches();
                    }
                    receiptAfter = receiptRows.at(-1)?.commandId ?? receiptAfter;
                    if (receiptRows.length < policy.batchRows) break;
                    if ((yield* overBudget()) && deletableReceiptIds.length > 0) {
                      childrenDrained = false;
                      break;
                    }
                  }

                  for (const [table, key] of SOFT_DELETED_CHILD_TABLES) {
                    if (!childrenDrained || createdAgain) break;
                    for (;;) {
                      const { removed, stopped } = yield* deleteThreadRowsBatch(
                        table,
                        candidate.threadId,
                        policy.batchRows,
                        due,
                      );
                      if (removed > 0) {
                        deletedRows[key] += removed;
                        if (key === "projectionThreadMessages") purgeCarry.messages += removed;
                        if (key === "projectionThreadActivities") purgeCarry.activities += removed;
                        didWork = true;
                        a1Deleted = true;
                        markSweepWork(a1Cursor);
                        yield* pauseBetweenBatches();
                      }
                      if (stopped) {
                        createdAgain = true;
                        break;
                      }
                      if (removed < policy.batchRows) break;
                      if (yield* overBudget()) {
                        childrenDrained = false;
                        break;
                      }
                    }
                  }
                  if (createdAgain) {
                    keepChanged(candidate.threadId);
                    leaveThread();
                    continue;
                  }
                  if (!childrenDrained) {
                    a1Stopped = true;
                    break;
                  }

                  // d. Record history and remove the thread shell.
                  const purged = yield* sql
                    .withTransaction(
                      Effect.gen(function* () {
                        const shell = yield* sql`
                          DELETE FROM projection_threads
                          WHERE thread_id = ${candidate.threadId}
                            AND deleted_at IS NOT NULL
                            AND deleted_at < ${cutoffIso}
                          RETURNING 1 AS deleted
                        `;
                        if (shell.length === 0) return false;
                        yield* upsertHistorySnapshotFromThread(snapshot, {
                          switchReason: "prune-snapshot",
                          historyPrunedBeforeAt: cutoffIso,
                          prunedMessageCountDelta: purgeCarry.messages,
                          prunedActivityCountDelta: purgeCarry.activities,
                          pullRequestsJson: purgeCarry.pullRequestsJson,
                        });
                        return true;
                      }),
                    )
                    .pipe(Effect.orDie);
                  leaveThread();
                  if (!purged) {
                    keepChanged(candidate.threadId);
                    continue;
                  }

                  providerHistoryRowsUpserted += 1;
                  deletedRows.projectionThreads += 1;
                  softDeletedThreadsPurged += 1;
                  didWork = true;
                  a1Deleted = true;
                  markSweepWork(a1Cursor);
                  yield* pauseBetweenBatches();
                }
                if (!a1Stopped && softDeletedCandidates.length < policy.threadBatchSize) {
                  wrapSweepPass(a1Cursor);
                }
              }

              // 5. Sweep A2: Archived threads (older than cutoffIso).
              // Settled non-archived threads stay in Sweep B because agentPushes.ts
              // scans all rows with deleted_at IS NULL AND archived_at IS NULL.
              {
                const a2Cursor = passCursors.archived;
                const pinnedIdList = Array.from(pinnedThreads.keys());
                const archivedCandidates =
                  pinnedIdList.length > 0
                    ? yield* sql<{ readonly threadId: string }>`
                        SELECT thread_id AS "threadId"
                        FROM projection_threads
                        WHERE deleted_at IS NULL
                          AND archived_at IS NOT NULL
                          AND archived_at < ${cutoffIso}
                          AND thread_id > ${a2Cursor.after}
                          AND thread_id NOT IN ${sql.in(pinnedIdList)}
                        ORDER BY thread_id ASC
                        LIMIT ${policy.threadBatchSize}
                      `.pipe(Effect.catch(() => Effect.succeed([])))
                    : yield* sql<{ readonly threadId: string }>`
                        SELECT thread_id AS "threadId"
                        FROM projection_threads
                        WHERE deleted_at IS NULL
                          AND archived_at IS NOT NULL
                          AND archived_at < ${cutoffIso}
                          AND thread_id > ${a2Cursor.after}
                        ORDER BY thread_id ASC
                        LIMIT ${policy.threadBatchSize}
                      `.pipe(Effect.catch(() => Effect.succeed([])));

                let a2Stopped = false;
                let a2Deleted = false;
                for (const [index, candidate] of archivedCandidates.entries()) {
                  if (yield* stopBefore(index, a2Deleted)) {
                    a2Stopped = true;
                    break;
                  }
                  if (yield* onHold()) return { didWork, cutShort };
                  const snapshot = pinnedThreads.has(candidate.threadId)
                    ? null
                    : yield* loadThreadSnapshotForHistory(candidate.threadId);
                  if (!snapshot) {
                    a2Cursor.after = candidate.threadId;
                    continue;
                  }

                  const due = stillArchived(candidate.threadId, cutoffIso);
                  // Set when it was unarchived or deleted, or its messages cannot be read. It
                  // keeps everything it still has.
                  let changed = false;
                  let threadDidWork = false;
                  /** Delete the rows of one kind that were just read. */
                  const prune = (
                    table: string,
                    idColumn: string,
                    counter: DeletedRowCounterKey,
                    ids: ReadonlyArray<string | number>,
                  ) =>
                    Effect.map(deleteRows(table, idColumn, ids, due), (count) => {
                      deletedRows[counter] += count;
                      if (count > 0) threadDidWork = true;
                      if (count < ids.length) changed = true;
                      return count;
                    });
                  let threadPrunedMessages = 0;
                  let threadPrunedActivities = 0;
                  let threadMoreRemaining = false;
                  /** What it must keep cannot be read: nothing of it goes until a later sweep. */
                  const leaveUnread = () => {
                    keepChanged(candidate.threadId);
                    a2Cursor.after = candidate.threadId;
                  };

                  // Prune events <= safeMaxSequence older than cutoffIso while preserving:
                  // - the latest thread.created sequence (ID-reuse boundary for getHandoffActivities),
                  // - handoff marker activity events (agent.handoff.fenced/held/released) so
                  //   execution fences on archived handed-off source threads stay active, and
                  // - any manager_phases pinned sequences.
                  // Exclusions are filtered in SQL before LIMIT and the scan is windowed by
                  // sequence, so batches cannot stall on pinned rows.
                  let latestCreatedSeq: number | null = null;
                  if (safeMaxSequence > 0) {
                    const latestCreatedRow = yield* sql<{ readonly latestCreated: number | null }>`
                      SELECT MAX(sequence) AS "latestCreated"
                      FROM orchestration_events
                      WHERE aggregate_kind = 'thread'
                        AND stream_id = ${candidate.threadId}
                        AND event_type = 'thread.created'
                    `.pipe(Effect.catch(() => Effect.succeed(null)));
                    if (latestCreatedRow === null) {
                      leaveUnread();
                      continue;
                    }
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
                  let eventAfterSequence = 0;

                  // Keep the latest assistant message (for sidebar notice excerpt) and any message
                  // newer than cutoffIso.
                  const latestAssistantRow = yield* sql<{ readonly messageId: string }>`
                    SELECT message_id AS "messageId"
                    FROM projection_thread_messages
                    WHERE thread_id = ${candidate.threadId}
                      AND role = 'assistant'
                    ORDER BY created_at DESC, message_id DESC
                    LIMIT 1
                  `.pipe(Effect.catch(() => Effect.succeed(null)));
                  if (latestAssistantRow === null) {
                    leaveUnread();
                    continue;
                  }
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
                  `.pipe(Effect.catch(() => Effect.succeed(null)));
                  if (latestTurnRow === null) {
                    leaveUnread();
                    continue;
                  }
                  const keepTurnRowId = latestTurnRow[0]?.rowId ?? null;
                  const keepMessageIds = [
                    keepAssistantMessageId,
                    latestTurnRow[0]?.assistantMessageId ?? null,
                  ].filter((id): id is string => Boolean(id));

                  // Old messages go first, all of them, even if that takes several ticks. Events,
                  // activities and turns tell whether an agent's message was cancelled, dropped or
                  // answered. Without them it would count as new and start a turn if the thread is
                  // unarchived before the rest is gone.
                  let messagesDrained = false;
                  for (;;) {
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
                          `.pipe(Effect.catch(() => Effect.succeed(null)))
                        : yield* sql<{ readonly messageId: string }>`
                            SELECT message_id AS "messageId"
                            FROM projection_thread_messages
                            WHERE thread_id = ${candidate.threadId}
                              AND created_at < ${cutoffIso}
                            ORDER BY created_at ASC
                            LIMIT ${policy.batchRows}
                          `.pipe(Effect.catch(() => Effect.succeed(null)));
                    if (oldMsgRows === null) {
                      changed = true;
                      break;
                    }
                    threadPrunedMessages += yield* prune(
                      "projection_thread_messages",
                      "message_id",
                      "projectionThreadMessages",
                      oldMsgRows.map((r) => r.messageId),
                    );
                    if (changed) break;
                    messagesDrained = oldMsgRows.length < policy.batchRows;
                    if (messagesDrained) break;
                    yield* pauseBetweenBatches();
                    if (yield* overBudget()) {
                      threadMoreRemaining = true;
                      break;
                    }
                  }

                  for (;;) {
                    if (!messagesDrained) break;
                    let anyFullBatch = false;

                    const eventRows =
                      safeMaxSequence > 0
                        ? archivedPinnedSeqList.length > 0 && archivedPinnedSeqList.length <= 10_000
                          ? yield* sql<{ readonly sequence: number }>`
                              SELECT sequence
                              FROM orchestration_events
                              WHERE aggregate_kind = 'thread'
                                AND stream_id = ${candidate.threadId}
                                AND sequence > ${eventAfterSequence}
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
                              LIMIT ${eventBatchRows}
                            `.pipe(Effect.catch(() => Effect.succeed([])))
                          : yield* sql<{ readonly sequence: number }>`
                              SELECT sequence
                              FROM orchestration_events
                              WHERE aggregate_kind = 'thread'
                                AND stream_id = ${candidate.threadId}
                                AND sequence > ${eventAfterSequence}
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
                              LIMIT ${eventBatchRows}
                            `.pipe(Effect.catch(() => Effect.succeed([])))
                        : [];
                    const deletableSeqs = eventRows
                      .map((r) => r.sequence)
                      .filter((seq) => !archivedPinnedSeqs.has(seq));
                    if (deletableSeqs.length > 0) {
                      const count = yield* deleteEventsBatchWithWatermark(
                        deletableSeqs,
                        nowIso,
                        due,
                      );
                      deletedRows.orchestrationEvents += count;
                      if (count > 0) threadDidWork = true;
                      if (count < deletableSeqs.length) {
                        changed = true;
                        break;
                      }
                    }
                    eventAfterSequence = eventRows.at(-1)?.sequence ?? eventAfterSequence;
                    if (eventRows.length >= eventBatchRows) anyFullBatch = true;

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
                    threadPrunedActivities += yield* prune(
                      "projection_thread_activities",
                      "activity_id",
                      "projectionThreadActivities",
                      oldActivityRows.map((r) => r.activityId),
                    );
                    if (changed) break;
                    if (oldActivityRows.length >= policy.batchRows) anyFullBatch = true;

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
                    yield* prune(
                      "projection_turns",
                      "row_id",
                      "projectionTurns",
                      oldTurnRows.map((r) => r.rowId),
                    );
                    if (changed) break;
                    if (oldTurnRows.length >= policy.batchRows) anyFullBatch = true;

                    const oldPlanRows = yield* sql<{ readonly planId: string }>`
                      SELECT plan_id AS "planId"
                      FROM projection_thread_proposed_plans
                      WHERE thread_id = ${candidate.threadId}
                        AND updated_at < ${cutoffIso}
                      LIMIT ${policy.batchRows}
                    `.pipe(Effect.catch(() => Effect.succeed([])));
                    yield* prune(
                      "projection_thread_proposed_plans",
                      "plan_id",
                      "projectionThreadProposedPlans",
                      oldPlanRows.map((r) => r.planId),
                    );
                    if (changed) break;
                    if (oldPlanRows.length >= policy.batchRows) anyFullBatch = true;

                    const oldApprovalRows = yield* sql<{ readonly requestId: string }>`
                      SELECT request_id AS "requestId"
                      FROM projection_pending_approvals
                      WHERE thread_id = ${candidate.threadId}
                        AND status != 'pending'
                        AND COALESCE(resolved_at, created_at) < ${cutoffIso}
                      LIMIT ${policy.batchRows}
                    `.pipe(Effect.catch(() => Effect.succeed([])));
                    yield* prune(
                      "projection_pending_approvals",
                      "request_id",
                      "projectionPendingApprovals",
                      oldApprovalRows.map((r) => r.requestId),
                    );
                    if (changed) break;
                    if (oldApprovalRows.length >= policy.batchRows) anyFullBatch = true;

                    if (!anyFullBatch) break;
                    yield* pauseBetweenBatches();
                    if (yield* overBudget()) {
                      threadMoreRemaining = true;
                      break;
                    }
                  }

                  const stripped =
                    !changed &&
                    (yield* maybeStripImportedTranscripts(
                      candidate.threadId,
                      cutoffIso,
                      due,
                      Effect.succeed(false),
                    ));
                  if (stripped) {
                    strippedImportedTranscripts += 1;
                    threadDidWork = true;
                  }

                  if (changed) keepChanged(candidate.threadId);
                  if (threadDidWork) {
                    yield* recordPrunedHistory(candidate.threadId, cutoffIso, {
                      messages: threadPrunedMessages,
                      activities: threadPrunedActivities,
                    });
                    providerHistoryRowsUpserted += 1;
                    archivedOrSettledThreadsCompacted += 1;
                    didWork = true;
                    a2Deleted = true;
                    markSweepWork(a2Cursor);
                    yield* pauseBetweenBatches();
                  }
                  if (threadMoreRemaining) {
                    a2Stopped = true;
                    break;
                  }
                  a2Cursor.after = candidate.threadId;
                }
                if (!a2Stopped && archivedCandidates.length < policy.threadBatchSize) {
                  wrapSweepPass(a2Cursor);
                }
              }

              // 6. Sweep B: Live & non-archived settled thread compaction.
              // Old events are read in short sequence windows; pins are resolved per window,
              // so no statement scans a whole thread.
              if (safeMaxSequence > 0) {
                const bCursor = passCursors.live;
                // Threads pinned only because they are busy or always-on (coordinators,
                // running sessions) stay candidates: their old raw events are compacted
                // below the latest turn, their projections are left alone.
                const pinnedIdList = Array.from(pinnedThreads.entries())
                  .filter(([, reasons]) => !allowsPinnedEventCompaction(reasons))
                  .map(([threadId]) => threadId);
                const liveCandidateFilter = sql`
                  t.deleted_at IS NULL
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
                `;
                const notPinned =
                  pinnedIdList.length > 0
                    ? sql`AND t.thread_id NOT IN ${sql.in(pinnedIdList)}`
                    : sql``;
                // Proving that a thread has no old rows can read its whole history, and each
                // statement blocks the server. Search a few threads at a time and yield between.
                const liveThreadCandidates: Array<{
                  readonly threadId: string;
                  readonly projectId: ProjectId;
                }> = [];
                let searchedThrough = bCursor.after;
                let searchedAll = false;
                while (liveThreadCandidates.length < policy.threadBatchSize) {
                  const page = yield* sql<{ readonly threadId: string }>`
                    SELECT t.thread_id AS "threadId"
                    FROM projection_threads AS t
                    WHERE t.deleted_at IS NULL
                      AND t.archived_at IS NULL
                      AND t.thread_id > ${searchedThrough}
                      ${notPinned}
                    ORDER BY t.thread_id ASC
                    LIMIT ${LIVE_SEARCH_THREADS}
                  `.pipe(Effect.catch(() => Effect.succeed([])));
                  const last = page.at(-1);
                  if (last) {
                    const found = yield* sql<{
                      readonly threadId: string;
                      readonly projectId: ProjectId;
                    }>`
                      SELECT t.thread_id AS "threadId", t.project_id AS "projectId"
                      FROM projection_threads AS t
                      WHERE ${liveCandidateFilter}
                        AND t.thread_id IN ${sql.in(page.map((row) => row.threadId))}
                      ORDER BY t.thread_id ASC
                      LIMIT ${policy.threadBatchSize - liveThreadCandidates.length}
                    `.pipe(Effect.catch(() => Effect.succeed([])));
                    liveThreadCandidates.push(...found);
                    // A full batch may have cut this page short.
                    searchedThrough =
                      liveThreadCandidates.length < policy.threadBatchSize
                        ? last.threadId
                        : (found.at(-1)?.threadId ?? searchedThrough);
                  }
                  if (page.length < LIVE_SEARCH_THREADS) {
                    searchedAll = true;
                    break;
                  }
                  if (yield* overBudget()) break;
                  yield* Effect.yieldNow;
                }

                let bStopped = false;
                let bDeleted = false;
                for (const [index, candidate] of liveThreadCandidates.entries()) {
                  if (yield* stopBefore(index, bDeleted)) {
                    bStopped = true;
                    break;
                  }
                  if (yield* onHold()) return { didWork, cutShort };
                  if (!liveAtStart.has(candidate.threadId)) {
                    bCursor.after = candidate.threadId;
                    continue;
                  }
                  const candidatePins = pinnedThreads.get(candidate.threadId);
                  const eventsOnly = candidatePins !== undefined;
                  const snapshot =
                    candidatePins !== undefined && !allowsPinnedEventCompaction(candidatePins)
                      ? null
                      : yield* loadThreadSnapshotForHistory(candidate.threadId);
                  if (!snapshot) {
                    if (liveEventResume?.threadId === candidate.threadId) liveEventResume = null;
                    bCursor.after = candidate.threadId;
                    continue;
                  }

                  const due = stillLive(candidate.threadId);
                  // Set when it was archived or deleted. Those have their own steps.
                  let changed = false;
                  let threadDidWork = false;
                  let threadPrunedActivities = 0;
                  let threadMoreRemaining = false;
                  // Asked before the first row goes. A held delivery keeps the whole thread.
                  const isHeld = Effect.map(pinDeliveriesFor(candidate.projectId), () => {
                    const pins = pinnedThreads.get(candidate.threadId);
                    return pins !== undefined && !allowsPinnedEventCompaction(pins);
                  });
                  let held = false;

                  const resume =
                    liveEventResume?.threadId === candidate.threadId ? liveEventResume : null;
                  liveEventResume = null;
                  const anchors =
                    resume?.anchors ?? (yield* loadLiveThreadEventAnchors(candidate.threadId));
                  let afterSequence = resume?.afterSequence ?? 0;
                  let eventsSeen = 0;
                  const windowRows = Math.min(policy.batchRows, EVENT_WINDOW_ROWS);
                  const threadMaxSequence = eventsOnly
                    ? Math.min(safeMaxSequence, pinnedEventCompactionCeiling(anchors))
                    : safeMaxSequence;
                  for (;;) {
                    if (threadMaxSequence <= 0) break;
                    const window = yield* readLiveThreadEventWindow({
                      threadId: candidate.threadId,
                      afterSequence,
                      safeMaxSequence: threadMaxSequence,
                      cutoffIso,
                      limit: windowRows,
                      anchors,
                      managerPhaseSequences,
                    });
                    if (window.deletable.length > 0) {
                      held = yield* isHeld;
                      if (held) break;
                      const count = yield* deleteEventsBatchWithWatermark(
                        window.deletable,
                        nowIso,
                        due,
                      );
                      deletedRows.orchestrationEvents += count;
                      if (count > 0) threadDidWork = true;
                      if (count < window.deletable.length) {
                        changed = true;
                        break;
                      }
                      yield* pauseBetweenBatches();
                    }
                    afterSequence = window.lastSequence ?? afterSequence;
                    if (window.scanned < windowRows) break;
                    eventsSeen += window.scanned;
                    if (eventsSeen < MIN_EVENTS_PER_TURN) yield* Effect.yieldNow;
                    else if (yield* overBudget()) {
                      threadMoreRemaining = true;
                      liveEventResume = { threadId: candidate.threadId, afterSequence, anchors };
                      break;
                    }
                  }

                  // Prune old non-handoff, non-unresolved-user-input, non-suppression activities.
                  // Busy pinned threads keep every projection row.
                  while (!threadMoreRemaining) {
                    if (eventsOnly || held || changed) break;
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
                      held = yield* isHeld;
                      if (held) break;
                      const ids = oldActivities.map((r) => r.activityId);
                      const count = yield* deleteRows(
                        "projection_thread_activities",
                        "activity_id",
                        ids,
                        due,
                      );
                      deletedRows.projectionThreadActivities += count;
                      threadPrunedActivities += count;
                      if (count > 0) threadDidWork = true;
                      if (count < ids.length) {
                        changed = true;
                        break;
                      }
                      yield* pauseBetweenBatches();
                    }
                    if (oldActivities.length < policy.batchRows) break;
                    if (yield* overBudget()) {
                      threadMoreRemaining = true;
                      break;
                    }
                  }

                  const stripped =
                    eventsOnly || changed
                      ? false
                      : yield* maybeStripImportedTranscripts(
                          candidate.threadId,
                          cutoffIso,
                          due,
                          isHeld,
                        );
                  if (stripped) {
                    strippedImportedTranscripts += 1;
                    threadDidWork = true;
                  }

                  if (changed) keepChanged(candidate.threadId);
                  if (threadDidWork) {
                    yield* recordPrunedHistory(candidate.threadId, cutoffIso, {
                      messages: 0,
                      activities: threadPrunedActivities,
                    });
                    providerHistoryRowsUpserted += 1;
                    liveThreadsCompacted += 1;
                    didWork = true;
                    bDeleted = true;
                    markSweepWork(bCursor);
                    yield* pauseBetweenBatches();
                  }
                  if (threadMoreRemaining) {
                    bStopped = true;
                    break;
                  }
                  bCursor.after = candidate.threadId;
                }
                if (!bStopped) {
                  if (searchedAll && liveThreadCandidates.length < policy.threadBatchSize) {
                    wrapSweepPass(bCursor);
                  } else {
                    // The threads searched after the last candidate, if any, had nothing old.
                    // A later tick resumes here, not from the start.
                    bCursor.after = searchedThrough;
                  }
                }
              }

              // 7. Command receipts cleanup (non-protected prefixes older than cutoffIso).
              // accepted_at has no index, so receipts are paged by rowid in bounded windows
              // instead of sorting the whole table every tick. Every tick reads at least one.
              const receiptCursor = passCursors.receipts;
              const scanWindow = policy.batchRows * RECEIPT_SCAN_WINDOW_MULTIPLIER;
              do {
                if (yield* onHold()) return { didWork, cutShort };
                const afterRowId = receiptCursor.after === "" ? 0 : Number(receiptCursor.after);
                const windowRows = yield* sql<{
                  readonly rowId: number;
                  readonly commandId: string;
                  readonly aggregateKind: string;
                  readonly aggregateId: string;
                  readonly acceptedAt: string;
                }>`
                  SELECT
                    rowid AS "rowId",
                    command_id AS "commandId",
                    aggregate_kind AS "aggregateKind",
                    aggregate_id AS "aggregateId",
                    accepted_at AS "acceptedAt"
                  FROM orchestration_command_receipts
                  WHERE rowid > ${afterRowId}
                  ORDER BY rowid ASC
                  LIMIT ${scanWindow}
                `.pipe(Effect.catch(() => Effect.succeed([])));

                const oldReceipts = windowRows.filter(
                  (row) =>
                    row.aggregateKind === "thread" &&
                    row.acceptedAt < cutoffIso &&
                    !pinnedThreads.has(row.aggregateId) &&
                    !isProtectedCommandReceiptId(row.commandId),
                );
                yield* pinDeliveriesOfThreads([
                  ...new Set(oldReceipts.map((row) => row.aggregateId)),
                ]);
                const deletableReceiptIds = oldReceipts
                  .filter((row) => !pinnedThreads.has(row.aggregateId))
                  .map((row) => row.commandId);

                for (let i = 0; i < deletableReceiptIds.length; i += policy.batchRows) {
                  const chunk = deletableReceiptIds.slice(i, i + policy.batchRows);
                  deletedRows.orchestrationCommandReceipts += yield* deleteInSteps(
                    chunk,
                    (step) => sql`
                      DELETE FROM orchestration_command_receipts
                      WHERE command_id IN ${sql.in(step)} AND accepted_at < ${cutoffIso}
                      RETURNING 1 AS deleted
                    `,
                  ).pipe(Effect.orDie);
                  didWork = true;
                  markSweepWork(receiptCursor);
                  yield* pauseBetweenBatches();
                }
                const lastReceipt = windowRows.at(-1);
                if (windowRows.length < scanWindow || lastReceipt === undefined) {
                  wrapSweepPass(receiptCursor);
                  break;
                }
                receiptCursor.after = String(lastReceipt.rowId);
              } while (!(yield* overBudget()));

              return { didWork, cutShort };
            });

          // A tick is exhausted only when it did nothing, nothing was left for a
          // later tick, and every paged sweep has completed a pass with no work.
          const allPassesClean = () =>
            Object.values(passCursors).every((cursor) => cursor.lastPassClean);

          const maxTicks = options.drainAll ? 10_000 : 1;
          let wrote = false;
          for (let i = 0; i < maxTicks; i += 1) {
            const { didWork, cutShort } = yield* runOneTick();
            wrote ||= didWork;
            ticksExecuted += 1;
            if (holds.length > 0) break;
            if (!didWork && !cutShort && allPassesClean()) {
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

          if (!options.skipReclamation && holds.length === 0) {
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

            // A full VACUUM rewrites the whole database under an exclusive lock on the
            // server's only connection, so it runs only when all of these hold:
            // the backlog is drained, the live data is small enough to rewrite quickly,
            // no provider session or turn is active, no safety fence is up, both the
            // database filesystem and SQLite's temp dir can hold (live + WAL) times the
            // multiplier, and a TRUNCATE checkpoint has emptied the WAL first.
            // In INCREMENTAL mode freed pages are returned by incremental_vacuum instead.
            if (
              (autoVacuumModeBefore !== 2 &&
                (needsAutoVacuumMigration || exceedsVacuumThreshold)) ||
              options.forceFullVacuum === true
            ) {
              if (!exhausted) {
                fullVacuumSkippedReason = "backlog_not_drained";
              } else if (!options.offline && liveBytes > policy.fullVacuumMaxLiveBytes) {
                fullVacuumSkippedReason = "live_bytes_exceed_full_vacuum_limit";
              } else if (!options.offline && (yield* countActiveProviderWork()) > 0) {
                fullVacuumSkippedReason = "active_sessions_in_progress";
              } else {
                const preVacuumBlockers = yield* checkGlobalBlockers(serverConfig.baseDir);
                const diskCheck = checkFullVacuumDiskSpace({
                  dbPath: serverConfig.dbPath,
                  liveBytes,
                  walBytes: fileSizeOrZero(`${serverConfig.dbPath}-wal`),
                  multiplier: policy.minFreeDiskMultiplier,
                  freeDiskBytesOverride: options.freeDiskBytesOverride,
                });
                if (preVacuumBlockers.length > 0) {
                  fullVacuumSkippedReason = `blocked:${preVacuumBlockers[0]}`;
                } else if (diskCheck.skippedReason !== null) {
                  fullVacuumSkippedReason = diskCheck.skippedReason;
                } else {
                  const checkpointBusy = yield* runWalCheckpoint("TRUNCATE");
                  ranWalCheckpoint = true;
                  if (checkpointBusy) {
                    fullVacuumSkippedReason = "wal_checkpoint_busy";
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
            }

            // Stage 3: Steady-state incremental_vacuum + wal_checkpoint
            if (autoVacuumModeAfter === 2) {
              const currentFreelist = yield* readPragmaInt("freelist_count");
              if (currentFreelist > 0 && options.offline) {
                yield* sql.unsafe("PRAGMA incremental_vacuum").pipe(Effect.orDie);
                ranIncrementalVacuum = true;
                incrementalVacuumBatches += 1;
              } else if (currentFreelist > 0) {
                const maxBatches = options.drainAll
                  ? Math.min(200, Math.ceil(currentFreelist / policy.incrementalVacuumPages) + 1)
                  : 1;
                for (let b = 0; b < maxBatches; b += 1) {
                  const beforeFree = yield* readPragmaInt("freelist_count");
                  if (beforeFree <= 0) break;
                  yield* vacuumInSteps(policy.incrementalVacuumPages);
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

            // After a full VACUUM the WAL holds a copy of the database: truncate it.
            // Otherwise a PASSIVE checkpoint never waits on readers or writers. It still syncs
            // to disk, so a sweep that wrote nothing skips it.
            if (ranFullVacuum || options.offline) {
              yield* runWalCheckpoint("TRUNCATE");
              ranWalCheckpoint = true;
            } else if (wrote || ranIncrementalVacuum) {
              yield* runWalCheckpoint("PASSIVE");
              ranWalCheckpoint = true;
            }
          }

          const prunedAfter = yield* readPrunedThroughSequence(sql);
          return {
            enabled: true,
            skippedReason: null,
            blockedReasons: holds,
            cutoffIso,
            safeMaxSequence,
            prunedThroughSequenceBefore: prunedBefore,
            prunedThroughSequenceAfter: prunedAfter,
            ticksExecuted,
            exhausted,
            moreToDelete: wrote && Object.values(passCursors).some((cursor) => cursor.dirty),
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

    const tick = (batchRows: number): Effect.Effect<DatabaseRetentionSweepResult | null> =>
      runSweep({ policyOverride: { batchRows } }).pipe(
        Effect.tap((result) =>
          result.deletedRows.orchestrationEvents > 0 ||
          result.deletedRows.orchestrationCommandReceipts > 0 ||
          result.softDeletedThreadsPurged > 0 ||
          result.archivedOrSettledThreadsCompacted > 0 ||
          result.liveThreadsCompacted > 0 ||
          result.reclamation.ranFullVacuum ||
          result.reclamation.ranIncrementalVacuum
            ? Effect.logInfo("database retention sweep completed", {
                cutoffIso: result.cutoffIso,
                prunedThroughSequenceAfter: result.prunedThroughSequenceAfter,
                batchRows,
                deletedEvents: result.deletedRows.orchestrationEvents,
                deletedReceipts: result.deletedRows.orchestrationCommandReceipts,
                softDeletedThreadsPurged: result.softDeletedThreadsPurged,
                archivedOrSettledThreadsCompacted: result.archivedOrSettledThreadsCompacted,
                liveThreadsCompacted: result.liveThreadsCompacted,
                exhausted: result.exhausted,
                ranFullVacuum: result.reclamation.ranFullVacuum,
                fullVacuumSkippedReason: result.reclamation.fullVacuumSkippedReason,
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
          }).pipe(Effect.as(null));
        }),
      );

    yield* forkParked(paceSweeps(policy, yield* MainThreadLoad, tick));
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
