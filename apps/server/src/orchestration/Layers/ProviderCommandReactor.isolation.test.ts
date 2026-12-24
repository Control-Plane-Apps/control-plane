import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ApprovalRequestId,
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type ProviderSession,
} from "@cp/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerConfig } from "../../config.ts";
import * as GitWorkflowService from "../../git/GitWorkflowService.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import * as ProviderSessionRuntime from "../../persistence/ProviderSessionRuntime.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import {
  ProviderAdapterRequestError,
  type ProviderServiceError,
  ProviderValidationError,
} from "../../provider/Errors.ts";
import { ProviderSessionDirectoryLive } from "../../provider/Layers/ProviderSessionDirectory.ts";
import { ProviderAuthService } from "../../provider/Services/ProviderAuthService.ts";
import { ProviderService } from "../../provider/Services/ProviderService.ts";
import { makeProviderRegistryLayer } from "../../provider/testUtils/providerRegistryMock.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { TextGeneration } from "../../textGeneration/TextGeneration.ts";
import { VcsStatusBroadcaster } from "../../vcs/VcsStatusBroadcaster.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProviderCommandReactor } from "../Services/ProviderCommandReactor.ts";
import * as ThreadBackgroundLiveness from "../ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../ThreadPlanProgress.ts";
import { OrchestrationEngineLive } from "./OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";
import { ProviderCommandReactorLive } from "./ProviderCommandReactor.ts";

const createdAt = "2026-01-01T00:00:00.000Z";
const provider = ProviderDriverKind.make("codex");
const providerInstanceId = ProviderInstanceId.make("codex");

const engineLayer = OrchestrationEngineLive.pipe(
  Layer.provideMerge(OrchestrationProjectionSnapshotQueryLive),
  Layer.provideMerge(ThreadBackgroundLiveness.layer),
  Layer.provide(ThreadPlanProgress.layer),
  Layer.provideMerge(OrchestrationProjectionPipelineLive),
  Layer.provide(OrchestrationEventStoreLive),
  Layer.provide(OrchestrationCommandReceiptRepositoryLive),
  Layer.provide(RepositoryIdentityResolver.layer),
);

/** Records provider calls in order. `onStart` and `onStop` inject each thread's provider behavior. */
const makeProvider = (
  options: {
    readonly onStart?: (threadId: string) => Effect.Effect<void, ProviderServiceError>;
    readonly onStop?: (threadId: string) => Effect.Effect<void, ProviderServiceError>;
    readonly isBusy?: () => boolean;
    readonly onSend?: (threadId: string) => Effect.Effect<void, ProviderServiceError>;
  } = {},
) => {
  const calls: string[] = [];
  const sessions = new Map<string, ProviderSession>();
  const waiting = new Map<string, Deferred.Deferred<void>>();
  const signal = (call: string) => {
    const deferred = waiting.get(call) ?? Deferred.makeUnsafe<void>();
    waiting.set(call, deferred);
    return deferred;
  };
  const record = (call: string) =>
    Effect.suspend(() => {
      calls.push(call);
      return Deferred.succeed(signal(call), undefined);
    });
  const layer = Layer.mock(ProviderService)({
    getInstanceInfo: (instanceId) =>
      Effect.succeed({
        instanceId,
        driverKind: provider,
        enabled: true,
        displayName: undefined,
        continuationIdentity: { driverKind: provider, continuationKey: "codex:synthetic" },
      }),
    getCapabilities: () => Effect.succeed({ sessionModelSwitch: "in-session" as const }),
    listSessions: () => Effect.sync(() => [...sessions.values()]),
    isSessionBusy: () => Effect.sync(() => options.isBusy?.() ?? false),
    startSession: (threadId, input) =>
      Effect.gen(function* () {
        yield* record(`start ${threadId}`);
        yield* options.onStart?.(threadId) ?? Effect.void;
        yield* record(`started ${threadId}`);
        const session: ProviderSession = {
          threadId,
          provider,
          providerInstanceId,
          runtimeMode: input.runtimeMode,
          status: "ready",
          createdAt,
          updatedAt: createdAt,
          resumeCursor: { threadId },
          ...(input.cwd ? { cwd: input.cwd } : {}),
        };
        sessions.set(threadId, session);
        return session;
      }),
    sendTurn: ({ threadId }) =>
      record(`send ${threadId}`).pipe(
        Effect.andThen(options.onSend?.(threadId) ?? Effect.void),
        Effect.as({ threadId, turnId: TurnId.make(`turn-${threadId}`) }),
      ),
    interruptTurn: ({ threadId }, options) =>
      record(`interrupt ${threadId}${options?.olderTurn ? " older" : ""}`).pipe(Effect.asVoid),
    respondToRequest: ({ threadId }) => record(`reply ${threadId}`).pipe(Effect.asVoid),
    stopSession: ({ threadId }) =>
      Effect.gen(function* () {
        yield* record(`stop ${threadId}`);
        yield* options.onStop?.(threadId) ?? Effect.void;
        sessions.delete(threadId);
      }),
  });
  return { calls, layer, called: (call: string) => Deferred.await(signal(call)) };
};

