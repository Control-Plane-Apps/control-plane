import { TextGenerationError } from "@cp/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { AcpRequestError } from "effect-acp/errors";
import * as EffectAcpSchema from "effect-acp/schema";

import {
  antigravityModelOptions,
  resolveAntigravityModel,
} from "../provider/acp/AntigravityAcpSupport.ts";
import { extractModelConfigId, parseSessionModeState } from "../provider/acp/AcpRuntimeModel.ts";
import type { AcpSessionRuntime } from "../provider/acp/AcpSessionRuntime.ts";
import { removeAntigravitySessionFiles } from "../provider/acp/AntigravitySessionFiles.ts";
import type { AntigravityTextGenerationOptions } from "./AntigravityTextGeneration.ts";
import type { StatusProvider } from "./TextGeneration.ts";

const operation = "generateThreadTitle";
const REPLY_TIMEOUT = "75 seconds";
export const ANTIGRAVITY_MAX_OUTPUT_CHARS = 128_000;
export const isAntigravityHelperSessionId = Schema.is(Schema.String.check(Schema.isUUID(4)));
const decodeNewSession = Schema.decodeUnknownEffect(EffectAcpSchema.NewSessionResponse);
const decodePrompt = Schema.decodeUnknownEffect(EffectAcpSchema.PromptResponse);
const isTextGenerationError = Schema.is(TextGenerationError);

type ToolHandlers = Pick<
  AcpSessionRuntime["Service"],
  | "handleRequestPermission"
  | "handleElicitation"
  | "handleReadTextFile"
  | "handleWriteTextFile"
  | "handleCreateTerminal"
  | "handleTerminalOutput"
  | "handleTerminalWaitForExit"
  | "handleTerminalKill"
  | "handleTerminalRelease"
  | "handleUnknownExtRequest"
>;

/** A helper answers from its prompt alone. Any tool, file or user request ends it. */
export const refuseAntigravityTools = Effect.fnUntraced(function* (
  runtime: ToolHandlers,
  reject: (detail: string) => Effect.Effect<void>,
) {
  const refuse = () =>
    reject("Antigravity text generation requested a tool or user input.").pipe(
      Effect.andThen(
        Effect.fail(
          new AcpRequestError({
            code: -32601,
            errorMessage: "Tools and user input are disabled for text generation.",
          }),
        ),
      ),
    );
  yield* runtime.handleRequestPermission(() =>
    reject("Antigravity text generation requested a tool permission or user input.").pipe(
      Effect.as({ outcome: { outcome: "cancelled" as const } }),
    ),
  );
  yield* runtime.handleElicitation(() =>
    reject("Antigravity text generation requested user input.").pipe(
      Effect.as({ action: { action: "decline" as const } }),
    ),
  );
  yield* runtime.handleReadTextFile(refuse);
  yield* runtime.handleWriteTextFile(refuse);
  yield* runtime.handleCreateTerminal(refuse);
  yield* runtime.handleTerminalOutput(refuse);
  yield* runtime.handleTerminalWaitForExit(refuse);
  yield* runtime.handleTerminalKill(refuse);
  yield* runtime.handleTerminalRelease(refuse);
  yield* runtime.handleUnknownExtRequest(refuse);
});

/**
 * One helper process shared by every board on this account. Each update gets a
 * fresh native session, so no board sees another's content or its own earlier
 * prompts, and only the first update pays for starting the process. The next
 * session is opened ahead of time. It stays empty until one update takes it.
 */
