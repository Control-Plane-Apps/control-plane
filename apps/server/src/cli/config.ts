import { runtimeConfig } from "@t3tools/shared/runtimeConfig";
import * as NetService from "@t3tools/shared/Net";
import { OtlpHeadersFromString, OtlpProtocol } from "@t3tools/shared/observability";
import { parsePersistedServerObservabilitySettings } from "@t3tools/shared/serverSettings";
import { DesktopBackendBootstrap, PortSchema } from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as LogLevel from "effect/LogLevel";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { Argument, Flag } from "effect/unstable/cli";

import { readBootstrapEnvelope } from "../bootstrap.ts";
import * as ServerConfig from "../config.ts";
import { expandHomePath, resolveBaseDir } from "../os-jank.ts";
import { resolveDatabaseRetentionPolicy } from "../persistence/DatabaseRetentionPolicy.ts";

const modeFlag = Flag.Literals("mode", ServerConfig.RuntimeMode.literals).pipe(
  Flag.withDescription("Runtime mode. `desktop` keeps loopback defaults unless overridden."),
  Flag.optional,
);
const portFlag = Flag.Int("port").pipe(
  Flag.withSchema(PortSchema),
  Flag.withDescription("Port for the HTTP/WebSocket server."),
  Flag.optional,
);
const hostFlag = Flag.String("host").pipe(
  Flag.withDescription("Host/interface to bind (for example 127.0.0.1, 0.0.0.0, or a Tailnet IP)."),
  Flag.optional,
);
export const baseDirFlag = Flag.String("base-dir").pipe(
  Flag.withDescription(
    "Explicit T3 Code data directory; runtime state is stored under userdata (equivalent to T3CODE_HOME).",
  ),
  Flag.optional,
);
const devUrlFlag = Flag.String("dev-url").pipe(
  Flag.withSchema(Schema.URLFromString),
  Flag.withDescription("Dev web URL to proxy/redirect to (equivalent to VITE_DEV_SERVER_URL)."),
  Flag.optional,
);
const noBrowserFlag = Flag.Boolean("no-browser").pipe(
  Flag.withDescription("Disable automatic browser opening."),
  Flag.optional,
);
const bootstrapFdFlag = Flag.Int("bootstrap-fd").pipe(
  Flag.withSchema(Schema.Int),
  Flag.withDescription("Read one-time bootstrap secrets from the given file descriptor."),
  Flag.optional,
);
const autoBootstrapProjectFromCwdFlag = Flag.Boolean("auto-bootstrap-project-from-cwd").pipe(
  Flag.withDescription(
    "Create a project for the current working directory on startup when missing.",
  ),
  Flag.optional,
);
const logWebSocketEventsFlag = Flag.Boolean("log-websocket-events").pipe(
  Flag.withDescription(
    "Emit server-side logs for outbound WebSocket push traffic (equivalent to T3CODE_LOG_WS_EVENTS).",
  ),
  Flag.withAlias("log-ws-events"),
  Flag.optional,
);
const tailscaleServeFlag = Flag.Boolean("tailscale-serve").pipe(
  Flag.withDescription(
    "Configure Tailscale Serve to expose this backend over HTTPS on the Tailnet.",
  ),
  Flag.optional,
);
const tailscaleServePortFlag = Flag.Int("tailscale-serve-port").pipe(
  Flag.withSchema(PortSchema),
  Flag.withDescription("HTTPS port for Tailscale Serve when --tailscale-serve is enabled."),
  Flag.optional,
);