const runtime = (fake: ReturnType<typeof makeProvider>) =>
  ProviderCommandReactorLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        fake.layer,
        Layer.mock(ProviderAuthService, { tryHandlePromptCommand: () => Effect.succeed(false) }),
        makeProviderRegistryLayer(),
        Layer.mock(GitWorkflowService.GitWorkflowService)({}),
        Layer.mock(TextGeneration)({}),
        Layer.mock(VcsStatusBroadcaster)({}),
        ServerSettingsService.layerTest({}),
      ),
    ),
    Layer.provideMerge(engineLayer),
    Layer.provideMerge(
      ProviderSessionDirectoryLive.pipe(Layer.provide(ProviderSessionRuntime.layer)),
    ),
    Layer.provideMerge(SqlitePersistenceMemory),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "cp-reactor-isolation-" })),
    Layer.provideMerge(NodeServices.layer),
  );

/** Creates one Project per thread, so nothing but the reactor is shared between threads. */
const createThread = (id: string, worktreePath: string | null = null) =>
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngineService;
    const projectId = ProjectId.make(`project-${id}`);
    yield* engine.dispatch({
      type: "project.create",
      commandId: CommandId.make(`create-project-${id}`),
      projectId,
      title: id,
      workspaceRoot: `/synthetic/${id}`,
      createdAt,
    });
    yield* engine.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create-${id}`),
      threadId: ThreadId.make(id),
      projectId,
      title: id,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath,
      createdAt,
    });
  });

const sendMessage = (threadId: string, n = 1, text = "Continue", requiredModel?: string) =>
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngineService;
    yield* engine.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make(`send-${threadId}-${n}`),
      threadId: ThreadId.make(threadId),
      message: {
        messageId: MessageId.make(`message-${threadId}-${n}`),
        role: "user",
        text,
        ...(requiredModel
          ? { source: { kind: "agent" as const, scheduleId: "nightly", requiredModel } }
          : {}),
        attachments: [],
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      createdAt,
    });
  });

const stopThread = (threadId: string) =>
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngineService;
    yield* engine.dispatch({
      type: "thread.session.stop",
      commandId: CommandId.make(`stop-${threadId}`),
      threadId: ThreadId.make(threadId),
      createdAt,
    });
  });

/** Its "reply" call proves the reactor has handled everything sent to the thread before it. */
const replyToApproval = (threadId: string) =>
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngineService;
    yield* engine.dispatch({
      type: "thread.approval.respond",
      commandId: CommandId.make(`reply-${threadId}`),
      threadId: ThreadId.make(threadId),
      requestId: ApprovalRequestId.make("approval"),
      decision: "accept",
      createdAt,
    });
  });

const interruptThread = (threadId: string, turnId?: string) =>
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngineService;
    yield* engine.dispatch({
      type: "thread.turn.interrupt",
      commandId: CommandId.make(`interrupt-${threadId}`),
      threadId: ThreadId.make(threadId),
      ...(turnId ? { turnId: TurnId.make(turnId) } : {}),
      createdAt,
    });
  });

const startFailure = new ProviderAdapterRequestError({
  provider: "codex",
  method: "startSession",
  detail: "No conversation found",
});

describe("ProviderCommandReactor thread isolation", () => {
  it.live("starts other threads while one provider start never returns", () => {
    const fake = makeProvider({
      onStart: (threadId) => (threadId === "stuck" ? Effect.never : Effect.void),
    });
    return Effect.gen(function* () {
      yield* createThread("stuck");
      yield* createThread("healthy");
      yield* (yield* ProviderCommandReactor).start();
      yield* sendMessage("stuck");
      yield* fake.called("start stuck");
      yield* sendMessage("healthy");
      yield* fake.called("send healthy");
      assert.deepStrictEqual(fake.calls, [
        "start stuck",
        "start healthy",
        "started healthy",
        "send healthy",
      ]);
    }).pipe(Effect.scoped, Effect.provide(runtime(fake)));
  });

  it.live("keeps starting other threads after repeated quick start failures", () => {
    const fake = makeProvider({
      onStart: (threadId) => (threadId === "failing" ? Effect.fail(startFailure) : Effect.void),
    });
    return Effect.gen(function* () {
      yield* createThread("failing");
      yield* createThread("healthy");
      const reactor = yield* ProviderCommandReactor;
      yield* reactor.start();
      for (const n of [1, 2, 3]) yield* sendMessage("failing", n);
      yield* sendMessage("healthy");
      yield* fake.called("send healthy");
      yield* fake.called("start failing");
      yield* reactor.drain;
      assert.lengthOf(
        fake.calls.filter((call) => call === "start failing"),
        3,
      );
      assert.notInclude(fake.calls, "send failing");
    }).pipe(Effect.scoped, Effect.provide(runtime(fake)));
  });

  it.live("starts another thread while failing starts arrive faster than they clear", () =>
    Effect.gen(function* () {
      const entered = yield* Queue.unbounded<void>();
      const permits = yield* Queue.unbounded<void>();
      const fake = makeProvider({
        onStart: (threadId) =>
          threadId === "failing"
            ? Queue.offer(entered, undefined).pipe(
                Effect.andThen(Queue.take(permits)),
                Effect.andThen(Effect.fail(startFailure)),
              )
            : Effect.void,
      });
      const failingStarts = () => fake.calls.filter((call) => call === "start failing").length;
      yield* Effect.gen(function* () {
        yield* createThread("failing");
        yield* createThread("healthy");
        const reactor = yield* ProviderCommandReactor;
        yield* reactor.start();
        // Two requests arrive for each one that fails, so the backlog only grows.
        const rounds = 4;
        for (let round = 1; round <= rounds; round++) {
          yield* sendMessage("failing", round * 2 - 1);
          yield* sendMessage("failing", round * 2);
          yield* Queue.take(entered);
          if (round < rounds) yield* Queue.offer(permits, undefined);
        }
        assert.strictEqual(failingStarts(), rounds);
        yield* sendMessage("healthy");
        yield* fake.called("send healthy");
        // One start is still failing and the rest are queued behind it.
        assert.strictEqual(failingStarts(), rounds);
        for (let left = rounds + 1; left > 0; left--) yield* Queue.offer(permits, undefined);
        yield* reactor.drain;
        assert.strictEqual(failingStarts(), rounds * 2);
        assert.notInclude(fake.calls, "send failing");
      }).pipe(Effect.scoped, Effect.provide(runtime(fake)));
    }),
  );

  it.live("keeps serving threads after a provider Stop is interrupted", () => {
    const fake = makeProvider({
      onStop: (threadId) => (threadId === "stopped" ? Effect.interrupt : Effect.void),
    });
    return Effect.gen(function* () {
      yield* createThread("stopped");
      yield* createThread("healthy");
      yield* (yield* ProviderCommandReactor).start();
      yield* sendMessage("stopped");
      yield* fake.called("send stopped");
      yield* stopThread("stopped");
      yield* fake.called("stop stopped");
      yield* sendMessage("healthy");
      yield* fake.called("send healthy");
    }).pipe(Effect.scoped, Effect.provide(runtime(fake)));
  });

  for (const stop of ["session stop", "interrupt"] as const) {
    it.live(`ends a start that never returns on ${stop}, without sending its message`, () => {
      let hang = true;
      const fake = makeProvider({ onStart: () => (hang ? Effect.never : Effect.void) });
      return Effect.gen(function* () {
        yield* createThread("stuck");
        const reactor = yield* ProviderCommandReactor;
        yield* reactor.start();
        yield* sendMessage("stuck");
        yield* fake.called("start stuck");
        yield* stop === "interrupt" ? interruptThread("stuck") : stopThread("stuck");
        yield* reactor.drain;
        assert.deepStrictEqual(fake.calls, ["start stuck", "stop stuck"]);
        const sql = yield* SqlClient.SqlClient;
        assert.deepStrictEqual(
          yield* sql`SELECT status, active_turn_id, last_error FROM projection_thread_sessions
            WHERE thread_id = 'stuck'`,
          [{ status: "stopped", active_turn_id: null, last_error: null }],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT kind, summary FROM projection_thread_activities
            WHERE thread_id = 'stuck'`,
          [{ kind: "provider.turn.start.failed", summary: "Message was not sent" }],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT state FROM projection_turns WHERE thread_id = 'stuck'`,
          [],
        );
        // The Stop covers only what came before it.
        hang = false;
        yield* sendMessage("stuck", 2);
        yield* fake.called("send stuck");
      }).pipe(Effect.scoped, Effect.provide(runtime(fake)));
    });
  }

  it.live("leaves a start alone when the interrupt names an older turn", () => {
    const release = Deferred.makeUnsafe<void>();
    const fake = makeProvider({ onStart: () => Deferred.await(release) });
    return Effect.gen(function* () {
      yield* createThread("first");
      yield* createThread("second");
      const reactor = yield* ProviderCommandReactor;
      yield* reactor.start();
      yield* sendMessage("first");
      yield* fake.called("start first");
      yield* interruptThread("first", "older-turn");
      // Accepted after the interrupt, so the interrupt had its chance to act.
      yield* sendMessage("second");
      yield* fake.called("start second");
      yield* Deferred.succeed(release, undefined);
      yield* fake.called("send first");
      yield* fake.called("interrupt first older");
    }).pipe(Effect.scoped, Effect.provide(runtime(fake)));
  });

  it.live("holds a Stop until the start it ended has cleaned up and keeps drain open", () => {
    const release = Deferred.makeUnsafe<void>();
    const cleaning = Deferred.makeUnsafe<void>();
    const fake = makeProvider({
      onStart: (threadId) =>
        threadId === "first"
          ? Effect.never.pipe(
              Effect.onInterrupt(() =>
                Deferred.succeed(cleaning, undefined).pipe(Effect.andThen(Deferred.await(release))),
              ),
            )
          : Effect.void,
    });
    return Effect.gen(function* () {
      yield* createThread("first");
      yield* createThread("second");
      const reactor = yield* ProviderCommandReactor;
      yield* reactor.start();
      yield* sendMessage("first");
      yield* fake.called("start first");
      yield* stopThread("first");
      yield* Deferred.await(cleaning);
      yield* sendMessage("second");
      yield* fake.called("send second");
      const drained = yield* Effect.forkChild(reactor.drain);
      yield* Effect.yieldNow;
      assert.isUndefined(drained.pollUnsafe());
      assert.notInclude(fake.calls, "stop first");
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(drained);
      assert.include(fake.calls, "stop first");
      assert.notInclude(fake.calls, "send first");
    }).pipe(Effect.scoped, Effect.provide(runtime(fake)));
  });

  it.live("keeps the waiting record of a message sent while an interrupted start cleans up", () => {
    const release = Deferred.makeUnsafe<void>();
    const cleaning = Deferred.makeUnsafe<void>();
    const restarted = Deferred.makeUnsafe<void>();
    let starts = 0;
    const fake = makeProvider({
      onStart: () =>
        ++starts === 1
          ? Effect.never.pipe(
              Effect.onInterrupt(() =>
                Deferred.succeed(cleaning, undefined).pipe(Effect.andThen(Deferred.await(release))),
              ),
            )
          : Deferred.succeed(restarted, undefined).pipe(Effect.andThen(Effect.never)),
    });
    return Effect.gen(function* () {
      yield* createThread("first");
      yield* (yield* ProviderCommandReactor).start();
      yield* sendMessage("first");
      yield* fake.called("start first");
      yield* interruptThread("first");
      yield* Deferred.await(cleaning);
      yield* sendMessage("first", 2);
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(restarted);
      const sql = yield* SqlClient.SqlClient;
      assert.deepStrictEqual(
        yield* sql`SELECT state, pending_message_id FROM projection_turns
          WHERE thread_id = 'first'`,
        [{ state: "pending", pending_message_id: "message-first-2" }],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT status FROM projection_thread_sessions WHERE thread_id = 'first'`,
        [{ status: "starting" }],
      );
    }).pipe(Effect.scoped, Effect.provide(runtime(fake)));
  });

  it.live(
    "reports a message interrupted while it waited behind another change, and sends it once",
    () => {
      const interrupted = Deferred.makeUnsafe<void, ProviderServiceError>();
      const fake = makeProvider({ onSend: () => Deferred.await(interrupted) });
      return Effect.gen(function* () {
        yield* createThread("first");
        const reactor = yield* ProviderCommandReactor;
        yield* reactor.start();
        yield* sendMessage("first");
        yield* fake.called("send first");
        yield* interruptThread("first");
        yield* fake.called("interrupt first");
        yield* Deferred.fail(
          interrupted,
          new ProviderValidationError({
            operation: "ProviderService.sendTurn",
            issue: "The session was stopped while it was starting.",
            stoppedWhileStarting: true,
          }),
        );
        yield* reactor.drain;
        const sql = yield* SqlClient.SqlClient;
        assert.deepStrictEqual(
          yield* sql`SELECT summary FROM projection_thread_activities WHERE thread_id = 'first'`,
          [{ summary: "Message was not sent" }],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT status, last_error FROM projection_thread_sessions
          WHERE thread_id = 'first'`,
          [{ status: "ready", last_error: null }],
        );
        assert.lengthOf(
          fake.calls.filter((call) => call === "send first"),
          1,
        );
      }).pipe(Effect.scoped, Effect.provide(runtime(fake)));
    },
  );

  /** Message 1's start is interrupted, and `during` runs while that start cleans up. */
  const interruptedStart = (
    during: Effect.Effect<unknown, unknown, OrchestrationEngineService>,
    options: Pick<NonNullable<Parameters<typeof makeProvider>[0]>, "isBusy"> & {
      readonly onRestart?: Effect.Effect<void>;
    } = {},
  ) => {
    const release = Deferred.makeUnsafe<void>();
    const cleaning = Deferred.makeUnsafe<void>();
    let starts = 0;
    const fake = makeProvider({
      ...options,
      onStart: () =>
        ++starts === 1
          ? Effect.never.pipe(
              Effect.onInterrupt(() =>
                Deferred.succeed(cleaning, undefined).pipe(Effect.andThen(Deferred.await(release))),
              ),
            )
          : (options.onRestart ?? Effect.void),
    });
    const run = Effect.gen(function* () {
      yield* createThread("first");
      yield* (yield* ProviderCommandReactor).start();
      yield* sendMessage("first");
      yield* fake.called("start first");
      yield* interruptThread("first");
      yield* Deferred.await(cleaning);
      yield* during.pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
    });
    return { fake, run };
  };
  const firstThread = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return {
      session: yield* sql`SELECT status FROM projection_thread_sessions WHERE thread_id = 'first'`,
      waiting: yield* sql`SELECT pending_message_id AS id FROM projection_turns
        WHERE thread_id = 'first'`,
    };
  });

  // A scheduled command: agents cannot message a thread the user stopped, schedules can.
  const unverifiable = sendMessage("first", 2, "/review", "gpt-5-codex");
  for (const [name, refused] of [
    ["/compact", sendMessage("first", 2, "/compact")],
    ["a scheduled command with a required model", unverifiable],
  ] as const) {
    it.live(`leaves the thread stopped when ${name} is refused after an interrupted start`, () => {
      const { fake, run } = interruptedStart(refused);
      return Effect.gen(function* () {
        yield* run;
        yield* (yield* ProviderCommandReactor).drain;
        assert.deepStrictEqual(yield* firstThread, {
          session: [{ status: "stopped" }],
          waiting: [],
        });
        // The thread is usable again.
        yield* sendMessage("first", 3);
        yield* fake.called("send first");
      }).pipe(Effect.scoped, Effect.provide(runtime(fake)));
    });
  }

  it.live("keeps a message that arrived after the refused one", () => {
    const restarted = Deferred.makeUnsafe<void>();
    const { fake, run } = interruptedStart(
      unverifiable.pipe(Effect.andThen(sendMessage("first", 3))),
      {
        onRestart: Deferred.succeed(restarted, undefined).pipe(Effect.andThen(Effect.never)),
      },
    );
    return Effect.gen(function* () {
      yield* run;
      yield* Deferred.await(restarted);
      assert.deepStrictEqual(yield* firstThread, {
        session: [{ status: "starting" }],
        waiting: [{ id: "message-first-3" }],
      });
    }).pipe(Effect.scoped, Effect.provide(runtime(fake)));
  });

  it.live("does not stop a thread whose agent is being resumed when a message is refused", () => {
    const { fake, run } = interruptedStart(sendMessage("first", 2, "/compact"), {
      isBusy: () => true,
    });
    return Effect.gen(function* () {
      yield* run;
      yield* (yield* ProviderCommandReactor).drain;
      assert.deepStrictEqual((yield* firstThread).session, [{ status: "starting" }]);
    }).pipe(Effect.scoped, Effect.provide(runtime(fake)));
  });

  it.live("stops a thread whose agent reported ready just as its start was interrupted", () => {
    const { fake, run } = interruptedStart(
      Effect.gen(function* () {
        const engine = yield* OrchestrationEngineService;
        yield* engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("late-ready"),
          threadId: ThreadId.make("first"),
          session: {
            threadId: ThreadId.make("first"),
            status: "ready",
            providerName: provider,
            providerInstanceId,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: createdAt,
          },
          createdAt,
        });
      }),
    );
    return Effect.gen(function* () {
      yield* run;
      yield* (yield* ProviderCommandReactor).drain;
      assert.deepStrictEqual((yield* firstThread).session, [{ status: "stopped" }]);
    }).pipe(Effect.scoped, Effect.provide(runtime(fake)));
  });

  it.live("does not stop a live agent whose turn has not begun when /compact is refused", () => {
    const fake = makeProvider();
    return Effect.gen(function* () {
      yield* createThread("first");
      const reactor = yield* ProviderCommandReactor;
      yield* reactor.start();
      yield* sendMessage("first");
      yield* fake.called("send first");
      yield* sendMessage("first", 2, "/compact");
      yield* reactor.drain;
      assert.deepStrictEqual((yield* firstThread).session, [{ status: "starting" }]);
      assert.notInclude(fake.calls, "stop first");
    }).pipe(Effect.scoped, Effect.provide(runtime(fake)));
  });

  /** A stopped thread with history, whose `/compact` then hangs starting an agent. */
  const hangingCompaction = () => {
    const compacting = Deferred.makeUnsafe<void>();
    const cleaning = Deferred.makeUnsafe<void>();
    const cleaned = Deferred.makeUnsafe<void>();
    const stopping = Deferred.makeUnsafe<void>();
    const stopped = Deferred.makeUnsafe<void>();
    let starts = 0;
    let stops = 0;
    const fake = makeProvider({
      onStart: () =>
        ++starts === 2
          ? Deferred.succeed(compacting, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() =>
                Deferred.succeed(cleaning, undefined).pipe(Effect.andThen(Deferred.await(cleaned))),
              ),
            )
          : Effect.void,
      onStop: () =>
        ++stops === 2
          ? Deferred.succeed(stopping, undefined).pipe(Effect.andThen(Deferred.await(stopped)))
          : Effect.void,
    });
    const run = Effect.gen(function* () {
      yield* createThread("first");
      const reactor = yield* ProviderCommandReactor;
      yield* reactor.start();
      yield* sendMessage("first");
      yield* fake.called("send first");
      yield* stopThread("first");
      yield* reactor.drain;
      yield* sendMessage("first", 2, "/compact");
      yield* Deferred.await(compacting);
    });
    // Also run when a test fails, so its scope can close.
    const release = Deferred.succeed(cleaned, undefined).pipe(
      Effect.andThen(Deferred.succeed(stopped, undefined)),
    );
    return { fake, run, cleaning, cleaned, stopping, stopped, release };
  };

  for (const [name, text] of [
    ["queued", "Continue"],
    ["refused", "/compact"],
  ] as const) {
    it.live(`leaves the thread stopped when a message is ${name} behind a stopped /compact`, () => {
      const { fake, run, cleaning, cleaned, stopping, stopped, release } = hangingCompaction();
      return Effect.gen(function* () {
        yield* run;
        yield* interruptThread("first");
        yield* Deferred.await(cleaning);
        yield* Deferred.await(stopping);
        // Newer than the Stop, so the Stop leaves the status to it.
        yield* sendMessage("first", 3, text);
        yield* replyToApproval("first");
        yield* Deferred.succeed(stopped, undefined);
        yield* fake.called("reply first");
        // The compaction ends outside the queue, so wait for the status it writes.
        const events = yield* (yield* OrchestrationEngineService).subscribeDomainEvents;
        yield* Deferred.succeed(cleaned, undefined);
        yield* events.pipe(
          Stream.filter(
            (event) =>
              event.type === "thread.session-set" && event.payload.session.status === "stopped",
          ),
          Stream.runHead,
        );
        assert.deepStrictEqual(yield* firstThread, {
          session: [{ status: "stopped" }],
          waiting: [],
        });
      }).pipe(Effect.ensuring(release), Effect.scoped, Effect.provide(runtime(fake)));
    });
  }

  it.live("leaves a /compact that is still starting alone when a message is refused", () => {
    const { fake, run, release } = hangingCompaction();
    return Effect.gen(function* () {
      yield* run;
      yield* sendMessage("first", 3, "/compact");
      yield* replyToApproval("first");
      yield* fake.called("reply first");
      assert.deepStrictEqual((yield* firstThread).session, [{ status: "starting" }]);
    }).pipe(Effect.ensuring(release), Effect.scoped, Effect.provide(runtime(fake)));
  });

  it.live("still serializes starts that share a worktree", () => {
    const release = Deferred.makeUnsafe<void>();
    const fake = makeProvider({
      onStart: (threadId) => (threadId === "owner" ? Deferred.await(release) : Effect.void),
    });
    return Effect.gen(function* () {
      yield* createThread("owner", "/synthetic/shared-worktree");
      yield* createThread("sharer", "/synthetic/shared-worktree");
      yield* createThread("separate");
      yield* (yield* ProviderCommandReactor).start();
      yield* sendMessage("owner");
      yield* fake.called("start owner");
      yield* sendMessage("sharer");
      // Accepted after the sharer, so the sharer had its chance to start.
      yield* sendMessage("separate");
      yield* fake.called("send separate");
      assert.notInclude(fake.calls, "start sharer");
      yield* Deferred.succeed(release, undefined);
      yield* fake.called("send sharer");
      assert.isBelow(fake.calls.indexOf("started owner"), fake.calls.indexOf("start sharer"));
    }).pipe(Effect.scoped, Effect.provide(runtime(fake)));
  });

  it.live("never replays a turn that was committed before the reactor subscribed", () => {
    const fake = makeProvider();
    return Effect.gen(function* () {
      yield* createThread("before");
      yield* createThread("after");
      yield* sendMessage("before");
      const reactor = yield* ProviderCommandReactor;
      yield* reactor.start();
      yield* sendMessage("after");
      yield* fake.called("send after");
      yield* reactor.drain;
      assert.notInclude(fake.calls, "start before");
      const sql = yield* SqlClient.SqlClient;
      assert.deepStrictEqual(
        yield* sql`SELECT thread_id, state FROM projection_turns
          WHERE turn_id IS NULL AND thread_id = 'before'`,
        [{ thread_id: "before", state: "pending" }],
      );
    }).pipe(Effect.scoped, Effect.provide(runtime(fake)));
  });
});
