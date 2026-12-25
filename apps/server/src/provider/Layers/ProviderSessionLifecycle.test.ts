/**
 * Start, stop and reap racing on one thread. Runs the real ProviderService,
 * reaper, session directory and MCP credential registry; only the agent process
 * is fake. Every assertion is about the pair that must never disagree: whether
 * an agent is running, and whether the credential it was given still works.
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ApprovalRequestId,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderSession,
  type ProviderSessionStartInput,
  ThreadId,
  TurnId,
} from "@cp/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpServer } from "effect/unstable/http";
import * as NetAddress from "effect/unstable/net/NetAddress";

import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpProviderSession from "../../mcp/McpProviderSession.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import * as ProjectionSnapshotQuery from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import * as ProviderSessionRuntime from "../../persistence/ProviderSessionRuntime.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as AnalyticsService from "../../telemetry/AnalyticsService.ts";
import {
  type ProviderAdapterError,
  ProviderAdapterRequestError,
  ProviderAdapterSessionNotFoundError,
  type ProviderServiceError,
} from "../Errors.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import * as ProviderAdapterRegistry from "../Services/ProviderAdapterRegistry.ts";
import * as ProviderService from "../Services/ProviderService.ts";
import * as ProviderSessionDirectory from "../Services/ProviderSessionDirectory.ts";
import * as ProviderSessionReaper from "../Services/ProviderSessionReaper.ts";
import { makeAdapterRegistryMock } from "../testUtils/providerAdapterRegistryMock.ts";
import * as ProviderEventLoggers from "./ProviderEventLoggers.ts";
import { makeProviderServiceLive } from "./ProviderService.ts";
import { ProviderSessionDirectoryLive } from "./ProviderSessionDirectory.ts";
import { makeProviderSessionReaperLive } from "./ProviderSessionReaper.ts";

const provider = ProviderDriverKind.make("claudeAgent");
const providerInstanceId = ProviderInstanceId.make("claudeAgent");
const INACTIVITY_MS = 60_000;

/** One scripted agent launch. `entered` and `registered` are receipts; the rest are gates. */
interface Launch {
  readonly entered: Deferred.Deferred<void>;
  readonly register: Deferred.Deferred<void, ProviderAdapterError>;
  readonly registered: Deferred.Deferred<void>;
  readonly finish: Deferred.Deferred<void>;
}

interface Agent {
  readonly token: string | undefined;
  readonly session: ProviderSession;
}

const makeLaunch = Effect.all({
  entered: Deferred.make<void>(),
  register: Deferred.make<void, ProviderAdapterError>(),
  registered: Deferred.make<void>(),
  finish: Deferred.make<void>(),
});

/**
 * Like the real adapters: the credential is read once at spawn, a launch that
 * ends before registering takes its process down, and one that registered stays
 * until something calls stopSession.
 */