const EnvServerConfig = Config.all({
  logLevel: runtimeConfig("LOG_LEVEL", Config.LogLevel).pipe(Config.withDefault("Info")),
  traceMinLevel: runtimeConfig("TRACE_MIN_LEVEL", Config.LogLevel).pipe(Config.withDefault("Info")),
  traceTimingEnabled: runtimeConfig("TRACE_TIMING_ENABLED", Config.Boolean).pipe(
    Config.withDefault(true),
  ),
  traceFile: runtimeConfig("TRACE_FILE", Config.String).pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  traceMaxBytes: runtimeConfig("TRACE_MAX_BYTES", Config.Int).pipe(
    Config.withDefault(10 * 1024 * 1024),
  ),
  traceMaxFiles: runtimeConfig("TRACE_MAX_FILES", Config.Int).pipe(Config.withDefault(10)),
  traceBatchWindowMs: runtimeConfig("TRACE_BATCH_WINDOW_MS", Config.Int).pipe(
    Config.withDefault(1_000),
  ),
  otlpTracesUrl: runtimeConfig("OTLP_TRACES_URL", Config.String).pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  otlpMetricsUrl: runtimeConfig("OTLP_METRICS_URL", Config.String).pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  otlpExportIntervalMs: runtimeConfig("OTLP_EXPORT_INTERVAL_MS", Config.Int).pipe(
    Config.withDefault(10_000),
  ),
  otlpServiceName: runtimeConfig("OTLP_SERVICE_NAME", Config.String).pipe(
    Config.withDefault("t3-server"),
  ),
  otlpHeaders: Config.schema(OtlpHeadersFromString, "T3CODE_OTLP_HEADERS").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  otlpProtocol: runtimeConfig("OTLP_PROTOCOL", (name) => Config.schema(OtlpProtocol, name)).pipe(
    Config.withDefault("http/json"),
  ),
  mode: runtimeConfig("MODE", (name) => Config.schema(ServerConfig.RuntimeMode, name)).pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  port: runtimeConfig("PORT", Config.Port).pipe(Config.option, Config.map(Option.getOrUndefined)),
  host: runtimeConfig("HOST", Config.String).pipe(Config.option, Config.map(Option.getOrUndefined)),
  devUrl: Config.URL("VITE_DEV_SERVER_URL").pipe(Config.option, Config.map(Option.getOrUndefined)),
  devAllowedOrigins: runtimeConfig("DEV_ALLOWED_ORIGINS", Config.String).pipe(
    Config.withDefault(""),
    Config.map((value) =>
      value
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0),
    ),
  ),
  noBrowser: runtimeConfig("NO_BROWSER", Config.Boolean).pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  bootstrapFd: runtimeConfig("BOOTSTRAP_FD", Config.Int).pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  autoBootstrapProjectFromCwd: runtimeConfig(
    "AUTO_BOOTSTRAP_PROJECT_FROM_CWD",
    Config.Boolean,
  ).pipe(Config.option, Config.map(Option.getOrUndefined)),
  logWebSocketEvents: runtimeConfig("LOG_WS_EVENTS", Config.Boolean).pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  tailscaleServeEnabled: runtimeConfig("TAILSCALE_SERVE", Config.Boolean).pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  tailscaleServePort: runtimeConfig("TAILSCALE_SERVE_PORT", Config.Port).pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  dbRetentionEnabled: runtimeConfig("DB_RETENTION_ENABLED", Config.Boolean).pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  dbRetentionDays: runtimeConfig("DB_RETENTION_DAYS", Config.Int).pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  dbRetentionBatchRows: runtimeConfig("DB_RETENTION_BATCH_ROWS", Config.Int).pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  dbRetentionBacklogBatchRows: runtimeConfig("DB_RETENTION_BACKLOG_BATCH_ROWS", Config.Int).pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  dbRetentionThreadBatchSize: runtimeConfig("DB_RETENTION_THREAD_BATCH_SIZE", Config.Int).pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  dbRetentionBatchPauseMs: runtimeConfig("DB_RETENTION_BATCH_PAUSE_MS", Config.Int).pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  dbRetentionTickBudgetMs: runtimeConfig("DB_RETENTION_TICK_BUDGET_MS", Config.Int).pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  dbRetentionSweepIntervalMs: runtimeConfig("DB_RETENTION_SWEEP_INTERVAL_MS", Config.Int).pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  dbRetentionBacklogSweepIntervalMs: runtimeConfig(
    "DB_RETENTION_BACKLOG_SWEEP_INTERVAL_MS",
    Config.Int,
  ).pipe(Config.option, Config.map(Option.getOrUndefined)),
  dbRetentionFullVacuumMaxLiveBytes: runtimeConfig(
    "DB_RETENTION_FULL_VACUUM_MAX_LIVE_BYTES",
    Config.Int,
  ).pipe(Config.option, Config.map(Option.getOrUndefined)),
  dbRetentionVacuumFreelistRatio: runtimeConfig(
    "DB_RETENTION_VACUUM_FREELIST_RATIO",
    Config.Number,
  ).pipe(Config.option, Config.map(Option.getOrUndefined)),
  dbRetentionVacuumFreelistMinBytes: runtimeConfig(
    "DB_RETENTION_VACUUM_FREELIST_MIN_BYTES",
    Config.Int,
  ).pipe(Config.option, Config.map(Option.getOrUndefined)),
  dbRetentionIncrementalVacuumPages: runtimeConfig(
    "DB_RETENTION_INCREMENTAL_VACUUM_PAGES",
    Config.Int,
  ).pipe(Config.option, Config.map(Option.getOrUndefined)),
  dbRetentionMinFreeDiskMultiplier: runtimeConfig(
    "DB_RETENTION_MIN_FREE_DISK_MULTIPLIER",
    Config.Number,
  ).pipe(Config.option, Config.map(Option.getOrUndefined)),
});

