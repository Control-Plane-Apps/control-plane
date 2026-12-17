import type { ProjectAssistant, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { LEDGER_DIR } from "../memory/MemoryLedger.ts";
import { projectSlugOf } from "../memory/schema.ts";
import * as ServerSettings from "../serverSettings.ts";
import { loadPlacedAgentContext } from "./assistantRuntime.ts";
import * as GlobalInstructions from "./globalInstructions.ts";
import { ledgerMemoryDirs } from "./projectMemory.ts";

// Fork-owned. The home side of a placed agent's Project context: the same
// files ProviderService reads for a local agent (Project folder, Memory Ledger,
// global instructions), rendered here and shipped with the first message.

export interface PlacedAgentContextInput {
  /** The home Project as stored: its coordinator (`assistant`) decides the agent's role block. */
  readonly project: {
    readonly id: string;
    readonly title: string;
    readonly workspaceRoot: string;
    readonly assistant?: ProjectAssistant | null | undefined;
  };
  readonly threadId: ThreadId;
  readonly title: string;
  readonly message: string;
  readonly homeLabel: string;
  readonly manager?: true;
}

/**
 * Resolves its services once. Without a file system or server config (some
 * test layers) the loader returns undefined, and any read failure does too:
 * a placed agent still starts, just without the shipped context.
 */
export const makePlacedAgentContextLoader = Effect.gen(function* () {
  const fileSystem = Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem));
  const path = Option.getOrUndefined(yield* Effect.serviceOption(Path.Path));
  const config = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig.ServerConfig));
  const settings = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerSettings.ServerSettingsService),
  );
  return (input: PlacedAgentContextInput): Effect.Effect<string | undefined> => {
    if (!fileSystem || !path || !config) return Effect.succeed(undefined);
    const readFile = (absolutePath: string) =>
      fileSystem.readFileString(absolutePath).pipe(Effect.orElseSucceed(() => ""));
    const listFiles = (absoluteDir: string) =>
      fileSystem
        .readDirectory(absoluteDir, { recursive: true })
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    const global = settings
      ? Effect.gen(function* () {
          const current = yield* settings.getSettings;
          const globalPath = GlobalInstructions.globalInstructionsPath(config.stateDir);
          return {
            path: globalPath,
            text: yield* readFile(globalPath),
            scopes: current.globalInstructions,
          };
        }).pipe(Effect.orElseSucceed(() => undefined))
      : Effect.succeed(undefined);
    return Effect.flatMap(global, (source) =>
      loadPlacedAgentContext({
        project: input.project,
        ...(input.manager ? { manager: true } : {}),
        threadId: input.threadId,
        title: input.title,
        message: input.message,
        homeLabel: input.homeLabel,
        readFile,
        listFiles,
        extraMemoryDirs: ledgerMemoryDirs(
          path.join(config.stateDir, LEDGER_DIR),
          projectSlugOf(input.project),
        ),
        global: source,
      }),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not build the Project context for a placed agent.", {
          threadId: input.threadId,
          cause,
        }).pipe(Effect.as(undefined)),
      ),
    );
  };
});
