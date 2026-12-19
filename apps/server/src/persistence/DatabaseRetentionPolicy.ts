import * as DateTime from "effect/DateTime";

export interface DatabaseRetentionPolicy {
  readonly enabled: boolean;
  readonly retentionDays: number;
  /** Rows per statement once the backlog is drained (steady state). */
  readonly batchRows: number;
  /**
   * Rows per statement while a backlog is draining (the previous sweep was not
   * exhausted). Larger batches clear a months-long backlog in hours instead of days;
   * each statement still stays short enough to interleave with the server's writes.
   */
  readonly backlogBatchRows: number;
  readonly threadBatchSize: number;
  readonly batchPauseMs: number;
  readonly tickBudgetMs: number;
  readonly sweepIntervalMs: number;
  /** Delay between sweeps while a backlog is still draining (a sweep did work and was not exhausted). */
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
  backlogSweepIntervalMs: 5_000,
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
