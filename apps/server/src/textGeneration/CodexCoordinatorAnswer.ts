import type { StatusProvider } from "./TextGeneration.ts";
import * as Fiber from "effect/Fiber";
import { type CodexSettings, TextGenerationError } from "@cp/contracts";
import { getModelSelectionStringOptionValue } from "@cp/shared/model";
import { resolveSpawnCommand } from "@cp/shared/shell";
import * as CodexClient from "effect-codex-app-server/client";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import { expandHomePath } from "../pathExpansion.ts";
import { resolveCodexLaunchArgs } from "../provider/Layers/codexLaunchArgs.ts";
import {
  answerError,
  answerInstructions,
  answerPrompt,
  type CoordinatorAnswerInput,
} from "./CoordinatorAnswer.ts";

const disabled = [
  "hooks",
  "plugins",
  "remote_plugin",
  "remote_control",
  "apps",
  "shell_tool",
  "shell_snapshot",
  "multi_agent",
  "multi_agent_v2",
  "memories",
];

const isTextGenerationError = Schema.is(TextGenerationError);
const isInitialized = Schema.is(Schema.Struct({ codexHome: Schema.String }));

const isConfig = Schema.is(
  Schema.Struct({
    config: Schema.Struct({
      features: Schema.Record(Schema.String, Schema.Unknown),
      notify: Schema.Tuple([]),
      model_provider: Schema.NullOr(Schema.Literal("openai")),
    }),
  }),
);

// The stable protocol strips experimental fields. Require explicit acknowledgement on
// the fresh thread before sending any discussion or publication text.
const isIsolated = Schema.is(
  Schema.Struct({
    isolatedDynamicTools: Schema.Literal(true),
    approvalPolicy: Schema.Literal("never"),
    sandbox: Schema.Struct({
      type: Schema.Literal("readOnly"),
      networkAccess: Schema.Literal(false),
    }),
    activePermissionProfile: Schema.Null,
    instructionSources: Schema.Tuple([]),
    runtimeWorkspaceRoots: Schema.Tuple([]),
    model: Schema.String,
    modelProvider: Schema.Literal("openai"),
    thread: Schema.Struct({
      id: Schema.NonEmptyString,
      ephemeral: Schema.Literal(true),
      environments: Schema.Tuple([]),
      model: Schema.String,
      modelProvider: Schema.Literal("openai"),
      turns: Schema.Tuple([]),
    }),
  }),
);

const isFailure = Schema.is(
  Schema.Struct({
    error: Schema.Struct({
      message: Schema.String,
      codexErrorInfo: Schema.optional(Schema.Unknown),
    }),
    willRetry: Schema.optionalKey(Schema.Boolean),
  }),
);
const isFailedTurn = Schema.is(
  Schema.Struct({ turn: Schema.Struct({ error: Schema.Struct({ message: Schema.String }) }) }),
);
// Why the turn failed, for telling a used-up allowance or a lost sign-in apart.
// Kept as the cause, so the wording people see never contains it.
function turnFailure(params: unknown) {
  if (isFailure(params)) {
    const { message, codexErrorInfo } = params.error;
    return new Error(
      (typeof codexErrorInfo === "string" ? codexErrorInfo + ": " : "") + message.slice(0, 160),
    );
  }
  return isFailedTurn(params) ? new Error(params.turn.error.message.slice(0, 160)) : undefined;
}

const hasThreadId = Schema.is(Schema.Struct({ threadId: Schema.String }));
const isTurn = Schema.is(Schema.Struct({ turn: Schema.Struct({ id: Schema.NonEmptyString }) }));
const isCompleted = Schema.is(
  Schema.Struct({
    threadId: Schema.String,
    turn: Schema.Struct({
      id: Schema.String,
      status: Schema.Literal("completed"),
      error: Schema.Null,
      items: Schema.Array(
        Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) }),
      ),
    }),
  }),
);

function isolatable(config: CodexSettings, source: NodeJS.ProcessEnv) {
  return !(
    resolveCodexLaunchArgs(config.launchArgs, source) ||
    source.OPENAI_BASE_URL ||
    source.CODEX_API_KEY ||
    source.OPENAI_API_KEY ||
    !source.HOME
  );
}