export const makeAntigravityStatusProvider = Effect.fnUntraced(function* (
  options: AntigravityTextGenerationOptions & {
    readonly available: Effect.Effect<boolean>;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const poolScope = yield* Scope.Scope;
  const starting = yield* Semaphore.make(1);
  const fail = (detail: string, cause?: unknown) =>
    new TextGenerationError({ operation, detail, ...(cause === undefined ? {} : { cause }) });
  const forgetSession = (sessionId: string | undefined, cwd: string) =>
    removeAntigravitySessionFiles({
      profileDirectory: options.profileDirectory,
      sessionId,
      cwd,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

  const launch = Effect.fnUntraced(function* () {
    if (!(yield* options.available))
      return yield* fail(
        "Antigravity text generation is unavailable for profiles with global hooks or MCP configuration.",
      );
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "cp-antigravity-status-" });
    const sessions = new Set<string>();
    // Runs after the process below has closed, so nothing can write them again.
    yield* Effect.addFinalizer(() =>
      Effect.forEach(sessions, (id) => forgetSession(id, cwd), { discard: true }),
    );
    const runtime = yield* options.makeRuntime(cwd);
    yield* runtime.getEvents().pipe(
      Stream.runForEach((event) =>
        event._tag === "EventStreamBarrier"
          ? Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid)
          : Effect.void,
      ),
      Effect.forkScoped,
    );
    const broken = yield* Deferred.make<never, TextGenerationError>();
    const reject = (detail: string) => Deferred.fail(broken, fail(detail)).pipe(Effect.asVoid);
    const replies = new Map<string, string>();
    yield* refuseAntigravityTools(runtime, reject);
    yield* runtime.handleSessionUpdate(({ sessionId, update }) => {
      if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")
        return reject("Antigravity attempted tool work during text generation.");
      const reply = replies.get(sessionId);
      if (
        reply === undefined ||
        update.sessionUpdate !== "agent_message_chunk" ||
        update.content.type !== "text"
      )
        return Effect.void;
      if (reply.length + update.content.text.length > ANTIGRAVITY_MAX_OUTPUT_CHARS)
        return reject("Antigravity text generation exceeded the output limit.");
      replies.set(sessionId, reply + update.content.text);
      return Effect.void;
    });
    const started = yield* runtime.start();
    if (!isAntigravityHelperSessionId(started.sessionId))
      return yield* fail("Antigravity returned an invalid text helper session ID.");
    sessions.add(started.sessionId);
    let unused: EffectAcpSchema.NewSessionResponse | undefined = {
      ...started.sessionSetupResult,
      sessionId: started.sessionId,
    };
    const openSession = Effect.fnUntraced(function* () {
      const setup = yield* runtime
        .request("session/new", { cwd, mcpServers: [] })
        .pipe(Effect.flatMap(decodeNewSession));
      if (!isAntigravityHelperSessionId(setup.sessionId) || sessions.has(setup.sessionId))
        return yield* fail("Antigravity returned an invalid text helper session ID.");
      sessions.add(setup.sessionId);
      return setup;
    });
    /** An empty session with the model already chosen. */
    const prepare = Effect.fnUntraced(function* (model: string, defaultModel: string | undefined) {
      const first = unused;
      unused = undefined;
      const setup = first ?? (yield* openSession());
      const { sessionId } = setup;
      const configure = (configId: string, value: string) =>
        runtime.request("session/set_config_option", { sessionId, configId, value });
      if (parseSessionModeState(setup)?.currentModeId !== "default")
        yield* configure("mode", "default");
      const configOptions = setup.configOptions ?? [];
      const modelConfigId = extractModelConfigId(setup) ?? "model";
      const selected = resolveAntigravityModel({ configOptions, model, defaultModel });
      const current = configOptions.find((option) => option.id === modelConfigId);
      if (
        selected !== undefined &&
        !(current?.type === "select" && current.currentValue === selected)
      ) {
        if (!antigravityModelOptions(configOptions).some((option) => option.value === selected))
          return yield* fail("Could not select the Antigravity model for text generation.");
        yield* configure(modelConfigId, selected);
      }
      return sessionId;
    });
    const scope = yield* Scope.Scope;
    const spares = new Map<string, Fiber.Fiber<string, Effect.Error<ReturnType<typeof prepare>>>>();

    const reply = Effect.fnUntraced(function* (prompt: string, model: string) {
      const defaultModel = yield* options.defaultModel ?? Effect.succeed(undefined);
      const key = `${model}\n${defaultModel ?? ""}`;
      const fresh = prepare(model, defaultModel);
      const spare = spares.get(key);
      // Taken before anything else runs, so two updates never share a session.
      spares.delete(key);
      const sessionId = yield* spare ? Fiber.join(spare).pipe(Effect.catch(() => fresh)) : fresh;
      replies.set(sessionId, "");
      return yield* Effect.gen(function* () {
        const result = yield* runtime
          .request("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] })
          .pipe(Effect.flatMap(decodePrompt));
        if (yield* Deferred.isDone(broken)) return yield* Deferred.await(broken);
        if (result.stopReason === "cancelled")
          return yield* fail("Antigravity text generation was cancelled.");
        if ((yield* fs.readDirectory(cwd)).length > 0)
          return yield* fail("Antigravity wrote files during text generation.");
        const text = replies.get(sessionId)?.trim();
        if (!text) return yield* fail("Antigravity returned empty text generation output.");
        if (!spares.has(key)) spares.set(key, yield* Effect.forkIn(fresh, scope));
        return text;
      }).pipe(
        Effect.onInterrupt(() =>
          runtime
            .notify("session/cancel", { sessionId })
            .pipe(Effect.timeoutOption(2_000), Effect.ignore),
        ),
        Effect.ensuring(
          Effect.gen(function* () {
            replies.delete(sessionId);
            const closed = yield* runtime
              .request("session/close", { sessionId })
              .pipe(Effect.timeout("2 seconds"), Effect.exit);
            if (Exit.isSuccess(closed)) yield* forgetSession(sessionId, cwd);
          }),
        ),
      );
    });
    return {
      reply: (prompt: string, model: string) =>
        reply(prompt, model).pipe(Effect.raceFirst(Deferred.await(broken))),
    };
  });

  type Helper = Effect.Success<ReturnType<typeof launch>> & { readonly scope: Scope.Closeable };
  let current: Helper | undefined;
  const discard = (scope: Scope.Closeable) =>
    Effect.suspend(() => {
      if (current?.scope === scope) current = undefined;
      return Scope.close(scope, Exit.void);
    });
  const helper = starting.withPermits(1)(
    Effect.suspend(() => {
      if (current) return Effect.succeed(current);
      return Effect.gen(function* () {
        const scope = yield* Scope.fork(poolScope);
        const started = yield* options
          .withProcess(discard(scope), launch().pipe(Scope.provide(scope)))
          .pipe(
            Effect.provideService(Scope.Scope, scope),
            Effect.onError(() => discard(scope)),
          );
        return (current = { ...started, scope });
      });
    }),
  );

  return {
    open: (input) =>
      Effect.succeed({
        close: Effect.void,
        generate: (prompt: string) =>
          Effect.gen(function* () {
            const live = yield* helper;
            return yield* live
              .reply(
                [
                  "Use only the input below. Do not use tools, read or write files, run commands, or ask questions.",
                  "Return only the requested JSON object.",
                  "",
                  input.instructions,
                  prompt,
                  "",
                  // Only the last line stops these models from reasoning first,
                  // which takes longer than the answer itself.
                  "Answer now with only the JSON. Do not think first.",
                ].join("\n"),
                input.modelSelection.model,
              )
              .pipe(
                Effect.timeoutOrElse({
                  duration: REPLY_TIMEOUT,
                  orElse: () => Effect.fail(fail("Antigravity text generation timed out.")),
                }),
                // A failed helper may hold a stale login or a stuck process.
                Effect.tapError(() => discard(live.scope)),
              );
          }).pipe(
            Effect.mapError((cause) =>
              isTextGenerationError(cause)
                ? cause
                : fail("Antigravity text generation failed.", cause),
            ),
          ),
      }),
  } satisfies StatusProvider;
});