const DevAuthTokenConfig = Config.Redacted("T3CODE_DEV_AUTH_TOKEN").pipe(
  Config.map((token) => Redacted.make(Redacted.value(token).trim())),
  Config.mapEffect((token) =>
    Redacted.value(token).length === 0 || Redacted.value(token).length >= 32
      ? Effect.succeed(token)
      : Effect.fail(
          new Config.ConfigError(
            new Schema.SchemaError(
              new SchemaIssue.InvalidValue({
                message: "T3CODE_DEV_AUTH_TOKEN must contain at least 32 characters.",
              }),
            ),
          ),
        ),
  ),
  Config.option,
  Config.map(Option.filter((token) => Redacted.value(token).length > 0)),
  Config.map(Option.getOrUndefined),
);

export interface CliServerFlags {
  readonly mode: Option.Option<ServerConfig.RuntimeMode>;
  readonly port: Option.Option<number>;
  readonly host: Option.Option<string>;
  readonly baseDir: Option.Option<string>;
  readonly cwd: Option.Option<string>;
  readonly devUrl: Option.Option<URL>;
  readonly noBrowser: Option.Option<boolean>;
  readonly bootstrapFd: Option.Option<number>;
  readonly autoBootstrapProjectFromCwd: Option.Option<boolean>;
  readonly logWebSocketEvents: Option.Option<boolean>;
  readonly tailscaleServeEnabled: Option.Option<boolean>;
  readonly tailscaleServePort: Option.Option<number>;
}

export interface CliAuthLocationFlags {
  readonly baseDir: Option.Option<string>;
  readonly devUrl?: Option.Option<URL>;
}

export const authLocationFlags = {
  baseDir: baseDirFlag,
  devUrl: devUrlFlag,
} as const;

export const projectLocationFlags = {
  baseDir: baseDirFlag,
} as const;

export const sharedServerCommandFlags = {
  mode: modeFlag,
  port: portFlag,
  host: hostFlag,
  baseDir: baseDirFlag,
  cwd: Argument.String("cwd").pipe(
    Argument.withDescription(
      "Working directory for provider sessions (defaults to the current directory).",
    ),
    Argument.optional,
  ),
  devUrl: devUrlFlag,
  noBrowser: noBrowserFlag,
  bootstrapFd: bootstrapFdFlag,
  autoBootstrapProjectFromCwd: autoBootstrapProjectFromCwdFlag,
  logWebSocketEvents: logWebSocketEventsFlag,
  tailscaleServeEnabled: tailscaleServeFlag,
  tailscaleServePort: tailscaleServePortFlag,
} as const;