const makeFakeAgents = () => {
  const running = new Map<ThreadId, Agent>();
  const launches = new Map<ThreadId, Array<Launch>>();
  const stopGates = new Map<
    ThreadId,
    { readonly entered: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }
  >();
  const lookupGates = new Map<
    ThreadId,
    { readonly entered: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }
  >();
  /** Set `hang` to script a rewind that stalls with the agent still running. */
  const rewind: { hang?: Effect.Effect<void> } = {};
  const starts: Array<ThreadId> = [];
  const sent: Array<ThreadId> = [];
  const notFound = (threadId: ThreadId) =>
    new ProviderAdapterSessionNotFoundError({ provider, threadId });

  const launch = (input: ProviderSessionStartInput & { readonly threadId: ThreadId }) =>
    Effect.gen(function* () {
      const token = McpProviderSession.readMcpProviderSession(
        input.threadId,
      )?.authorizationHeader.replace(/^Bearer /, "");
      starts.push(input.threadId);
      const script = launches.get(input.threadId)?.shift();
      if (script) {
        yield* Deferred.succeed(script.entered, undefined);
        yield* Deferred.await(script.register);
      }
      const now = "1970-01-01T00:00:00.000Z";
      const session: ProviderSession = {
        provider,
        providerInstanceId,
        status: "ready",
        runtimeMode: input.runtimeMode,
        threadId: input.threadId,
        resumeCursor: input.resumeCursor ?? { resume: `native-${input.threadId}` },
        createdAt: now,
        updatedAt: now,
      };
      running.set(input.threadId, { token, session });
      if (script) {
        yield* Deferred.succeed(script.registered, undefined);
        yield* Deferred.await(script.finish);
      }
      return session;
    });

  const adapter: ProviderAdapterShape<ProviderAdapterError> = {
    provider,
    capabilities: { sessionModelSwitch: "in-session" },
    startSession: launch,
    sendTurn: (input) =>
      running.has(input.threadId)
        ? Effect.sync(() => {
            sent.push(input.threadId);
            return {
              threadId: input.threadId,
              turnId: TurnId.make(`turn-${input.threadId}`),
            };
          })
        : Effect.fail(notFound(input.threadId)),
    interruptTurn: () => Effect.void,
    respondToRequest: () => Effect.void,
    respondToUserInput: () => Effect.void,
    stopSession: (threadId) =>
      Effect.gen(function* () {
        const gate = stopGates.get(threadId);
        if (gate) {
          yield* Deferred.succeed(gate.entered, undefined);
          yield* Deferred.await(gate.release);
        }
        if (!running.delete(threadId)) return yield* notFound(threadId);
      }),
    listSessions: () => Effect.sync(() => [...running.values()].map((agent) => agent.session)),
    hasSession: (threadId) =>
      Effect.gen(function* () {
        const gate = lookupGates.get(threadId);
        if (gate) {
          lookupGates.delete(threadId);
          yield* Deferred.succeed(gate.entered, undefined);
          yield* Deferred.await(gate.release);
        }
        return running.has(threadId);
      }),
    readThread: (threadId) => Effect.succeed({ threadId, turns: [] }),
    // Claude rewinds by replacing its process inside the adapter.
    rollbackThread: (threadId) =>
      Effect.gen(function* () {
        if (rewind.hang) yield* rewind.hang;
        const previous = running.get(threadId);
        if (!previous) return yield* notFound(threadId);
        running.delete(threadId);
        yield* launch({ ...previous.session, threadId });
        return { threadId, turns: [] };
      }),
    stopAll: () => Effect.sync(() => running.clear()),
    streamEvents: Stream.empty,
  };

  return {
    adapter,
    running,
    rewind,
    starts,
    sent,
    /** Pauses the next look at whether this thread's agent is running. */
    holdLookup: (threadId: ThreadId) =>
      Effect.all({ entered: Deferred.make<void>(), release: Deferred.make<void>() }).pipe(
        Effect.tap((gate) => Effect.sync(() => lookupGates.set(threadId, gate))),
      ),
    script: (threadId: ThreadId) =>
      makeLaunch.pipe(
        Effect.tap((next) =>
          Effect.sync(() => launches.set(threadId, [...(launches.get(threadId) ?? []), next])),
        ),
      ),
    holdStop: (threadId: ThreadId) =>
      Effect.all({ entered: Deferred.make<void>(), release: Deferred.make<void>() }).pipe(
        Effect.tap((gate) => Effect.sync(() => stopGates.set(threadId, gate))),
      ),
  };
};

const mcpRegistryLayer = McpSessionRegistry.layer.pipe(
  Layer.provide(
    Layer.succeed(
      HttpServer.HttpServer,
      HttpServer.HttpServer.of({
        address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
        serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
      }),
    ),
  ),
  Layer.provide(
    Layer.succeed(
      ServerEnvironment.ServerEnvironment,
      ServerEnvironment.ServerEnvironment.of({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-lifecycle")),
        getDescriptor: Effect.die("unused"),
      }),
    ),
  ),
  Layer.provide(NodeServices.layer),
);