/** Shown in the model picker, where this account can't be chosen for status updates. */
export const codexStatusUnsupportedReason = (config: CodexSettings, source: NodeJS.ProcessEnv) =>
  isolatable(config, source)
    ? undefined
    : "This Codex setup uses its own launch options, API key or address, which can't be kept separate for status updates.";

// Compare only inputs used by the isolated process. Never pool configurations
// that would fail the launch checks, even if another instance is already open.
export function codexStatusPoolKey(config: CodexSettings, source: NodeJS.ProcessEnv) {
  if (!isolatable(config, source)) return undefined;
  return JSON.stringify([
    config.binaryPath || "codex",
    config.homePath,
    config.shadowHomePath,
    source.HOME,
    source.CODEX_HOME,
    source.PATH,
  ]);
}

export const makeCodexConnection = Effect.fnUntraced(function* (
  config: CodexSettings,
  source: NodeJS.ProcessEnv,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  return Effect.gen(function* () {
    if (!isolatable(config, source) || !source.HOME) {
      return yield* answerError(
        "Cannot isolate this Codex configuration without changing account.",
      );
    }
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "cp-answer-" });
    // Codex itself resolves login from the instance's effective home, including auth overlays.
    // No credentials are read, copied or supplied by Control Plane.
    const env = {
      HOME: cwd,
      PATH: source.PATH,
      CODEX_HOME: config.homePath
        ? expandHomePath(config.homePath)
        : source.CODEX_HOME || path.join(source.HOME, ".codex"),
    };
    if (!path.isAbsolute(env.CODEX_HOME)) return yield* answerError("Ambiguous Codex home.");
    const command = yield* resolveSpawnCommand(
      config.binaryPath || "codex",
      [
        "app-server",
        "--stdio",
        ...disabled.flatMap((key) => ["--disable", key]),
        "-c",
        "notify=[]",
      ],
      { env },
    );
    if (command.shell) return yield* answerError("Codex requires a direct executable.");
    const child = yield* spawner.spawn(
      ChildProcess.make(command.command, command.args, {
        cwd,
        env,
        extendEnv: false,
        shell: false,
        forceKillAfter: "2 seconds",
      }),
    );
    const context = yield* Layer.build(CodexClient.layerChildProcess(child));
    const client = yield* Effect.service(CodexClient.CodexAppServerClient).pipe(
      Effect.provide(context),
    );
    const initialized = yield* client.raw.request("initialize", {
      clientInfo: { name: "control_plane_answer", version: "1" },
      capabilities: { experimentalApi: true },
    });
    if (
      !isInitialized(initialized) ||
      path.resolve(initialized.codexHome) !== path.resolve(env.CODEX_HOME)
    ) {
      return yield* answerError("Codex did not confirm the selected account home.");
    }
    yield* client.notify("initialized", undefined);
    const settings = yield* client.raw.request("config/read", { cwd });
    if (!isConfig(settings) || disabled.some((key) => settings.config.features[key] !== false)) {
      return yield* answerError(
        "Codex could not confirm disabled features and the configured provider.",
      );
    }
    return { client, cwd };
  });
});
export const makeCodexCoordinatorAnswer = Effect.fnUntraced(function* (
  config: CodexSettings,
  source: NodeJS.ProcessEnv,
) {
  const connect = yield* makeCodexConnection(config, source);
  return Effect.fn("CodexTextGeneration.generateCoordinatorAnswer")(
    function* (input: CoordinatorAnswerInput) {
      const prompt = yield* answerPrompt(input);
      const { modelSelection } = input;
      const model = modelSelection.model;
      const { client, cwd } = yield* connect;
      const started = yield* client.raw.request("thread/start", {
        cwd,
        model,
        ephemeral: true,
        isolatedDynamicTools: true,
        dynamicTools: [],
        environments: [],
        approvalPolicy: "never",
        sandbox: "read-only",
        allowProviderModelFallback: false,
        baseInstructions: answerInstructions,
        developerInstructions: "Use only the supplied JSON and return the answer as plain text.",
      });
      if (!isIsolated(started) || started.model !== model || started.thread.model !== model) {
        return yield* answerError(
          "Codex did not confirm an isolated thread with the selected model.",
        );
      }
      const threadId = started.thread.id;
      const effort = getModelSelectionStringOptionValue(modelSelection, "reasoningEffort");
      const turn = yield* client.raw.request("turn/start", {
        threadId,
        environments: [],
        input: [{ type: "text", text: prompt }],
        ...(effort ? { effort } : {}),
      });
      if (!isTurn(turn)) return yield* answerError("Codex did not confirm the isolated turn.");
      const events = yield* client.raw.notifications.pipe(
        Stream.filter(
          ({ method }) =>
            method === "turn/completed" ||
            method === "model/rerouted" ||
            method.startsWith("hook/") ||
            method === "error",
        ),
        Stream.runHead,
      );
      if (events._tag === "None" || events.value.method !== "turn/completed") {
        return yield* answerError(
          "Codex could not complete the isolated turn on the selected model.",
        );
      }
      const result = events.value.params;
      if (!isCompleted(result) || result.threadId !== threadId || result.turn.id !== turn.turn.id) {
        return yield* answerError("Codex returned an invalid isolated completion.");
      }
      const last = result.turn.items.at(-1);
      if (last?.type !== "agentMessage" || !last.text)
        return yield* answerError("Missing Codex answer.");
      return last.text;
    },
    Effect.scoped,
    Effect.timeout("90 seconds"),
    Effect.mapError((error) =>
      isTextGenerationError(error)
        ? error
        : answerError("Codex isolated generation is unsupported, failed or timed out."),
    ),
  );
});