const resolveOptionPrecedence = <Value>(
  ...values: ReadonlyArray<Option.Option<Value>>
): Option.Option<Value> => Option.firstSomeOf(values);

const loadPersistedObservabilitySettings = Effect.fn(function* (settingsPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const exists = yield* fs.exists(settingsPath).pipe(Effect.orElseSucceed(() => false));
  if (!exists) {
    return { otlpTracesUrl: undefined, otlpMetricsUrl: undefined };
  }

  const raw = yield* fs.readFileString(settingsPath).pipe(Effect.orElseSucceed(() => ""));
  return parsePersistedServerObservabilitySettings(raw);
});

export const resolveServerConfig = (
  flags: CliServerFlags,
  cliLogLevel: Option.Option<LogLevel.LogLevel>,
  options?: {
    readonly startupPresentation?: ServerConfig.StartupPresentation;
    readonly forceAutoBootstrapProjectFromCwd?: boolean;
  },
) =>
  Effect.gen(function* () {
    const { findAvailablePort } = yield* NetService.NetService;
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const env = yield* EnvServerConfig;
    const normalizedFlags = {
      mode: flags.mode ?? Option.none(),
      port: flags.port ?? Option.none(),
      host: flags.host ?? Option.none(),
      baseDir: flags.baseDir ?? Option.none(),
      cwd: flags.cwd ?? Option.none(),
      devUrl: flags.devUrl ?? Option.none(),
      noBrowser: flags.noBrowser ?? Option.none(),
      bootstrapFd: flags.bootstrapFd ?? Option.none(),
      autoBootstrapProjectFromCwd: flags.autoBootstrapProjectFromCwd ?? Option.none(),
      logWebSocketEvents: flags.logWebSocketEvents ?? Option.none(),
      tailscaleServeEnabled: flags.tailscaleServeEnabled ?? Option.none(),
      tailscaleServePort: flags.tailscaleServePort ?? Option.none(),
    } satisfies CliServerFlags;
    const bootstrapFd = Option.getOrUndefined(normalizedFlags.bootstrapFd) ?? env.bootstrapFd;
    const bootstrapEnvelope =
      bootstrapFd !== undefined
        ? yield* readBootstrapEnvelope(DesktopBackendBootstrap, bootstrapFd)
        : Option.none();
    const bootstrap = Option.getOrUndefined(bootstrapEnvelope);

    const mode: ServerConfig.RuntimeMode = Option.getOrElse(
      resolveOptionPrecedence(
        normalizedFlags.mode,
        Option.fromUndefinedOr(env.mode),
        Option.fromUndefinedOr(bootstrap?.mode),
      ),
      () => "web",
    );

    const port = yield* Option.match(
      resolveOptionPrecedence(
        normalizedFlags.port,
        Option.fromUndefinedOr(env.port),
        Option.fromUndefinedOr(bootstrap?.port),
      ),
      {
        onSome: (value) => Effect.succeed(value),
        onNone: () => {
          if (mode === "desktop") {
            return Effect.succeed(ServerConfig.DEFAULT_PORT);
          }
          return findAvailablePort(ServerConfig.DEFAULT_PORT);
        },
      },
    );
    const devUrl = Option.getOrElse(
      resolveOptionPrecedence(normalizedFlags.devUrl, Option.fromUndefinedOr(env.devUrl)),
      () => undefined,
    );
    const devAuthToken =
      mode === "web" && devUrl !== undefined ? yield* DevAuthTokenConfig : undefined;
    const home = yield* resolveBaseDir({
      baseDir: Option.getOrUndefined(normalizedFlags.baseDir),
      variant: devUrl === undefined ? "userdata" : "dev",
    });
    // The desktop passes the home it resolved by the same rules; a flag or
    // variable still wins, and only those make the home explicit.
    const bootstrapHome = bootstrap?.t3Home?.trim();
    const baseDir =
      !home.explicit && bootstrapHome
        ? path.resolve(yield* expandHomePath(bootstrapHome))
        : home.baseDir;
    const rawCwd = Option.getOrElse(normalizedFlags.cwd, () => process.cwd());
    const cwd = path.resolve(yield* expandHomePath(rawCwd.trim()));
    yield* fs.makeDirectory(cwd, { recursive: true });
    const derivedPaths = yield* ServerConfig.deriveServerPaths(baseDir, devUrl, {
      baseDirIsExplicit: home.explicit,
    });
    yield* ServerConfig.ensureServerDirectories(derivedPaths);
    const persistedObservabilitySettings = yield* loadPersistedObservabilitySettings(
      derivedPaths.settingsPath,
    );
    const serverTracePath = env.traceFile ?? derivedPaths.serverTracePath;
    yield* fs.makeDirectory(path.dirname(serverTracePath), { recursive: true });
    const startupPresentation = options?.startupPresentation ?? "browser";
    const isHeadlessStartup = startupPresentation === "headless";
    const noBrowser = Option.getOrElse(
      resolveOptionPrecedence(
        isHeadlessStartup ? Option.some(true) : Option.none(),
        normalizedFlags.noBrowser,
        Option.fromUndefinedOr(env.noBrowser),
        Option.fromUndefinedOr(bootstrap?.noBrowser),
      ),
      () => mode === "desktop",
    );
    const desktopBootstrapToken = bootstrap?.desktopBootstrapToken;
    const desktopTelemetryFd = bootstrap?.desktopTelemetryFd;
    const desktopTelemetryControlFd = bootstrap?.desktopTelemetryControlFd;
    const resourceMonitorPath = bootstrap?.resourceMonitorPath;
    const autoBootstrapProjectFromCwd = Option.getOrElse(
      resolveOptionPrecedence(
        Option.fromUndefinedOr(options?.forceAutoBootstrapProjectFromCwd),
        isHeadlessStartup ? Option.some(false) : Option.none(),
        normalizedFlags.autoBootstrapProjectFromCwd,
        Option.fromUndefinedOr(env.autoBootstrapProjectFromCwd),
      ),
      () => mode === "web",
    );
    const logWebSocketEvents = Option.getOrElse(
      resolveOptionPrecedence(
        normalizedFlags.logWebSocketEvents,
        Option.fromUndefinedOr(env.logWebSocketEvents),
      ),
      () => Boolean(devUrl),
    );
    const tailscaleServeEnabled = Option.getOrElse(
      resolveOptionPrecedence(
        normalizedFlags.tailscaleServeEnabled,
        Option.fromUndefinedOr(env.tailscaleServeEnabled),
        Option.fromUndefinedOr(bootstrap?.tailscaleServeEnabled),
      ),
      () => false,
    );
    const tailscaleServePort = Option.getOrElse(
      resolveOptionPrecedence(
        normalizedFlags.tailscaleServePort,
        Option.fromUndefinedOr(env.tailscaleServePort),
        Option.fromUndefinedOr(bootstrap?.tailscaleServePort),
      ),
      () => 443,
    );
    const staticDir = devUrl ? undefined : yield* ServerConfig.resolveStaticDir();
    const host = Option.getOrElse(
      resolveOptionPrecedence(
        normalizedFlags.host,
        Option.fromUndefinedOr(env.host),
        Option.fromUndefinedOr(bootstrap?.host),
      ),
      () => (mode === "desktop" ? "127.0.0.1" : undefined),
    );
    const logLevel = Option.getOrElse(cliLogLevel, () => env.logLevel);
    const hasDbRetentionEnv =
      env.dbRetentionEnabled !== undefined ||
      env.dbRetentionDays !== undefined ||
      env.dbRetentionBatchRows !== undefined ||
      env.dbRetentionBacklogBatchRows !== undefined ||
      env.dbRetentionThreadBatchSize !== undefined ||
      env.dbRetentionBatchPauseMs !== undefined ||
      env.dbRetentionTickBudgetMs !== undefined ||
      env.dbRetentionSweepIntervalMs !== undefined ||
      env.dbRetentionBacklogSweepIntervalMs !== undefined ||
      env.dbRetentionFullVacuumMaxLiveBytes !== undefined ||
      env.dbRetentionVacuumFreelistRatio !== undefined ||
      env.dbRetentionVacuumFreelistMinBytes !== undefined ||
      env.dbRetentionIncrementalVacuumPages !== undefined ||
      env.dbRetentionMinFreeDiskMultiplier !== undefined;
    const dbRetention = hasDbRetentionEnv
      ? resolveDatabaseRetentionPolicy({
          ...(env.dbRetentionEnabled === undefined ? {} : { enabled: env.dbRetentionEnabled }),
          ...(env.dbRetentionDays === undefined ? {} : { retentionDays: env.dbRetentionDays }),
          ...(env.dbRetentionBatchRows === undefined
            ? {}
            : { batchRows: env.dbRetentionBatchRows }),
          ...(env.dbRetentionBacklogBatchRows === undefined
            ? {}
            : { backlogBatchRows: env.dbRetentionBacklogBatchRows }),
          ...(env.dbRetentionThreadBatchSize === undefined
            ? {}
            : { threadBatchSize: env.dbRetentionThreadBatchSize }),
          ...(env.dbRetentionBatchPauseMs === undefined
            ? {}
            : { batchPauseMs: env.dbRetentionBatchPauseMs }),
          ...(env.dbRetentionTickBudgetMs === undefined
            ? {}
            : { tickBudgetMs: env.dbRetentionTickBudgetMs }),
          ...(env.dbRetentionSweepIntervalMs === undefined
            ? {}
            : { sweepIntervalMs: env.dbRetentionSweepIntervalMs }),
          ...(env.dbRetentionBacklogSweepIntervalMs === undefined
            ? {}
            : { backlogSweepIntervalMs: env.dbRetentionBacklogSweepIntervalMs }),
          ...(env.dbRetentionFullVacuumMaxLiveBytes === undefined
            ? {}
            : { fullVacuumMaxLiveBytes: env.dbRetentionFullVacuumMaxLiveBytes }),
          ...(env.dbRetentionVacuumFreelistRatio === undefined
            ? {}
            : { vacuumFreelistRatioThreshold: env.dbRetentionVacuumFreelistRatio }),
          ...(env.dbRetentionVacuumFreelistMinBytes === undefined
            ? {}
            : { vacuumFreelistMinBytes: env.dbRetentionVacuumFreelistMinBytes }),
          ...(env.dbRetentionIncrementalVacuumPages === undefined
            ? {}
            : { incrementalVacuumPages: env.dbRetentionIncrementalVacuumPages }),
          ...(env.dbRetentionMinFreeDiskMultiplier === undefined
            ? {}
            : { minFreeDiskMultiplier: env.dbRetentionMinFreeDiskMultiplier }),
        })
      : undefined;

    const config: ServerConfig.ServerConfig["Service"] = {
      logLevel,
      traceMinLevel: env.traceMinLevel,
      traceTimingEnabled: env.traceTimingEnabled,
      traceBatchWindowMs: env.traceBatchWindowMs,
      traceMaxBytes: env.traceMaxBytes,
      traceMaxFiles: env.traceMaxFiles,
      otlpTracesUrl:
        env.otlpTracesUrl ??
        bootstrap?.otlpTracesUrl ??
        persistedObservabilitySettings.otlpTracesUrl,
      otlpMetricsUrl:
        env.otlpMetricsUrl ??
        bootstrap?.otlpMetricsUrl ??
        persistedObservabilitySettings.otlpMetricsUrl,
      otlpExportIntervalMs: env.otlpExportIntervalMs,
      otlpServiceName: env.otlpServiceName,
      otlpHeaders: env.otlpHeaders,
      otlpProtocol: env.otlpProtocol,
      mode,
      port,
      cwd,
      baseDir,
      ...derivedPaths,
      serverTracePath,
      host,
      staticDir,
      devUrl,
      ...(devAuthToken === undefined ? {} : { devAuthToken }),
      devAllowedOrigins: env.devAllowedOrigins,
      noBrowser,
      startupPresentation,
      desktopBootstrapToken,
      desktopTelemetryFd,
      desktopTelemetryControlFd,
      resourceMonitorPath,
      ...(bootstrap?.schedulesBackend === undefined
        ? {}
        : { schedulesBackend: bootstrap.schedulesBackend }),
      ...(bootstrap?.appId === undefined ? {} : { appId: bootstrap.appId }),
      ...(dbRetention === undefined ? {} : { dbRetention }),
      autoBootstrapProjectFromCwd,
      logWebSocketEvents,
      tailscaleServeEnabled,
      tailscaleServePort,
    };

    return config;
  });