const makeLayer = (agents: ReturnType<typeof makeFakeAgents>, maxIdleSessions: number) => {
  const directoryLayer = ProviderSessionDirectoryLive.pipe(
    Layer.provide(ProviderSessionRuntime.layer.pipe(Layer.provide(SqlitePersistenceMemory))),
  );
  return makeProviderSessionReaperLive({
    inactivityThresholdMs: INACTIVITY_MS,
    maxIdleSessions,
  }).pipe(
    Layer.provide(
      Layer.mock(ProjectionSnapshotQuery.ProjectionSnapshotQuery)({
        getThreadShellById: () => Effect.succeedNone,
      }),
    ),
    Layer.provideMerge(
      makeProviderServiceLive().pipe(
        Layer.provide(
          Layer.succeed(
            ProviderAdapterRegistry.ProviderAdapterRegistry,
            makeAdapterRegistryMock({ [provider]: agents.adapter }),
          ),
        ),
        Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
        Layer.provide(ServerConfig.layerTest(process.cwd(), process.cwd())),
        Layer.provide(AnalyticsService.layerTest),
        Layer.provide(
          Layer.succeed(
            ProviderEventLoggers.ProviderEventLoggers,
            ProviderEventLoggers.NoOpProviderEventLoggers,
          ),
        ),
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provideMerge(directoryLayer),
    Layer.provideMerge(mcpRegistryLayer),
  );
};

const harness = Effect.gen(function* () {
  const service = yield* ProviderService.ProviderService;
  const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
  const credentials = yield* McpSessionRegistry.McpSessionRegistry;
  const reaper = yield* ProviderSessionReaper.ProviderSessionReaper;
  return {
    service,
    directory,
    /** What a server restart leaves behind: a resumable binding and no process. */
    persistBinding: (threadId: ThreadId) =>
      directory.upsert({
        threadId,
        provider,
        providerInstanceId,
        status: "starting",
        runtimeMode: "full-access",
        resumeCursor: { resume: `native-${threadId}` },
      }),
    start: (threadId: ThreadId) =>
      service.startSession(threadId, {
        provider,
        providerInstanceId,
        threadId,
        runtimeMode: "full-access",
      }),
    /** The restart continuation's path: a turn that first has to resume the agent. */
    resume: (threadId: ThreadId) =>
      service.sendTurn({ threadId, input: "Continue where you left off." }),
    works: (token: string | undefined) =>
      token === undefined
        ? Effect.succeed(false)
        : credentials.resolve(token).pipe(Effect.map((scope) => scope !== undefined)),
    /** Runs exactly one reaper sweep at `nowMs`. */
    sweepAt: (nowMs: number) =>
      Effect.gen(function* () {
        const clock = yield* Clock.Clock;
        const swept = yield* Deferred.make<void>();
        yield* reaper.start().pipe(
          Effect.provideService(Clock.Clock, {
            currentTimeMillis: Effect.succeed(nowMs),
            currentTimeMillisUnsafe: () => nowMs,
            currentTimeNanos: Effect.succeed(BigInt(nowMs) * 1_000_000n),
            currentTimeNanosUnsafe: () => BigInt(nowMs) * 1_000_000n,
            monotonicTimeNanos: clock.monotonicTimeNanos,
            monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
            // Reaching the next scheduled sleep proves this sweep has finished.
            sleep: () => Deferred.succeed(swept, undefined).pipe(Effect.andThen(Effect.never)),
          }),
        );
        yield* Deferred.await(swept);
      }).pipe(Effect.scoped),
  };
});

type Harness = Effect.Success<typeof harness>;

const lifecycleTest = (
  name: string,
  body: (
    agents: ReturnType<typeof makeFakeAgents>,
    h: Harness,
  ) => Effect.Effect<void, ProviderServiceError>,
  options?: { readonly maxIdleSessions?: number },
) =>
  it.effect(name, () => {
    const agents = makeFakeAgents();
    return Effect.flatMap(harness, (h) => body(agents, h)).pipe(
      Effect.provide(makeLayer(agents, options?.maxIdleSessions ?? 6)),
    );
  });

const releaseLaunch = (launch: Launch) =>
  Deferred.succeed(launch.register, undefined).pipe(
    Effect.andThen(Deferred.succeed(launch.finish, undefined)),
  );
const launchFailure = new ProviderAdapterRequestError({
  provider,
  method: "session/start",
  detail: "agent exited during startup",
});
const expectNothingRunning = (
  agents: ReturnType<typeof makeFakeAgents>,
  h: Harness,
  threadId: ThreadId,
  token: string | undefined,
) =>
  Effect.gen(function* () {
    assert.isFalse(agents.running.has(threadId), "the agent must not be running");
    assert.isUndefined(McpProviderSession.readMcpProviderSession(threadId));
    assert.isFalse(yield* h.works(token), "its credential must be revoked");
  });
const expectRunningWithCredential = (
  agents: ReturnType<typeof makeFakeAgents>,
  h: Harness,
  threadId: ThreadId,
) =>
  Effect.gen(function* () {
    const agent = agents.running.get(threadId);
    assert.isDefined(agent, `${threadId} must be running`);
    assert.isTrue(yield* h.works(agent?.token), `${threadId} must hold a working credential`);
  });
const spawnToken = (threadId: ThreadId) =>
  McpProviderSession.readMcpProviderSession(threadId)?.authorizationHeader.replace(/^Bearer /, "");

describe("stopping a session that is still starting", () => {
  lifecycleTest("wins over a resume whose agent has not registered yet", (agents, h) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("stop-before-register");
      yield* h.persistBinding(threadId);
      const launch = yield* agents.script(threadId);
      const resuming = yield* h.resume(threadId).pipe(Effect.exit, Effect.forkChild);
      yield* Deferred.await(launch.entered);
      const token = spawnToken(threadId);
      assert.isTrue(yield* h.works(token));

      yield* h.service.stopSession({ threadId });
      yield* releaseLaunch(launch);

      assert.isTrue(Exit.isFailure(yield* Fiber.join(resuming)));
      yield* expectNothingRunning(agents, h, threadId, token);
      const binding = Option.getOrThrow(yield* h.directory.getBinding(threadId));
      assert.equal(binding.status, "stopped");
      assert.deepEqual(binding.resumeCursor, { resume: `native-${threadId}` });
    }),
  );

  lifecycleTest("wins over a resume whose agent has registered but not finished", (agents, h) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("stop-after-register");
      yield* h.persistBinding(threadId);
      const launch = yield* agents.script(threadId);
      const resuming = yield* h.resume(threadId).pipe(Effect.exit, Effect.forkChild);
      yield* Deferred.succeed(launch.register, undefined);
      yield* Deferred.await(launch.registered);
      const token = spawnToken(threadId);

      yield* h.service.stopSession({ threadId });
      yield* releaseLaunch(launch);

      assert.isTrue(Exit.isFailure(yield* Fiber.join(resuming)));
      yield* expectNothingRunning(agents, h, threadId, token);
    }),
  );

  lifecycleTest("wins over a thread's very first start, before any binding exists", (agents, h) =>
    Effect.gen(function* () {
      for (const point of ["entered", "registered"] as const) {
        const threadId = ThreadId.make(`stop-first-start-${point}`);
        const launch = yield* agents.script(threadId);
        const starting = yield* h.start(threadId).pipe(Effect.exit, Effect.forkChild);
        if (point === "registered") yield* Deferred.succeed(launch.register, undefined);
        yield* Deferred.await(launch[point]);
        const token = spawnToken(threadId);

        yield* h.service.stopSession({ threadId });
        yield* releaseLaunch(launch);

        assert.isTrue(Exit.isFailure(yield* Fiber.join(starting)));
        yield* expectNothingRunning(agents, h, threadId, token);
      }
    }),
  );

  lifecycleTest("does not wait for an agent that never finishes starting", (agents, h) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("stop-hung-start");
      const launch = yield* agents.script(threadId);
      const starting = yield* h.start(threadId).pipe(Effect.exit, Effect.forkChild);
      yield* Deferred.await(launch.entered);

      yield* h.service.stopSession({ threadId });
      assert.isTrue(Exit.isFailure(yield* Fiber.join(starting)));

      // The thread is usable again straight away.
      yield* h.start(threadId);
      yield* expectRunningWithCredential(agents, h, threadId);
    }),
  );

  lifecycleTest("wins over a rewind that is replacing the agent", (agents, h) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("stop-during-rewind");
      yield* h.start(threadId);
      const token = agents.running.get(threadId)?.token;
      const launch = yield* agents.script(threadId);
      const rewinding = yield* h.service
        .rollbackConversation({ threadId, numTurns: 1 })
        .pipe(Effect.exit, Effect.forkChild);
      yield* Deferred.await(launch.entered);

      yield* h.service.stopSession({ threadId });
      yield* releaseLaunch(launch);

      assert.isTrue(Exit.isFailure(yield* Fiber.join(rewinding)));
      yield* expectNothingRunning(agents, h, threadId, token);
    }),
  );

  for (const operation of ["approval reply", "interrupt", "compaction"] as const) {
    lifecycleTest(`is not undone by an ${operation} that was about to resume`, (agents, h) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make(`stop-before-resume-${operation.replace(" ", "-")}`);
        yield* h.persistBinding(threadId);
        const lookup = yield* agents.holdLookup(threadId);
        const about = yield* (
          operation === "interrupt"
            ? h.service.interruptTurn({ threadId })
            : operation === "compaction"
              ? h.service.compactThread(threadId)
              : h.service.respondToRequest({
                  threadId,
                  requestId: ApprovalRequestId.make("request"),
                  decision: "accept",
                })
        ).pipe(Effect.exit, Effect.forkChild);
        yield* Deferred.await(lookup.entered);
        yield* h.service.stopSession({ threadId });
        yield* Deferred.succeed(lookup.release, undefined);

        assert.isTrue(Exit.isFailure(yield* Fiber.join(about)));
        assert.deepEqual(agents.starts, []);
        yield* expectNothingRunning(agents, h, threadId, undefined);
      }),
    );
  }

  lifecycleTest("leaves the start alone when the stop is refused", (agents, h) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("refused-stop");
      yield* h.persistBinding(threadId);
      const launch = yield* agents.script(threadId);
      const resuming = yield* h.resume(threadId).pipe(Effect.forkChild);
      yield* Deferred.await(launch.entered);

      const refused = yield* h.service
        .stopSession({ threadId }, undefined, Effect.succeed(false))
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(refused));
      yield* releaseLaunch(launch);

      yield* Fiber.join(resuming);
      yield* expectRunningWithCredential(agents, h, threadId);
    }),
  );
});

