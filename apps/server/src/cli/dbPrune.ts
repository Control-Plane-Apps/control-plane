import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Command, Flag } from "effect/unstable/cli";
import * as CliError from "effect/unstable/cli/CliError";

import {
  analyzeDatabaseRetentionDryRun,
  formatDatabaseRetentionDryRunReport,
} from "../persistence/DatabaseRetentionDryRun.ts";
import {
  assertNoLiveServerProcess,
  DEFAULT_OFFLINE_PRUNE_BATCH_ROWS,
  makeOfflineDatabaseRetentionLayer,
  type OfflinePruneProgress,
  resolveOfflineDbPath,
  runOfflinePrune,
} from "../persistence/DatabaseRetentionOffline.ts";
import {
  MAX_DATABASE_RETENTION_BATCH_ROWS,
  resolveDatabaseRetentionPolicy,
} from "../persistence/DatabaseRetentionPolicy.ts";
import { baseDirFlag, resolveCliAuthConfig } from "./config.ts";

const usageError = (message: string) =>
  new CliError.UserError({ cause: message, userMessage: message });

const offlineFlag = Flag.Boolean("offline").pipe(
  Flag.withDescription(
    "Required. Confirms the app is stopped; the command refuses to run against a database in use.",
  ),
  Flag.withDefault(false),
);

const vacuumFlag = Flag.Boolean("vacuum").pipe(
  Flag.withDescription(
    "After pruning, run a full VACUUM (switching auto_vacuum to INCREMENTAL) to shrink the file.",
  ),
  Flag.withDefault(false),
);

const dryRunFlag = Flag.Boolean("dry-run").pipe(
  Flag.withDescription("Check the database is free and report eligible rows without deleting."),
  Flag.withDefault(false),
);

const dbFlag = Flag.String("db").pipe(
  Flag.withDescription(
    "Explicit SQLite database path. Requires --base-dir (attachments and update holds are resolved from it).",
  ),
  Flag.optional,
);

const batchRowsFlag = Flag.Int("batch-rows").pipe(
  Flag.withDescription(
    `Rows per delete statement. Default: ${DEFAULT_OFFLINE_PRUNE_BATCH_ROWS}, max ${MAX_DATABASE_RETENTION_BATCH_ROWS}.`,
  ),
  Flag.withDefault(DEFAULT_OFFLINE_PRUNE_BATCH_ROWS),
);

const formatProgress = (progress: OfflinePruneProgress) => {
  const seconds = Math.max(0.001, progress.elapsedMs / 1000);
  const rows = progress.deletedRows;
  return (
    `[db-prune] sweep ${progress.sweeps}: events=${rows.orchestrationEvents} ` +
    `receipts=${rows.orchestrationCommandReceipts} activities=${rows.projectionThreadActivities} ` +
    `messages=${rows.projectionThreadMessages} threads=${rows.projectionThreads} ` +
    `total=${progress.totalDeletedRows} elapsed=${seconds.toFixed(1)}s ` +
    `rate=${Math.round(progress.totalDeletedRows / seconds)} rows/s`
  );
};

const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(2)} GiB`;

export const dbPruneCommand = Command.make("db-prune", {
  baseDir: baseDirFlag,
  db: dbFlag,
  offline: offlineFlag,
  vacuum: vacuumFlag,
  dryRun: dryRunFlag,
  batchRows: batchRowsFlag,
}).pipe(
  Command.withDescription(
    "With the app stopped, delete everything database retention would eventually delete, in large batches. Uses the same rules as the background sweep.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      if (!flags.offline) {
        return yield* usageError("db-prune only runs offline: quit the app and pass --offline.");
      }
      const explicitDbPath = Option.getOrUndefined(flags.db);
      if (explicitDbPath !== undefined && Option.isNone(flags.baseDir)) {
        return yield* usageError("--db requires --base-dir.");
      }

      const config = yield* resolveCliAuthConfig({ baseDir: flags.baseDir }, Option.none());
      const dbPath = yield* resolveOfflineDbPath({
        stateDbPath: config.dbPath,
        explicitDbPath,
      });
      const policy = resolveDatabaseRetentionPolicy(config.dbRetention);
      if (!policy.enabled) {
        yield* Console.log("[db-prune] retention is disabled (T3CODE_DB_RETENTION_ENABLED=false).");
        return;
      }

      yield* assertNoLiveServerProcess({
        dbPath,
        serverRuntimeStatePath: config.serverRuntimeStatePath,
      });
      const offlineLayer = makeOfflineDatabaseRetentionLayer({ config, dbPath });

      if (flags.dryRun) {
        // Proves the database is free (the lock is taken and released), then reports
        // eligibility with the read-only analyzer.
        yield* Effect.void.pipe(Effect.provide(offlineLayer));
        const report = analyzeDatabaseRetentionDryRun({
          dbPath,
          baseDir: config.baseDir,
          policyOverride: policy,
        });
        yield* Console.log("[db-prune] dry run: database is not in use; nothing was deleted.");
        yield* Console.log(formatDatabaseRetentionDryRunReport(report));
        return;
      }

      yield* Console.log(
        `[db-prune] pruning ${dbPath} (retention ${policy.retentionDays} days, batch ${flags.batchRows} rows${flags.vacuum ? ", then VACUUM" : ""})`,
      );
      const result = yield* runOfflinePrune({
        dbPath,
        batchRows: flags.batchRows,
        vacuum: flags.vacuum,
        onProgress: (progress) => Console.log(formatProgress(progress)),
      }).pipe(Effect.provide(offlineLayer));

      yield* Console.log(formatProgress(result));
      if (result.skippedReason !== null) {
        const reasons =
          result.blockedReasons.length > 0 ? ` (${result.blockedReasons.join(", ")})` : "";
        return yield* usageError(`prune stopped: ${result.skippedReason}${reasons}`);
      }
      if (!result.exhausted) {
        return yield* usageError("prune stopped before the backlog was drained; run it again.");
      }
      if (flags.vacuum) {
        const vacuum = result.vacuum;
        yield* Console.log(
          vacuum === null
            ? "[db-prune] vacuum: not run"
            : `[db-prune] vacuum: full=${vacuum.ranFullVacuum}${vacuum.fullVacuumSkippedReason ? ` (skipped: ${vacuum.fullVacuumSkippedReason})` : ""} incremental=${vacuum.ranIncrementalVacuum} auto_vacuum=${vacuum.autoVacuumModeAfter}`,
        );
      }
      yield* Console.log(
        `[db-prune] done: ${gib(result.dbBytesBefore)} -> ${gib(result.dbBytesAfter)} (database + WAL)`,
      );
    }),
  ),
);
