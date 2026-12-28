import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AntigravitySettings,
  ApprovalRequestId,
  ProviderInstanceId,
  ThreadId,
  type ProviderRuntimeEvent,
} from "@cp/contracts";
import * as Deferred from "effect/Deferred";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import * as AcpErrors from "effect-acp/errors";
import type * as AcpSchema from "effect-acp/schema";

import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import * as ProviderSessionRuntime from "../../persistence/ProviderSessionRuntime.ts";
import * as AnalyticsService from "../../telemetry/AnalyticsService.ts";
import { ProviderAdapterRegistry } from "../Services/ProviderAdapterRegistry.ts";
import { ProviderService } from "../Services/ProviderService.ts";
import { makeAdapterRegistryMock } from "../testUtils/providerAdapterRegistryMock.ts";
import { NoOpProviderEventLoggers, ProviderEventLoggers } from "./ProviderEventLoggers.ts";
import { makeProviderServiceLive } from "./ProviderService.ts";
import { ProviderSessionDirectoryLive } from "./ProviderSessionDirectory.ts";
import { ServerConfig } from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { assertDesignHandoff, useProjectRole } from "./designHandoff.testUtils.ts";
import { ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE } from "../antigravityAuthSupport.ts";
import type { AcpSessionRuntimeEvent } from "../acp/AcpSessionRuntime.ts";
import { makeAntigravityAcpRuntime } from "../acp/AntigravityAcpSupport.ts";
import {
  mergeToolCallState,
  parseSessionUpdateEvent,
  type AcpToolCallState,
} from "../acp/AcpRuntimeModel.ts";
import { makeAntigravityAdapter, type AntigravityAdapterOptions } from "./AntigravityAdapter.ts";

const instanceId = ProviderInstanceId.make("antigravity-test");
const threadId = ThreadId.make("antigravity-thread");
const nativeSessionId = "b75db7e9-cd99-40e5-aa63-ac2b4674a6a9";
const nativeDefault = "gemini-test-low";
const nativeAlternative = "gemini-test-high";
const decodeSettings = Schema.decodeSync(AntigravitySettings);
const isModelWrite = Schema.is(Schema.Struct({ configId: Schema.Literal("model") }));
const decodeRequestLog = Schema.decodeEffect(
  Schema.Array(
    Schema.fromJsonString(
      Schema.Struct({ method: Schema.String, params: Schema.optional(Schema.Unknown) }),
    ),
  ),
);

interface NativePrompt {
  readonly index: number;
  readonly content: ReadonlyArray<AcpSchema.ContentBlock>;
  readonly result: Deferred.Deferred<AcpSchema.PromptResponse, AcpErrors.AcpError>;
}

type Runtime = Effect.Success<ReturnType<AntigravityAdapterOptions["makeRuntime"]>>;

function nativeToolUpdate(
  update: Extract<
    AcpSchema.SessionNotification["update"],
    { sessionUpdate: "tool_call" | "tool_call_update" }
  >,
  previous?: AcpToolCallState,
) {
  const event = parseSessionUpdateEvent({ sessionId: nativeSessionId, update }).events.find(
    (event) => event._tag === "ToolCallUpdated",
  );
  if (!event) throw new Error("Expected a native tool update");
  return { ...event, toolCall: mergeToolCallState(previous, event.toolCall) };
}

const makeHarness = Effect.fn("makeAntigravityAdapterHarness")(function* (options?: {
  readonly enabled?: boolean;
  readonly makeStopLock?: AntigravityAdapterOptions["makeStopLock"];
  readonly verify?: Effect.Effect<void>;
  readonly instanceId?: ProviderInstanceId;
  readonly completeAfter?: number;
  readonly holdCancel?: boolean;
  readonly holdClose?: boolean;
  readonly holdDispatch?: boolean;
  readonly configure?: (step: "model" | "mode") => Effect.Effect<void>;
}) {
  const runtimeEvents = yield* Queue.unbounded<AcpSessionRuntimeEvent>();
  const canonicalEvents = yield* Queue.unbounded<ProviderRuntimeEvent>();
  const prompts = yield* Queue.unbounded<NativePrompt>();
  const cancellations = yield* Queue.unbounded<number>();
  const cancelRelease = yield* Deferred.make<void>();
  const closeStarted = yield* Deferred.make<void>();
  const closeRelease = yield* Deferred.make<void>();
  const dispatchStarted = yield* Deferred.make<void>();
  const dispatchRelease = yield* Deferred.make<void>();
  const seen: ProviderRuntimeEvent[] = [];
  const calls: string[] = [];
  const launches: Array<Parameters<AntigravityAdapterOptions["makeRuntime"]>[0]> = [];
  const stops: Array<Effect.Effect<void>> = [];
  const controls = { failModel: false, failAuth: false, authInvalidations: 0, closed: 0 };
  let currentModel = nativeDefault;
  let promptIndex = 0;
  let active: NativePrompt | undefined;
  const fileHandlers: {
    read?: Parameters<Runtime["handleReadTextFile"]>[0];
    write?: Parameters<Runtime["handleWriteTextFile"]>[0];
  } = {};
  let permissionHandler:
    | ((
        request: AcpSchema.RequestPermissionRequest,
      ) => Effect.Effect<AcpSchema.RequestPermissionResponse, AcpErrors.AcpError>)
    | undefined;

  const configOptions = (): ReadonlyArray<AcpSchema.SessionConfigOption> => [
    {
      id: "model",
      name: "Model",
      type: "select",
      category: "model",
      currentValue: currentModel,
      options: [
        { value: nativeDefault, name: "Gemini test low" },
        { value: nativeAlternative, name: "Gemini test high" },
      ],
    },
  ];
  const drainEvents = Effect.gen(function* () {
    const acknowledge = yield* Deferred.make<void>();
    yield* Queue.offer(runtimeEvents, { _tag: "EventStreamBarrier", acknowledge });
    yield* Deferred.await(acknowledge);
  });
  const emitNative = (event: AcpSessionRuntimeEvent) =>
    Queue.offer(runtimeEvents, event).pipe(Effect.asVoid);
  const runtime: Effect.Success<ReturnType<AntigravityAdapterOptions["makeRuntime"]>> = {
    handleRequestPermission: (handler) =>
      Effect.sync(() => {
        permissionHandler = handler;
      }),
    handleReadTextFile: (handler) =>
      Effect.sync(() => {
        fileHandlers.read = handler;
      }),
    handleWriteTextFile: (handler) =>
      Effect.sync(() => {
        fileHandlers.write = handler;
      }),
    start: () =>
      Effect.gen(function* () {
        if (controls.failAuth) {
          return yield* new AcpErrors.AcpTransportError({
            detail: ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
            cause: undefined,
          });
        }
        currentModel = nativeDefault;
        calls.push("start");
        yield* emitNative({
          _tag: "AvailableCommandsUpdated",
          availableCommands: [
            { name: "plan", description: "Create a plan" },
            { name: "logout", description: "Sign out" },
          ],
          rawPayload: {},
        });
        return {
          sessionId: nativeSessionId,
          initializeResult: {
            protocolVersion: 1,
            agentCapabilities: { sessionCapabilities: { resume: {} } },
          },
          sessionSetupResult: { sessionId: nativeSessionId, configOptions: configOptions() },
          modelConfigId: "model",
        };
      }),
    getConfigOptions: Effect.sync(configOptions),
    verifyAssignedModel: (session, model) =>
      Effect.gen(function* () {
        if (options?.verify) yield* options.verify;
        calls.push("verify:" + model);
        return Effect.sync(
          () => session === nativeSessionId && currentModel === model && !controls.failModel,
        );
      }),
    setModel: (model) =>
      Effect.gen(function* () {
        calls.push(`model:${model}`);
        if (controls.failModel) {
          controls.failModel = false;
          return yield* AcpErrors.AcpRequestError.invalidParams("Native model selection failed.");
        }
        if (options?.configure) yield* options.configure("model");
        currentModel = model;
      }),
    setMode: (mode) =>
      Effect.gen(function* () {
        calls.push(`mode:${mode}`);
        if (options?.configure) yield* options.configure("mode");
        return {};
      }),
    getEvents: () => Stream.fromQueue(runtimeEvents),
    drainEvents,
    prompt: (payload, promptOptions) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(dispatchStarted, undefined);
        if (options?.holdDispatch) yield* Deferred.await(dispatchRelease);
        if (promptOptions?.checkDispatch) yield* promptOptions.checkDispatch;
        if (promptOptions?.onDispatch) yield* promptOptions.onDispatch;
        const prompt: NativePrompt = {
          index: ++promptIndex,
          content: payload.prompt,
          result: yield* Deferred.make<AcpSchema.PromptResponse, AcpErrors.AcpError>(),
        };
        active = prompt;
        calls.push(`prompt:${prompt.index}`);
        if (promptOptions?.dispatched) yield* Deferred.succeed(promptOptions.dispatched, undefined);
        yield* Queue.offer(prompts, prompt);
        if (options?.completeAfter !== undefined && prompt.index > options.completeAfter)
          yield* Deferred.succeed(prompt.result, { stopReason: "end_turn" });
        return yield* Deferred.await(prompt.result).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (active === prompt) active = undefined;
            }),
          ),
        );
      }),
    cancel: Effect.gen(function* () {
      const prompt = active;
      if (!prompt) return;
      calls.push(`cancel:${prompt.index}`);
      yield* Queue.offer(cancellations, prompt.index);
      if (options?.holdCancel) yield* Deferred.await(cancelRelease);
      yield* Deferred.succeed(prompt.result, { stopReason: "cancelled" });
      yield* Deferred.await(prompt.result);
      yield* drainEvents;
      calls.push(`drained:${prompt.index}`);
    }),
  };
  const commandUpdates: Array<ReadonlyArray<AcpSchema.AvailableCommand>> = [];
  const adapter = yield* makeAntigravityAdapter(
    decodeSettings({ enabled: options?.enabled ?? true }),
    {
      instanceId: options?.instanceId ?? instanceId,
      ...(options?.makeStopLock ? { makeStopLock: options.makeStopLock } : {}),
      makeRuntime: (input) =>
        Effect.gen(function* () {
          launches.push(input);
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              yield* Deferred.succeed(closeStarted, undefined);
              if (options?.holdClose) yield* Deferred.await(closeRelease);
              controls.closed += 1;
            }),
          );
          return runtime;
        }),
      withProcess: (stop, task) =>
        Effect.suspend(() => {
          stops.push(stop);
          return task;
        }),
      onAvailableCommands: (commands) =>
        Effect.sync(() => {
          commandUpdates.push(commands);
        }),
      onAuthRequired: Effect.sync(() => {
        controls.authInvalidations += 1;
      }),
    },
  );
  yield* adapter.streamEvents.pipe(
    Stream.runForEach((event) =>
      Effect.sync(() => {
        seen.push(event);
      }).pipe(Effect.andThen(Queue.offer(canonicalEvents, event))),
    ),
    Effect.forkScoped({ startImmediately: true }),
  );
  yield* Effect.addFinalizer(() =>
    Effect.all([
      Deferred.succeed(cancelRelease, undefined),
      Deferred.succeed(closeRelease, undefined),
      Deferred.succeed(dispatchRelease, undefined),
    ]).pipe(Effect.asVoid),
  );
  const waitForEvent = Effect.fn("AntigravityAdapterTest.waitForEvent")(function* <
    T extends ProviderRuntimeEvent,
  >(predicate: (event: ProviderRuntimeEvent) => event is T) {
    while (true) {
      const event = yield* Queue.take(canonicalEvents);
      if (predicate(event)) return event;
    }
  });
  const invokePermission = (request: AcpSchema.RequestPermissionRequest) =>
    Effect.suspend(() =>
      permissionHandler
        ? permissionHandler(request)
        : Effect.die("Missing native permission handler"),
    );
  return {
    fileHandlers,
    adapter,
    calls,
    launches,
    commandUpdates,
    controls,
    seen,
    stops,
    waitForEvent,
    emitNative,
    invokePermission,
    closeStarted,
    closeRelease,
    cancelRelease,
    dispatchStarted,
    dispatchRelease,
    nextPrompt: Queue.take(prompts),
    nextCancellation: Queue.take(cancellations),
    drainEvents,
    hasActivePrompt: () => active !== undefined,
  };
});

