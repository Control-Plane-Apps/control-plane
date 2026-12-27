// @effect-diagnostics nodeBuiltinImport:off - read-only dry-run opens SQLite directly via node:sqlite with { readOnly: true }.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import * as DateTime from "effect/DateTime";

import { ORCHESTRATION_PROJECTOR_NAMES } from "../orchestration/Layers/ProjectionPipeline.ts";
import {
  checkFullVacuumDiskSpace,
  checkServiceUpdateHold,
  computeFreeDiskBytes,
  isProtectedCommandReceiptId,
} from "./DatabaseRetention.ts";
import {
  allowsPinnedEventCompaction,
  computeRetentionCutoffIso,
  computeSessionExpiryCutoffIso,
  DEFAULT_DATABASE_RETENTION_DAYS,
  pinnedEventCompactionCeiling,
  resolveDatabaseRetentionPolicy,
  type DatabaseRetentionPolicy,
} from "./DatabaseRetentionPolicy.ts";
import {
  ATTACHMENT_CLEANUP_PROJECTOR_NAME,
  extractProviderSessionIdFromCursor,
} from "./DatabaseRetentionState.ts";

export interface DatabaseRetentionDryRunOptions {
  readonly dbPath: string;
  readonly baseDir?: string | undefined;
  readonly retentionDays?: number | undefined;
  readonly policyOverride?: Partial<DatabaseRetentionPolicy> | undefined;
  readonly now?: Date | undefined;
}

export interface TableDryRunEstimate {
  readonly table: string;
  readonly exists: boolean;
  readonly totalRows: number;
  readonly eligibleRows: number;
  readonly pinnedRows: number;
  readonly estimatedPayloadBytesFreed: number;
}

export interface DatabaseRetentionDryRunReport {
  readonly policy: {
    readonly enabled: boolean;
    readonly retentionDays: number;
    readonly cutoffIso: string;
    readonly batchRows: number;
    readonly backlogBatchRows: number;
    readonly threadBatchSize: number;
    readonly batchPauseMs: number;
    readonly tickBudgetMs: number;
    readonly sweepIntervalMs: number;
    readonly backlogSweepIntervalMs: number;
    readonly fullVacuumMaxLiveBytes: number;
  };
  readonly preflight: {
    readonly dbPath: string;
    readonly baseDir: string | null;
    readonly walPresent: boolean;
    readonly inspectionMode: "immutable-uri" | "live-wal-readonly";
    readonly schemaHasMigration077: boolean;
    readonly blocked: boolean;
    readonly blockedReasons: ReadonlyArray<string>;
    readonly prunedThroughSequence: number;
    readonly safeMaxSequence: number;
    readonly cleanupSequence: number;
    readonly missingProjectors: ReadonlyArray<string>;
    readonly freeDiskBytes: number | null;
    readonly tempDir: string;
    readonly tempDirFreeBytes: number | null;
    readonly estimatedVacuumRequiredFreeBytes: number;
    readonly vacuumSafeOnFreeDisk: boolean;
    /** Provider sessions or turns starting or running now (a full VACUUM waits for zero). */
    readonly activeProviderWork: number;
  };
  readonly storageBefore: {
    readonly dbFileBytes: number;
    readonly walFileBytes: number;
    readonly shmFileBytes: number;
    readonly pageSize: number;
    readonly pageCount: number;
    readonly freelistCount: number;
    readonly freelistBytes: number;
    readonly freelistRatio: number;
    readonly autoVacuumMode: number;
    readonly autoVacuumModeName: "none" | "full" | "incremental" | "unknown";
    readonly estimatedLiveBytes: number;
  };
  readonly tables: ReadonlyArray<TableDryRunEstimate>;
  readonly totals: {
    readonly totalEligibleRows: number;
    readonly totalPinnedRows: number;
    readonly estimatedPayloadBytesFreed: number;
  };
  readonly pinReasons: Readonly<Record<string, number>>;
  readonly threadSummary: {
    readonly totalThreads: number;
    readonly pinnedThreads: number;
    readonly softDeletedEligibleThreads: number;
    readonly archivedOrSettledEligibleThreads: number;
    readonly liveCompactionEligibleThreads: number;
    readonly untouchedThreads: number;
  };
  readonly providerHistoryIndex: {
    readonly tableExists: boolean;
    readonly existingRows: number;
    readonly threadsWithResolvableProviderSession: number;
    readonly threadsFallingBackToSyntheticSession: number;
    readonly threadsMissingProviderMetadata: number;
    readonly estimatedNewSegmentsToUpsert: number;
  };
  readonly drainPlan: {
    readonly estimatedDeleteBatches: number;
    readonly estimatedThreadBatches: number;
    readonly estimatedTicks: number;
    /** Rough drain time at the backlog cadence: ticks x (backlog interval + tick budget). */
    readonly estimatedDrainSeconds: number;
    readonly requiresAutoVacuumMigration: boolean;
    /** Live bytes expected once the backlog is drained (current live minus estimated freed). */
    readonly projectedLiveBytesAfterDrain: number;
    /** Whether the runtime would run its one-time full VACUUM once drained and idle. */
    readonly wouldTriggerFullVacuum: boolean;
    /** Why the drained runtime would skip the full VACUUM, or null if it would run it. */
    readonly fullVacuumSkippedReason: string | null;
    readonly estimatedIncrementalVacuumBatches: number;
    readonly recommendedWalCheckpointMode: "PASSIVE" | "TRUNCATE";
  };
}

function fileSizeOrZero(filePath: string): number {
  try {
    return NodeFS.statSync(filePath).size;
  } catch {
    return 0;
  }
}

function autoVacuumModeName(mode: number): "none" | "full" | "incremental" | "unknown" {
  switch (mode) {
    case 0:
      return "none";
    case 1:
      return "full";
    case 2:
      return "incremental";
    default:
      return "unknown";
  }
}