describe("interrupting a session that is still starting", () => {
  for (const point of ["entered", "registered"] as const) {
    lifecycleTest(`cancels a resume and its turn (${point})`, (agents, h) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make(`interrupt-${point}`);
        yield* h.persistBinding(threadId);
        const launch = yield* agents.script(threadId);
        const resuming = yield* h.resume(threadId).pipe(Effect.exit, Effect.forkChild);
        if (point === "registered") yield* Deferred.succeed(launch.register, undefined);
        yield* Deferred.await(launch[point]);
        const token = spawnToken(threadId);

        // The agent never finishes starting, so waiting for it would hang here.
        yield* h.service.interruptTurn({ threadId });

        assert.isTrue(Exit.isFailure(yield* Fiber.join(resuming)));
        assert.deepEqual(agents.sent, []);
        yield* expectNothingRunning(agents, h, threadId, token);
        const binding = Option.getOrThrow(yield* h.directory.getBinding(threadId));
        assert.equal(binding.status, "stopped");
      }),
    );
  }

  lifecycleTest("keeps back a turn whose agent has only just resumed", (agents, h) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("interrupt-before-dispatch");
      yield* h.persistBinding(threadId);
      const resumed = yield* Deferred.make<void>();
      const dispatch = yield* Deferred.make<void>();
      const sending = yield* h.service
        .sendTurn(
          { threadId, input: "Continue where you left off." },
          {
            phaseAuthorized: Deferred.succeed(resumed, undefined).pipe(
              Effect.andThen(Deferred.await(dispatch)),
              Effect.as(true),
            ),
          },
        )
        .pipe(Effect.exit, Effect.forkChild);
      yield* Deferred.await(resumed);

      yield* h.service.interruptTurn({ threadId });
      yield* Deferred.succeed(dispatch, undefined);

      assert.isTrue(Exit.isFailure(yield* Fiber.join(sending)));
      assert.deepEqual(agents.sent, []);
      yield* expectRunningWithCredential(agents, h, threadId);
    }),
  );

  lifecycleTest("does not cancel it for an older turn, or wait for it", (agents, h) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("interrupt-older-turn");
      yield* h.persistBinding(threadId);
      const launch = yield* agents.script(threadId);
      const resuming = yield* h.resume(threadId).pipe(Effect.forkChild);
      yield* Deferred.await(launch.entered);

      yield* h.service.interruptTurn({ threadId }, { olderTurn: true });
      yield* releaseLaunch(launch);

      yield* Fiber.join(resuming);
      assert.deepEqual(agents.sent, [threadId]);
      yield* expectRunningWithCredential(agents, h, threadId);
    }),
  );
});