export const resolveCliAuthConfig = (
  flags: CliAuthLocationFlags,
  cliLogLevel: Option.Option<LogLevel.LogLevel>,
) =>
  resolveServerConfig(
    {
      mode: Option.none(),
      port: Option.none(),
      host: Option.none(),
      baseDir: flags.baseDir,
      cwd: Option.none(),
      devUrl: flags.devUrl ?? Option.none(),
      noBrowser: Option.none(),
      bootstrapFd: Option.none(),
      autoBootstrapProjectFromCwd: Option.none(),
      logWebSocketEvents: Option.none(),
      tailscaleServeEnabled: Option.none(),
      tailscaleServePort: Option.none(),
    },
    cliLogLevel,
  );

const DurationShorthandPattern = /^(?<value>\d+)(?<unit>ms|s|m|h|d|w)$/i;

const parseDurationInput = (value: string): Duration.Duration | null => {
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;

  const shorthand = DurationShorthandPattern.exec(trimmed);
  const normalizedInput = shorthand?.groups
    ? (() => {
        const amountText = shorthand.groups.value;
        const unitText = shorthand.groups.unit;
        if (typeof amountText !== "string" || typeof unitText !== "string") {
          return null;
        }

        const amount = Number.parseInt(amountText, 10);
        if (!Number.isFinite(amount)) return null;

        switch (unitText.toLowerCase()) {
          case "ms":
            return `${amount} millis`;
          case "s":
            return `${amount} seconds`;
          case "m":
            return `${amount} minutes`;
          case "h":
            return `${amount} hours`;
          case "d":
            return `${amount} days`;
          case "w":
            return `${amount} weeks`;
          default:
            return null;
        }
      })()
    : (trimmed as Duration.Input);

  if (normalizedInput === null) return null;

  const decoded = Duration.fromInput(normalizedInput as Duration.Input);
  return Option.isSome(decoded) ? decoded.value : null;
};

export const DurationFromString = Schema.String.pipe(
  Schema.decodeTo(
    Schema.Duration,
    SchemaTransformation.transformEffect({
      decode: (value) => {
        const duration = parseDurationInput(value);
        if (duration !== null) {
          return Effect.succeed(duration);
        }
        return Effect.fail(
          new SchemaIssue.InvalidValue({
            message: "Invalid duration. Use values like 5m, 1h, 30d, or 15 minutes.",
          }),
        );
      },
      encode: (duration) => Effect.succeed(Duration.format(duration)),
    }),
  ),
);