function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function asStringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function analyzeDatabaseRetentionDryRun(
  options: DatabaseRetentionDryRunOptions,
): DatabaseRetentionDryRunReport {
  const dbPath = NodePath.resolve(options.dbPath);
  if (!NodeFS.existsSync(dbPath)) {
    throw new Error(`Database file does not exist: ${dbPath}`);
  }

  const baseDir = options.baseDir ? NodePath.resolve(options.baseDir) : null;
  const policy = resolveDatabaseRetentionPolicy({
    ...options.policyOverride,
    ...(options.retentionDays === undefined
      ? { retentionDays: options.policyOverride?.retentionDays ?? DEFAULT_DATABASE_RETENTION_DAYS }
      : { retentionDays: options.retentionDays }),
  });
  const now = options.now ?? DateTime.toDate(DateTime.nowUnsafe());
  const cutoffIso = computeRetentionCutoffIso(policy.retentionDays, now);

  const dbFileBytes = fileSizeOrZero(dbPath);
  const walPath = `${dbPath}-wal`;
  const walPresent = NodeFS.existsSync(walPath);
  const walFileBytes = fileSizeOrZero(walPath);
  const shmFileBytes = fileSizeOrZero(`${dbPath}-shm`);
  const inspectionMode: "immutable-uri" | "live-wal-readonly" = walPresent
    ? "live-wal-readonly"
    : "immutable-uri";
  const dbOpenTarget = walPresent
    ? dbPath
    : `${NodeURL.pathToFileURL(dbPath).href}?mode=ro&immutable=1`;

  const db = new NodeSqlite.DatabaseSync(dbOpenTarget, { readOnly: true });
  try {
    const existingTables = new Set<string>(
      (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<
          Record<string, unknown>
        >
      )
        .map((row) => asStringOrNull(row.name))
        .filter((name): name is string => name !== null),
    );
    const hasTable = (name: string): boolean => existingTables.has(name);

    const readPragmaInt = (pragma: string): number => {
      const row = db.prepare(`PRAGMA ${pragma}`).get() as Record<string, unknown> | undefined;
      if (!row) return 0;
      const val = Object.values(row)[0];
      return asNumber(val);
    };

    const pageSize = readPragmaInt("page_size");
    const pageCount = readPragmaInt("page_count");
    const freelistCount = readPragmaInt("freelist_count");
    const autoVacuumMode = readPragmaInt("auto_vacuum");
    const totalPageBytes = pageSize * pageCount;
    const freelistBytes = pageSize * freelistCount;
    const freelistRatio = pageCount > 0 ? freelistCount / pageCount : 0;
    const estimatedLiveBytes = Math.max(pageSize, totalPageBytes - freelistBytes);

    const schemaHasMigration077 =
      hasTable("orchestration_retention_state") && hasTable("thread_provider_history_index");

    const retentionStateRow = hasTable("orchestration_retention_state")
      ? (db
          .prepare(
            "SELECT pruned_through_sequence, auto_vacuum_migrated_at FROM orchestration_retention_state WHERE id = 1 LIMIT 1",
          )
          .get() as Record<string, unknown> | undefined)
      : undefined;
    const prunedThroughSequence = asNumber(retentionStateRow?.pruned_through_sequence);
    const autoVacuumMigratedAt = asStringOrNull(retentionStateRow?.auto_vacuum_migrated_at);

    // Preflight blockers
    const blockedReasons: Array<string> = [];
    if (baseDir) {
      const sealCheck = checkServiceUpdateHold(baseDir);
      blockedReasons.push(...sealCheck.reasons);
    }
    if (hasTable("project_move_fences")) {
      const count = asNumber(
        (
          db.prepare("SELECT COUNT(*) AS count FROM project_move_fences").get() as
            | Record<string, unknown>
            | undefined
        )?.count,
      );
      if (count > 0) blockedReasons.push("active_project_move_fence");
    }
    if (hasTable("project_move_receipts")) {
      const count = asNumber(
        (
          db
            .prepare(
              "SELECT COUNT(*) AS count FROM project_move_receipts WHERE phase NOT IN ('active', 'rolled-back')",
            )
            .get() as Record<string, unknown> | undefined
        )?.count,
      );
      if (count > 0) blockedReasons.push("in_flight_project_move_receipt");
    }

    // Projector floor
    const requiredProjectors = Object.values(ORCHESTRATION_PROJECTOR_NAMES);
    const projectorByName = new Map<string, number>();
    if (hasTable("projection_state")) {
      const rows = db
        .prepare("SELECT projector, last_applied_sequence FROM projection_state")
        .all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        const name = asStringOrNull(row.projector);
        if (name) projectorByName.set(name, asNumber(row.last_applied_sequence));
      }
    }
    const missingProjectors: Array<string> = [];
    let minProjectorSeq = Number.POSITIVE_INFINITY;
    for (const name of requiredProjectors) {
      const seq = projectorByName.get(name);
      if (seq === undefined) {
        missingProjectors.push(name);
      } else {
        minProjectorSeq = Math.min(minProjectorSeq, seq);
      }
    }
    const cleanupSequence = projectorByName.get(ATTACHMENT_CLEANUP_PROJECTOR_NAME) ?? 0;
    const safeMaxSequence =
      missingProjectors.length > 0 || !Number.isFinite(minProjectorSeq)
        ? 0
        : Math.max(0, Math.floor(minProjectorSeq));
    if (missingProjectors.length > 0) {
      for (const name of missingProjectors) {
        blockedReasons.push(`missing_projector:${name}`);
      }
    }

    // Collect pinned threads and reasons
    const countIfTable = (table: string, query: string): number =>
      hasTable(table)
        ? asNumber((db.prepare(query).get() as Record<string, unknown> | undefined)?.count)
        : 0;
    const activeProviderWork =
      countIfTable(
        "projection_thread_sessions",
        "SELECT COUNT(*) AS count FROM projection_thread_sessions WHERE status IN ('starting', 'running') OR active_turn_id IS NOT NULL",
      ) +
      countIfTable(
        "provider_session_runtime",
        "SELECT COUNT(*) AS count FROM provider_session_runtime WHERE status IN ('starting', 'running')",
      ) +
      countIfTable(
        "projection_turns",
        "SELECT COUNT(*) AS count FROM projection_turns WHERE state = 'running'",
      );
    const pinsByThread = new Map<string, Set<string>>();
    const pinReasonCounts: Record<string, number> = {};
    const addPin = (threadId: string | null, reason: string) => {
      if (!threadId || threadId.trim().length === 0) return;
      let set = pinsByThread.get(threadId);
      if (!set) {
        set = new Set<string>();
        pinsByThread.set(threadId, set);
      }
      if (!set.has(reason)) {
        set.add(reason);
        pinReasonCounts[reason] = (pinReasonCounts[reason] ?? 0) + 1;
      }
    };

    if (hasTable("projection_thread_sessions")) {
      const rows = db
        .prepare(
          "SELECT thread_id FROM projection_thread_sessions WHERE status IN ('starting', 'running') OR active_turn_id IS NOT NULL",
        )
        .all() as Array<Record<string, unknown>>;
      for (const row of rows) addPin(asStringOrNull(row.thread_id), "active_session");
    }
    if (hasTable("provider_session_runtime")) {
      const rows = db
        .prepare(
          "SELECT thread_id FROM provider_session_runtime WHERE status IN ('starting', 'running')",
        )
        .all() as Array<Record<string, unknown>>;
      for (const row of rows) addPin(asStringOrNull(row.thread_id), "active_runtime");
    }
    if (hasTable("projection_pending_approvals")) {
      const rows = db
        .prepare(
          "SELECT DISTINCT thread_id FROM projection_pending_approvals WHERE status = 'pending'",
        )
        .all() as Array<Record<string, unknown>>;
      for (const row of rows) addPin(asStringOrNull(row.thread_id), "pending_approval");
    }
    if (hasTable("projection_thread_activities")) {
      const rows = db
        .prepare(
          `SELECT DISTINCT req.thread_id
           FROM projection_thread_activities AS req
           WHERE req.kind = 'user-input.requested'
             AND NOT EXISTS (
               SELECT 1
               FROM projection_thread_activities AS res
               WHERE res.thread_id = req.thread_id
                 AND res.kind = 'user-input.resolved'
                 AND json_extract(res.payload_json, '$.requestId') =
                     json_extract(req.payload_json, '$.requestId')
             )`,
        )
        .all() as Array<Record<string, unknown>>;
      for (const row of rows) addPin(asStringOrNull(row.thread_id), "unresolved_user_input");
    }
    if (hasTable("provider_session_rotation")) {
      const rows = db
        .prepare("SELECT thread_id FROM provider_session_rotation WHERE handoff IS NOT NULL")
        .all() as Array<Record<string, unknown>>;
      for (const row of rows) addPin(asStringOrNull(row.thread_id), "pending_rotation_handoff");
    }

    const managerPhasePinnedSequences = new Set<number>();
    if (hasTable("manager_phases")) {
      const unresolved = db
        .prepare(
          `SELECT manager_id, coordinator_id, destination_id, trigger_worker_id, next_worker_id
           FROM manager_phases
           WHERE stopped IS NULL AND (accepted = 0 OR adopted_at IS NULL)`,
        )
        .all() as Array<Record<string, unknown>>;
      for (const row of unresolved) {
        addPin(asStringOrNull(row.manager_id), "unresolved_manager_phase");
        addPin(asStringOrNull(row.coordinator_id), "unresolved_manager_phase");
        addPin(asStringOrNull(row.destination_id), "unresolved_manager_phase");
        addPin(asStringOrNull(row.trigger_worker_id), "unresolved_manager_phase");
        addPin(asStringOrNull(row.next_worker_id), "unresolved_manager_phase");
      }

      const seqRows = db
        .prepare(
          "SELECT approved_sequence, trigger_sequence, adopted_sequence, attempt_sequence FROM manager_phases",
        )
        .all() as Array<Record<string, unknown>>;
      for (const row of seqRows) {
        for (const key of [
          "approved_sequence",
          "trigger_sequence",
          "adopted_sequence",
          "attempt_sequence",
        ] as const) {
          const val = row[key];
          if (typeof val === "number" && Number.isFinite(val)) {
            managerPhasePinnedSequences.add(val);
          }
        }
      }
    }
    if (hasTable("manager_phase_claims")) {
      const openClaims = db
        .prepare(
          "SELECT manager_id, destination_id, target_id FROM manager_phase_claims WHERE not_delivered IS NULL",
        )
        .all() as Array<Record<string, unknown>>;
      for (const row of openClaims) {
        addPin(asStringOrNull(row.manager_id), "open_manager_phase_claim");
        addPin(asStringOrNull(row.destination_id), "open_manager_phase_claim");
        addPin(asStringOrNull(row.target_id), "open_manager_phase_claim");
      }
    }
    if (hasTable("worker_return_routes")) {
      const rows = db.prepare("SELECT thread_id FROM worker_return_routes").all() as Array<
        Record<string, unknown>
      >;
      for (const row of rows) addPin(asStringOrNull(row.thread_id), "worker_return_route");
    }
    if (hasTable("project_move_provider_restarts")) {
      const rows = db
        .prepare("SELECT thread_id FROM project_move_provider_restarts")
        .all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        addPin(asStringOrNull(row.thread_id), "project_move_provider_restart");
      }
    }
    if (hasTable("project_move_agent_relays")) {
      const rows = db
        .prepare("SELECT thread_id, worker_id FROM project_move_agent_relays")
        .all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        addPin(asStringOrNull(row.thread_id), "project_move_agent_relay");
        addPin(asStringOrNull(row.worker_id), "project_move_agent_relay");
      }
    }
    if (hasTable("projection_projects")) {
      const projectColumns = new Set(
        (
          db.prepare("PRAGMA table_info(projection_projects)").all() as Array<
            Record<string, unknown>
          >
        )
          .map((c) => asStringOrNull(c.name))
          .filter((n): n is string => n !== null),
      );
      if (projectColumns.has("assistant_json")) {
        const rows = db
          .prepare(
            "SELECT json_extract(assistant_json, '$.coordinatorThreadId') AS thread_id FROM projection_projects WHERE assistant_json IS NOT NULL",
          )
          .all() as Array<Record<string, unknown>>;
        for (const row of rows) addPin(asStringOrNull(row.thread_id), "active_coordinator");
      }
    }

    // Load thread classifications
    const threadColumns = hasTable("projection_threads")
      ? new Set(
          (
            db.prepare("PRAGMA table_info(projection_threads)").all() as Array<
              Record<string, unknown>
            >
          )
            .map((c) => asStringOrNull(c.name))
            .filter((n): n is string => n !== null),
        )
      : new Set<string>();

    const hasArchivedAt = threadColumns.has("archived_at");
    const hasSettledAt = threadColumns.has("settled_at");
    const hasLatestTurnId = threadColumns.has("latest_turn_id");
    const hasUpdatedAt = threadColumns.has("updated_at");

    // Pin threads with owed agent results, owed continuations, or held/pending deliveries
    // (mirrors makeAgentPushQueries in DatabaseRetention.ts).
    if (
      hasTable("projection_threads") &&
      hasArchivedAt &&
      hasTable("projection_thread_messages") &&
      hasTable("projection_turns") &&
      hasTable("projection_thread_activities") &&
      hasTable("projection_thread_sessions") &&
      hasTable("orchestration_command_receipts") &&
      hasTable("orchestration_events")
    ) {
      const msgCols = new Set(
        (
          db.prepare("PRAGMA table_info(projection_thread_messages)").all() as Array<
            Record<string, unknown>
          >
        )
          .map((c) => asStringOrNull(c.name))
          .filter((n): n is string => n !== null),
      );
      if (msgCols.has("source_json")) {
        const foldedSinceIso = DateTime.formatIso(
          DateTime.makeUnsafe(now.getTime() - 6 * 60 * 60 * 1000),
        );
        const followsDeliveryStartSql = `NOT EXISTS (
          SELECT 1 FROM orchestration_command_receipts started
          WHERE started.command_id = 'cp-start:' || m.message_id
            AND started.status = 'accepted'
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_events replacement
              WHERE replacement.aggregate_kind = 'thread' AND replacement.stream_id = lm.thread_id
                AND replacement.sequence > started.result_sequence
                AND replacement.event_type = 'thread.turn-start-requested'
                AND json_extract(replacement.payload_json, '$.messageId') = lm.message_id
            )
        )`;
        const isDeliverySql = `(
          m.role = 'user'
          AND (
            m.message_id GLOB 'cp-push:*'
            OR m.message_id GLOB 'cp-send:*'
            OR m.message_id GLOB 'cp-schedule:*'
            OR m.message_id GLOB 'cp-status:*'
          )
          AND (EXISTS (
            SELECT 1 FROM orchestration_command_receipts own
            WHERE own.command_id = m.message_id AND own.status = 'accepted'
          ) OR (
            m.message_id GLOB 'cp-send:*:managed-v2:cp-managed-send:*'
            AND EXISTS (
              SELECT 1 FROM orchestration_command_receipts own
              JOIN orchestration_events e ON e.sequence = own.result_sequence
              WHERE own.command_id = substr(m.message_id, length('cp-send:' || m.thread_id || ':managed-v2:') + 1)
                AND m.message_id = 'cp-send:' || m.thread_id || ':managed-v2:' || own.command_id
                AND own.command_id GLOB 'cp-managed-send:*' AND own.status = 'accepted'
                AND own.aggregate_kind = 'thread' AND own.aggregate_id = m.thread_id AND e.aggregate_kind = 'thread'
                AND e.command_id = own.command_id AND e.stream_id = m.thread_id
                AND e.event_type = 'thread.message-sent'
                AND json_extract(e.payload_json, '$.messageId') = m.message_id
                AND json_extract(e.payload_json, '$.threadId') = m.thread_id
                AND NOT EXISTS (
                  SELECT 1 FROM orchestration_events boundary
                  WHERE boundary.aggregate_kind = 'thread' AND boundary.stream_id = m.thread_id
                    AND boundary.sequence > own.result_sequence
                    AND boundary.event_type IN ('thread.settled','thread.session-stop-requested','thread.turn-interrupt-requested')
                )
            )
          ))
        )`;
        const notStartedSql = `NOT EXISTS (
          SELECT 1 FROM orchestration_command_receipts c
          WHERE c.command_id = 'cp-start:' || m.message_id
        )`;
        const deferredSequenceSql = `(
          SELECT f.sequence FROM orchestration_events f
          JOIN orchestration_command_receipts retry
            ON retry.command_id = 'cp-retry:' || m.message_id
            AND retry.status = 'accepted' AND retry.result_sequence < f.sequence
          WHERE f.aggregate_kind = 'thread' AND f.stream_id = m.thread_id AND f.event_type = 'thread.activity-appended'
            AND json_extract(f.payload_json, '$.activity.kind') = 'provider.turn.start.failed'
            AND json_extract(f.payload_json, '$.activity.payload.requestId') = m.message_id
            AND json_extract(f.payload_json, '$.activity.payload.resultDelivery') = 'registry-deferred'
            AND NOT EXISTS (SELECT 1 FROM orchestration_command_receipts used
              WHERE used.command_id = 'cp-registry-retry:' || f.sequence)
          ORDER BY f.sequence DESC LIMIT 1
        )`;
        const resultMayWakeSql = `(
          m.message_id NOT GLOB 'cp-push:*'
          OR (
            NOT EXISTS (
              SELECT 1 FROM orchestration_events boundary
              WHERE boundary.aggregate_kind = 'thread' AND boundary.stream_id = m.thread_id
                AND boundary.sequence > (
                  SELECT result_sequence FROM orchestration_command_receipts
                  WHERE command_id = m.message_id
                )
                AND (
                  boundary.event_type = 'thread.settled'
                  OR (boundary.event_type = 'thread.session-stop-requested' AND (
                    boundary.command_id GLOB 'mcp-agent-session-stop:*'
                    OR boundary.command_id GLOB 'cp-remote-session-stop:*'
                  ))
                  OR (boundary.event_type = 'thread.turn-interrupt-requested' AND (
                    boundary.command_id GLOB 'mcp-agent-stop:*'
                    OR boundary.command_id GLOB 'cp-remote-stop:*'
                  ))
                )
            )
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_command_receipts stop
              WHERE stop.status = 'accepted'
                AND stop.command_id = 'cp-agent-stop:' || COALESCE((
                  SELECT json_extract(request.source_json, '$.replyTo')
                  FROM projection_thread_messages request
                  WHERE request.message_id = substr(m.message_id, 10 + length(json_extract(m.source_json, '$.threadId')))
                    AND request.thread_id = json_extract(m.source_json, '$.threadId')
                    AND m.message_id = 'cp-push:' || request.thread_id || ':' || request.message_id
                ), m.thread_id) || ':' || substr(m.message_id, 9)
            )
          )
        )`;
        const pinReplyPath = (replyPathRaw: string | null) => {
          if (!replyPathRaw) return;
          try {
            const parsed: unknown = JSON.parse(replyPathRaw);
            if (Array.isArray(parsed)) {
              for (const hop of parsed) {
                if (typeof hop === "string") addPin(hop, "owed_agent_result");
              }
            }
          } catch {
            // Ignore malformed replyPath
          }
        };
        try {
          const owedRows = db
            .prepare(
              `SELECT m.thread_id AS agent_thread_id,
                      json_extract(m.source_json, '$.replyTo') AS reply_to,
                      json_extract(m.source_json, '$.replyPath') AS reply_path
               FROM projection_thread_messages m
               JOIN projection_threads a ON a.thread_id = m.thread_id
               LEFT JOIN projection_thread_sessions s ON s.thread_id = a.thread_id
               WHERE a.deleted_at IS NULL AND a.archived_at IS NULL
                 AND m.role = 'user'
                 AND json_extract(m.source_json, '$.replyTo') IS NOT NULL
                 AND m.message_id NOT GLOB 'cp-push:*'
                 AND NOT EXISTS (
                   SELECT 1 FROM projection_thread_activities dropped
                   WHERE dropped.thread_id = m.thread_id AND dropped.kind = 'agent-send.dropped'
                     AND json_extract(dropped.payload_json, '$.messageId') = m.message_id
                 )
                 AND (s.status IS NULL OR s.status NOT IN ('starting', 'running'))
                 AND NOT EXISTS (
                   SELECT 1 FROM orchestration_command_receipts c
                   WHERE c.command_id = 'cp-push:' || m.thread_id || ':' || m.message_id
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM orchestration_command_receipts c
                   WHERE c.status = 'accepted'
                     AND c.command_id = 'cp-agent-stop:' || json_extract(m.source_json, '$.replyTo')
                                        || ':' || m.thread_id || ':' || m.message_id
                 )
                 AND (
                   EXISTS (
                     SELECT 1 FROM projection_turns t
                     WHERE t.thread_id = m.thread_id AND t.pending_message_id = m.message_id
                       AND t.turn_id IS NOT NULL AND t.state IN ('completed', 'error', 'interrupted')
                   )
                   OR EXISTS (
                     SELECT 1 FROM projection_thread_activities f
                     WHERE f.thread_id = m.thread_id AND f.kind = 'provider.turn.start.failed'
                       AND json_extract(f.payload_json, '$.requestId') = m.message_id
                   )
                   OR (
                     m.created_at >= ?
                     AND EXISTS (
                       SELECT 1 FROM orchestration_command_receipts c
                       WHERE c.command_id = 'cp-start:' || m.message_id AND c.status = 'accepted'
                     )
                     AND NOT EXISTS (
                       SELECT 1 FROM projection_turns t
                       WHERE t.thread_id = m.thread_id AND t.pending_message_id = m.message_id
                     )
                     AND EXISTS (
                       SELECT 1 FROM projection_turns later
                       JOIN projection_thread_messages lm ON lm.message_id = later.pending_message_id
                       WHERE later.thread_id = m.thread_id AND lm.rowid > m.rowid
                         AND ${followsDeliveryStartSql}
                         AND later.turn_id IS NOT NULL
                         AND later.state IN ('completed', 'error', 'interrupted')
                     )
                   )
                   OR (
                     s.status IN ('error', 'stopped', 'interrupted')
                     AND NOT EXISTS (
                       SELECT 1 FROM projection_turns t
                       WHERE t.thread_id = m.thread_id AND t.pending_message_id = m.message_id
                     )
                     AND NOT EXISTS (
                       SELECT 1 FROM projection_turns later
                       JOIN projection_thread_messages lm ON lm.message_id = later.pending_message_id
                       WHERE later.thread_id = m.thread_id AND lm.rowid > m.rowid
                         AND ${followsDeliveryStartSql}
                     )
                     AND (
                       (
                         m.message_id NOT GLOB 'cp-send:*'
                         AND m.message_id NOT GLOB 'cp-schedule:*'
                         AND m.message_id NOT GLOB 'cp-status:*'
                       )
                       OR EXISTS (
                         SELECT 1 FROM orchestration_command_receipts c
                         WHERE c.command_id = 'cp-start:' || m.message_id AND c.status = 'accepted'
                       )
                     )
                   )
                 )`,
            )
            .all(foldedSinceIso) as Array<Record<string, unknown>>;
          for (const row of owedRows) {
            addPin(asStringOrNull(row.agent_thread_id), "owed_agent_result");
            addPin(asStringOrNull(row.reply_to), "owed_agent_result");
            pinReplyPath(asStringOrNull(row.reply_path));
          }
        } catch {
          // Ignore on pre-agentPushes schemas.
        }
        try {
          const contRows = db
            .prepare(
              `SELECT c.thread_id AS agent_thread_id,
                      json_extract(rm.source_json, '$.replyTo') AS reply_to,
                      json_extract(rm.source_json, '$.replyPath') AS reply_path
               FROM projection_threads a
               LEFT JOIN projection_thread_sessions s ON s.thread_id = a.thread_id
               JOIN projection_turns c ON c.thread_id = a.thread_id
               JOIN projection_turns r ON r.row_id = (
                 SELECT p.row_id FROM projection_turns p
                 WHERE p.thread_id = c.thread_id AND p.row_id < c.row_id
                   AND p.turn_id IS NOT NULL AND p.pending_message_id IS NOT NULL
                 ORDER BY p.row_id DESC
                 LIMIT 1
               )
               JOIN projection_thread_messages rm
                 ON rm.message_id = r.pending_message_id AND rm.thread_id = c.thread_id
               WHERE a.deleted_at IS NULL AND a.archived_at IS NULL
                 AND c.turn_id IS NOT NULL AND c.pending_message_id IS NULL AND c.state = 'completed'
                 AND (s.status IS NULL OR s.status NOT IN ('starting', 'running'))
                 AND rm.role = 'user' AND json_extract(rm.source_json, '$.replyTo') IS NOT NULL
                 AND rm.message_id NOT GLOB 'cp-push:*'
                 AND NOT EXISTS (
                   SELECT 1 FROM projection_thread_messages e
                   WHERE e.thread_id = c.thread_id AND e.role = 'assistant' AND e.turn_id = r.turn_id
                     AND e.is_streaming = 0 AND length(trim(e.text)) > 0
                 )
                 AND EXISTS (
                   SELECT 1 FROM projection_thread_messages pm
                   WHERE pm.message_id = 'cp-push:' || c.thread_id || ':' || rm.message_id
                     AND EXISTS (
                       SELECT 1 FROM projection_thread_messages e
                       WHERE e.thread_id = c.thread_id AND e.turn_id = c.turn_id AND e.rowid > pm.rowid
                         AND e.role = 'assistant' AND e.is_streaming = 0 AND length(trim(e.text)) > 0
                     )
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM orchestration_command_receipts x
                   WHERE x.command_id = 'cp-push:' || c.thread_id || ':cp-turn:' || c.turn_id
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM projection_turns c0
                   JOIN orchestration_command_receipts x
                     ON x.command_id = 'cp-push:' || c0.thread_id || ':cp-turn:' || c0.turn_id
                   WHERE c0.thread_id = c.thread_id AND c0.row_id > r.row_id AND c0.row_id < c.row_id
                 )`,
            )
            .all() as Array<Record<string, unknown>>;
          for (const row of contRows) {
            addPin(asStringOrNull(row.agent_thread_id), "owed_agent_result");
            addPin(asStringOrNull(row.reply_to), "owed_agent_result");
            pinReplyPath(asStringOrNull(row.reply_path));
          }
        } catch {
          // Ignore on pre-agentPushes schemas.
        }
        try {
          const deliveryRows = db
            .prepare(
              `SELECT DISTINCT m.thread_id AS thread_id
               FROM projection_thread_messages m
               JOIN projection_threads r ON r.thread_id = m.thread_id
               WHERE r.deleted_at IS NULL AND r.archived_at IS NULL
                 AND ${isDeliverySql}
                 AND (
                   ${notStartedSql}
                   OR (
                     m.message_id GLOB 'cp-push:*'
                     AND (m.thread_id, m.message_id) IN (
                       SELECT f.thread_id, json_extract(f.payload_json, '$.requestId')
                       FROM projection_thread_activities f
                       WHERE f.kind = 'provider.turn.start.failed'
                     )
                     AND NOT EXISTS (
                       SELECT 1 FROM projection_turns t
                       WHERE t.thread_id = m.thread_id AND t.pending_message_id = m.message_id
                     )
                     AND EXISTS (
                       SELECT 1 FROM orchestration_command_receipts c
                       WHERE c.command_id = 'cp-start:' || m.message_id AND c.status = 'accepted'
                     )
                     AND (NOT EXISTS (
                       SELECT 1 FROM orchestration_command_receipts c
                       WHERE c.command_id = 'cp-retry:' || m.message_id
                     ) OR ${deferredSequenceSql} IS NOT NULL)
                     AND NOT EXISTS (
                       SELECT 1 FROM projection_thread_activities f
                       WHERE f.thread_id = m.thread_id AND f.kind = 'provider.turn.start.failed'
                         AND json_extract(f.payload_json, '$.requestId') = m.message_id
                         AND json_extract(f.payload_json, '$.resultDelivery') = 'uncertain'
                     )
                     AND NOT EXISTS (
                       SELECT 1 FROM orchestration_events stop
                       WHERE stop.aggregate_kind = 'thread' AND stop.stream_id = m.thread_id
                         AND (stop.event_type = 'thread.session-stop-requested' OR
                           (stop.event_type = 'thread.turn-interrupt-requested' AND json_extract(stop.payload_json, '$.turnId') IS NULL))
                         AND stop.sequence > (SELECT MIN(f.sequence) FROM orchestration_events f
                           WHERE f.aggregate_kind = 'thread' AND f.stream_id = m.thread_id AND f.event_type = 'thread.activity-appended'
                             AND json_extract(f.payload_json, '$.activity.kind') = 'provider.turn.start.failed'
                             AND json_extract(f.payload_json, '$.activity.payload.requestId') = m.message_id
                             AND json_extract(f.payload_json, '$.activity.payload.resultDelivery') = 'registry-deferred')
                     )
                     AND (
                       SELECT e.event_type FROM orchestration_events e
                       WHERE e.aggregate_kind = 'thread' AND e.stream_id = m.thread_id
                         AND e.sequence > (
                           SELECT c.result_sequence FROM orchestration_command_receipts c
                           WHERE c.command_id = 'cp-start:' || m.message_id
                         )
                         AND (
                           e.event_type = 'thread.session-stop-requested'
                           OR (e.event_type = 'thread.turn-interrupt-requested'
                               AND json_extract(e.payload_json, '$.turnId') IS NULL)
                           OR (e.event_type = 'thread.activity-appended'
                               AND json_extract(e.payload_json, '$.activity.kind') = 'provider.turn.start.failed'
                               AND json_extract(e.payload_json, '$.activity.payload.requestId') = m.message_id)
                         )
                       ORDER BY e.sequence LIMIT 1
                     ) = 'thread.activity-appended'
                   )
                 )
                 AND ${resultMayWakeSql}`,
            )
            .all() as Array<Record<string, unknown>>;
          for (const row of deliveryRows) {
            addPin(asStringOrNull(row.thread_id), "pending_agent_delivery");
          }
        } catch {
          // Ignore on pre-agentPushes schemas.
        }
      }
    }

    interface ThreadMeta {
      readonly threadId: string;
      readonly worktreePath: string | null;
      readonly deletedAt: string | null;
      readonly archivedAt: string | null;
      readonly settledAt: string | null;
      readonly latestTurnId: string | null;
      readonly updatedAt: string | null;
    }

    const threadsById = new Map<string, ThreadMeta>();
    if (hasTable("projection_threads")) {
      const rows = db
        .prepare(
          `SELECT
             thread_id,
             worktree_path,
             deleted_at,
             ${hasArchivedAt ? "archived_at" : "NULL AS archived_at"},
             ${hasSettledAt ? "settled_at" : "NULL AS settled_at"},
             ${hasLatestTurnId ? "latest_turn_id" : "NULL AS latest_turn_id"},
             ${hasUpdatedAt ? "updated_at" : "NULL AS updated_at"}
           FROM projection_threads`,
        )
        .all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        const threadId = asStringOrNull(row.thread_id);
        if (!threadId) continue;
        const meta: ThreadMeta = {
          threadId,
          worktreePath: asStringOrNull(row.worktree_path),
          deletedAt: asStringOrNull(row.deleted_at),
          archivedAt: asStringOrNull(row.archived_at),
          settledAt: asStringOrNull(row.settled_at),
          latestTurnId: asStringOrNull(row.latest_turn_id),
          updatedAt: asStringOrNull(row.updated_at),
        };
        threadsById.set(threadId, meta);
        if (meta.deletedAt !== null && meta.deletedAt < cutoffIso && meta.worktreePath) {
          if (NodeFS.existsSync(meta.worktreePath)) {
            addPin(threadId, "worktree_exists_on_disk");
          }
        }
      }
    }

    const softDeletedEligible = new Set<string>();
    const archivedOrSettledEligible = new Set<string>();
    const liveCandidates = new Set<string>();
    const liveCompactionEligible = new Set<string>();
    // Busy or always-on pinned threads (coordinators, running sessions): old raw
    // events below the latest turn are compacted, projections are kept.
    const eventOnlyCandidates = new Set<string>();

    for (const [threadId, meta] of threadsById.entries()) {
      const pins = pinsByThread.get(threadId);
      if (pins !== undefined) {
        if (
          meta.deletedAt === null &&
          meta.archivedAt === null &&
          allowsPinnedEventCompaction(pins)
        ) {
          eventOnlyCandidates.add(threadId);
        }
        continue;
      }
      if (meta.deletedAt !== null) {
        if (meta.deletedAt < cutoffIso) {
          softDeletedEligible.add(threadId);
        }
      } else if (meta.archivedAt !== null && meta.archivedAt < cutoffIso) {
        archivedOrSettledEligible.add(threadId);
      } else if (meta.archivedAt === null) {
        liveCandidates.add(threadId);
      }
    }

    const countTableRows = (table: string): number => {
      if (!hasTable(table)) return 0;
      const row = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as
        | Record<string, unknown>
        | undefined;
      return asNumber(row?.count);
    };

    const tableEstimates: Array<TableDryRunEstimate> = [];

    // 1. orchestration_events
    if (hasTable("orchestration_events")) {
      const totalRows = countTableRows("orchestration_events");
      let eligibleRows = 0;
      let pinnedRows = 0;
      let estimatedPayloadBytesFreed = 0;

      // Compute pinned structural sequences per live and archived thread.
      const pinnedLiveSeqs = new Set<number>(managerPhasePinnedSequences);
      const pinnedArchivedSeqs = new Set<number>(managerPhasePinnedSequences);
      const latestStructuralStmt = db.prepare(
        `SELECT
           stream_id,
           MAX(CASE WHEN event_type = 'thread.created' THEN sequence END) AS latest_created,
           MAX(CASE WHEN event_type = 'thread.history-restored' THEN sequence END) AS latest_restored,
           MAX(CASE WHEN event_type = 'thread.turn-start-requested' THEN sequence END) AS latest_turn_start,
           MAX(CASE WHEN event_type = 'thread.message-sent' AND json_extract(payload_json, '$.role') = 'user' THEN sequence END) AS latest_user_msg
         FROM orchestration_events
         WHERE aggregate_kind = 'thread'
         GROUP BY stream_id`,
      );
      const latestCreatedByThread = new Map<string, number>();
      const eventOnlyCeilingByThread = new Map<string, number>();
      const isLiveOrEventOnly = (streamId: string) =>
        liveCandidates.has(streamId) || eventOnlyCandidates.has(streamId);
      for (const row of latestStructuralStmt.all() as Array<Record<string, unknown>>) {
        const streamId = asStringOrNull(row.stream_id);
        if (!streamId) continue;
        if (archivedOrSettledEligible.has(streamId)) {
          const latestCreated = row.latest_created;
          if (typeof latestCreated === "number" && Number.isFinite(latestCreated)) {
            pinnedArchivedSeqs.add(latestCreated);
          }
        }
        if (eventOnlyCandidates.has(streamId)) {
          const anchor = (value: unknown) =>
            typeof value === "number" && Number.isFinite(value) ? value : null;
          eventOnlyCeilingByThread.set(
            streamId,
            pinnedEventCompactionCeiling({
              latestTurnStart: anchor(row.latest_turn_start),
              latestUserMessage: anchor(row.latest_user_msg),
            }),
          );
        }
        if (!isLiveOrEventOnly(streamId)) continue;
        for (const key of [
          "latest_created",
          "latest_restored",
          "latest_turn_start",
          "latest_user_msg",
        ] as const) {
          const val = row[key];
          if (typeof val === "number" && Number.isFinite(val)) {
            pinnedLiveSeqs.add(val);
            if (key === "latest_created") latestCreatedByThread.set(streamId, val);
          }
        }
      }

      const eventCols = new Set(
        (
          db.prepare("PRAGMA table_info(orchestration_events)").all() as Array<
            Record<string, unknown>
          >
        )
          .map((c) => asStringOrNull(c.name))
          .filter((n): n is string => n !== null),
      );
      const agentCreateCreatedClause = eventCols.has("command_id")
        ? "OR (event_type = 'thread.created' AND command_id GLOB 'cp-agent-create:*')"
        : "";
      const pinnedExtraEventsStmt = db.prepare(
        `SELECT
           sequence,
           stream_id,
           event_type,
           json_extract(payload_json, '$.activity.kind') AS activity_kind
         FROM orchestration_events
         WHERE aggregate_kind = 'thread'
           AND (
             event_type = 'thread.unpinned'
             ${agentCreateCreatedClause}
             OR event_type IN (
               'thread.settled',
               'thread.session-stop-requested',
               'thread.turn-interrupt-requested'
             )
             OR (
               event_type = 'thread.history-restored'
               AND json_extract(payload_json, '$.event.type') IN (
                 'thread.turn-start-requested',
                 'thread.session-stop-requested',
                 'thread.turn-interrupt-requested'
               )
             )
             OR (
               event_type = 'thread.activity-appended'
               AND json_extract(payload_json, '$.activity.kind') IN (
                 'agent.handoff.fenced',
                 'agent.handoff.held',
                 'agent.handoff.released',
                 'provider.turn.start.failed'
               )
             )
           )`,
      );
      for (const row of pinnedExtraEventsStmt.all() as Array<Record<string, unknown>>) {
        const seq = asNumber(row.sequence);
        const streamId = asStringOrNull(row.stream_id);
        const eventType = asStringOrNull(row.event_type);
        const activityKind = asStringOrNull(row.activity_kind);
        if (!streamId) continue;
        if (
          archivedOrSettledEligible.has(streamId) &&
          eventType === "thread.activity-appended" &&
          (activityKind === "agent.handoff.fenced" ||
            activityKind === "agent.handoff.held" ||
            activityKind === "agent.handoff.released")
        ) {
          pinnedArchivedSeqs.add(seq);
        }
        if (!isLiveOrEventOnly(streamId)) continue;
        if (eventType === "thread.unpinned") {
          const createdSeq = latestCreatedByThread.get(streamId) ?? 0;
          if (seq >= createdSeq) pinnedLiveSeqs.add(seq);
        } else {
          pinnedLiveSeqs.add(seq);
        }
      }

      if (hasTable("orchestration_command_receipts")) {
        const receiptSeqStmt = db.prepare(
          `SELECT e.sequence, e.stream_id, r.command_id, r.accepted_at
           FROM orchestration_command_receipts AS r
           JOIN orchestration_events AS e
             ON e.sequence = r.result_sequence
           WHERE e.aggregate_kind = 'thread'`,
        );
        for (const row of receiptSeqStmt.all() as Array<Record<string, unknown>>) {
          const streamId = asStringOrNull(row.stream_id);
          const commandId = asStringOrNull(row.command_id) ?? "";
          const acceptedAt = asStringOrNull(row.accepted_at) ?? "";
          if (!streamId || !isLiveOrEventOnly(streamId)) continue;
          if (acceptedAt >= cutoffIso || isProtectedCommandReceiptId(commandId)) {
            pinnedLiveSeqs.add(asNumber(row.sequence));
          }
        }
      }

      if (hasTable("projection_thread_messages")) {
        const messageTurnStartsStmt = db.prepare(
          `SELECT e.sequence, e.stream_id
           FROM orchestration_events AS e
           WHERE e.aggregate_kind = 'thread'
             AND e.event_type = 'thread.turn-start-requested'
             AND EXISTS (
               SELECT 1
               FROM projection_thread_messages AS m
               WHERE m.thread_id = e.stream_id
                 AND m.message_id = json_extract(e.payload_json, '$.messageId')
             )`,
        );
        for (const row of messageTurnStartsStmt.all() as Array<Record<string, unknown>>) {
          const streamId = asStringOrNull(row.stream_id);
          if (!streamId || !isLiveOrEventOnly(streamId)) continue;
          pinnedLiveSeqs.add(asNumber(row.sequence));
        }
      }

      const oldEventsStmt = db.prepare(
        `SELECT
           sequence,
           aggregate_kind,
           stream_id,
           occurred_at,
           COALESCE(LENGTH(payload_json), 0) + COALESCE(LENGTH(metadata_json), 0) AS payload_bytes
         FROM orchestration_events
         WHERE occurred_at < ? OR aggregate_kind = 'thread'`,
      );
      for (const row of oldEventsStmt.all(cutoffIso) as Array<Record<string, unknown>>) {
        const seq = asNumber(row.sequence);
        const kind = asStringOrNull(row.aggregate_kind);
        const streamId = asStringOrNull(row.stream_id);
        const occurredAt = asStringOrNull(row.occurred_at) ?? "";
        const payloadBytes = asNumber(row.payload_bytes);
        if (kind !== "thread" || !streamId) {
          if (occurredAt < cutoffIso) pinnedRows += 1;
          continue;
        }
        const isSoftDeleted = softDeletedEligible.has(streamId);
        const isArchived = archivedOrSettledEligible.has(streamId);
        const isLive = liveCandidates.has(streamId);
        const withinHorizon = isSoftDeleted || occurredAt < cutoffIso;
        if (!withinHorizon) continue;

        if (eventOnlyCandidates.has(streamId)) {
          if (
            seq > safeMaxSequence ||
            seq > (eventOnlyCeilingByThread.get(streamId) ?? 0) ||
            pinnedLiveSeqs.has(seq)
          ) {
            pinnedRows += 1;
          } else {
            eligibleRows += 1;
            estimatedPayloadBytesFreed += payloadBytes;
            liveCompactionEligible.add(streamId);
          }
          continue;
        }
        if (pinsByThread.has(streamId) || seq > safeMaxSequence) {
          pinnedRows += 1;
          continue;
        }
        if (isSoftDeleted) {
          if (managerPhasePinnedSequences.has(seq)) {
            pinnedRows += 1;
          } else {
            eligibleRows += 1;
            estimatedPayloadBytesFreed += payloadBytes;
          }
        } else if (isArchived) {
          if (pinnedArchivedSeqs.has(seq)) {
            pinnedRows += 1;
          } else {
            eligibleRows += 1;
            estimatedPayloadBytesFreed += payloadBytes;
          }
        } else if (isLive) {
          if (pinnedLiveSeqs.has(seq)) {
            pinnedRows += 1;
          } else {
            eligibleRows += 1;
            estimatedPayloadBytesFreed += payloadBytes;
            liveCompactionEligible.add(streamId);
          }
        } else {
          pinnedRows += 1;
        }
      }

      tableEstimates.push({
        table: "orchestration_events",
        exists: true,
        totalRows,
        eligibleRows,
        pinnedRows,
        estimatedPayloadBytesFreed,
      });
    } else {
      tableEstimates.push({
        table: "orchestration_events",
        exists: false,
        totalRows: 0,
        eligibleRows: 0,
        pinnedRows: 0,
        estimatedPayloadBytesFreed: 0,
      });
    }

    // 2. orchestration_command_receipts
    if (hasTable("orchestration_command_receipts")) {
      const totalRows = countTableRows("orchestration_command_receipts");
      let eligibleRows = 0;
      let pinnedRows = 0;
      let estimatedPayloadBytesFreed = 0;
      const rows = db
        .prepare(
          `SELECT
             command_id,
             aggregate_kind,
             aggregate_id,
             128 + COALESCE(LENGTH(error), 0) AS payload_bytes
           FROM orchestration_command_receipts
           WHERE accepted_at < ?`,
        )
        .all(cutoffIso) as Array<Record<string, unknown>>;
      for (const row of rows) {
        const commandId = asStringOrNull(row.command_id) ?? "";
        const aggregateKind = asStringOrNull(row.aggregate_kind) ?? "";
        const aggregateId = asStringOrNull(row.aggregate_id) ?? "";
        const bytes = asNumber(row.payload_bytes);
        if (
          aggregateKind !== "thread" ||
          pinsByThread.has(aggregateId) ||
          isProtectedCommandReceiptId(commandId)
        ) {
          pinnedRows += 1;
        } else {
          eligibleRows += 1;
          estimatedPayloadBytesFreed += bytes;
        }
      }
      tableEstimates.push({
        table: "orchestration_command_receipts",
        exists: true,
        totalRows,
        eligibleRows,
        pinnedRows,
        estimatedPayloadBytesFreed,
      });
    } else {
      tableEstimates.push({
        table: "orchestration_command_receipts",
        exists: false,
        totalRows: 0,
        eligibleRows: 0,
        pinnedRows: 0,
        estimatedPayloadBytesFreed: 0,
      });
    }

    // 3. checkpoint_diff_blobs (cleared by migration 077)
    if (hasTable("checkpoint_diff_blobs")) {
      const row = db
        .prepare(
          "SELECT COUNT(*) AS count, COALESCE(SUM(LENGTH(diff)), 0) AS bytes FROM checkpoint_diff_blobs",
        )
        .get() as Record<string, unknown> | undefined;
      const totalRows = asNumber(row?.count);
      const bytes = asNumber(row?.bytes);
      tableEstimates.push({
        table: "checkpoint_diff_blobs",
        exists: true,
        totalRows,
        eligibleRows: totalRows,
        pinnedRows: 0,
        estimatedPayloadBytesFreed: bytes,
      });
    } else {
      tableEstimates.push({
        table: "checkpoint_diff_blobs",
        exists: false,
        totalRows: 0,
        eligibleRows: 0,
        pinnedRows: 0,
        estimatedPayloadBytesFreed: 0,
      });
    }

    // 4. projection_thread_messages
    if (hasTable("projection_thread_messages")) {
      const totalRows = countTableRows("projection_thread_messages");
      let eligibleRows = 0;
      let pinnedRows = 0;
      let estimatedPayloadBytesFreed = 0;

      // Latest assistant message per archived/settled thread (preserved for sidebar notice excerpt).
      const keepArchivedMessages = new Set<string>();
      for (const threadId of archivedOrSettledEligible) {
        const latestAssistant = db
          .prepare(
            `SELECT message_id FROM projection_thread_messages
             WHERE thread_id = ? AND role = 'assistant'
             ORDER BY created_at DESC, message_id DESC LIMIT 1`,
          )
          .get(threadId) as Record<string, unknown> | undefined;
        const msgId = asStringOrNull(latestAssistant?.message_id);
        if (msgId) keepArchivedMessages.add(msgId);
        if (hasTable("projection_turns")) {
          const meta = threadsById.get(threadId);
          const latestTurn = db
            .prepare(
              `SELECT assistant_message_id FROM projection_turns
               WHERE thread_id = ?
               ORDER BY CASE WHEN turn_id = ? THEN 0 ELSE 1 END ASC, row_id DESC LIMIT 1`,
            )
            .get(threadId, meta?.latestTurnId ?? "") as Record<string, unknown> | undefined;
          const turnAssistantMsgId = asStringOrNull(latestTurn?.assistant_message_id);
          if (turnAssistantMsgId) keepArchivedMessages.add(turnAssistantMsgId);
        }
      }

      const rows = db
        .prepare(
          `SELECT
             message_id,
             thread_id,
             created_at,
             COALESCE(LENGTH(text), 0) + COALESCE(LENGTH(attachments_json), 0) AS payload_bytes
           FROM projection_thread_messages`,
        )
        .all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        const msgId = asStringOrNull(row.message_id) ?? "";
        const threadId = asStringOrNull(row.thread_id) ?? "";
        const createdAt = asStringOrNull(row.created_at) ?? "";
        const bytes = asNumber(row.payload_bytes);
        if (softDeletedEligible.has(threadId)) {
          eligibleRows += 1;
          estimatedPayloadBytesFreed += bytes;
        } else if (archivedOrSettledEligible.has(threadId) && createdAt < cutoffIso) {
          if (keepArchivedMessages.has(msgId)) {
            pinnedRows += 1;
          } else {
            eligibleRows += 1;
            estimatedPayloadBytesFreed += bytes;
          }
        } else if (createdAt < cutoffIso && pinsByThread.has(threadId)) {
          pinnedRows += 1;
        }
      }
      tableEstimates.push({
        table: "projection_thread_messages",
        exists: true,
        totalRows,
        eligibleRows,
        pinnedRows,
        estimatedPayloadBytesFreed,
      });
    } else {
      tableEstimates.push({
        table: "projection_thread_messages",
        exists: false,
        totalRows: 0,
        eligibleRows: 0,
        pinnedRows: 0,
        estimatedPayloadBytesFreed: 0,
      });
    }

    // 5. projection_thread_activities
    if (hasTable("projection_thread_activities")) {
      const totalRows = countTableRows("projection_thread_activities");
      let eligibleRows = 0;
      let pinnedRows = 0;
      let estimatedPayloadBytesFreed = 0;

      const resolvedInputKeys = new Set<string>();
      const resolvedRows = db
        .prepare(
          `SELECT thread_id, json_extract(payload_json, '$.requestId') AS request_id
           FROM projection_thread_activities
           WHERE kind = 'user-input.resolved'`,
        )
        .all() as Array<Record<string, unknown>>;
      for (const row of resolvedRows) {
        const tid = asStringOrNull(row.thread_id);
        const rid = asStringOrNull(row.request_id);
        if (tid && rid) resolvedInputKeys.add(`${tid}\0${rid}`);
      }

      const existingMessageKeys = new Set<string>();
      if (hasTable("projection_thread_messages")) {
        const msgRows = db
          .prepare("SELECT thread_id, message_id FROM projection_thread_messages")
          .all() as Array<Record<string, unknown>>;
        for (const row of msgRows) {
          const tid = asStringOrNull(row.thread_id);
          const mid = asStringOrNull(row.message_id);
          if (tid && mid) existingMessageKeys.add(`${tid}\0${mid}`);
        }
      }

      const rows = db
        .prepare(
          `SELECT
             thread_id,
             kind,
             created_at,
             json_extract(payload_json, '$.requestId') AS request_id,
             json_extract(payload_json, '$.messageId') AS message_id,
             COALESCE(LENGTH(summary), 0) + COALESCE(LENGTH(payload_json), 0) AS payload_bytes
           FROM projection_thread_activities`,
        )
        .all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        const threadId = asStringOrNull(row.thread_id) ?? "";
        const kind = asStringOrNull(row.kind) ?? "";
        const createdAt = asStringOrNull(row.created_at) ?? "";
        const reqId = asStringOrNull(row.request_id);
        const msgId = asStringOrNull(row.message_id);
        const bytes = asNumber(row.payload_bytes);

        if (softDeletedEligible.has(threadId)) {
          eligibleRows += 1;
          estimatedPayloadBytesFreed += bytes;
          continue;
        }
        if (createdAt >= cutoffIso) continue;

        const isHandoff =
          kind === "agent.handoff.fenced" ||
          kind === "agent.handoff.held" ||
          kind === "agent.handoff.released";
        const isUnresolvedInput =
          kind === "user-input.requested" &&
          (!reqId || !resolvedInputKeys.has(`${threadId}\0${reqId}`));
        const isLiveSuppressionActivity =
          liveCandidates.has(threadId) &&
          ((kind === "agent-send.dropped" &&
            msgId !== null &&
            existingMessageKeys.has(`${threadId}\0${msgId}`)) ||
            (kind === "provider.turn.start.failed" &&
              reqId !== null &&
              existingMessageKeys.has(`${threadId}\0${reqId}`)));

        if (
          pinsByThread.has(threadId) ||
          isHandoff ||
          isUnresolvedInput ||
          isLiveSuppressionActivity
        ) {
          pinnedRows += 1;
        } else if (archivedOrSettledEligible.has(threadId)) {
          eligibleRows += 1;
          estimatedPayloadBytesFreed += bytes;
        } else if (liveCandidates.has(threadId)) {
          eligibleRows += 1;
          estimatedPayloadBytesFreed += bytes;
          liveCompactionEligible.add(threadId);
        } else {
          pinnedRows += 1;
        }
      }

      tableEstimates.push({
        table: "projection_thread_activities",
        exists: true,
        totalRows,
        eligibleRows,
        pinnedRows,
        estimatedPayloadBytesFreed,
      });
    } else {
      tableEstimates.push({
        table: "projection_thread_activities",
        exists: false,
        totalRows: 0,
        eligibleRows: 0,
        pinnedRows: 0,
        estimatedPayloadBytesFreed: 0,
      });
    }

    // 6. projection_turns
    if (hasTable("projection_turns")) {
      const totalRows = countTableRows("projection_turns");
      let eligibleRows = 0;
      let pinnedRows = 0;
      let estimatedPayloadBytesFreed = 0;

      const keepTurnRowIds = new Set<number>();
      for (const threadId of archivedOrSettledEligible) {
        const meta = threadsById.get(threadId);
        const latestTurn = db
          .prepare(
            `SELECT row_id FROM projection_turns
             WHERE thread_id = ?
             ORDER BY CASE WHEN turn_id = ? THEN 0 ELSE 1 END ASC, row_id DESC LIMIT 1`,
          )
          .get(threadId, meta?.latestTurnId ?? "") as Record<string, unknown> | undefined;
        if (typeof latestTurn?.row_id === "number") keepTurnRowIds.add(latestTurn.row_id);
      }

      const rows = db
        .prepare(
          `SELECT
             row_id,
             thread_id,
             requested_at,
             COALESCE(LENGTH(checkpoint_files_json), 0) AS payload_bytes
           FROM projection_turns`,
        )
        .all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        const rowId = asNumber(row.row_id);
        const threadId = asStringOrNull(row.thread_id) ?? "";
        const requestedAt = asStringOrNull(row.requested_at) ?? "";
        const bytes = asNumber(row.payload_bytes);
        if (softDeletedEligible.has(threadId)) {
          eligibleRows += 1;
          estimatedPayloadBytesFreed += bytes;
        } else if (archivedOrSettledEligible.has(threadId) && requestedAt < cutoffIso) {
          if (keepTurnRowIds.has(rowId)) {
            pinnedRows += 1;
          } else {
            eligibleRows += 1;
            estimatedPayloadBytesFreed += bytes;
          }
        } else if (requestedAt < cutoffIso && pinsByThread.has(threadId)) {
          pinnedRows += 1;
        }
      }
      tableEstimates.push({
        table: "projection_turns",
        exists: true,
        totalRows,
        eligibleRows,
        pinnedRows,
        estimatedPayloadBytesFreed,
      });
    } else {
      tableEstimates.push({
        table: "projection_turns",
        exists: false,
        totalRows: 0,
        eligibleRows: 0,
        pinnedRows: 0,
        estimatedPayloadBytesFreed: 0,
      });
    }

    // 7. projection_thread_proposed_plans
    if (hasTable("projection_thread_proposed_plans")) {
      const totalRows = countTableRows("projection_thread_proposed_plans");
      let eligibleRows = 0;
      let pinnedRows = 0;
      let estimatedPayloadBytesFreed = 0;
      const rows = db
        .prepare(
          "SELECT thread_id, updated_at, COALESCE(LENGTH(plan_markdown), 0) AS payload_bytes FROM projection_thread_proposed_plans",
        )
        .all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        const threadId = asStringOrNull(row.thread_id) ?? "";
        const updatedAt = asStringOrNull(row.updated_at) ?? "";
        const bytes = asNumber(row.payload_bytes);
        if (softDeletedEligible.has(threadId)) {
          eligibleRows += 1;
          estimatedPayloadBytesFreed += bytes;
        } else if (archivedOrSettledEligible.has(threadId) && updatedAt < cutoffIso) {
          eligibleRows += 1;
          estimatedPayloadBytesFreed += bytes;
        } else if (updatedAt < cutoffIso && pinsByThread.has(threadId)) {
          pinnedRows += 1;
        }
      }
      tableEstimates.push({
        table: "projection_thread_proposed_plans",
        exists: true,
        totalRows,
        eligibleRows,
        pinnedRows,
        estimatedPayloadBytesFreed,
      });
    } else {
      tableEstimates.push({
        table: "projection_thread_proposed_plans",
        exists: false,
        totalRows: 0,
        eligibleRows: 0,
        pinnedRows: 0,
        estimatedPayloadBytesFreed: 0,
      });
    }

    // 8. projection_pending_approvals
    if (hasTable("projection_pending_approvals")) {
      const totalRows = countTableRows("projection_pending_approvals");
      let eligibleRows = 0;
      let pinnedRows = 0;
      const rows = db
        .prepare(
          "SELECT thread_id, status, COALESCE(resolved_at, created_at) AS ts FROM projection_pending_approvals",
        )
        .all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        const threadId = asStringOrNull(row.thread_id) ?? "";
        const status = asStringOrNull(row.status) ?? "";
        const ts = asStringOrNull(row.ts) ?? "";
        if (status === "pending") {
          pinnedRows += 1;
        } else if (
          softDeletedEligible.has(threadId) ||
          (archivedOrSettledEligible.has(threadId) && ts < cutoffIso)
        ) {
          eligibleRows += 1;
        } else if (ts < cutoffIso && pinsByThread.has(threadId)) {
          pinnedRows += 1;
        }
      }
      tableEstimates.push({
        table: "projection_pending_approvals",
        exists: true,
        totalRows,
        eligibleRows,
        pinnedRows,
        estimatedPayloadBytesFreed: eligibleRows * 128,
      });
    } else {
      tableEstimates.push({
        table: "projection_pending_approvals",
        exists: false,
        totalRows: 0,
        eligibleRows: 0,
        pinnedRows: 0,
        estimatedPayloadBytesFreed: 0,
      });
    }

    // 9. projection_thread_pull_requests (only removed for soft-deleted threads)
    if (hasTable("projection_thread_pull_requests")) {
      const totalRows = countTableRows("projection_thread_pull_requests");
      let eligibleRows = 0;
      const rows = db
        .prepare("SELECT thread_id FROM projection_thread_pull_requests")
        .all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        const tid = asStringOrNull(row.thread_id) ?? "";
        if (softDeletedEligible.has(tid)) eligibleRows += 1;
      }
      tableEstimates.push({
        table: "projection_thread_pull_requests",
        exists: true,
        totalRows,
        eligibleRows,
        pinnedRows: 0,
        estimatedPayloadBytesFreed: eligibleRows * 256,
      });
    } else {
      tableEstimates.push({
        table: "projection_thread_pull_requests",
        exists: false,
        totalRows: 0,
        eligibleRows: 0,
        pinnedRows: 0,
        estimatedPayloadBytesFreed: 0,
      });
    }

    // 10. projection_thread_sessions (only removed for soft-deleted threads)
    if (hasTable("projection_thread_sessions")) {
      const totalRows = countTableRows("projection_thread_sessions");
      let eligibleRows = 0;
      const rows = db.prepare("SELECT thread_id FROM projection_thread_sessions").all() as Array<
        Record<string, unknown>
      >;
      for (const row of rows) {
        const tid = asStringOrNull(row.thread_id) ?? "";
        if (softDeletedEligible.has(tid)) eligibleRows += 1;
      }
      tableEstimates.push({
        table: "projection_thread_sessions",
        exists: true,
        totalRows,
        eligibleRows,
        pinnedRows: 0,
        estimatedPayloadBytesFreed: eligibleRows * 256,
      });
    } else {
      tableEstimates.push({
        table: "projection_thread_sessions",
        exists: false,
        totalRows: 0,
        eligibleRows: 0,
        pinnedRows: 0,
        estimatedPayloadBytesFreed: 0,
      });
    }

    // 11. projection_threads (only soft-deleted eligible rows are purged)
    if (hasTable("projection_threads")) {
      const totalRows = threadsById.size;
      let pinnedSoftDeleted = 0;
      for (const [tid, meta] of threadsById.entries()) {
        if (meta.deletedAt !== null && meta.deletedAt < cutoffIso && pinsByThread.has(tid)) {
          pinnedSoftDeleted += 1;
        }
      }
      tableEstimates.push({
        table: "projection_threads",
        exists: true,
        totalRows,
        eligibleRows: softDeletedEligible.size,
        pinnedRows: pinnedSoftDeleted,
        estimatedPayloadBytesFreed: softDeletedEligible.size * 512,
      });
    } else {
      tableEstimates.push({
        table: "projection_threads",
        exists: false,
        totalRows: 0,
        eligibleRows: 0,
        pinnedRows: 0,
        estimatedPayloadBytesFreed: 0,
      });
    }

    // 12. provider_session_runtime (full row delete on soft-deleted + importedTranscripts strip on old stopped)
    if (hasTable("provider_session_runtime")) {
      const totalRows = countTableRows("provider_session_runtime");
      let eligibleRows = 0;
      let pinnedRows = 0;
      let estimatedPayloadBytesFreed = 0;
      const rows = db
        .prepare(
          `SELECT
             thread_id,
             status,
             last_seen_at,
             COALESCE(LENGTH(resume_cursor_json), 0) + COALESCE(LENGTH(runtime_payload_json), 0) AS total_bytes,
             CASE
               WHEN runtime_payload_json IS NOT NULL
                 AND json_type(runtime_payload_json, '$.importedTranscripts') IS NOT NULL
               THEN LENGTH(json_extract(runtime_payload_json, '$.importedTranscripts'))
               ELSE 0
             END AS imported_transcripts_bytes
           FROM provider_session_runtime`,
        )
        .all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        const tid = asStringOrNull(row.thread_id) ?? "";
        const status = asStringOrNull(row.status) ?? "";
        const lastSeenAt = asStringOrNull(row.last_seen_at) ?? "";
        const totalBytes = asNumber(row.total_bytes);
        const importedBytes = asNumber(row.imported_transcripts_bytes);
        if (softDeletedEligible.has(tid)) {
          eligibleRows += 1;
          estimatedPayloadBytesFreed += totalBytes;
        } else if (status === "stopped" && lastSeenAt < cutoffIso && importedBytes > 0) {
          if (pinsByThread.has(tid)) {
            pinnedRows += 1;
          } else {
            eligibleRows += 1;
            estimatedPayloadBytesFreed += importedBytes;
            if (liveCandidates.has(tid)) liveCompactionEligible.add(tid);
          }
        }
      }
      tableEstimates.push({
        table: "provider_session_runtime",
        exists: true,
        totalRows,
        eligibleRows,
        pinnedRows,
        estimatedPayloadBytesFreed,
      });
    } else {
      tableEstimates.push({
        table: "provider_session_runtime",
        exists: false,
        totalRows: 0,
        eligibleRows: 0,
        pinnedRows: 0,
        estimatedPayloadBytesFreed: 0,
      });
    }

    // 13. provider_session_rotation
    if (hasTable("provider_session_rotation")) {
      const totalRows = countTableRows("provider_session_rotation");
      let eligibleRows = 0;
      let pinnedRows = 0;
      const rows = db
        .prepare("SELECT thread_id, handoff FROM provider_session_rotation")
        .all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        const tid = asStringOrNull(row.thread_id) ?? "";
        if (row.handoff !== null) {
          pinnedRows += 1;
        } else if (softDeletedEligible.has(tid)) {
          eligibleRows += 1;
        }
      }
      tableEstimates.push({
        table: "provider_session_rotation",
        exists: true,
        totalRows,
        eligibleRows,
        pinnedRows,
        estimatedPayloadBytesFreed: eligibleRows * 256,
      });
    } else {
      tableEstimates.push({
        table: "provider_session_rotation",
        exists: false,
        totalRows: 0,
        eligibleRows: 0,
        pinnedRows: 0,
        estimatedPayloadBytesFreed: 0,
      });
    }

    // 14. auth_sessions
    if (hasTable("auth_sessions")) {
      const totalRows = countTableRows("auth_sessions");
      const eligibleRows = asNumber(
        (
          db
            .prepare(
              `SELECT COUNT(*) AS count FROM auth_sessions
               WHERE (revoked_at IS NOT NULL AND revoked_at < ?) OR expires_at < ?`,
            )
            .get(cutoffIso, computeSessionExpiryCutoffIso(policy.retentionDays, now)) as
            | Record<string, unknown>
            | undefined
        )?.count,
      );
      tableEstimates.push({
        table: "auth_sessions",
        exists: true,
        totalRows,
        eligibleRows,
        pinnedRows: 0,
        estimatedPayloadBytesFreed: eligibleRows * 256,
      });
    } else {
      tableEstimates.push({
        table: "auth_sessions",
        exists: false,
        totalRows: 0,
        eligibleRows: 0,
        pinnedRows: 0,
        estimatedPayloadBytesFreed: 0,
      });
    }

    // 15. auth_pairing_links
    if (hasTable("auth_pairing_links")) {
      const totalRows = countTableRows("auth_pairing_links");
      const eligibleRows = asNumber(
        (
          db
            .prepare(
              `SELECT COUNT(*) AS count FROM auth_pairing_links
               WHERE (revoked_at IS NOT NULL AND revoked_at < ?)
                  OR (consumed_at IS NOT NULL AND consumed_at < ?)
                  OR expires_at < ?`,
            )
            .get(cutoffIso, cutoffIso, cutoffIso) as Record<string, unknown> | undefined
        )?.count,
      );
      tableEstimates.push({
        table: "auth_pairing_links",
        exists: true,
        totalRows,
        eligibleRows,
        pinnedRows: 0,
        estimatedPayloadBytesFreed: eligibleRows * 256,
      });
    } else {
      tableEstimates.push({
        table: "auth_pairing_links",
        exists: false,
        totalRows: 0,
        eligibleRows: 0,
        pinnedRows: 0,
        estimatedPayloadBytesFreed: 0,
      });
    }

    // 16 & 17. manager_phase_claims & manager_phases
    if (hasTable("manager_phases")) {
      const totalPhases = countTableRows("manager_phases");
      const totalClaims = hasTable("manager_phase_claims")
        ? countTableRows("manager_phase_claims")
        : 0;
      const eligiblePhaseIds = new Set<string>();
      let pinnedPhases = 0;

      const openClaimRequestIds = new Set<string>();
      if (hasTable("manager_phase_claims")) {
        const openRows = db
          .prepare(
            "SELECT DISTINCT request_id FROM manager_phase_claims WHERE not_delivered IS NULL",
          )
          .all() as Array<Record<string, unknown>>;
        for (const r of openRows) {
          const rid = asStringOrNull(r.request_id);
          if (rid) openClaimRequestIds.add(rid);
        }
      }

      const phaseColumns = new Set(
        (db.prepare("PRAGMA table_info(manager_phases)").all() as Array<Record<string, unknown>>)
          .map((row) => asStringOrNull(row.name))
          .filter((name): name is string => name !== null),
      );
      const hasLinkedColumns =
        phaseColumns.has("linked_grant") && phaseColumns.has("linked_completed");
      const phaseRows = db
        .prepare(
          `SELECT
             request_id,
             manager_id,
             coordinator_id,
             destination_id,
             trigger_worker_id,
             next_worker_id,
             stopped,
             accepted,
             adopted_at,
             trigger_completed_at,
             ${hasLinkedColumns ? "linked_grant, linked_completed" : "NULL AS linked_grant, NULL AS linked_completed"},
             COALESCE(LENGTH(results_json), 0) + COALESCE(LENGTH(source_json), 0) AS payload_bytes
           FROM manager_phases`,
        )
        .all() as Array<Record<string, unknown>>;
      let phaseBytesFreed = 0;
      for (const row of phaseRows) {
        const reqId = asStringOrNull(row.request_id) ?? "";
        const isTerminal =
          row.stopped !== null || (asNumber(row.accepted) === 1 && row.adopted_at !== null);
        const adoptedAt = asStringOrNull(row.adopted_at);
        const triggerCompletedAt = asStringOrNull(row.trigger_completed_at);
        const terminalTs = adoptedAt ?? triggerCompletedAt;
        // A linked writer that has not completed stays (linkedBacklog reconciles it).
        const linkedWriterOpen = row.linked_grant !== null && row.linked_completed === null;
        if (!isTerminal || openClaimRequestIds.has(reqId) || linkedWriterOpen) {
          pinnedPhases += 1;
          continue;
        }
        if (terminalTs !== null && terminalTs >= cutoffIso) continue;
        const refThreads = [
          asStringOrNull(row.manager_id),
          asStringOrNull(row.coordinator_id),
          asStringOrNull(row.destination_id),
          asStringOrNull(row.trigger_worker_id),
          asStringOrNull(row.next_worker_id),
        ].filter((id): id is string => id !== null);
        const hasActiveOrPinnedRef = refThreads.some((tid) => {
          if (pinsByThread.has(tid)) return true;
          const meta = threadsById.get(tid);
          return (
            meta !== undefined &&
            meta.deletedAt === null &&
            meta.archivedAt === null &&
            meta.settledAt === null
          );
        });
        if (hasActiveOrPinnedRef) {
          pinnedPhases += 1;
        } else if (
          terminalTs === null &&
          refThreads.some((tid) => {
            const meta = threadsById.get(tid);
            return meta !== undefined && meta.updatedAt !== null && meta.updatedAt >= cutoffIso;
          })
        ) {
          // Null-timestamp stopped phase waits out retentionDays based on referenced thread updated_at.
          continue;
        } else {
          eligiblePhaseIds.add(reqId);
          phaseBytesFreed += asNumber(row.payload_bytes);
        }
      }

      let eligibleClaims = 0;
      let pinnedClaims = 0;
      if (hasTable("manager_phase_claims")) {
        const claimRows = db
          .prepare("SELECT request_id, not_delivered FROM manager_phase_claims")
          .all() as Array<Record<string, unknown>>;
        for (const r of claimRows) {
          const rid = asStringOrNull(r.request_id) ?? "";
          if (r.not_delivered === null) {
            pinnedClaims += 1;
          } else if (eligiblePhaseIds.has(rid)) {
            eligibleClaims += 1;
          }
        }
      }

      tableEstimates.push({
        table: "manager_phase_claims",
        exists: hasTable("manager_phase_claims"),
        totalRows: totalClaims,
        eligibleRows: eligibleClaims,
        pinnedRows: pinnedClaims,
        estimatedPayloadBytesFreed: eligibleClaims * 192,
      });
      tableEstimates.push({
        table: "manager_phases",
        exists: true,
        totalRows: totalPhases,
        eligibleRows: eligiblePhaseIds.size,
        pinnedRows: pinnedPhases,
        estimatedPayloadBytesFreed: phaseBytesFreed,
      });
    } else {
      tableEstimates.push({
        table: "manager_phase_claims",
        exists: hasTable("manager_phase_claims"),
        totalRows: 0,
        eligibleRows: 0,
        pinnedRows: 0,
        estimatedPayloadBytesFreed: 0,
      });
      tableEstimates.push({
        table: "manager_phases",
        exists: false,
        totalRows: 0,
        eligibleRows: 0,
        pinnedRows: 0,
        estimatedPayloadBytesFreed: 0,
      });
    }

    // Provider history index coverage analysis for eligible threads
    const eligibleThreadIds = new Set<string>([
      ...softDeletedEligible,
      ...archivedOrSettledEligible,
      ...liveCompactionEligible,
    ]);
    let threadsWithResolvableProviderSession = 0;
    let threadsFallingBackToSyntheticSession = 0;
    let threadsMissingProviderMetadata = 0;

    const runtimeByThread = new Map<
      string,
      { readonly providerName: string | null; readonly resumeCursorJson: string | null }
    >();
    if (hasTable("provider_session_runtime")) {
      const rows = db
        .prepare(
          "SELECT thread_id, provider_name, resume_cursor_json FROM provider_session_runtime",
        )
        .all() as Array<Record<string, unknown>>;
      for (const r of rows) {
        const tid = asStringOrNull(r.thread_id);
        if (tid) {
          runtimeByThread.set(tid, {
            providerName: asStringOrNull(r.provider_name),
            resumeCursorJson: asStringOrNull(r.resume_cursor_json),
          });
        }
      }
    }

    const sessionByThread = new Map<
      string,
      {
        readonly providerName: string | null;
        readonly providerSessionId: string | null;
        readonly providerThreadId: string | null;
      }
    >();
    if (hasTable("projection_thread_sessions")) {
      const rows = db
        .prepare(
          "SELECT thread_id, provider_name, provider_session_id, provider_thread_id FROM projection_thread_sessions",
        )
        .all() as Array<Record<string, unknown>>;
      for (const r of rows) {
        const tid = asStringOrNull(r.thread_id);
        if (tid) {
          sessionByThread.set(tid, {
            providerName: asStringOrNull(r.provider_name),
            providerSessionId: asStringOrNull(r.provider_session_id),
            providerThreadId: asStringOrNull(r.provider_thread_id),
          });
        }
      }
    }

    const rotationKeyByThread = new Map<string, string>();
    if (hasTable("provider_session_rotation")) {
      const rows = db
        .prepare("SELECT thread_id, session_key FROM provider_session_rotation")
        .all() as Array<Record<string, unknown>>;
      for (const r of rows) {
        const tid = asStringOrNull(r.thread_id);
        const key = asStringOrNull(r.session_key);
        if (tid && key) rotationKeyByThread.set(tid, key);
      }
    }

    for (const tid of eligibleThreadIds) {
      const runtime = runtimeByThread.get(tid);
      const session = sessionByThread.get(tid);
      const providerName = runtime?.providerName ?? session?.providerName ?? null;
      const providerSessionId =
        extractProviderSessionIdFromCursor(runtime?.resumeCursorJson) ??
        session?.providerSessionId ??
        session?.providerThreadId ??
        rotationKeyByThread.get(tid) ??
        null;
      if (!providerName && !providerSessionId) {
        threadsMissingProviderMetadata += 1;
        threadsFallingBackToSyntheticSession += 1;
      } else if (providerSessionId) {
        threadsWithResolvableProviderSession += 1;
      } else {
        threadsFallingBackToSyntheticSession += 1;
      }
    }

    const existingHistoryRows = hasTable("thread_provider_history_index")
      ? countTableRows("thread_provider_history_index")
      : 0;

    // Totals & drain plan
    const totalEligibleRows = tableEstimates.reduce((acc, t) => acc + t.eligibleRows, 0);
    const totalPinnedRows = tableEstimates.reduce((acc, t) => acc + t.pinnedRows, 0);
    const estimatedPayloadBytesFreed = tableEstimates.reduce(
      (acc, t) => acc + t.estimatedPayloadBytesFreed,
      0,
    );

    // A drain runs in backlog mode, so it deletes backlogBatchRows per statement.
    const estimatedDeleteBatches = Math.ceil(totalEligibleRows / policy.backlogBatchRows);
    const estimatedThreadBatches = Math.ceil(eligibleThreadIds.size / policy.threadBatchSize);
    const estimatedTicks = Math.max(
      estimatedDeleteBatches > 0 ? 1 : 0,
      Math.ceil(Math.max(estimatedDeleteBatches, estimatedThreadBatches) / 4),
    );

    const projectedFreelistBytes = freelistBytes + estimatedPayloadBytesFreed;
    const projectedFreelistRatio =
      totalPageBytes > 0 ? Math.min(1, projectedFreelistBytes / totalPageBytes) : 0;
    const requiresAutoVacuumMigration = autoVacuumMode !== 2 && autoVacuumMigratedAt === null;
    // Mirrors DatabaseRetention.runSweep's full VACUUM gates, evaluated as of the
    // drained state: only when auto_vacuum is not INCREMENTAL yet, never above the
    // live-size limit, never while provider work is active, and only with room for
    // (live + WAL) x multiplier on the database filesystem and SQLite's temp dir.
    const projectedLiveBytesAfterDrain = Math.max(
      pageSize,
      estimatedLiveBytes - estimatedPayloadBytesFreed,
    );
    const wantsFullVacuum =
      autoVacuumMode !== 2 &&
      (requiresAutoVacuumMigration ||
        (projectedFreelistRatio >= policy.vacuumFreelistRatioThreshold &&
          projectedFreelistBytes >= policy.vacuumFreelistMinBytes));
    const diskCheck = checkFullVacuumDiskSpace({
      dbPath,
      liveBytes: projectedLiveBytesAfterDrain,
      walBytes: walFileBytes,
      multiplier: policy.minFreeDiskMultiplier,
    });
    const estimatedVacuumRequiredFreeBytes = diskCheck.requiredFreeBytes;
    const freeDiskBytes = diskCheck.dbFreeBytes ?? computeFreeDiskBytes(dbPath);
    const vacuumSafeOnFreeDisk = diskCheck.skippedReason === null;
    let fullVacuumSkippedReason: string | null = null;
    if (!wantsFullVacuum) {
      fullVacuumSkippedReason = "not_needed";
    } else if (projectedLiveBytesAfterDrain > policy.fullVacuumMaxLiveBytes) {
      fullVacuumSkippedReason = "live_bytes_exceed_full_vacuum_limit";
    } else if (activeProviderWork > 0) {
      fullVacuumSkippedReason = "active_sessions_in_progress";
    } else if (blockedReasons.length > 0) {
      fullVacuumSkippedReason = `blocked:${blockedReasons[0]}`;
    } else if (diskCheck.skippedReason !== null) {
      fullVacuumSkippedReason = diskCheck.skippedReason;
    }
    const wouldTriggerFullVacuum = fullVacuumSkippedReason === null;
    const estimatedIncrementalVacuumBatches =
      pageSize > 0
        ? Math.ceil(projectedFreelistBytes / pageSize / policy.incrementalVacuumPages)
        : 0;

    const untouchedThreads = Math.max(
      0,
      threadsById.size -
        pinsByThread.size -
        softDeletedEligible.size -
        archivedOrSettledEligible.size -
        [...liveCompactionEligible].filter((threadId) => !pinsByThread.has(threadId)).length,
    );

    return {
      policy: {
        enabled: policy.enabled,
        retentionDays: policy.retentionDays,
        cutoffIso,
        batchRows: policy.batchRows,
        backlogBatchRows: policy.backlogBatchRows,
        threadBatchSize: policy.threadBatchSize,
        batchPauseMs: policy.batchPauseMs,
        tickBudgetMs: policy.tickBudgetMs,
        sweepIntervalMs: policy.sweepIntervalMs,
        backlogSweepIntervalMs: policy.backlogSweepIntervalMs,
        fullVacuumMaxLiveBytes: policy.fullVacuumMaxLiveBytes,
      },
      preflight: {
        dbPath,
        baseDir,
        walPresent,
        inspectionMode,
        schemaHasMigration077,
        blocked: blockedReasons.length > 0,
        blockedReasons,
        prunedThroughSequence,
        safeMaxSequence,
        cleanupSequence,
        missingProjectors,
        freeDiskBytes,
        tempDir: diskCheck.tempDir,
        tempDirFreeBytes: diskCheck.tempFreeBytes,
        estimatedVacuumRequiredFreeBytes,
        vacuumSafeOnFreeDisk,
        activeProviderWork,
      },
      storageBefore: {
        dbFileBytes,
        walFileBytes,
        shmFileBytes,
        pageSize,
        pageCount,
        freelistCount,
        freelistBytes,
        freelistRatio,
        autoVacuumMode,
        autoVacuumModeName: autoVacuumModeName(autoVacuumMode),
        estimatedLiveBytes,
      },
      tables: tableEstimates,
      totals: {
        totalEligibleRows,
        totalPinnedRows,
        estimatedPayloadBytesFreed,
      },
      pinReasons: pinReasonCounts,
      threadSummary: {
        totalThreads: threadsById.size,
        pinnedThreads: pinsByThread.size,
        softDeletedEligibleThreads: softDeletedEligible.size,
        archivedOrSettledEligibleThreads: archivedOrSettledEligible.size,
        liveCompactionEligibleThreads: liveCompactionEligible.size,
        untouchedThreads,
      },
      providerHistoryIndex: {
        tableExists: hasTable("thread_provider_history_index"),
        existingRows: existingHistoryRows,
        threadsWithResolvableProviderSession,
        threadsFallingBackToSyntheticSession,
        threadsMissingProviderMetadata,
        estimatedNewSegmentsToUpsert: eligibleThreadIds.size,
      },
      drainPlan: {
        estimatedDeleteBatches,
        estimatedThreadBatches,
        estimatedTicks,
        estimatedDrainSeconds: Math.ceil(
          (estimatedTicks * (policy.backlogSweepIntervalMs + policy.tickBudgetMs)) / 1000,
        ),
        requiresAutoVacuumMigration,
        projectedLiveBytesAfterDrain,
        wouldTriggerFullVacuum,
        fullVacuumSkippedReason,
        estimatedIncrementalVacuumBatches,
        recommendedWalCheckpointMode: wouldTriggerFullVacuum ? "TRUNCATE" : "PASSIVE",
      },
    };
  } finally {
    db.close();
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"] as const;
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return idx === 0 ? `${Math.round(value)} B` : `${value.toFixed(2)} ${units[idx]}`;
}