describe("the start time limit", () => {
  for (const path of ["start", "resume"] as const) {
    lifecycleTest(`ends a ${path} that never finishes and frees the thread`, (agents, h) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make(`limit-${path}`);
        if (path === "resume") yield* h.persistBinding(threadId);
        const launch = yield* agents.script(threadId);
        const begin: Effect.Effect<unknown, ProviderServiceError> =
          path === "start" ? h.start(threadId) : h.resume(threadId);
        const starting = yield* begin.pipe(Effect.flip, Effect.orDie, Effect.forkChild);
        yield* Deferred.await(launch.entered);
        const token = spawnToken(threadId);

        yield* TestClock.adjust("5 minutes");

        const error = yield* Fiber.join(starting);
        assert.include(error.message, "did not finish starting within 5 minutes");
        yield* expectNothingRunning(agents, h, threadId, token);
        assert.isFalse(yield* h.service.isSessionBusy(threadId));
        yield* begin;
        yield* expectRunningWithCredential(agents, h, threadId);
      }),
    );
  }

  lifecycleTest("leaves a slow start that is still within it alone", (agents, h) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("limit-slow");
      yield* h.persistBinding(threadId);
      const launch = yield* agents.script(threadId);
      const resuming = yield* h.resume(threadId).pipe(Effect.forkChild);
      yield* Deferred.await(launch.entered);
      yield* TestClock.adjust("4 minutes");
      yield* releaseLaunch(launch);
      yield* Fiber.join(resuming);
      yield* expectRunningWithCredential(agents, h, threadId);
    }),
  );
});

