import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";

const T3CODE_CODEX_LAUNCH_ARGS_ENV = "T3CODE_CODEX_LAUNCH_ARGS";

export const resolveCodexLaunchArgs = (
  launchArgs?: string,
  environment: NodeJS.ProcessEnv = process.env,
) =>
  (environment.CP_CODEX_LAUNCH_ARGS ?? environment[T3CODE_CODEX_LAUNCH_ARGS_ENV])?.trim() ||
  launchArgs?.trim() ||
  "";

const codexLaunchArgv = (launchArgs?: string): ReadonlyArray<string> => tokenizeCliArgs(launchArgs);

export const codexAppServerArgs = (launchArgs?: string) => [
  "app-server",
  ...codexLaunchArgv(launchArgs),
];

export const codexExecLaunchArgs = (launchArgs?: string) => {
  const args = codexLaunchArgv(launchArgs);
  const execArgs: Array<string> = [];

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === undefined) continue;

    if (arg === "--strict-config" || arg.startsWith("--config=") || arg.startsWith("-c=")) {
      execArgs.push(arg);
    } else if (arg === "--config" || arg === "-c" || arg === "--enable" || arg === "--disable") {
      const value = args[index + 1];
      if (value !== undefined && !value.startsWith("-")) {
        execArgs.push(arg, value);
        index++;
      }
    } else if (arg.startsWith("--enable=") || arg.startsWith("--disable=")) {
      execArgs.push(arg);
    }
  }

  return execArgs;
};

export const codexSessionAppServerArgs = (
  appServerArgs: ReadonlyArray<string> | undefined,
  launchArgs: string | undefined,
) => {
  const launchAppServerArgs = codexAppServerArgs(launchArgs);
  return appServerArgs ? [...launchAppServerArgs, ...appServerArgs] : launchAppServerArgs;
};

/**
 * The first Codex known to accept `mcp_servers.<name>.omit_tools_from` (NickPC
 * runs it). Codex rejects an unknown `-c` key and will not start, so older or
 * unknown versions never get the key.
 */
const CODEX_OMIT_TOOLS_FROM_MIN: readonly [number, number, number] = [0, 173, 0];

/** Whether this Codex version accepts `omit_tools_from`; false when unknown or unparseable. */
export function codexSupportsOmitToolsFrom(version: string | null | undefined): boolean {
  const match = version?.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return false;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
  for (let index = 0; index < 3; index++) {
    const part = parts[index] ?? 0;
    const min = CODEX_OMIT_TOOLS_FROM_MIN[index] ?? 0;
    if (part !== min) return part > min;
  }
  return true;
}

/**
 * Code-mode Codex (gpt-6.x) defers MCP tools: they are left out of the model's
 * tool list and reachable only through `exec`'s `tools` object, so agents read
 * "memory_recall" in their instructions and never find it. Listing the server
 * as omitted from code mode and the deferred set puts its tools in the
 * top-level list, the way Codex's own computer-use plugin does.
 */
export function codexDirectMcpToolArgs(
  serverName: string,
  version: string | null | undefined,
): ReadonlyArray<string> {
  return codexSupportsOmitToolsFrom(version)
    ? ["-c", `mcp_servers.${serverName}.omit_tools_from=["code_mode","deferred"]`]
    : [];
}