export const makeCodexStatusProvider = Effect.fnUntraced(function* (
  config: CodexSettings,
  source: NodeJS.ProcessEnv,
) {
  const connect = yield* makeCodexConnection(config, source);
  return Effect.gen(function* () {
    const { client, cwd } = yield* connect;
    // The raw client exposes one queue, so route notifications before starting concurrent turns.
    const notifications = yield* Stream.broadcast(client.raw.notifications, { capacity: 256 });
    return {
      open: Effect.fnUntraced(function* (input) {
        const model = input.modelSelection.model;
        const started = yield* client.raw.request("thread/start", {
          cwd,
          model,
          ephemeral: true,
          isolatedDynamicTools: true,
          dynamicTools: [],
          environments: [],
          approvalPolicy: "never",
          sandbox: "read-only",
          allowProviderModelFallback: false,
          baseInstructions: input.instructions,
          developerInstructions: "Use only the supplied JSON and return only JSON.",
        });
        if (!isIsolated(started) || started.model !== model || started.thread.model !== model) {
          return yield* answerError(
            "Codex did not confirm an isolated thread with the selected model.",
          );
        }
        const threadId = started.thread.id;

        return {
          close: client.raw.request("thread/unsubscribe", { threadId }).pipe(Effect.asVoid),
          generate: Effect.fnUntraced(function* (prompt: string) {
            const pending = yield* notifications.pipe(
              Stream.filter(({ method, params }) => {
                if (
                  method !== "turn/completed" &&
                  method !== "model/rerouted" &&
                  method !== "error" &&
                  !method.startsWith("hook/")
                )
                  return false;
                // Codex is still working on the turn.
                if (method === "error" && isFailure(params) && params.willRetry) return false;
                return hasThreadId(params)
                  ? params.threadId === threadId
                  : method !== "turn/completed";
              }),
              Stream.runHead,
              Effect.forkScoped({ startImmediately: true }),
            );
            const turn = yield* client.raw.request("turn/start", {
              threadId,
              environments: [],
              input: [{ type: "text", text: prompt }],
              effort: "low",
            });
            if (!isTurn(turn))
              return yield* answerError("Codex did not confirm the isolated turn.");

            const events = yield* Fiber.join(pending);
            if (events._tag === "None" || events.value.method !== "turn/completed") {
              return yield* answerError(
                "Codex could not complete the isolated turn on the selected model.",
                events._tag === "Some" ? turnFailure(events.value.params) : undefined,
              );
            }
            const result = events.value.params;
            if (
              !isCompleted(result) ||
              result.threadId !== threadId ||
              result.turn.id !== turn.turn.id
            ) {
              return yield* answerError(
                "Codex returned an invalid isolated completion.",
                turnFailure(result),
              );
            }
            const last = result.turn.items.at(-1);
            if (last?.type !== "agentMessage" || !last.text)
              return yield* answerError("Missing Codex answer.");
            return last.text;
          }, Effect.scoped),
        };
      }),
    } satisfies StatusProvider;
  });
});