describe("a rewind that never finishes", () => {
  const hangRewind = (agents: ReturnType<typeof makeFakeAgents>, h: Harness, threadId: ThreadId) =>
    Effect.gen(function* () {
      yield* h.start(threadId);
      const entered = yield* Deferred.make<void>();
      agents.rewind.hang = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never));
      const rewinding = yield* h.service
        .rollbackConversation({ threadId, numTurns: 1 })
        .pipe(Effect.flip, Effect.orDie, Effect.forkChild);
      yield* Deferred.await(entered);
      return rewinding;
    });

  lifecycleTest("is ended by the time limit, and the waiting message is sent once", (agents, h) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("rewind-limit");
      const rewinding = yield* hangRewind(agents, h, threadId);
      const token = agents.running.get(threadId)?.token;
      const sending = yield* h.resume(threadId).pipe(Effect.forkChild({ startImmediately: true }));

      yield* TestClock.adjust("4 minutes");
      assert.isUndefined(rewinding.pollUnsafe());
      yield* TestClock.adjust("1 minute");

      const error = yield* Fiber.join(rewinding);
      assert.include(error.message, "did not finish rewinding within 5 minutes");
      yield* Fiber.join(sending);
      assert.deepEqual(agents.sent, [threadId]);
      // The agent caught mid-rewind was replaced, not reused.
      assert.isFalse(yield* h.works(token));
      assert.deepEqual(agents.starts, [threadId, threadId]);
      yield* expectRunningWithCredential(agents, h, threadId);
    }),
  );

  lifecycleTest("lets an interrupt end the message waiting for it", (agents, h) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("rewind-interrupt");
      const rewinding = yield* hangRewind(agents, h, threadId);
      const sending = yield* h
        .resume(threadId)
        .pipe(Effect.flip, Effect.orDie, Effect.forkChild({ startImmediately: true }));

      yield* h.service.interruptTurn({ threadId }, { olderTurn: true });
      yield* Effect.yieldNow;
      assert.isUndefined(sending.pollUnsafe());
      yield* h.service.interruptTurn({ threadId });

      const error = yield* Fiber.join(sending);
      // What the reactor turns into "Message was not sent".
      assert.isTrue("stoppedWhileStarting" in error && error.stoppedWhileStarting);
      assert.isUndefined(rewinding.pollUnsafe());
      yield* h.service.stopSession({ threadId });
      yield* Fiber.await(rewinding);
      assert.deepEqual(agents.sent, []);
    }),
  );
});