const providerLayer = (adapter: Effect.Success<ReturnType<typeof makeAntigravityAdapter>>) =>
  makeProviderServiceLive().pipe(
    Layer.provide(ServerSettingsService.layerTest()),
    Layer.provide(
      Layer.succeed(
        ProviderAdapterRegistry,
        makeAdapterRegistryMock({ [adapter.provider]: adapter }),
      ),
    ),
    Layer.provide(
      ProviderSessionDirectoryLive.pipe(
        Layer.provide(ProviderSessionRuntime.layer),
        Layer.provide(SqlitePersistenceMemory),
      ),
    ),
    Layer.provide(AnalyticsService.layerTest),
    Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
  );

const layer = ServerConfig.layerTest(process.cwd(), {
  prefix: "cp-antigravity-adapter-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

it.layer(layer)("AntigravityAdapter", (it) => {
  it.effect("sends no prompt when interrupted during suspended model verification", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const h = yield* makeHarness({
        verify: Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
        completeAfter: 0,
      });
      yield* h.adapter.startSession({ threadId, cwd: process.cwd(), runtimeMode: "full-access" });
      const sending = yield* h.adapter
        .sendTurn({ threadId, input: "work" }, Effect.succeed(true), nativeDefault)
        .pipe(Effect.exit, Effect.forkChild);
      yield* Deferred.await(entered);
      const stop = yield* h.adapter
        .interruptTurn(threadId)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(stop);
      const result = yield* Fiber.join(sending);
      expect(h.calls.filter((call) => call.startsWith("prompt:"))).toEqual([]);
      expect(Exit.isFailure(result)).toBe(true);
    }),
  );

  it.effect("refuses a queued clarification when its original turn finishes", () =>
    Effect.gen(function* () {
      const defaultInstance = ProviderInstanceId.make("antigravity");
      const h = yield* makeHarness({ instanceId: defaultInstance, completeAfter: 1 });
      const queued = yield* Deferred.make<void>();
      const adapter: typeof h.adapter = {
        ...h.adapter,
        sendTurn: (...args) =>
          Effect.gen(function* () {
            const send = h.adapter.sendTurn(...args);
            if (args[0].input !== "answer") return yield* send;
            const waiting = yield* send.pipe(Effect.forkChild({ startImmediately: true }));
            yield* Deferred.succeed(queued, undefined);
            return yield* Fiber.join(waiting);
          }),
      };
      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        const modelSelection = { instanceId: defaultInstance, model: nativeDefault };
        yield* provider.startSession(threadId, {
          threadId,
          provider: adapter.provider,
          providerInstanceId: defaultInstance,
          cwd: process.cwd(),
          runtimeMode: "full-access",
          modelSelection,
        });
        const guard = { requiredModel: nativeDefault, phaseAuthorized: Effect.succeed(true) };
        const first = yield* provider
          .sendTurn({ threadId, input: "work", modelSelection }, guard)
          .pipe(Effect.forkChild);
        const original = yield* h.nextPrompt;
        const expectedTurnId = (yield* adapter.listSessions())[0]?.activeTurnId;
        if (!expectedTurnId) throw new Error("Missing original turn");
        const answer = yield* provider
          .sendTurn({ threadId, input: "answer", modelSelection }, { ...guard, expectedTurnId })
          .pipe(Effect.exit, Effect.forkChild);
        yield* Deferred.await(queued);
        // The send answers only when the turn ends. The start is reported before that.
        expect(h.seen.filter((event) => event.type === "turn.started")).toHaveLength(1);
        expect(first.pollUnsafe()).toBeUndefined();
        yield* Deferred.succeed(original.result, { stopReason: "end_turn" });
        yield* Fiber.join(first);
        const result = yield* Fiber.join(answer);
        expect(h.calls.filter((call) => call.startsWith("prompt:"))).toEqual(["prompt:1"]);
        expect(h.seen.filter((event) => event.type === "turn.started")).toHaveLength(1);
        expect(Exit.isFailure(result)).toBe(true);
      }).pipe(Effect.provide(providerLayer(adapter)));
    }),
  );

  it.effect.each([
    "exact",
    "mismatch",
    "missing",
    "resume",
    "low",
    "resume future",
    "resume mismatch",
    "resume missing",
  ] as const)(
    "routes Neon through the provider service and native ACP on %s readback",
    (scenario) =>
      Effect.gen(function* () {
        const resume = scenario.startsWith("resume");
        const expected = !scenario.includes("mismatch") && !scenario.includes("missing");
        const instanceId = ProviderInstanceId.make("antigravity");
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "cp-neon-" });
        const requestLog = path.join(cwd, "requests.ndjson");
        const mock = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const crypto = yield* Crypto.Crypto;
        const adapter = yield* makeAntigravityAdapter(decodeSettings({ enabled: true }), {
          instanceId,
          withProcess: (_stop, task) => task,
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mock],
                cwd,
                extendEnv: false,
                env: {
                  CP_ACP_ANTIGRAVITY: "1",
                  CP_ACP_NEON_FIXTURE: input.resumeSessionId
                    ? scenario.replace("resume ", "")
                    : resume
                      ? "exact"
                      : scenario,
                  CP_ACP_REQUEST_LOG_PATH: requestLog,
                },
              },
            }).pipe(Effect.provideService(Crypto.Crypto, crypto)),
        });
        const service = providerLayer(adapter);
        const requiredModel =
          scenario === "resume future"
            ? "gemini-9-neon-high"
            : scenario === "low"
              ? "gemini-4-neon-low"
              : "gemini-4-neon-high";
        const modelSelection = { instanceId, model: requiredModel };
        yield* Effect.gen(function* () {
          const provider = yield* ProviderService;
          yield* provider.startSession(threadId, {
            threadId,
            provider: adapter.provider,
            providerInstanceId: instanceId,
            cwd,
            runtimeMode: "full-access",
            modelSelection,
          });
          if (resume) yield* adapter.stopAll();
          const send = provider.sendTurn(
            resume
              ? { threadId, input: "Continue after server update" }
              : { threadId, input: "work", modelSelection },
            { requiredModel, phaseAuthorized: Effect.succeed(true) },
          );
          if (expected) yield* send;
          else expect(yield* Effect.flip(send)).toMatchObject({ modelRefusedBeforeSend: true });
        }).pipe(Effect.provide(service));
        const requests = yield* decodeRequestLog(
          (yield* fs.readFileString(requestLog)).trim().split("\n"),
        );
        expect(requests.filter((request) => request.method === "session/prompt")).toHaveLength(
          expected ? 1 : 0,
        );
        expect(requests.filter((request) => request.method === "session/resume")).toHaveLength(
          resume ? 1 : 0,
        );
        expect(requests.filter((request) => request.method === "session/new")).toHaveLength(1);
      }),
  );
  it.effect.each(["coordinator", "agent"] as const)(
    "delivers design handoff instructions to the %s",
    (role) =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* useProjectRole(threadId, role);
        yield* h.adapter.startSession({ threadId, cwd: process.cwd(), runtimeMode: "full-access" });
        const sending = yield* h.adapter
          .sendTurn({ threadId, input: "Read the design" })
          .pipe(Effect.forkChild);
        const prompt = yield* h.nextPrompt;
        const instructions = prompt.content[1];
        assertDesignHandoff(instructions?.type === "text" ? instructions.text : undefined, role);
        yield* Deferred.succeed(prompt.result, { stopReason: "end_turn" });
        yield* Fiber.join(sending);
      }),
  );

  it.effect(
    "runs native auth, resume, models, commands, and streaming through the ACP transport",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* Crypto.Crypto;
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "cp-antigravity-transport-",
        });
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const requestLog = path.join(cwd, "requests.ndjson");
        const commands: string[] = [];
        const modelSelections: string[] = [];
        const observed: ProviderRuntimeEvent[] = [];
        const completed = yield* Deferred.make<void>();
        const adapter = yield* makeAntigravityAdapter(decodeSettings({ enabled: true }), {
          instanceId,
          withProcess: (_stop, task) => task,
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: {
                  ...process.env,
                  CP_ACP_ANTIGRAVITY: "1",
                  CP_ACP_REQUEST_LOG_PATH: requestLog,
                },
                extendEnv: false,
              },
            }).pipe(Effect.provideService(Crypto.Crypto, crypto)),
          onAvailableCommands: (available) =>
            Effect.sync(() => {
              commands.push(...available.map((command) => command.name));
            }),
          onConfigOptionsUpdated: (configOptions) =>
            Effect.sync(() => {
              const model = configOptions.find((option) => option.category === "model");
              if (model?.type === "select") modelSelections.push(model.currentValue);
            }),
        });
        yield* adapter.streamEvents.pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              observed.push(event);
              if (event.type === "turn.completed") yield* Deferred.succeed(completed, undefined);
            }),
          ),
          Effect.forkScoped({ startImmediately: true }),
        );
        const original = yield* adapter.startSession({
          threadId,
          cwd,
          runtimeMode: "auto-accept-edits",
          modelSelection: { instanceId, model: nativeAlternative },
        });
        yield* adapter.stopSession(threadId);
        const resumed = yield* adapter.startSession({
          threadId,
          cwd,
          runtimeMode: "auto-accept-edits",
          modelSelection: { instanceId, model: nativeAlternative },
          resumeCursor: original.resumeCursor,
        });
        expect(resumed.model).toBe(nativeAlternative);
        yield* adapter.sendTurn(
          { threadId, input: "Reply with one short line." },
          Effect.succeed(true),
          nativeAlternative,
        );
        yield* Deferred.await(completed);
        expect(commands).toEqual(["plan", "logout", "plan", "logout"]);
        expect(modelSelections.length).toBeGreaterThan(0);
        expect(modelSelections.every((model) => model === nativeAlternative)).toBe(true);
        expect(
          observed
            .filter((event) => event.type === "content.delta")
            .map((event) => event.payload.delta)
            .join(""),
        ).toBe("hello from mock");
        const lines = (yield* fileSystem.readFileString(requestLog)).trim().split("\n");
        const requests = yield* decodeRequestLog(lines);
        expect(
          requests
            .filter((request) => request.method === "authenticate")
            .map((request) => request.params),
        ).toEqual([{ methodId: "oauth-personal" }, { methodId: "oauth-personal" }]);
        expect(
          requests.filter(
            (request) =>
              request.method === "session/set_config_option" && isModelWrite(request.params),
          ),
        ).toHaveLength(3);
        expect(requests.some((request) => request.method === "session/resume")).toBe(true);
        expect(requests.some((request) => request.method === "session/load")).toBe(false);
        expect(
          requests
            .filter((request) => request.method === "session/set_config_option")
            .map((request) => request.params),
        ).toContainEqual({ sessionId: "mock-session-1", configId: "mode", value: "auto_edit" });
      }),
  );

  it.effect.each(["wrong effort", "missing confirmation", "drift", "replacement"] as const)(
    "refuses an assigned prompt on %s",
    (scenario) =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ holdDispatch: true });
        const start = h.adapter.startSession({
          threadId,
          cwd: process.cwd(),
          runtimeMode: "full-access",
          modelSelection: { instanceId, model: nativeAlternative },
        });
        yield* start;
        const send = h.adapter.sendTurn(
          { threadId, input: "work" },
          Effect.succeed(true),
          scenario === "wrong effort" ? nativeDefault : nativeAlternative,
        );
        if (scenario === "replacement") {
          yield* h.adapter.stopSession(threadId);
          yield* start;
        }
        if (scenario === "missing confirmation") h.controls.failModel = true;
        const result = yield* send.pipe(Effect.flip, Effect.forkChild);
        if (scenario === "drift") {
          yield* Deferred.await(h.dispatchStarted);
          h.controls.failModel = true;
        }
        yield* Deferred.succeed(h.dispatchRelease, undefined);
        expect(yield* Fiber.join(result)).toMatchObject({ modelRefusedBeforeSend: true });
        expect(h.calls.some((call) => call.startsWith("prompt:"))).toBe(false);
      }),
  );

  it.effect("reapplies the exact saved model and mode after a native resume", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const first = yield* h.adapter.startSession({
        threadId,
        cwd: process.cwd(),
        runtimeMode: "auto-accept-edits",
        modelSelection: { instanceId, model: nativeAlternative },
      });
      expect(first.model).toBe(nativeAlternative);
      yield* h.adapter.stopSession(threadId);
      const second = yield* h.adapter.startSession({
        threadId,
        cwd: "/tmp",
        runtimeMode: "auto-accept-edits",
        resumeCursor: first.resumeCursor,
        modelSelection: { instanceId, model: nativeAlternative },
      });
      expect(second.model).toBe(nativeAlternative);
      // The adapter resolves the cwd it was given through the host Path.
      expect(second.cwd).toBe((yield* Path.Path).resolve("/tmp"));
      expect(h.launches[1]?.resumeSessionId).toBe(nativeSessionId);
      expect(h.calls).toEqual([
        "start",
        `model:${nativeAlternative}`,
        "mode:auto_edit",
        "start",
        `model:${nativeAlternative}`,
        "mode:auto_edit",
      ]);
      expect(h.commandUpdates.at(-1)?.map((command) => command.name)).toEqual(["plan", "logout"]);
      expect(h.adapter.capabilities.supportsConversationRollback).toBe(false);
      const rollback = yield* h.adapter.rollbackThread(threadId, 1).pipe(Effect.exit);
      expect(Exit.isFailure(rollback)).toBe(true);
    }),
  );

  it.effect("keeps thoughts, native command results, and replies on the active turn", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.adapter.startSession({
        threadId,
        cwd: process.cwd(),
        runtimeMode: "approval-required",
      });
      const sending = yield* h.adapter
        .sendTurn({ threadId, input: "Read the file" })
        .pipe(Effect.forkChild);
      const prompt = yield* h.nextPrompt;
      yield* h.emitNative({ _tag: "ThoughtDelta", text: "I will read it.", rawPayload: {} });
      yield* h.emitNative({
        _tag: "ToolCallUpdated",
        toolCall: {
          toolCallId: "command-1",
          kind: "execute",
          status: "completed",
          data: {
            rawInput: { CommandLine: "cat probe.txt", Cwd: "/tmp" },
            rawOutput: { combinedOutput: "after\n", exitCode: 0 },
          },
        },
        rawPayload: {},
      });
      yield* h.emitNative({ _tag: "ContentDelta", text: "The file says after.", rawPayload: {} });
      yield* Deferred.succeed(prompt.result, { stopReason: "end_turn" });
      const result = yield* Fiber.join(sending);
      yield* h.waitForEvent((event) => event.type === "turn.completed");
      const deltas = h.seen.filter((event) => event.type === "content.delta");
      expect(deltas.map((event) => event.payload.streamKind)).toEqual([
        "reasoning_text",
        "assistant_text",
      ]);
      expect(deltas.every((event) => event.turnId === result.turnId)).toBe(true);
      const tool = h.seen.find(
        (event) =>
          event.type === "item.completed" && event.payload.itemType === "command_execution",
      );
      expect(tool?.type === "item.completed" ? tool.payload.data : undefined).toMatchObject({
        command: "cat probe.txt",
        cwd: "/tmp",
        item: { aggregatedOutput: "after\n", exitCode: 0 },
      });
    }),
  );

  it.effect("does not auto-approve a remaining native request in full access", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.adapter.startSession({ threadId, cwd: process.cwd(), runtimeMode: "full-access" });
      const permission = yield* h
        .invokePermission({
          sessionId: nativeSessionId,
          toolCall: { toolCallId: "write-1", kind: "edit", title: "Write probe.txt" },
          options: [
            { optionId: "native:allow", name: "Allow", kind: "allow_once" },
            { optionId: "native:deny", name: "Deny", kind: "reject_once" },
          ],
        })
        .pipe(Effect.forkChild);
      const opened = yield* h.waitForEvent((event) => event.type === "request.opened");
      expect(h.calls).toContain("mode:yolo");
      expect(opened.payload.options).toEqual([
        { decision: "accept", label: "Allow once" },
        { decision: "decline", label: "Deny" },
        { decision: "cancel", label: "Cancel" },
      ]);
      expect(permission.pollUnsafe()).toBeUndefined();
      const always = yield* h.adapter
        .respondToRequest(threadId, ApprovalRequestId.make(opened.requestId!), "acceptAlways")
        .pipe(Effect.exit);
      expect(Exit.isFailure(always)).toBe(true);
      yield* h.adapter.respondToRequest(
        threadId,
        ApprovalRequestId.make(opened.requestId!),
        "decline",
      );
      expect(yield* Fiber.join(permission)).toEqual({
        outcome: { outcome: "selected", optionId: "native:deny" },
      });
    }),
  );

  it.effect("returns opaque native question choices and rejects ambiguous labels", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.adapter.startSession({ threadId, cwd: process.cwd(), runtimeMode: "full-access" });
      const question = yield* h
        .invokePermission({
          sessionId: nativeSessionId,
          toolCall: { toolCallId: "interaction_opaque", title: "Which target?" },
          options: [
            { optionId: "choice:a", name: "Same label", kind: "allow_once" },
            { optionId: "choice:b", name: "Same label", kind: "allow_once" },
          ],
        })
        .pipe(Effect.forkChild);
      const opened = yield* h.waitForEvent((event) => event.type === "user-input.requested");
      expect(opened.payload.questions[0]?.allowCustomAnswer).toBe(false);
      expect(opened.payload.questions[0]?.options.map((option) => option.value)).toEqual([
        "choice:a",
        "choice:b",
      ]);
      const invalid = yield* h.adapter
        .respondToUserInput(threadId, ApprovalRequestId.make(opened.requestId!), {
          interaction_opaque: "Same label",
        })
        .pipe(Effect.exit);
      expect(Exit.isFailure(invalid)).toBe(true);
      expect(question.pollUnsafe()).toBeUndefined();
      yield* h.adapter.respondToUserInput(threadId, ApprovalRequestId.make(opened.requestId!), {
        interaction_opaque: "choice:b",
      });
      expect(yield* Fiber.join(question)).toEqual({
        outcome: { outcome: "selected", optionId: "choice:b" },
      });
    }),
  );

  it.effect("cancels native questions before waiting for the prompt to end", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.adapter.startSession({
        threadId,
        cwd: process.cwd(),
        runtimeMode: "approval-required",
      });
      const sending = yield* h.adapter
        .sendTurn({ threadId, input: "Ask a question" })
        .pipe(Effect.forkChild);
      yield* h.nextPrompt;
      const question = yield* h
        .invokePermission({
          sessionId: nativeSessionId,
          toolCall: { toolCallId: "interaction_cancel", title: "Continue?" },
          options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }],
        })
        .pipe(Effect.forkChild);
      yield* h.waitForEvent((event) => event.type === "user-input.requested");
      yield* h.adapter.interruptTurn(threadId);
      expect(yield* Fiber.join(question)).toEqual({ outcome: { outcome: "cancelled" } });
      yield* Fiber.join(sending);
      const ended = yield* h.waitForEvent((event) => event.type === "turn.completed");
      expect(ended.payload.state).toBe("cancelled");
      expect(h.seen.some((event) => event.type === "user-input.resolved")).toBe(true);
    }),
  );

  it.effect("queues a mid-turn message until the running turn ends, never cancelling it", () =>
    Effect.gen(function* () {
      // holdCancel models the real failure: a session/cancel the agent never
      // finishes. A mid-turn message must not reach it at all.
      const h = yield* makeHarness({ holdCancel: true });
      yield* h.adapter.startSession({
        threadId,
        cwd: process.cwd(),
        runtimeMode: "approval-required",
      });
      const first = yield* h.adapter
        .sendTurn({ threadId, input: "First prompt" })
        .pipe(Effect.forkChild);
      const initialPrompt = yield* h.nextPrompt;
      expect(initialPrompt.content).toEqual([
        { type: "text", text: "First prompt" },
        { type: "text", text: expect.stringContaining(`Antigravity harness, as ${nativeDefault}`) },
      ]);
      const marker = h.calls.length;
      const second = yield* h.adapter
        .sendTurn({
          threadId,
          input: "Okay you are signed in",
          modelSelection: { instanceId, model: nativeAlternative },
        })
        .pipe(Effect.forkChild);
      for (let i = 0; i < 50; i += 1) yield* Effect.yieldNow;
      expect(h.calls.slice(marker)).toEqual([]);
      expect(h.hasActivePrompt()).toBe(true);
      expect(second.pollUnsafe()).toBeUndefined();
      yield* h.emitNative({
        _tag: "ContentDelta",
        text: "The first prompt keeps its work.",
        rawPayload: {},
      });
      yield* Deferred.succeed(initialPrompt.result, { stopReason: "end_turn" });
      const firstResult = yield* Fiber.join(first);
      const firstEnded = yield* h.waitForEvent((event) => event.type === "turn.completed");
      expect(firstEnded.turnId).toBe(firstResult.turnId);
      expect(firstEnded.payload).toMatchObject({ state: "completed", stopReason: "end_turn" });
      const queued = yield* h.nextPrompt;
      expect(queued.content).toEqual([
        { type: "text", text: "Okay you are signed in" },
        {
          type: "text",
          text: expect.stringContaining(`Antigravity harness, as ${nativeAlternative}`),
        },
      ]);
      expect(h.calls.slice(marker)).toEqual([
        `model:${nativeAlternative}`,
        "mode:default",
        "prompt:2",
      ]);
      yield* Deferred.succeed(queued.result, { stopReason: "end_turn" });
      const secondResult = yield* Fiber.join(second);
      expect(secondResult.turnId).not.toBe(firstResult.turnId);
      expect(h.calls.some((call) => call.startsWith("cancel:"))).toBe(false);
      const completions = h.seen.filter((event) => event.type === "turn.completed");
      expect(completions.map((event) => event.payload.state)).toEqual(["completed", "completed"]);
      expect((yield* h.adapter.listSessions())[0]).toMatchObject({
        status: "ready",
        activeTurnId: undefined,
        model: nativeAlternative,
      });
    }),
  );

  for (const wait of ["queue", "model", "mode"] as const) {
    it.effect(
      `withholds a stopped fallback after waiting for ${wait} and accepts human input`,
      () =>
        Effect.gen(function* () {
          const waiting = yield* Deferred.make<void>();
          const resume = yield* Deferred.make<void>();
          let armed = false;
          const h = yield* makeHarness({
            configure: (step) =>
              armed && step === wait
                ? Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Deferred.await(resume)))
                : Effect.void,
          });
          yield* h.adapter.startSession({
            threadId,
            cwd: process.cwd(),
            runtimeMode: "approval-required",
          });
          const first = yield* h.adapter
            .sendTurn({ threadId, input: "Long work" })
            .pipe(Effect.forkChild);
          const initial = yield* h.nextPrompt;
          armed = true;
          let allowed = true;
          const fallback = yield* h.adapter
            .sendTurn(
              {
                threadId,
                input: "Fallback",
                modelSelection: { instanceId, model: nativeAlternative },
              },
              Effect.sync(() => allowed),
            )
            .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
          if (wait === "queue") {
            allowed = false;
            yield* h.adapter.interruptTurn(threadId);
          } else {
            yield* Deferred.succeed(initial.result, { stopReason: "end_turn" });
            yield* Deferred.await(waiting);
            allowed = false;
            yield* Deferred.succeed(resume, undefined);
          }
          yield* Fiber.join(first);
          const outcome = yield* Effect.raceFirst(Fiber.join(fallback), h.nextPrompt);
          expect(outcome).toMatchObject({
            _tag: "ProviderAdapterRequestError",
            method: "session/prompt",
          });
          expect(h.hasActivePrompt()).toBe(false);
          const human = yield* h.adapter
            .sendTurn({ threadId, input: "Human note" })
            .pipe(Effect.forkChild);
          const next = yield* h.nextPrompt;
          expect(next.index).toBe(2);
          expect(next.content[0]).toEqual({ type: "text", text: "Human note" });
          yield* Deferred.succeed(next.result, { stopReason: "end_turn" });
          yield* Fiber.join(human);
        }),
    );
  }

  it.effect("Stop still cancels the running turn and then starts the queued message", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.adapter.startSession({
        threadId,
        cwd: process.cwd(),
        runtimeMode: "approval-required",
      });
      const first = yield* h.adapter
        .sendTurn({ threadId, input: "Long work" })
        .pipe(Effect.forkChild);
      yield* h.nextPrompt;
      const second = yield* h.adapter
        .sendTurn({ threadId, input: "Queued note" })
        .pipe(Effect.forkChild);
      for (let i = 0; i < 20; i += 1) yield* Effect.yieldNow;
      expect(h.calls.some((call) => call.startsWith("cancel:"))).toBe(false);
      yield* h.adapter.interruptTurn(threadId);
      yield* Fiber.join(first);
      const stopped = yield* h.waitForEvent((event) => event.type === "turn.completed");
      expect(stopped.payload.state).toBe("cancelled");
      const queued = yield* h.nextPrompt;
      expect(queued.content[0]).toEqual({ type: "text", text: "Queued note" });
      yield* Deferred.succeed(queued.result, { stopReason: "end_turn" });
      yield* Fiber.join(second);
    }),
  );

  it.effect(
    "rejects an unavailable model on a queued message without cancelling current work",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.adapter.startSession({
          threadId,
          cwd: process.cwd(),
          runtimeMode: "approval-required",
        });
        const first = yield* h.adapter
          .sendTurn({ threadId, input: "Keep working" })
          .pipe(Effect.forkChild);
        const prompt = yield* h.nextPrompt;
        const invalid = yield* h.adapter
          .sendTurn({
            threadId,
            input: "Change model",
            modelSelection: { instanceId, model: "not-in-this-account" },
          })
          .pipe(Effect.exit, Effect.forkChild);
        for (let i = 0; i < 20; i += 1) yield* Effect.yieldNow;
        expect(h.calls.some((call) => call.startsWith("cancel:"))).toBe(false);
        expect(h.hasActivePrompt()).toBe(true);
        yield* Deferred.succeed(prompt.result, { stopReason: "end_turn" });
        yield* Fiber.join(first);
        expect(Exit.isFailure(yield* Fiber.join(invalid))).toBe(true);
      }),
  );

  it.effect("settles a failed queued configuration and allows a later turn", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.adapter.startSession({
        threadId,
        cwd: process.cwd(),
        runtimeMode: "approval-required",
      });
      const first = yield* h.adapter.sendTurn({ threadId, input: "First" }).pipe(Effect.forkChild);
      const firstPrompt = yield* h.nextPrompt;
      h.controls.failModel = true;
      const failed = yield* h.adapter
        .sendTurn({
          threadId,
          input: "Replacement",
          modelSelection: { instanceId, model: nativeAlternative },
        })
        .pipe(Effect.exit, Effect.forkChild);
      yield* Deferred.succeed(firstPrompt.result, { stopReason: "end_turn" });
      yield* Fiber.join(first);
      expect(Exit.isFailure(yield* Fiber.join(failed))).toBe(true);
      const completions = h.seen.filter((event) => event.type === "turn.completed");
      expect(completions.map((event) => event.payload.state)).toEqual(["completed", "failed"]);
      const ended = completions[1]!;
      expect((yield* h.adapter.listSessions())[0]).toMatchObject({
        status: "error",
        activeTurnId: undefined,
      });
      const later = yield* h.adapter
        .sendTurn({ threadId, input: "Try again" })
        .pipe(Effect.forkChild);
      const prompt = yield* h.nextPrompt;
      yield* Deferred.succeed(prompt.result, { stopReason: "end_turn" });
      const recovered = yield* Fiber.join(later);
      expect(recovered.turnId).not.toBe(ended.turnId);
      expect((yield* h.adapter.listSessions())[0]?.status).toBe("ready");
    }),
  );

  it.effect("cancels the native prompt if its send caller is interrupted", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.adapter.startSession({
        threadId,
        cwd: process.cwd(),
        runtimeMode: "approval-required",
      });
      const sending = yield* h.adapter
        .sendTurn({ threadId, input: "Keep working" })
        .pipe(Effect.forkChild);
      yield* h.nextPrompt;
      yield* Fiber.interrupt(sending);
      const ended = yield* h.waitForEvent((event) => event.type === "turn.completed");
      expect(ended.payload.state).toBe("cancelled");
      expect(h.hasActivePrompt()).toBe(false);
      expect((yield* h.adapter.listSessions())[0]).toMatchObject({
        status: "ready",
        activeTurnId: undefined,
      });
    }),
  );

  it.effect("tracks native commands that survive a turn and clears terminal tasks", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.adapter.startSession({
        threadId,
        cwd: process.cwd(),
        runtimeMode: "approval-required",
      });
      const sending = yield* h.adapter
        .sendTurn({ threadId, input: "Start a watcher" })
        .pipe(Effect.forkChild);
      const prompt = yield* h.nextPrompt;
      yield* h.emitNative({
        _tag: "ToolCallUpdated",
        toolCall: {
          toolCallId: "watcher-1",
          kind: "execute",
          status: "inProgress",
          command: "watch files",
          data: {},
        },
        rawPayload: {},
      });
      yield* Deferred.succeed(prompt.result, { stopReason: "end_turn" });
      const turn = yield* Fiber.join(sending);
      const started = yield* h.waitForEvent((event) => event.type === "task.started");
      expect(started.payload.taskType).toBe("local_bash");
      expect(started.turnId).toBe(turn.turnId);
      yield* h.emitNative({
        _tag: "ToolCallUpdated",
        toolCall: { toolCallId: "watcher-1", kind: "execute", status: "completed", data: {} },
        rawPayload: {},
      });
      const ended = yield* h.waitForEvent((event) => event.type === "task.completed");
      expect(ended.payload.taskId).toBe(started.payload.taskId);
      expect(ended.payload.status).toBe("completed");
    }),
  );

  it.effect("keeps a launched batch active while child tools continue", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.adapter.startSession({ threadId, cwd: process.cwd(), runtimeMode: "full-access" });
      const sending = yield* h.adapter
        .sendTurn({ threadId, input: "Run two readers in one batch" })
        .pipe(Effect.forkChild);
      const prompt = yield* h.nextPrompt;
      // ACP 1.1.1 capture: one launch call covers both children and returns
      // only its description before either child finishes.
      const started = nativeToolUpdate({
        sessionUpdate: "tool_call",
        toolCallId: `${nativeSessionId}:2`,
        title: "Running start_subagent",
        kind: "other",
        status: "in_progress",
        rawInput: {},
      });
      yield* h.emitNative(started);
      yield* h.waitForEvent((event) => event.type === "task.progress");
      yield* h.emitNative(
        nativeToolUpdate(
          {
            sessionUpdate: "tool_call_update",
            toolCallId: started.toolCall.toolCallId,
            status: "completed",
            rawOutput: "Launch subagents",
          },
          started.toolCall,
        ),
      );
      const launched = yield* h.waitForEvent((event) => event.type === "task.progress");
      expect(launched.payload).toMatchObject({
        taskId: started.toolCall.toolCallId,
        title: "Antigravity subagent batch",
        taskType: "subagent_batch",
        description: "Launch subagents",
        status: "running",
      });
      for (const child of ["alpha", "beta"]) {
        yield* h.emitNative(
          nativeToolUpdate({
            sessionUpdate: "tool_call",
            toolCallId: `${child}:1`,
            title: "Read file",
            kind: "read",
            status: "completed",
            rawOutput: "File contents",
          }),
        );
      }
      yield* h.drainEvents;
      expect(h.seen.filter((event) => event.type === "task.completed")).toHaveLength(0);
      expect(h.seen.filter((event) => event.type === "task.updated")).toHaveLength(0);
      yield* Deferred.succeed(prompt.result, { stopReason: "end_turn" });
      yield* Fiber.join(sending);
      yield* h.waitForEvent((event) => event.type === "turn.completed");
      expect(h.seen.filter((event) => event.type === "task.completed")).toHaveLength(0);
      expect(h.seen.find((event) => event.type === "task.updated")?.payload).toMatchObject({
        taskId: started.toolCall.toolCallId,
        status: "idle",
        description: "Turn ended. Individual agent status is unavailable.",
        timelineBypass: true,
      });
    }),
  );

  it.effect("waits for a replayed subagent's final status and result", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.adapter.startSession({
        threadId,
        cwd: process.cwd(),
        runtimeMode: "approval-required",
      });
      // ACP history announces a completed tool first, even when its result failed.
      yield* h.emitNative(
        nativeToolUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "replayed:4",
          title: "Running start_subagent",
          kind: "other",
          status: "completed",
          rawInput: "{}",
        }),
      );
      yield* h.emitNative(
        nativeToolUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "replayed:4",
          status: "failed",
          rawOutput: "Review failed.",
        }),
      );
      const completed = yield* h.waitForEvent((event) => event.type === "task.completed");
      expect(completed.payload).toEqual({
        taskId: "replayed:4",
        taskType: "subagent_batch",
        toolUseId: "replayed:4",
        title: "Antigravity subagent batch",
        status: "failed",
        summary: "Review failed.",
      });
      expect(h.seen.filter((event) => event.type.startsWith("task."))).toHaveLength(1);
    }),
  );

  it.effect("keeps one-message launches active and ignores late updates after settlement", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.adapter.startSession({ threadId, cwd: process.cwd(), runtimeMode: "full-access" });
      const first = yield* h.adapter
        .sendTurn({ threadId, input: "Start readers" })
        .pipe(Effect.forkChild);
      const firstPrompt = yield* h.nextPrompt;
      const launches = ["Launch readers", undefined].map((rawOutput, index) =>
        nativeToolUpdate({
          sessionUpdate: "tool_call",
          toolCallId: `old:${index}`,
          title: "Running start_subagent",
          kind: "other",
          status: "completed",
          rawInput: {},
          ...(rawOutput ? { rawOutput } : {}),
        }),
      );
      for (const launch of launches) yield* h.emitNative(launch);
      yield* h.drainEvents;
      expect(h.seen.filter((event) => event.type === "task.progress")).toHaveLength(2);
      expect(h.seen.filter((event) => event.type === "task.completed")).toHaveLength(0);
      yield* Deferred.succeed(firstPrompt.result, { stopReason: "end_turn" });
      yield* Fiber.join(first);
      yield* h.waitForEvent((event) => event.type === "turn.completed");
      const second = yield* h.adapter
        .sendTurn({ threadId, input: "Next task" })
        .pipe(Effect.forkChild);
      const secondPrompt = yield* h.nextPrompt;
      for (const launch of launches) {
        for (const status of ["in_progress", "completed", "failed"] as const) {
          yield* h.emitNative(
            nativeToolUpdate(
              {
                sessionUpdate: "tool_call_update",
                toolCallId: launch.toolCall.toolCallId,
                status,
                rawOutput: "Late update",
              },
              launch.toolCall,
            ),
          );
        }
      }
      yield* h.drainEvents;
      expect(h.seen.filter((event) => event.type === "task.progress")).toHaveLength(2);
      expect(h.seen.filter((event) => event.type === "task.updated")).toHaveLength(2);
      expect(h.seen.filter((event) => event.type === "task.completed")).toHaveLength(0);
      yield* Deferred.succeed(secondPrompt.result, { stopReason: "end_turn" });
      yield* Fiber.join(second);
    }),
  );

  it.effect("does not report a historical launch as running or completed work", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.adapter.startSession({ threadId, cwd: process.cwd(), runtimeMode: "full-access" });
      const launch = nativeToolUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "history:2",
        title: "Running start_subagent",
        kind: "other",
        status: "completed",
        rawInput: {},
      });
      yield* h.emitNative(launch);
      yield* h.emitNative(
        nativeToolUpdate(
          {
            sessionUpdate: "tool_call_update",
            toolCallId: launch.toolCall.toolCallId,
            status: "completed",
            rawOutput: "Launch readers",
          },
          launch.toolCall,
        ),
      );
      yield* h.drainEvents;
      expect(h.seen.filter((event) => event.type.startsWith("task."))).toMatchObject([
        {
          type: "task.updated",
          payload: { status: "idle", timelineBypass: true },
        },
      ]);
    }),
  );

  it.effect("keeps MCP identity when later updates omit metadata", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.adapter.startSession({
        threadId,
        cwd: process.cwd(),
        runtimeMode: "approval-required",
      });
      const sending = yield* h.adapter
        .sendTurn({ threadId, input: "Run an MCP tool" })
        .pipe(Effect.forkChild);
      const prompt = yield* h.nextPrompt;
      const started = nativeToolUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "mcp-4",
        title: "Running start_subagent",
        kind: "other",
        status: "in_progress",
        rawInput: { arguments: {} },
        _meta: { is_mcp_tool_call: true },
      });
      yield* h.emitNative(started);
      for (const status of ["in_progress", "completed"] as const) {
        yield* h.emitNative(
          nativeToolUpdate(
            {
              sessionUpdate: "tool_call_update",
              toolCallId: "mcp-4",
              status,
              rawOutput: "MCP output.",
            },
            started.toolCall,
          ),
        );
      }
      yield* Deferred.succeed(prompt.result, { stopReason: "end_turn" });
      yield* Fiber.join(sending);
      yield* h.waitForEvent((event) => event.type === "turn.completed");
      expect(h.seen.filter((event) => event.type.startsWith("task."))).toHaveLength(0);
      expect(h.seen.filter((event) => event.type === "item.updated")).toHaveLength(2);
      expect(h.seen.filter((event) => event.type === "item.completed")).toHaveLength(1);
    }),
  );

  it.effect("shows pending subagents and closes a denied invocation", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.adapter.startSession({
        threadId,
        cwd: process.cwd(),
        runtimeMode: "approval-required",
      });
      yield* h.emitNative(
        nativeToolUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "permission-1",
          title: "Run start_subagent?",
          kind: "other",
          status: "pending",
          rawInput: {},
        }),
      );
      const pending = yield* h.waitForEvent((event) => event.type === "task.progress");
      expect(pending.payload.status).toBe("pending");
      yield* h.emitNative(
        nativeToolUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "permission-1",
          status: "failed",
        }),
      );
      const completed = yield* h.waitForEvent((event) => event.type === "task.completed");
      expect(completed.payload.status).toBe("failed");
    }),
  );

  for (const stop of ["cancel", "steer", "disconnect", "end_turn"] as const) {
    it.effect(`settles open subagent calls on ${stop}`, () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.adapter.startSession({
          threadId,
          cwd: process.cwd(),
          runtimeMode: "approval-required",
        });
        const sending = yield* h.adapter
          .sendTurn({ threadId, input: "Start a subagent" })
          .pipe(Effect.forkChild);
        const prompt = yield* h.nextPrompt;
        yield* h.emitNative(
          nativeToolUpdate({
            sessionUpdate: "tool_call",
            toolCallId: "trajectory:4",
            title: "Running start_subagent",
            kind: "other",
            status: "in_progress",
            rawInput: {},
          }),
        );
        yield* h.waitForEvent((event) => event.type === "task.progress");
        yield* h.emitNative(
          nativeToolUpdate({
            sessionUpdate: "tool_call_update",
            toolCallId: "trajectory:4",
            status: "completed",
            rawOutput: "Launch subagents",
          }),
        );
        yield* h.waitForEvent((event) => event.type === "task.progress");
        if (stop === "disconnect") {
          yield* h.emitNative({
            _tag: "ConnectionTerminated",
            error: new AcpErrors.AcpTransportError({ detail: "Process exited.", cause: undefined }),
          });
        } else if (stop === "cancel") {
          yield* h.adapter.interruptTurn(threadId);
        } else if (stop === "steer") {
          // A mid-turn message queues: the running turn ends normally first.
          const steering = yield* h.adapter
            .sendTurn({ threadId, input: "Change direction" })
            .pipe(Effect.forkChild);
          yield* Deferred.succeed(prompt.result, { stopReason: "end_turn" });
          const replacement = yield* h.nextPrompt;
          yield* Deferred.succeed(replacement.result, { stopReason: "end_turn" });
          yield* Fiber.join(steering);
        } else {
          yield* Deferred.succeed(prompt.result, { stopReason: "end_turn" });
        }
        const settled = yield* h.waitForEvent((event) => event.type === "task.updated");
        expect(settled.payload).toMatchObject({
          taskId: "trajectory:4",
          title: "Antigravity subagent batch",
          taskType: "subagent_batch",
          status: stop === "disconnect" ? "failed" : stop === "cancel" ? "cancelled" : "idle",
        });
        if (stop === "disconnect")
          yield* h.waitForEvent((event) => event.type === "session.exited");
        else yield* Fiber.join(sending);
      }),
    );
  }

  it.effect("retires a prompt cancelled before native dispatch", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ holdDispatch: true });
      yield* h.adapter.startSession({
        threadId,
        cwd: process.cwd(),
        runtimeMode: "approval-required",
      });
      const sending = yield* h.adapter
        .sendTurn({ threadId, input: "Do not dispatch this prompt" })
        .pipe(Effect.forkChild);
      yield* Deferred.await(h.dispatchStarted);
      yield* Fiber.interrupt(sending);
      yield* Deferred.succeed(h.dispatchRelease, undefined);
      const cancelled = yield* h.waitForEvent((event) => event.type === "turn.completed");
      expect(cancelled.payload.state).toBe("cancelled");
      expect(h.calls.some((call) => call.startsWith("prompt:"))).toBe(false);
      expect(h.hasActivePrompt()).toBe(false);
      const later = yield* h.adapter
        .sendTurn({ threadId, input: "This prompt can run" })
        .pipe(Effect.forkChild);
      const prompt = yield* h.nextPrompt;
      yield* Deferred.succeed(prompt.result, { stopReason: "end_turn" });
      const result = yield* Fiber.join(later);
      expect(result.turnId).not.toBe(cancelled.turnId);
      expect(h.calls.filter((call) => call.startsWith("prompt:"))).toEqual(["prompt:1"]);
    }),
  );

  it.effect("refuses a late phase Stop inside ACP and accepts the next human turn", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ holdDispatch: true });
      yield* h.adapter.startSession({
        threadId,
        cwd: process.cwd(),
        runtimeMode: "approval-required",
      });
      let allowed = true;
      const sending = yield* h.adapter
        .sendTurn(
          { threadId, input: "Phase" },
          Effect.sync(() => allowed),
        )
        .pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(h.dispatchStarted);
      allowed = false;
      yield* Deferred.succeed(h.dispatchRelease, undefined);
      expect(yield* Fiber.join(sending)).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "ProviderAdapterRequestError",
          method: "session/prompt",
          detail: "Approved phase stopped or ownership changed before prompt dispatch.",
        },
      });
      expect(h.hasActivePrompt()).toBe(false);
      expect(h.calls.some((call) => call.startsWith("prompt:"))).toBe(false);
      const human = yield* h.adapter.sendTurn({ threadId, input: "Human" }).pipe(Effect.forkChild);
      const prompt = yield* h.nextPrompt;
      yield* Deferred.succeed(prompt.result, { stopReason: "end_turn" });
      expect((yield* Fiber.join(human)).threadId).toBe(threadId);
      expect(h.calls.filter((call) => call.startsWith("prompt:"))).toEqual(["prompt:1"]);
    }),
  );

  it.effect("rejects a denied phase stop without closing the human session", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.adapter.startSession({
        threadId,
        cwd: process.cwd(),
        runtimeMode: "approval-required",
      });
      const denied = yield* h.adapter
        .stopSession(threadId, undefined, Effect.succeed(false))
        .pipe(Effect.result);
      expect(denied).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ProviderAdapterRequestError", method: "stopSession" },
      });
      expect(h.controls.closed).toBe(0);
      expect(yield* h.adapter.hasSession(threadId)).toBe(true);
      yield* h.adapter.stopSession(threadId);
      expect(h.controls.closed).toBe(1);
      expect(yield* h.adapter.hasSession(threadId)).toBe(false);
    }),
  );

  it.effect("rechecks phase Stop after waiting on the session stop lock", () =>
    Effect.gen(function* () {
      const lock = yield* Semaphore.make(1);
      const waiting = yield* Deferred.make<void>();
      const h = yield* makeHarness({
        makeStopLock: Effect.succeed<Pick<Semaphore.Semaphore, "withPermit">>({
          withPermit: (task) =>
            Deferred.succeed(waiting, undefined).pipe(Effect.andThen(lock.withPermit(task))),
        }),
      });
      yield* h.adapter.startSession({
        threadId,
        cwd: process.cwd(),
        runtimeMode: "approval-required",
      });
      const human = yield* h.adapter.sendTurn({ threadId, input: "Human" }).pipe(Effect.forkChild);
      const prompt = yield* h.nextPrompt;
      const checks: boolean[] = [];
      let allowed = true;
      const check = Effect.sync(() => {
        checks.push(allowed);
        return allowed;
      });
      const queued = yield* lock.withPermit(
        Effect.gen(function* () {
          const stop = yield* h.adapter
            .stopSession(threadId, undefined, check)
            .pipe(Effect.result, Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(waiting);
          expect(stop.pollUnsafe()).toBeUndefined();
          expect(checks).toEqual([]);
          allowed = false;
          return stop;
        }),
      );
      expect(yield* Fiber.join(queued)).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ProviderAdapterRequestError", method: "stopSession" },
      });
      expect(checks).toEqual([false]);
      expect(h.controls.closed).toBe(0);
      expect(h.calls.some((call) => call.startsWith("cancel:"))).toBe(false);
      expect(h.hasActivePrompt()).toBe(true);
      expect(yield* h.adapter.hasSession(threadId)).toBe(true);
      yield* Deferred.succeed(prompt.result, { stopReason: "end_turn" });
      expect((yield* Fiber.join(human)).threadId).toBe(threadId);
      yield* h.adapter.stopSession(threadId);
      expect(h.controls.closed).toBe(1);
      expect(yield* h.adapter.hasSession(threadId)).toBe(false);
    }),
  );

  it.effect("awaits full process cleanup for concurrent stop requests", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ holdClose: true });
      yield* h.adapter.startSession({
        threadId,
        cwd: process.cwd(),
        runtimeMode: "approval-required",
      });
      const stopping = yield* h.adapter.stopSession(threadId).pipe(Effect.forkChild);
      yield* Deferred.await(h.closeStarted);
      const registeredStop = h.stops[0];
      if (!registeredStop) return yield* Effect.die("Missing process cleanup registration");
      const signOutStop = yield* registeredStop.pipe(Effect.forkChild({ startImmediately: true }));
      expect(signOutStop.pollUnsafe()).toBeUndefined();
      yield* Deferred.succeed(h.closeRelease, undefined);
      yield* Effect.all([Fiber.join(stopping), Fiber.join(signOutStop)]);
      yield* h.waitForEvent((event) => event.type === "session.exited");
      expect(h.controls.closed).toBe(1);
      expect(h.seen.filter((event) => event.type === "session.exited")).toHaveLength(1);
      expect(yield* h.adapter.hasSession(threadId)).toBe(false);
    }),
  );

  it.effect.each(["interrupt", "session stop"] as const)(
    "human %s during final guarded authorization prevents native delivery",
    (action) =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.adapter.startSession({
          threadId,
          cwd: process.cwd(),
          runtimeMode: "approval-required",
        });
        const waiting = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const guard = Effect.gen(function* () {
          if (yield* Deferred.isDone(h.dispatchStarted)) {
            yield* Deferred.succeed(waiting, undefined);
            yield* Deferred.await(resume);
          }
          return true;
        });
        const phase = yield* h.adapter
          .sendTurn({ threadId, input: "Phase" }, guard, nativeDefault)
          .pipe(Effect.forkChild);
        yield* Deferred.await(waiting);
        const stop = yield* (
          action === "interrupt"
            ? h.adapter.interruptTurn(threadId)
            : h.adapter.stopSession(threadId)
        ).pipe(Effect.forkChild({ startImmediately: true }));
        yield* Fiber.join(stop);
        yield* Deferred.succeed(resume, undefined);
        const sent = yield* Fiber.await(phase);
        expect(h.calls.filter((call) => /^(prompt|cancel):/.test(call))).toEqual([]);
        if (action === "session stop") {
          expect(h.controls.closed).toBe(1);
          expect(yield* h.adapter.hasSession(threadId)).toBe(false);
          return;
        }
        expect(Exit.isFailure(sent)).toBe(true);
        expect(
          h.seen.some((event) => event.type === "turn.started" || event.type === "turn.completed"),
        ).toBe(false);
        const human = yield* h.adapter
          .sendTurn({ threadId, input: "Human" })
          .pipe(Effect.forkChild);
        const prompt = yield* h.nextPrompt;
        expect(h.hasActivePrompt()).toBe(true);
        yield* Deferred.succeed(prompt.result, { stopReason: "end_turn" });
        expect((yield* Fiber.join(human)).threadId).toBe(threadId);
        expect(h.calls.filter((call) => /^(prompt|cancel):/.test(call))).toEqual(["prompt:1"]);
      }),
  );

  it.effect("human interrupt after guarded delivery cancels only the in-flight prompt", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ holdCancel: true });
      yield* h.adapter.startSession({
        threadId,
        cwd: process.cwd(),
        runtimeMode: "approval-required",
      });
      const phase = yield* h.adapter
        .sendTurn({ threadId, input: "Phase" }, Effect.succeed(true))
        .pipe(Effect.forkChild);
      yield* h.nextPrompt;
      const stop = yield* h.adapter.interruptTurn(threadId).pipe(Effect.forkChild);
      expect(yield* h.nextCancellation).toBe(1);
      const human = yield* h.adapter.sendTurn({ threadId, input: "Human" }).pipe(Effect.forkChild);
      yield* Deferred.succeed(h.cancelRelease, undefined);
      yield* Fiber.join(stop);
      yield* Fiber.join(phase);
      const prompt = yield* h.nextPrompt;
      yield* Deferred.succeed(prompt.result, { stopReason: "end_turn" });
      yield* Fiber.join(human);
      expect(h.calls.filter((call) => /^(prompt|cancel):/.test(call))).toEqual([
        "prompt:1",
        "cancel:1",
        "prompt:2",
      ]);
    }),
  );

  it.effect("stops a session while its prompt is waiting to dispatch", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ holdDispatch: true });
      yield* h.adapter.startSession({
        threadId,
        cwd: process.cwd(),
        runtimeMode: "approval-required",
      });
      const sending = yield* h.adapter
        .sendTurn({ threadId, input: "Do not dispatch after stop" })
        .pipe(Effect.forkChild);
      yield* Deferred.await(h.dispatchStarted);
      yield* h.adapter.stopSession(threadId);
      yield* Fiber.await(sending);
      yield* Deferred.succeed(h.dispatchRelease, undefined);
      expect(h.calls.some((call) => call.startsWith("prompt:"))).toBe(false);
      expect(h.controls.closed).toBe(1);
      expect(yield* h.adapter.hasSession(threadId)).toBe(false);
    }),
  );

  it.effect("propagates idle process exits and rejects stale session use", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.adapter.startSession({
        threadId,
        cwd: process.cwd(),
        runtimeMode: "approval-required",
      });
      yield* h.emitNative({
        _tag: "ConnectionTerminated",
        error: new AcpErrors.AcpTransportError({ detail: "Process exited.", cause: undefined }),
      });
      const exited = yield* h.waitForEvent((event) => event.type === "session.exited");
      expect(exited.payload.exitKind).toBe("error");
      expect(yield* h.adapter.hasSession(threadId)).toBe(false);
      expect(
        Exit.isFailure(yield* h.adapter.sendTurn({ threadId, input: "Hello" }).pipe(Effect.exit)),
      ).toBe(true);
    }),
  );

  it.effect("reports hidden login requests as sign-in required and clears account metadata", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      h.controls.failAuth = true;
      const started = yield* h.adapter
        .startSession({ threadId, cwd: process.cwd(), runtimeMode: "approval-required" })
        .pipe(Effect.exit);
      expect(Exit.isFailure(started)).toBe(true);
      expect(h.controls.authInvalidations).toBe(1);
      expect(h.controls.closed).toBe(1);
      expect(yield* h.adapter.hasSession(threadId)).toBe(false);
    }),
  );

  it.effect("serves client file reads and writes only inside the session roots", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const h = yield* makeHarness();
      const { attachmentsDir } = yield* ServerConfig;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "cp-agy-fs-" });
      const outside = yield* fs.makeTempDirectoryScoped({ prefix: "cp-agy-outside-" });
      yield* fs.writeFileString(path.join(cwd, "notes.txt"), "one\ntwo\nthree\n");
      yield* h.adapter.startSession({ threadId, cwd, runtimeMode: "approval-required" });
      expect(h.launches[0]?.clientFileSystem).toBe(true);
      expect(h.launches[0]?.additionalDirectories).toEqual([attachmentsDir]);
      const read = h.fileHandlers.read;
      const write = h.fileHandlers.write;
      if (!read || !write) return yield* Effect.die("File handlers were not registered.");

      const full = yield* read({ sessionId: nativeSessionId, path: path.join(cwd, "notes.txt") });
      expect(full.content).toBe("one\ntwo\nthree\n");
      const window = yield* read({
        sessionId: nativeSessionId,
        path: path.join(cwd, "notes.txt"),
        line: 2,
        limit: 1,
      });
      expect(window.content).toBe("two");

      yield* write({
        sessionId: nativeSessionId,
        path: path.join(cwd, "nested", "new.txt"),
        content: "created",
      });
      expect(yield* fs.readFileString(path.join(cwd, "nested", "new.txt"))).toBe("created");

      const escape = yield* write({
        sessionId: nativeSessionId,
        path: path.join(outside, "escape.txt"),
        content: "nope",
      }).pipe(Effect.flip);
      expect(escape._tag).toBe("AcpRequestError");
      expect(yield* fs.exists(path.join(outside, "escape.txt"))).toBe(false);
      const missing = yield* read({
        sessionId: nativeSessionId,
        path: path.join(cwd, "missing.txt"),
      }).pipe(Effect.flip);
      expect(missing._tag).toBe("AcpRequestError");
    }).pipe(Effect.scoped),
  );

  it.effect("does not launch a process for a disabled instance or invalid resume cursor", () =>
    Effect.gen(function* () {
      const disabled = yield* makeHarness({ enabled: false });
      const rejected = yield* disabled.adapter
        .startSession({ threadId, cwd: process.cwd(), runtimeMode: "approval-required" })
        .pipe(Effect.exit);
      expect(Exit.isFailure(rejected)).toBe(true);
      expect(disabled.launches).toHaveLength(0);
      const active = yield* makeHarness();
      const stale = yield* active.adapter
        .startSession({
          threadId,
          cwd: process.cwd(),
          runtimeMode: "approval-required",
          resumeCursor: { sessionId: nativeSessionId },
        })
        .pipe(Effect.exit);
      expect(Exit.isFailure(stale)).toBe(true);
      expect(active.launches).toHaveLength(0);
    }),
  );
});
