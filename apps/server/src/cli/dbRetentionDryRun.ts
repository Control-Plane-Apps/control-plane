import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Command, Flag } from "effect/unstable/cli";

import * as ServerConfig from "../config.ts";
import { resolveBaseDir } from "../os-jank.ts";
import {
  analyzeDatabaseRetentionDryRun,
  formatDatabaseRetentionDryRunReport,
} from "../persistence/DatabaseRetentionDryRun.ts";
import { DEFAULT_DATABASE_RETENTION_DAYS } from "../persistence/DatabaseRetentionPolicy.ts";
import { baseDirFlag } from "./config.ts";

const retentionDaysFlag = Flag.Int("retention-days").pipe(
  Flag.withDescription(
    `Retention window in days for the dry-run estimate. Default: ${DEFAULT_DATABASE_RETENTION_DAYS}.`,
  ),
  Flag.withDefault(DEFAULT_DATABASE_RETENTION_DAYS),
);

const dbFlag = Flag.String("db").pipe(
  Flag.withDescription("Explicit path to a SQLite database file to inspect read-only."),
  Flag.optional,
);

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Output the dry-run report as machine-readable JSON."),
  Flag.withDefault(false),
);

export const dbRetentionDryRunCommand = Command.make("db-retention-dry-run", {
  baseDir: baseDirFlag,
  db: dbFlag,
  retentionDays: retentionDaysFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Analyze a Control Plane SQLite database strictly read-only and report database retention eligibility and reclaim estimates.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const explicitDbPath = Option.getOrUndefined(flags.db);
      let resolvedDbPath: string;
      let resolvedBaseDir: string | undefined;

      if (explicitDbPath) {
        resolvedDbPath = explicitDbPath;
        resolvedBaseDir = Option.getOrUndefined(flags.baseDir);
      } else {
        const { baseDir } = yield* resolveBaseDir({
          baseDir: Option.getOrUndefined(flags.baseDir),
        });
        const paths = yield* ServerConfig.deriveServerPaths(baseDir, undefined, {});
        resolvedDbPath = paths.dbPath;
        resolvedBaseDir = baseDir;
      }

      const report = yield* Effect.sync(() =>
        analyzeDatabaseRetentionDryRun({
          dbPath: resolvedDbPath,
          baseDir: resolvedBaseDir,
          retentionDays: flags.retentionDays,
        }),
      );

      if (flags.json) {
        // @effect-diagnostics-next-line preferSchemaOverJson:off
        yield* Console.log(JSON.stringify(report, null, 2));
      } else {
        yield* Console.log(formatDatabaseRetentionDryRunReport(report));
      }
    }),
  ),
);