describe("starts of the same thread", () => {
  lifecycleTest("keep the newer credential when an older start fails", (agents, h) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("overlapping-starts");
      const older = yield* agents.script(threadId);
      const first = yield* h.start(threadId).pipe(Effect.exit, Effect.forkChild);
      yield* Deferred.await(older.entered);
      const second = yield* h.start(threadId).pipe(Effect.forkChild({ startImmediately: true }));

      yield* Deferred.fail(older.register, launchFailure);

      assert.isTrue(Exit.isFailure(yield* Fiber.join(first)));
      yield* Fiber.join(second);
      yield* expectRunningWithCredential(agents, h, threadId);
    }),
  );

  lifecycleTest("share one agent when two callers resume at once", (agents, h) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("overlapping-resumes");
      yield* h.persistBinding(threadId);
      const launch = yield* agents.script(threadId);
      const first = yield* h.resume(threadId).pipe(Effect.forkChild);
      yield* Deferred.await(launch.entered);
      const second = yield* h.resume(threadId).pipe(Effect.forkChild({ startImmediately: true }));
      yield* releaseLaunch(launch);

      yield* Fiber.join(first);
      yield* Fiber.join(second);
      assert.deepEqual(agents.starts, [threadId]);
      yield* expectRunningWithCredential(agents, h, threadId);
    }),
  );

  for (const ending of ["failed", "interrupted", "timed out"] as const) {
    lifecycleTest(`release the thread after a ${ending} start`, (agents, h) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make(`released-${ending.replace(" ", "-")}`);
        const launch = yield* agents.script(threadId);
        const starting = yield* h
          .start(threadId)
          .pipe(
            ending === "timed out" ? Effect.timeout("45 seconds") : (self) => self,
            Effect.exit,
            Effect.forkChild,
          );
        if (ending === "interrupted") yield* Deferred.succeed(launch.register, undefined);
        yield* Deferred.await(ending === "interrupted" ? launch.registered : launch.entered);
        const token = spawnToken(threadId);
        if (ending === "failed") yield* Deferred.fail(launch.register, launchFailure);
        else if (ending === "interrupted") yield* Fiber.interrupt(starting);
        else yield* TestClock.adjust("45 seconds");
        yield* Fiber.await(starting);
        yield* expectNothingRunning(agents, h, threadId, token);

        // Startable, reapable and stoppable again.
        yield* h.start(threadId);
        yield* expectRunningWithCredential(agents, h, threadId);
        const now = yield* Clock.currentTimeMillis;
        yield* h.sweepAt(now + INACTIVITY_MS);
        assert.isFalse(agents.running.has(threadId));
        yield* h.start(threadId);
        yield* h.service.stopSession({ threadId });
        assert.isFalse(agents.running.has(threadId));
      }),
    );
  }
});

