import * as DateTime from "effect/DateTime";

export interface DatabaseRetentionPolicy {
  readonly enabled: boolean;
  readonly retentionDays: number;
  /** Rows per statement once the backlog is drained (steady state). */
  readonly batchRows: number;
  /**
   * Rows per batch while a backlog is draining (the previous sweep left rows to
   * delete). Larger batches clear a months-long backlog in hours instead of days;
   * each statement still stays short enough to interleave with the server's writes.
   */
  readonly backlogBatchRows: number;
  readonly threadBatchSize: number;
  readonly batchPauseMs: number;
  readonly tickBudgetMs: number;
  readonly sweepIntervalMs: number;
  /** Shortest rest between sweeps while a backlog is still draining (a sweep deleted rows and left more). */
  readonly backlogSweepIntervalMs: number;
  readonly vacuumFreelistRatioThreshold: number;
  readonly vacuumFreelistMinBytes: number;
  readonly incrementalVacuumPages: number;
  readonly minFreeDiskMultiplier: number;
  /**
   * Largest live (non-free) database size for which the one-time full VACUUM that
   * switches auto_vacuum to INCREMENTAL may run. Above it the full VACUUM is skipped
   * and freed pages are reused in place instead.
   */
  readonly fullVacuumMaxLiveBytes: number;
}

export const DEFAULT_DATABASE_RETENTION_DAYS = 5;

/**
 * Days an expired session row is kept however short retention is set, because a
 * paired device can still come back in that time (auth/deviceSession.ts).
 */
export const DEVICE_SESSION_GRACE_DAYS = 5;

/**
 * Upper bound for any batch size. Batches are bound as one SQL parameter per row and
 * SQLite allows at most 32766 parameters per statement.
 */
export const MAX_DATABASE_RETENTION_BATCH_ROWS = 30_000;

const clampBatchRows = (value: number) =>
  Math.min(MAX_DATABASE_RETENTION_BATCH_ROWS, Math.max(1, Math.floor(value)));

export const DEFAULT_DATABASE_RETENTION_POLICY: DatabaseRetentionPolicy = {
  enabled: true,
  retentionDays: DEFAULT_DATABASE_RETENTION_DAYS,
  batchRows: 500,
  backlogBatchRows: 2_000,
  threadBatchSize: 25,
  batchPauseMs: 50,
  tickBudgetMs: 500,
  sweepIntervalMs: 5 * 60 * 1000,
  backlogSweepIntervalMs: 15_000,
  vacuumFreelistRatioThreshold: 0.5,
  vacuumFreelistMinBytes: 512 * 1024 * 1024,
  incrementalVacuumPages: 2000,
  minFreeDiskMultiplier: 3,
  fullVacuumMaxLiveBytes: 2 * 1024 * 1024 * 1024,
};

export function resolveDatabaseRetentionPolicy(
  overrides?: Partial<DatabaseRetentionPolicy> | undefined,
): DatabaseRetentionPolicy {
  const merged = {
    ...DEFAULT_DATABASE_RETENTION_POLICY,
    ...overrides,
  };
  return {
    enabled: Boolean(merged.enabled),
    retentionDays: Math.max(1, Math.floor(merged.retentionDays)),
    batchRows: clampBatchRows(merged.batchRows),
    backlogBatchRows: clampBatchRows(merged.backlogBatchRows),
    threadBatchSize: Math.max(1, Math.floor(merged.threadBatchSize)),
    batchPauseMs: Math.max(0, Math.floor(merged.batchPauseMs)),
    tickBudgetMs: Math.max(1, Math.floor(merged.tickBudgetMs)),
    sweepIntervalMs: Math.max(1_000, Math.floor(merged.sweepIntervalMs)),
    backlogSweepIntervalMs: Math.max(250, Math.floor(merged.backlogSweepIntervalMs)),
    vacuumFreelistRatioThreshold: Math.min(1, Math.max(0.01, merged.vacuumFreelistRatioThreshold)),
    vacuumFreelistMinBytes: Math.max(0, Math.floor(merged.vacuumFreelistMinBytes)),
    incrementalVacuumPages: Math.max(1, Math.floor(merged.incrementalVacuumPages)),
    minFreeDiskMultiplier: Math.max(1, merged.minFreeDiskMultiplier),
    fullVacuumMaxLiveBytes: Math.max(0, Math.floor(merged.fullVacuumMaxLiveBytes)),
  };
}

export function computeRetentionCutoffIso(
  retentionDays: number,
  now?: Date | DateTime.Utc | undefined,
): string {
  const days = Math.max(1, Math.floor(retentionDays));
  const nowUtc =
    now === undefined
      ? DateTime.nowUnsafe()
      : DateTime.isDateTime(now)
        ? now
        : DateTime.makeUnsafe(now.getTime());
  return DateTime.formatIso(DateTime.subtract(nowUtc, { days }));
}

/** Session rows that expired before this can go: past retention and past the device grace. */
export function computeSessionExpiryCutoffIso(retentionDays: number, now?: Date | DateTime.Utc) {
  return computeRetentionCutoffIso(Math.max(retentionDays, DEVICE_SESSION_GRACE_DAYS), now);
}

/**
 * Pin reasons that only say a thread is busy or long-lived (an always-on coordinator,
 * a running session). A thread pinned for these reasons alone keeps its projections
 * untouched, but its old raw orchestration_events are still compacted below its
 * latest turn. Without this, an always-on coordinator keeps every event it ever
 * wrote and the database grows without bound.
 */
export const EVENT_COMPACTABLE_PIN_REASONS: ReadonlySet<string> = new Set([
  "active_session",
  "active_runtime",
  "active_coordinator",
]);

export function allowsPinnedEventCompaction(reasons: Iterable<string>): boolean {
  let any = false;
  for (const reason of reasons) {
    if (!EVENT_COMPACTABLE_PIN_REASONS.has(reason)) return false;
    any = true;
  }
  return any;
}

/**
 * Highest sequence that may be compacted on an event-compactable pinned thread:
 * strictly below its latest turn start and latest user message, so the current turn
 * and everything after it is never touched. Returns 0 (nothing) when neither anchor exists.
 */
export function pinnedEventCompactionCeiling(anchors: {
  readonly latestTurnStart: number | null;
  readonly latestUserMessage: number | null;
}): number {
  const values = [anchors.latestTurnStart, anchors.latestUserMessage].filter(
    (value): value is number => typeof value === "number" && Number.isFinite(value),
  );
  if (values.length === 0) return 0;
  return Math.max(0, Math.min(...values) - 1);
}