export function formatDatabaseRetentionDryRunReport(report: DatabaseRetentionDryRunReport): string {
  const lines: Array<string> = [
    "Database Retention Dry-Run Report (read-only)",
    `Database: ${report.preflight.dbPath}`,
    `Inspection mode: ${report.preflight.inspectionMode} (wal_present=${report.preflight.walPresent ? "yes" : "no"})`,
    `Retention window: ${report.policy.retentionDays} days (cutoff: ${report.policy.cutoffIso})`,
    `Schema migration 077 present: ${report.preflight.schemaHasMigration077 ? "yes" : "no"}`,
    `Preflight status: ${report.preflight.blocked ? `BLOCKED (${report.preflight.blockedReasons.join(", ")})` : "OK"}`,
    `Watermarks: pruned_through=${report.preflight.prunedThroughSequence}, safe_max=${report.preflight.safeMaxSequence}, attachment_cleanup=${report.preflight.cleanupSequence}`,
    "",
    "Storage before:",
    `  db file: ${formatBytes(report.storageBefore.dbFileBytes)} (wal: ${formatBytes(report.storageBefore.walFileBytes)}, shm: ${formatBytes(report.storageBefore.shmFileBytes)})`,
    `  pages: ${report.storageBefore.pageCount} x ${report.storageBefore.pageSize} B, freelist: ${report.storageBefore.freelistCount} (${formatBytes(report.storageBefore.freelistBytes)}, ${(report.storageBefore.freelistRatio * 100).toFixed(1)}%)`,
    `  auto_vacuum: ${report.storageBefore.autoVacuumModeName} (${report.storageBefore.autoVacuumMode})`,
    `  free disk: ${report.preflight.freeDiskBytes === null ? "unknown" : formatBytes(report.preflight.freeDiskBytes)}, temp dir ${report.preflight.tempDir}: ${report.preflight.tempDirFreeBytes === null ? "unknown" : formatBytes(report.preflight.tempDirFreeBytes)} (VACUUM requires >= ${formatBytes(report.preflight.estimatedVacuumRequiredFreeBytes)} on each, safe: ${report.preflight.vacuumSafeOnFreeDisk ? "yes" : "no"})`,
    `  active provider sessions or turns: ${report.preflight.activeProviderWork}`,
    "",
    "Threads:",
    `  total=${report.threadSummary.totalThreads}, pinned=${report.threadSummary.pinnedThreads}, soft_deleted_eligible=${report.threadSummary.softDeletedEligibleThreads}, archived_or_settled_eligible=${report.threadSummary.archivedOrSettledEligibleThreads}, live_compaction_eligible=${report.threadSummary.liveCompactionEligibleThreads}, untouched=${report.threadSummary.untouchedThreads}`,
  ];

  const pinEntries = Object.entries(report.pinReasons).sort((a, b) => b[1] - a[1]);
  if (pinEntries.length > 0) {
    lines.push("Pin reasons:");
    for (const [reason, count] of pinEntries) {
      lines.push(`  ${reason}: ${count}`);
    }
  }

  lines.push("");
  lines.push("Per-table estimate:");
  for (const t of report.tables) {
    if (!t.exists) continue;
    lines.push(
      `  ${t.table}: total=${t.totalRows}, eligible=${t.eligibleRows}, pinned=${t.pinnedRows}, est_payload_freed=${formatBytes(t.estimatedPayloadBytesFreed)}`,
    );
  }
  lines.push(
    `Totals: eligible_rows=${report.totals.totalEligibleRows}, pinned_rows=${report.totals.totalPinnedRows}, est_payload_freed=${formatBytes(report.totals.estimatedPayloadBytesFreed)}`,
  );
  lines.push("");
  lines.push("Provider history index coverage:");
  lines.push(
    `  table_exists=${report.providerHistoryIndex.tableExists}, existing_rows=${report.providerHistoryIndex.existingRows}, resolvable_provider_sessions=${report.providerHistoryIndex.threadsWithResolvableProviderSession}, synthetic_fallback=${report.providerHistoryIndex.threadsFallingBackToSyntheticSession}, missing_metadata=${report.providerHistoryIndex.threadsMissingProviderMetadata}, est_upserts=${report.providerHistoryIndex.estimatedNewSegmentsToUpsert}`,
  );
  lines.push("");
  lines.push("Drain plan:");
  lines.push(
    `  delete_batches=${report.drainPlan.estimatedDeleteBatches} (backlog_batch_rows=${report.policy.backlogBatchRows}), thread_batches=${report.drainPlan.estimatedThreadBatches} (thread_batch=${report.policy.threadBatchSize}), est_ticks=${report.drainPlan.estimatedTicks}, est_drain=${report.drainPlan.estimatedDrainSeconds}s`,
  );
  lines.push(
    `  requires_auto_vacuum_migration=${report.drainPlan.requiresAutoVacuumMigration}, projected_live_after_drain=${formatBytes(report.drainPlan.projectedLiveBytesAfterDrain)}, would_trigger_full_vacuum=${report.drainPlan.wouldTriggerFullVacuum}${report.drainPlan.fullVacuumSkippedReason === null ? "" : ` (skipped: ${report.drainPlan.fullVacuumSkippedReason})`}, est_incremental_vacuum_batches=${report.drainPlan.estimatedIncrementalVacuumBatches}, wal_checkpoint=${report.drainPlan.recommendedWalCheckpointMode}`,
  );

  return lines.join("\n");
}
