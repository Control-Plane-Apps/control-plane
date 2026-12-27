// Only first-party runtime settings cross the compatibility boundary. Never
// infer aliases from ambient prefixes (credentials and build inputs live there).
const options = [
  "AGENT_LAUNCH_CHECK",
  "AUTO_BOOTSTRAP_PROJECT_FROM_CWD",
  "BOOTSTRAP_FD",
  "BUNDLED_DEV",
  "CLOUDFLARED_PATH",
  "CODEX_LAUNCH_ARGS",
  "COMMIT_HASH",
  "DB_RETENTION_BACKLOG_BATCH_ROWS",
  "DB_RETENTION_BACKLOG_SWEEP_INTERVAL_MS",
  "DB_RETENTION_BATCH_PAUSE_MS",
  "DB_RETENTION_BATCH_ROWS",
  "DB_RETENTION_DAYS",
  "DB_RETENTION_ENABLED",
  "DB_RETENTION_FULL_VACUUM_MAX_LIVE_BYTES",
  "DB_RETENTION_INCREMENTAL_VACUUM_PAGES",
  "DB_RETENTION_MIN_FREE_DISK_MULTIPLIER",
  "DB_RETENTION_SWEEP_INTERVAL_MS",
  "DB_RETENTION_THREAD_BATCH_SIZE",
  "DB_RETENTION_TICK_BUDGET_MS",
  "DB_RETENTION_VACUUM_FREELIST_MIN_BYTES",
  "DB_RETENTION_VACUUM_FREELIST_RATIO",
  "DESKTOP_DEV",
  "DESKTOP_HTTPS_ENDPOINTS",
  "DESKTOP_LAN_ACCESS",
  "DESKTOP_LAN_HOST",
  "DESKTOP_MOCK_UPDATES",
  "DESKTOP_MOCK_UPDATE_SERVER_PORT",
  "DESKTOP_MOCK_UPDATE_SERVER_ROOT",
  "DESKTOP_PROTOCOL_REGISTRATION_MANAGED",
  "DESKTOP_REMOTE_DEBUGGING_PORT",
  "DESKTOP_STATIC_RENDERER",
  "DESKTOP_WS_URL",
  "DEV_ALLOWED_HOSTS",
  "DEV_ALLOWED_ORIGINS",
  "DEV_INSTANCE",
  "DEV_REMOTE_T3_SERVER_ENTRY_PATH",
  "DISABLE_AUTO_UPDATE",
  "HOST",
  "HOSTED_APP_URL",
  "LOG_LEVEL",
  "LOG_WS_EVENTS",
  "MODE",
  "NO_BROWSER",
  "OTLP_EXPORT_INTERVAL_MS",
  "OTLP_METRICS_URL",
  "OTLP_PROTOCOL",
  "OTLP_SERVICE_NAME",
  "OTLP_TRACES_URL",
  "PORT",
  "PORT_OFFSET",
  "PROJECT_ROOT",
  "RELAY_CLIENT_OTLP_TRACES_DATASET",
  "RELAY_CLIENT_OTLP_TRACES_URL",
  "RELAY_URL",
  "RESOURCE_MONITOR_PATH",
  "SINGLE_ORIGIN_DEV",
  "STRICT_PROVIDER_LIFECYCLE_GUARD",
  "TAILSCALE_SERVE",
  "TAILSCALE_SERVE_PORT",
  "TELEMETRY_ENABLED",
  "TELEMETRY_FLUSH_BATCH_SIZE",
  "TELEMETRY_MAX_BUFFERED_EVENTS",
  "TRACE_BATCH_WINDOW_MS",
  "TRACE_FILE",
  "TRACE_MAX_BYTES",
  "TRACE_MAX_FILES",
  "TRACE_MIN_LEVEL",
  "TRACE_TIMING_ENABLED",
  "WEB_SOURCEMAP",
  "WORKTREE_PATH",
] as const;

export type RuntimeOption = (typeof options)[number];
type Environment = Record<string, string | undefined>;

const runtimeNames = new Set([
  "CP_HOME",
  "CPLANE_HOME",
  ...options.map((key) => `CP_${key}`),
  "CP_SERVICE_LAUNCHER_CONTEXT",
  "T3_SERVICE_LAUNCHER_CONTEXT",
  "CP_BOOT_SERVICE_UNIT",
  "T3_BOOT_SERVICE_UNIT",
]);

export const isRuntimeEnvName = (name: string) => runtimeNames.has(name);

// The dev runner edits and deletes legacy keys. Normalize before editing,
// then mirror only the surviving values for old and new children.
export function legacyRuntimeEnv(env: Environment): Environment {
  const result = { ...env };
  for (const key of options) {
    const value = env[`CP_${key}`];
    if (value !== undefined) result[`T3CODE_${key}`] = value;
    delete result[`CP_${key}`];
  }
  return result;
}

export function runtimeChildPatch(env: Environment): Environment {
  const patch: Environment = {};
  for (const key of options) {
    const value = env[`CP_${key}`] ?? env[`T3CODE_${key}`];
    if (value !== undefined) {
      patch[`CP_${key}`] = value;
      patch[`T3CODE_${key}`] = value;
    }
  }
  return patch;
}
