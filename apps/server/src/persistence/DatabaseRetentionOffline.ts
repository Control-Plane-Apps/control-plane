/**
 * One-time offline prune: runs the same DatabaseRetention sweep the server runs in
 * the background, with large batches and no pauses, while the app is stopped.
 *
 * Eligibility is not reimplemented here. Every row is deleted by
 * DatabaseRetention.runSweep, so the offline prune removes exactly what the
 * runtime sweep would remove eventually, only faster.
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import * as NodeSqliteClient from "@cp/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerConfig } from "../config.ts";
import { isProcessAlive, readPersistedServerRuntimeState } from "../serverRuntimeState.ts";
import {
  DatabaseRetention,
  DatabaseRetentionLive,
  type DatabaseRetentionSweepResult,
  emptyDeletedRows,
} from "./DatabaseRetention.ts";
import {
  type DatabaseRetentionPolicy,
  MAX_DATABASE_RETENTION_BATCH_ROWS,
} from "./DatabaseRetentionPolicy.ts";

export const DEFAULT_OFFLINE_PRUNE_BATCH_ROWS = 20_000;
/** Threads visited per stage per tick; offline there is no UI to yield to. */
const OFFLINE_THREAD_BATCH_SIZE = 500;
/** Each tick reports progress, so keep ticks long enough to amortize the per-sweep setup. */
const OFFLINE_TICK_BUDGET_MS = 10_000;
const OFFLINE_CONNECTION_PRAGMAS = [
  "cache_size = -1048576",
  "mmap_size = 17179869184",
  "synchronous = NORMAL",
] as const;
/** Safety stop for a sweep that never reports exhaustion. */
const OFFLINE_MAX_SWEEPS = 100_000;

export class OfflinePruneDatabaseInUseError extends Schema.TaggedError<OfflinePruneDatabaseInUseError>()(
  "OfflinePruneDatabaseInUseError",
  { dbPath: Schema.String, detail: Schema.String },
) {
  override get message(): string {
    return `Refusing to change ${this.dbPath}: the database is in use (${this.detail}). Quit Control Plane and try again.`;
  }
}

export class OfflinePruneUnavailableError extends Schema.TaggedError<OfflinePruneUnavailableError>()(
  "OfflinePruneUnavailableError",
  { dbPath: Schema.String, detail: Schema.String },
) {
  override get message(): string {
    return `Cannot prune ${this.dbPath}: ${this.detail}`;
  }
}

/**
 * Fails when the server-runtime.json next to the database names a live process.
 * An unreadable state file fails closed.
 */
export const assertNoLiveServerProcess = (input: {
  readonly dbPath: string;
  readonly serverRuntimeStatePath: string;
}) =>
  readPersistedServerRuntimeState(input.serverRuntimeStatePath).pipe(
    Effect.mapError(
      (cause) =>
        new OfflinePruneDatabaseInUseError({
          dbPath: input.dbPath,
          detail: `could not read ${input.serverRuntimeStatePath}: ${String(cause)}`,
        }),
    ),
    Effect.flatMap((state) =>
      Option.isSome(state) && state.value.pid !== process.pid && isProcessAlive(state.value.pid)
        ? Effect.fail(
            new OfflinePruneDatabaseInUseError({
              dbPath: input.dbPath,
              detail: `server pid ${String(state.value.pid)} is running at ${state.value.origin}`,
            }),
          )
        : Effect.void,
    ),
  );

/**
 * Takes an exclusive lock on the database for the life of the connection.
 * Any other open connection (an idle server included) makes this fail with
 * SQLITE_BUSY immediately, and while it is held a server cannot open the
 * database, so the app cannot start in the middle of the work.
 */
export const lockDatabaseOffline = (dbPath: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const inUse = (detail: string) => new OfflinePruneDatabaseInUseError({ dbPath, detail });
    yield* sql.unsafe("PRAGMA busy_timeout = 0").pipe(Effect.mapError((e) => inUse(e.message)));
    yield* sql
      .unsafe("PRAGMA locking_mode = EXCLUSIVE")
      .pipe(Effect.mapError((e) => inUse(e.message)));
    yield* sql
      .unsafe("BEGIN EXCLUSIVE")
      .pipe(
        Effect.mapError((e) => inUse(`another connection holds the database open (${e.message})`)),
      );
    yield* sql.unsafe("COMMIT").pipe(Effect.mapError((e) => inUse(e.message)));
  });

