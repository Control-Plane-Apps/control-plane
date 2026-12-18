// @effect-diagnostics nodeBuiltinImport:off - read-only dry-run opens SQLite directly via node:sqlite with { readOnly: true }.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as DateTime from "effect/DateTime";

import { ORCHESTRATION_PROJECTOR_NAMES } from "../orchestration/Layers/ProjectionPipeline.ts";
import {
  checkServiceUpdateHold,
  computeFreeDiskBytes,
  isProtectedCommandReceiptId,
} from "./DatabaseRetention.ts";
import {
  computeRetentionCutoffIso,
  DEFAULT_DATABASE_RETENTION_DAYS,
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
    readonly threadBatchSize: number;
    readonly batchPauseMs: number;
    readonly tickBudgetMs: number;
    readonly sweepIntervalMs: number;
  };
  readonly preflight: {
    readonly dbPath: string;
    readonly baseDir: string | null;
    readonly schemaHasMigration077: boolean;
    readonly blocked: boolean;
    readonly blockedReasons: ReadonlyArray<string>;
    readonly prunedThroughSequence: number;
    readonly safeMaxSequence: number;
    readonly cleanupSequence: number;
    readonly missingProjectors: ReadonlyArray<string>;
    readonly freeDiskBytes: number | null;
    readonly estimatedVacuumRequiredFreeBytes: number;
    readonly vacuumSafeOnFreeDisk: boolean;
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
    readonly requiresAutoVacuumMigration: boolean;
    readonly wouldTriggerFullVacuum: boolean;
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
  const walFileBytes = fileSizeOrZero(`${dbPath}-wal`);
  const shmFileBytes = fileSizeOrZero(`${dbPath}-shm`);

  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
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
              "SELECT COUNT(*) AS count FROM project_move_receipts WHERE phase IN ('staging', 'active')",
            )
            .get() as Record<string, unknown> | undefined
        )?.count,
      );
      if (count > 0) blockedReasons.push("active_project_move_receipt");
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
    if (hasTable("agent_admission")) {
      const rows = db.prepare("SELECT thread_id FROM agent_admission").all() as Array<
        Record<string, unknown>
      >;
      for (const row of rows) addPin(asStringOrNull(row.thread_id), "agent_admission");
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

    interface ThreadMeta {
      readonly threadId: string;
      readonly worktreePath: string | null;
      readonly deletedAt: string | null;
      readonly archivedAt: string | null;
      readonly settledAt: string | null;
      readonly latestTurnId: string | null;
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
             ${hasLatestTurnId ? "latest_turn_id" : "NULL AS latest_turn_id"}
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

    for (const [threadId, meta] of threadsById.entries()) {
      if (pinsByThread.has(threadId)) continue;
      if (meta.deletedAt !== null) {
        if (meta.deletedAt < cutoffIso) {
          softDeletedEligible.add(threadId);
        }
      } else if (
        (meta.archivedAt !== null && meta.archivedAt < cutoffIso) ||
        (meta.settledAt !== null && meta.settledAt < cutoffIso)
      ) {
        archivedOrSettledEligible.add(threadId);
      } else if (meta.archivedAt === null && meta.settledAt === null) {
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

      // Compute pinned structural sequences per live thread.
      const pinnedLiveSeqs = new Set<number>(managerPhasePinnedSequences);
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
      for (const row of latestStructuralStmt.all() as Array<Record<string, unknown>>) {
        const streamId = asStringOrNull(row.stream_id);
        if (!streamId || !liveCandidates.has(streamId)) continue;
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

      const unpinnedAndHandoffStmt = db.prepare(
        `SELECT sequence, stream_id, event_type
         FROM orchestration_events
         WHERE aggregate_kind = 'thread'
           AND (
             event_type = 'thread.unpinned'
             OR (
               event_type = 'thread.activity-appended'
               AND json_extract(payload_json, '$.activity.kind') IN (
                 'agent.handoff.fenced',
                 'agent.handoff.held',
                 'agent.handoff.released'
               )
             )
           )`,
      );
      for (const row of unpinnedAndHandoffStmt.all() as Array<Record<string, unknown>>) {
        const seq = asNumber(row.sequence);
        const streamId = asStringOrNull(row.stream_id);
        const eventType = asStringOrNull(row.event_type);
        if (!streamId || !liveCandidates.has(streamId)) continue;
        if (eventType === "thread.unpinned") {
          const createdSeq = latestCreatedByThread.get(streamId) ?? 0;
          if (seq >= createdSeq) pinnedLiveSeqs.add(seq);
        } else {
          pinnedLiveSeqs.add(seq);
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
          if (managerPhasePinnedSequences.has(seq)) {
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

      const rows = db
        .prepare(
          `SELECT
             thread_id,
             kind,
             created_at,
             json_extract(payload_json, '$.requestId') AS request_id,
             COALESCE(LENGTH(summary), 0) + COALESCE(LENGTH(payload_json), 0) AS payload_bytes
           FROM projection_thread_activities`,
        )
        .all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        const threadId = asStringOrNull(row.thread_id) ?? "";
        const kind = asStringOrNull(row.kind) ?? "";
        const createdAt = asStringOrNull(row.created_at) ?? "";
        const reqId = asStringOrNull(row.request_id);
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

        if (pinsByThread.has(threadId) || isHandoff || isUnresolvedInput) {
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
            .get(cutoffIso, cutoffIso) as Record<string, unknown> | undefined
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
             COALESCE(LENGTH(results_json), 0) + COALESCE(LENGTH(source_json), 0) AS payload_bytes
           FROM manager_phases`,
        )
        .all() as Array<Record<string, unknown>>;
      let phaseBytesFreed = 0;
      for (const row of phaseRows) {
        const reqId = asStringOrNull(row.request_id) ?? "";
        const isTerminal =
          row.stopped !== null || (asNumber(row.accepted) === 1 && row.adopted_at !== null);
        const terminalTs =
          asStringOrNull(row.adopted_at) ??
          asStringOrNull(row.trigger_completed_at) ??
          "1970-01-01T00:00:00.000Z";
        if (!isTerminal || openClaimRequestIds.has(reqId)) {
          pinnedPhases += 1;
          continue;
        }
        if (terminalTs >= cutoffIso) continue;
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

    const estimatedDeleteBatches = Math.ceil(totalEligibleRows / policy.batchRows);
    const estimatedThreadBatches = Math.ceil(eligibleThreadIds.size / policy.threadBatchSize);
    const estimatedTicks = Math.max(
      estimatedDeleteBatches > 0 ? 1 : 0,
      Math.ceil(Math.max(estimatedDeleteBatches, estimatedThreadBatches) / 4),
    );

    const projectedFreelistBytes = freelistBytes + estimatedPayloadBytesFreed;
    const projectedFreelistRatio =
      totalPageBytes > 0 ? Math.min(1, projectedFreelistBytes / totalPageBytes) : 0;
    const requiresAutoVacuumMigration = autoVacuumMode !== 2 && autoVacuumMigratedAt === null;
    const wouldTriggerFullVacuum =
      requiresAutoVacuumMigration ||
      (projectedFreelistRatio >= policy.vacuumFreelistRatioThreshold &&
        projectedFreelistBytes >= policy.vacuumFreelistMinBytes);
    const estimatedVacuumRequiredFreeBytes = Math.ceil(
      estimatedLiveBytes * policy.minFreeDiskMultiplier,
    );
    const freeDiskBytes = computeFreeDiskBytes(dbPath);
    const vacuumSafeOnFreeDisk =
      freeDiskBytes !== null && freeDiskBytes >= estimatedVacuumRequiredFreeBytes;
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
        liveCompactionEligible.size,
    );

    return {
      policy: {
        enabled: policy.enabled,
        retentionDays: policy.retentionDays,
        cutoffIso,
        batchRows: policy.batchRows,
        threadBatchSize: policy.threadBatchSize,
        batchPauseMs: policy.batchPauseMs,
        tickBudgetMs: policy.tickBudgetMs,
        sweepIntervalMs: policy.sweepIntervalMs,
      },
      preflight: {
        dbPath,
        baseDir,
        schemaHasMigration077,
        blocked: blockedReasons.length > 0,
        blockedReasons,
        prunedThroughSequence,
        safeMaxSequence,
        cleanupSequence,
        missingProjectors,
        freeDiskBytes,
        estimatedVacuumRequiredFreeBytes,
        vacuumSafeOnFreeDisk,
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
        requiresAutoVacuumMigration,
        wouldTriggerFullVacuum,
        estimatedIncrementalVacuumBatches,
        recommendedWalCheckpointMode: estimatedTicks <= 1 ? "TRUNCATE" : "PASSIVE",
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
    `Retention window: ${report.policy.retentionDays} days (cutoff: ${report.policy.cutoffIso})`,
    `Schema migration 077 present: ${report.preflight.schemaHasMigration077 ? "yes" : "no"}`,
    `Preflight status: ${report.preflight.blocked ? `BLOCKED (${report.preflight.blockedReasons.join(", ")})` : "OK"}`,
    `Watermarks: pruned_through=${report.preflight.prunedThroughSequence}, safe_max=${report.preflight.safeMaxSequence}, attachment_cleanup=${report.preflight.cleanupSequence}`,
    "",
    "Storage before:",
    `  db file: ${formatBytes(report.storageBefore.dbFileBytes)} (wal: ${formatBytes(report.storageBefore.walFileBytes)}, shm: ${formatBytes(report.storageBefore.shmFileBytes)})`,
    `  pages: ${report.storageBefore.pageCount} x ${report.storageBefore.pageSize} B, freelist: ${report.storageBefore.freelistCount} (${formatBytes(report.storageBefore.freelistBytes)}, ${(report.storageBefore.freelistRatio * 100).toFixed(1)}%)`,
    `  auto_vacuum: ${report.storageBefore.autoVacuumModeName} (${report.storageBefore.autoVacuumMode})`,
    `  free disk: ${report.preflight.freeDiskBytes === null ? "unknown" : formatBytes(report.preflight.freeDiskBytes)} (VACUUM requires >= ${formatBytes(report.preflight.estimatedVacuumRequiredFreeBytes)}, safe: ${report.preflight.vacuumSafeOnFreeDisk ? "yes" : "no"})`,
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
    `  delete_batches=${report.drainPlan.estimatedDeleteBatches} (batch_rows=${report.policy.batchRows}), thread_batches=${report.drainPlan.estimatedThreadBatches} (thread_batch=${report.policy.threadBatchSize}), est_ticks=${report.drainPlan.estimatedTicks}`,
  );
  lines.push(
    `  requires_auto_vacuum_migration=${report.drainPlan.requiresAutoVacuumMigration}, would_trigger_full_vacuum=${report.drainPlan.wouldTriggerFullVacuum}, est_incremental_vacuum_batches=${report.drainPlan.estimatedIncrementalVacuumBatches}, wal_checkpoint=${report.drainPlan.recommendedWalCheckpointMode}`,
  );

  return lines.join("\n");
}
