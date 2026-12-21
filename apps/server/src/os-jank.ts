import { type HomeVariant, resolveHome } from "@cp/shared/home";
import { HostProcessEnvironment, HostProcessPlatform } from "@cp/shared/hostProcess";
import {
  listLoginShellCandidates,
  mergePathEntries,
  readPathFromLoginShell,
  readPathFromLaunchctl,
  resolveWindowsEnvironment,
} from "@cp/shared/shell";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as NodeOS from "node:os";

function logPathHydrationWarning(message: string, error?: unknown): void {
  process.stderr.write(
    `[server] ${message} ${error instanceof Error ? error.message : (error ?? "")}\n`,
  );
}

function hydratePosixPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): void {
  let shellPath: string | undefined;
  for (const shell of listLoginShellCandidates(platform, env.SHELL)) {
    try {
      shellPath = readPathFromLoginShell(shell);
    } catch (error) {
      logPathHydrationWarning(`Failed to read PATH from login shell ${shell}.`, error);
    }

    if (shellPath) break;
  }

  const launchctlPath = platform === "darwin" && !shellPath ? readPathFromLaunchctl() : undefined;
  const mergedPath = mergePathEntries(shellPath ?? launchctlPath, env.PATH, platform);
  if (mergedPath) {
    env.PATH = mergedPath;
  }
}

export function hydratePosixHome(
  env: NodeJS.ProcessEnv,
  resolveHomeDir = () => NodeOS.userInfo().homedir,
): void {
  if ((env.HOME?.trim() ?? "").length > 0) return;

  const homeDir = resolveHomeDir();
  if (homeDir.length > 0) {
    env.HOME = homeDir;
  }
}

export const fixPath = Effect.fn("fixPath")(function* (): Effect.fn.Return<
  void,
  never,
  FileSystem.FileSystem | Path.Path
> {
  const platform = yield* HostProcessPlatform;
  const env = yield* HostProcessEnvironment;

  if (platform === "win32") {
    const repairedEnvironment = yield* resolveWindowsEnvironment(env).pipe(
      Effect.catchDefect((defect) =>
        Effect.sync(() => {
          logPathHydrationWarning("Failed to hydrate PATH from the user environment.", defect);
          return {} as Partial<NodeJS.ProcessEnv>;
        }),
      ),
    );
    for (const [key, value] of Object.entries(repairedEnvironment)) {
      if (value !== undefined) {
        env[key] = value;
      }
    }
    return;
  }

  if (platform !== "darwin" && platform !== "linux") return;

  yield* Effect.sync(() => hydratePosixHome(env)).pipe(
    Effect.catchDefect((defect) =>
      Effect.sync(() => {
        logPathHydrationWarning("Failed to hydrate HOME from the user account.", defect);
      }),
    ),
  );
  yield* Effect.sync(() => hydratePosixPath(env, platform)).pipe(
    Effect.catchDefect((defect) =>
      Effect.sync(() => {
        logPathHydrationWarning("Failed to hydrate PATH from the user environment.", defect);
      }),
    ),
  );
});

export const expandHomePath = Effect.fn(function* (input: string) {
  const { join } = yield* Path.Path;
  if (input === "~") {
    return NodeOS.homedir();
  }
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return join(NodeOS.homedir(), input.slice(2));
  }
  return input;
});

const HomeEnvConfig = Config.all({
  CPLANE_HOME: Config.String("CPLANE_HOME").pipe(Config.option, Config.map(Option.getOrUndefined)),
  T3CODE_HOME: Config.String("T3CODE_HOME").pipe(Config.option, Config.map(Option.getOrUndefined)),
});

/**
 * The server's home via the shared resolver. `baseDir` is `--base-dir`; it
 * outranks `CPLANE_HOME` and `T3CODE_HOME`, and every explicit value gets `~`
 * expanded and is made absolute. `variant: "dev"` is for a dev server, whose
 * implicit state lives in `<home>/dev`.
 */
export const resolveBaseDir = Effect.fn(function* (
  input: { readonly baseDir?: string | undefined; readonly variant?: HomeVariant } = {},
) {
  const { resolve } = yield* Path.Path;
  const env = yield* HomeEnvConfig;
  const absolute = Effect.fn(function* (raw: string | undefined) {
    const value = raw?.trim();
    return value ? resolve(yield* expandHomePath(value)) : undefined;
  });
  return yield* resolveHome({
    // Read per call, like `expandHomePath`, so tests can point it at a temp dir.
    homeDirectory: NodeOS.homedir(),
    homeDir: yield* absolute(input.baseDir),
    env: {
      CPLANE_HOME: yield* absolute(env.CPLANE_HOME),
      T3CODE_HOME: yield* absolute(env.T3CODE_HOME),
    },
    variant: input.variant,
  });
});