const acquireExclusiveLock = (dbPath: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const inUse = (detail: string) => new OfflinePruneDatabaseInUseError({ dbPath, detail });
    yield* lockDatabaseOffline(dbPath);
    yield* sql.unsafe("PRAGMA foreign_keys = ON").pipe(Effect.mapError((e) => inUse(e.message)));
    // Connection-scoped tuning only (nothing here is stored in the file). Deleting
    // millions of rows touches pages across the table and every index, so a large
    // page cache and mmap avoid rereading them, NORMAL sync skips an fsync per
    // batch commit (WAL stays crash safe).
    for (const pragma of OFFLINE_CONNECTION_PRAGMAS) {
      yield* sql.unsafe(`PRAGMA ${pragma}`).pipe(Effect.mapError((e) => inUse(e.message)));
    }
    const retentionTable = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name = 'orchestration_retention_state'
    `.pipe(Effect.mapError((e) => inUse(e.message)));
    if (retentionTable.length === 0) {
      return yield* new OfflinePruneUnavailableError({
        dbPath,
        detail: "the database predates retention (migration 077); start the app once first",
      });
    }
  });

/**
 * DatabaseRetention on a dedicated connection that holds the database
 * exclusively. Building the layer fails if any other process has it open.
 */
export const makeOfflineDatabaseRetentionLayer = (input: {
  readonly config: ServerConfig["Service"];
  readonly dbPath: string;
}) => {
  const sqlLayer = NodeSqliteClient.layer({ filename: input.dbPath });
  const lockedSqlLayer = Layer.provideMerge(
    Layer.effectDiscard(acquireExclusiveLock(input.dbPath)),
    sqlLayer,
  );
  return DatabaseRetentionLive.pipe(
    Layer.provideMerge(lockedSqlLayer),
    Layer.provide(Layer.succeed(ServerConfig, { ...input.config, dbPath: input.dbPath })),
  );
};

export interface OfflinePruneProgress {
  readonly sweeps: number;
  readonly elapsedMs: number;
  readonly deletedRows: DatabaseRetentionSweepResult["deletedRows"];
  readonly totalDeletedRows: number;
}

export interface OfflinePruneResult extends OfflinePruneProgress {
  readonly exhausted: boolean;
  readonly skippedReason: string | null;
  readonly blockedReasons: ReadonlyArray<string>;
  readonly vacuum: DatabaseRetentionSweepResult["reclamation"] | null;
  readonly dbBytesBefore: number;
  readonly dbBytesAfter: number;
}

const sumDeletedRows = (rows: DatabaseRetentionSweepResult["deletedRows"]) =>
  Object.values(rows).reduce((acc, value) => acc + value, 0);

const addDeletedRows = (
  into: Record<keyof DatabaseRetentionSweepResult["deletedRows"], number>,
  rows: DatabaseRetentionSweepResult["deletedRows"],
) => {
  for (const key of Object.keys(rows) as Array<keyof typeof rows>) {
    into[key] += rows[key];
  }
};

/**
 * Reads the database file once, sequentially, so the OS file cache holds it. The prune
 * visits rows thread by thread and each thread's rows are scattered across the whole
 * table, so without this most reads are random cold reads. Skipped when the file is
 * larger than half of physical memory.
 */
const prewarmFileCache = (dbPath: string) => {
  try {
    const size = NodeFS.statSync(dbPath).size;
    if (size > NodeOS.totalmem() / 2) return false;
    const fd = NodeFS.openSync(dbPath, "r");
    try {
      const buffer = Buffer.allocUnsafe(8 * 1024 * 1024);
      let position = 0;
      while (position < size) {
        const read = NodeFS.readSync(fd, buffer, 0, buffer.length, position);
        if (read <= 0) break;
        position += read;
      }
    } finally {
      NodeFS.closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
};

const dbFileBytes = (dbPath: string) => {
  let total = 0;
  for (const suffix of ["", "-wal"]) {
    try {
      total += NodeFS.statSync(`${dbPath}${suffix}`).size;
    } catch {
      // Missing WAL is normal.
    }
  }
  return total;
};

/**
 * Drains everything the runtime sweep would delete, one long tick per sweep,
 * then optionally runs the full VACUUM. Requires the offline layer.
 */
export const runOfflinePrune = (input: {
  readonly dbPath: string;
  readonly batchRows: number;
  readonly vacuum: boolean;
  readonly now?: Date | undefined;
  readonly onProgress?: ((progress: OfflinePruneProgress) => Effect.Effect<void>) | undefined;
}) =>
  Effect.gen(function* () {
    const retention = yield* DatabaseRetention;
    const sql = yield* SqlClient.SqlClient;
    const startedMs = yield* Clock.currentTimeMillis;
    const dbBytesBefore = dbFileBytes(input.dbPath);
    prewarmFileCache(input.dbPath);
    const policyOverride: Partial<DatabaseRetentionPolicy> = {
      batchRows: Math.min(MAX_DATABASE_RETENTION_BATCH_ROWS, Math.max(1, input.batchRows)),
      threadBatchSize: OFFLINE_THREAD_BATCH_SIZE,
      tickBudgetMs: OFFLINE_TICK_BUDGET_MS,
      batchPauseMs: 0,
    };

    const deletedRows: Record<keyof DatabaseRetentionSweepResult["deletedRows"], number> =
      emptyDeletedRows();

    let sweeps = 0;
    let last: DatabaseRetentionSweepResult | null = null;
    while (sweeps < OFFLINE_MAX_SWEEPS) {
      // One transaction per sweep: the sweep's own batch commits become savepoints, so a
      // page touched by many batches is written once per sweep instead of once per batch.
      // Scattered deletes dirty several index pages per row, so this is most of the speedup.
      const result = yield* sql
        .withTransaction(
          retention.runSweep({
            ...(input.now === undefined ? {} : { now: input.now }),
            policyOverride,
            skipReclamation: true,
          }),
        )
        .pipe(Effect.orDie);
      sweeps += 1;
      last = result;
      if (result.skippedReason !== null) break;
      addDeletedRows(deletedRows, result.deletedRows);
      if (input.onProgress) {
        const nowMs = yield* Clock.currentTimeMillis;
        yield* input.onProgress({
          sweeps,
          elapsedMs: nowMs - startedMs,
          deletedRows: { ...deletedRows },
          totalDeletedRows: sumDeletedRows(deletedRows),
        });
      }
      if (result.exhausted) break;
    }

    let vacuum: DatabaseRetentionSweepResult["reclamation"] | null = null;
    if (last !== null && last.skippedReason === null && last.exhausted && input.vacuum) {
      const reclaimed = yield* retention.runSweep({
        ...(input.now === undefined ? {} : { now: input.now }),
        policyOverride,
        offline: true,
        forceFullVacuum: true,
      });
      if (reclaimed.skippedReason === null) {
        addDeletedRows(deletedRows, reclaimed.deletedRows);
        vacuum = reclaimed.reclamation;
      }
    }
    // Leave no large WAL behind for the app's first start.
    yield* sql.unsafe("PRAGMA wal_checkpoint(TRUNCATE)").pipe(Effect.ignore);

    const endedMs = yield* Clock.currentTimeMillis;
    return {
      sweeps,
      elapsedMs: endedMs - startedMs,
      deletedRows,
      totalDeletedRows: sumDeletedRows(deletedRows),
      exhausted: last?.exhausted ?? false,
      skippedReason: last?.skippedReason ?? null,
      blockedReasons: last?.blockedReasons ?? [],
      vacuum,
      dbBytesBefore,
      dbBytesAfter: dbFileBytes(input.dbPath),
    } satisfies OfflinePruneResult;
  });

export const resolveOfflineDbPath = (input: {
  readonly stateDbPath: string;
  readonly explicitDbPath: string | undefined;
}) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const dbPath = path.resolve(input.explicitDbPath ?? input.stateDbPath);
    const exists = yield* fs.exists(dbPath).pipe(Effect.orElseSucceed(() => false));
    if (!exists) {
      return yield* new OfflinePruneUnavailableError({ dbPath, detail: "file does not exist" });
    }
    return dbPath;
  });