describe("the reaper", () => {
  const burst = (label: string) =>
    Array.from({ length: 5 }, (_, index) => ThreadId.make(`burst-${label}-${index}`));

  for (const [reason, sweepAtMs] of [
    ["idle_session_cap", 1_000],
    ["inactivity_threshold", INACTIVITY_MS * 10],
  ] as const) {
    lifecycleTest(
      `leaves a restart's resume burst alone (${reason})`,
      (agents, h) =>
        Effect.gen(function* () {
          const threadIds = burst(reason);
          const resuming = yield* Effect.forEach(threadIds, (threadId) =>
            Effect.gen(function* () {
              yield* h.persistBinding(threadId);
              const launch = yield* agents.script(threadId);
              const fiber = yield* h.resume(threadId).pipe(Effect.forkChild);
              yield* Deferred.await(launch.entered);
              return { launch, fiber };
            }),
          );

          yield* h.sweepAt(sweepAtMs);

          for (const { launch, fiber } of resuming) {
            yield* releaseLaunch(launch);
            yield* Fiber.join(fiber);
          }
          for (const threadId of threadIds) {
            yield* expectRunningWithCredential(agents, h, threadId);
          }
        }),
      { maxIdleSessions: 1 },
    );
  }

  lifecycleTest(
    "does not count a starting session toward the idle cap",
    (agents, h) =>
      Effect.gen(function* () {
        const idle = ThreadId.make("cap-idle");
        yield* h.start(idle);
        const starting = ThreadId.make("cap-starting");
        yield* h.persistBinding(starting);
        const launch = yield* agents.script(starting);
        const resuming = yield* h.resume(starting).pipe(Effect.forkChild);
        yield* Deferred.await(launch.entered);

        yield* h.sweepAt(1_000);

        yield* expectRunningWithCredential(agents, h, idle);
        yield* releaseLaunch(launch);
        yield* Fiber.join(resuming);
      }),
    { maxIdleSessions: 1 },
  );

  lifecycleTest("does not wait for a session that is starting", (agents, h) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("idle-stop-starting");
      const launch = yield* agents.script(threadId);
      const starting = yield* h.start(threadId).pipe(Effect.forkChild);
      yield* Deferred.await(launch.entered);
      const idleStop = yield* h.service
        .stopIdleSession(threadId, Effect.succeed(true))
        .pipe(Effect.forkChild({ startImmediately: true }));
      assert.isDefined(idleStop.pollUnsafe(), "it must not queue behind the start");
      assert.isFalse(yield* Fiber.join(idleStop));
      yield* releaseLaunch(launch);
      yield* Fiber.join(starting);
      yield* expectRunningWithCredential(agents, h, threadId);
    }),
  );

  lifecycleTest("spares a session that is resumed while the sweep is checking it", (agents, h) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("idle-stop-resumed");
      yield* h.start(threadId);
      const token = agents.running.get(threadId)?.token;
      const checking = yield* Deferred.make<void>();
      const checked = yield* Deferred.make<void>();
      const idleStop = yield* h.service
        .stopIdleSession(
          threadId,
          Deferred.succeed(checking, undefined).pipe(
            Effect.andThen(Deferred.await(checked)),
            Effect.as(true),
          ),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(checking);
      const resuming = yield* h.resume(threadId).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(checked, undefined);

      assert.isFalse(yield* Fiber.join(idleStop));
      yield* Fiber.join(resuming);
      assert.deepEqual(agents.starts, [threadId]);
      assert.isTrue(yield* h.works(token));
    }),
  );

  lifecycleTest("spares a session whose turn is still on its way to the agent", (agents, h) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("sweep-during-send");
      yield* h.start(threadId);
      const routed = yield* Deferred.make<void>();
      const dispatch = yield* Deferred.make<void>();
      const sending = yield* h.service
        .sendTurn(
          { threadId, input: "Continue." },
          {
            phaseAuthorized: Deferred.succeed(routed, undefined).pipe(
              Effect.andThen(Deferred.await(dispatch)),
              Effect.as(true),
            ),
          },
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(routed);
      yield* h.sweepAt(INACTIVITY_MS * 10);
      yield* expectRunningWithCredential(agents, h, threadId);
      yield* Deferred.succeed(dispatch, undefined);
      yield* Fiber.join(sending);
      assert.deepEqual(agents.sent, [threadId]);
    }),
  );

  lifecycleTest("spares a session that resumed after the sweep judged it idle", (agents, h) =>
    Effect.gen(function* () {
      const slow = ThreadId.make("sweep-a-slow-stop");
      const resumed = ThreadId.make("sweep-b-resumed");
      yield* h.start(slow);
      yield* TestClock.adjust("1 millis");
      yield* h.persistBinding(resumed);
      const stopping = yield* agents.holdStop(slow);
      const sweep = yield* h.sweepAt(INACTIVITY_MS * 2).pipe(Effect.forkChild);
      yield* Deferred.await(stopping.entered);

      // The sweep already holds the old binding for this thread.
      yield* TestClock.adjust("1 millis");
      yield* h.resume(resumed);
      yield* Deferred.succeed(stopping.release, undefined);
      yield* Fiber.join(sweep);

      assert.isFalse(agents.running.has(slow));
      yield* expectRunningWithCredential(agents, h, resumed);
    }),
  );
});
