import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type RelayClientInstallProgressEvent,
  type ServerConfigStreamEvent,
  type ServerLifecycleStreamEvent,
  WS_METHODS,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { RpcClientError } from "effect/unstable/rpc";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import * as RpcSession from "../rpc/session.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import {
  EnvironmentRpcRequestObserver,
  expectedFailureRetryDelay,
  RECONNECT_REQUEST_GRACE_MS,
  reconnectGraceRemainingMs,
  request,
  runStream,
  subscribe,
  subscribeDynamicWithSession,
} from "./client.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const INSTALL_CHECKING: RelayClientInstallProgressEvent = {
  type: "progress",
  stage: "checking",
};
const INSTALL_DOWNLOADING: RelayClientInstallProgressEvent = {
  type: "progress",
  stage: "downloading",
};

function session(client: WsRpcProtocolClient): RpcSession.RpcSession {
  return {
    client,
    initialConfig: Effect.never,
    subscribeServerConfig: (input) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    closed: Effect.never,
  };
}

const makeHarness = Effect.fn("TestEnvironmentRpc.makeHarness")(function* () {
  const state = yield* SubscriptionRef.make<SupervisorConnectionState>(AVAILABLE_CONNECTION_STATE);
  const activeSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
    Option.none(),
  );
  const prepared = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none());
  const retryCount = yield* Ref.make(0);
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state,
    session: activeSession,
    prepared,
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Ref.update(retryCount, (count) => count + 1),
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  return {
    activeSession,
    retryCount,
    state,
    supervisor,
  };
});

describe("environment RPC", () => {
  it.effect.each(["completion", "rpc failure", "remote interruption"] as const)(
    "re-registers a preview host after stream %s while its socket remains connected",
    (termination) =>
      Effect.scoped(
        Effect.gen(function* () {
          const subscriptions = yield* Ref.make(0);
          const firstConnected = yield* Deferred.make<void>();
          const replacementConnected = yield* Deferred.make<void>();
          const connections: string[] = [];
          const client = {
            [WS_METHODS.previewAutomationConnect]: () =>
              Stream.unwrap(
                Ref.getAndUpdate(subscriptions, (count) => count + 1).pipe(
                  Effect.map((count) =>
                    Stream.succeed({
                      type: "connected" as const,
                      connectionId: `host-${count}`,
                    }).pipe(
                      Stream.concat(
                        count > 0
                          ? Stream.never
                          : termination === "completion"
                            ? Stream.empty
                            : termination === "remote interruption"
                              ? Stream.failCause(Cause.interrupt(123))
                              : Stream.fail(
                                  new RpcClientError.RpcClientError({
                                    reason: new RpcClientError.RpcClientDefect({
                                      message: "Host request stream ended",
                                      cause: new Error("Host request stream ended"),
                                    }),
                                  }),
                                ),
                      ),
                    ),
                  ),
                ),
              ),
          } as unknown as WsRpcProtocolClient;
          const { activeSession, supervisor, retryCount } = yield* makeHarness();
          yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
          const fiber = yield* subscribe(
            WS_METHODS.previewAutomationConnect,
            { clientId: "preview-host", environmentId: TARGET.environmentId },
            { restartAfter: "250 millis" },
          ).pipe(
            Stream.runForEach((event) => {
              connections.push(event.connectionId);
              return Deferred.succeed(
                connections.length === 1 ? firstConnected : replacementConnected,
                undefined,
              );
            }),
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.forkScoped,
          );
          yield* Deferred.await(firstConnected);
          yield* TestClock.adjust("249 millis");
          expect(yield* Ref.get(subscriptions)).toBe(1);
          yield* TestClock.adjust("1 millis");
          yield* Deferred.await(replacementConnected);
          yield* Fiber.interrupt(fiber);
          expect(connections).toEqual(["host-0", "host-1"]);
          expect(yield* Ref.get(retryCount)).toBe(0);
        }),
      ),
  );

  it.effect.each(["owner", "session", "active owner", "active session"] as const)(
    "cancels preview host re-registration when its %s disconnects",
    (cancellation) =>
      Effect.scoped(
        Effect.gen(function* () {
          const subscriptions = yield* Ref.make(0);
          const ended = yield* Deferred.make<void>();
          const started = yield* Deferred.make<void>();
          const client = {
            [WS_METHODS.previewAutomationConnect]: () =>
              Stream.fromEffect(
                Ref.update(subscriptions, (count) => count + 1).pipe(
                  Effect.andThen(Deferred.succeed(started, undefined)),
                ),
              ).pipe(
                Stream.drain,
                Stream.concat(cancellation.startsWith("active") ? Stream.never : Stream.empty),
                Stream.ensuring(Deferred.succeed(ended, undefined)),
              ),
          } as unknown as WsRpcProtocolClient;
          const { activeSession, supervisor } = yield* makeHarness();
          yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
          const fiber = yield* subscribe(
            WS_METHODS.previewAutomationConnect,
            { clientId: "preview-host", environmentId: TARGET.environmentId },
            { restartAfter: "250 millis" },
          ).pipe(
            Stream.runDrain,
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.forkScoped,
          );
          yield* Deferred.await(cancellation.startsWith("active") ? started : ended);
          if (cancellation.endsWith("owner")) yield* Fiber.interrupt(fiber);
          else yield* SubscriptionRef.set(activeSession, Option.none());
          yield* TestClock.adjust("1 second");
          expect(yield* Ref.get(subscriptions)).toBe(1);
        }),
      ),
  );

  it.effect("reuses the session config stream instead of opening a duplicate subscription", () =>
    Effect.gen(function* () {
      const event: ServerConfigStreamEvent = {
        version: 1,
        type: "settingsUpdated",
        payload: { settings: DEFAULT_SERVER_SETTINGS },
      };
      let duplicateSubscriptions = 0;
      const client = {
        [WS_METHODS.subscribeServerConfig]: () => {
          duplicateSubscriptions += 1;
          return Stream.never;
        },
      } as unknown as WsRpcProtocolClient;
      const { activeSession, supervisor } = yield* makeHarness();
      yield* SubscriptionRef.set(
        activeSession,
        Option.some({
          ...session(client),
          subscribeServerConfig: () => Stream.succeed(event),
        }),
      );

      const received = yield* subscribe(WS_METHODS.subscribeServerConfig, {}).pipe(
        Stream.runHead,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      );

      expect(received).toEqual(Option.some(event));
      expect(duplicateSubscriptions).toBe(0);
    }),
  );

  it.effect("observes unary requests until they complete", () =>
    Effect.gen(function* () {
      const observations: string[] = [];
      const client = {
        [WS_METHODS.cloudGetRelayClientStatus]: () =>
          Effect.succeed({ status: "available", version: "2026.6.0" }),
      } as unknown as WsRpcProtocolClient;
      const { activeSession, supervisor } = yield* makeHarness();
      yield* SubscriptionRef.set(activeSession, Option.some(session(client)));

      const result = yield* request(WS_METHODS.cloudGetRelayClientStatus, {}).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(
          EnvironmentRpcRequestObserver,
          EnvironmentRpcRequestObserver.of({
            observe: ({ environmentId, method }) =>
              Effect.sync(() => {
                observations.push(`start:${environmentId}:${method}`);
                return Effect.sync(() => {
                  observations.push(`finish:${environmentId}:${method}`);
                });
              }),
          }),
        ),
      );

      expect(result).toEqual({ status: "available", version: "2026.6.0" });
      expect(observations).toEqual([
        `start:${TARGET.environmentId}:${WS_METHODS.cloudGetRelayClientStatus}`,
        `finish:${TARGET.environmentId}:${WS_METHODS.cloudGetRelayClientStatus}`,
      ]);
    }),
  );

  it.effect("binds finite streaming commands to one active session", () =>
    Effect.gen(function* () {
      const firstEvents = yield* Queue.unbounded<RelayClientInstallProgressEvent>();
      const secondEvents = yield* Queue.unbounded<RelayClientInstallProgressEvent>();
      const firstClient = {
        [WS_METHODS.cloudInstallRelayClient]: () => Stream.fromQueue(firstEvents),
      } as unknown as WsRpcProtocolClient;
      const secondClient = {
        [WS_METHODS.cloudInstallRelayClient]: () => Stream.fromQueue(secondEvents),
      } as unknown as WsRpcProtocolClient;
      const { activeSession, supervisor } = yield* makeHarness();

      yield* SubscriptionRef.set(activeSession, Option.some(session(firstClient)));
      const resultFiber = yield* runStream(WS_METHODS.cloudInstallRelayClient, {}).pipe(
        Stream.take(2),
        Stream.runCollect,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      yield* Effect.yieldNow;

      yield* Queue.offer(firstEvents, INSTALL_CHECKING);
      yield* SubscriptionRef.set(activeSession, Option.some(session(secondClient)));
      yield* Queue.offer(secondEvents, INSTALL_DOWNLOADING);
      yield* Queue.offer(firstEvents, INSTALL_DOWNLOADING);

      expect(yield* Fiber.join(resultFiber)).toEqual([INSTALL_CHECKING, INSTALL_DOWNLOADING]);
    }),
  );

  it.effect("switches durable subscriptions when the supervisor replaces the session", () =>
    Effect.gen(function* () {
      const subscriptions: string[] = [];
      const firstClient = {
        [WS_METHODS.subscribeTerminalEvents]: () => {
          subscriptions.push("first");
          return Stream.never;
        },
      } as unknown as WsRpcProtocolClient;
      const secondClient = {
        [WS_METHODS.subscribeTerminalEvents]: () => {
          subscriptions.push("second");
          return Stream.never;
        },
      } as unknown as WsRpcProtocolClient;
      const { activeSession, retryCount, supervisor } = yield* makeHarness();
      const awaitSubscriptions = Effect.fn("TestEnvironmentRpc.awaitSubscriptions")(function* (
        count: number,
      ) {
        for (let attempt = 0; attempt < 100; attempt += 1) {
          if (subscriptions.length >= count) {
            return;
          }
          yield* Effect.yieldNow;
        }
        return yield* Effect.die(new Error(`Expected ${count} durable subscriptions.`));
      });

      const subscriptionFiber = yield* subscribe(WS_METHODS.subscribeTerminalEvents, {}).pipe(
        Stream.runDrain,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      yield* SubscriptionRef.set(activeSession, Option.some(session(firstClient)));
      yield* awaitSubscriptions(1);
      yield* SubscriptionRef.set(activeSession, Option.some(session(secondClient)));
      yield* awaitSubscriptions(2);
      yield* Fiber.interrupt(subscriptionFiber);

      expect(subscriptions).toEqual(["first", "second"]);
      expect(yield* Ref.get(retryCount)).toBe(0);
    }),
  );

  it.effect("keeps the producer session on an old value buffered across a session switch", () =>
    Effect.gen(function* () {
      const firstSubscribed = yield* Deferred.make<void>();
      const secondSubscribed = yield* Deferred.make<void>();
      const firstValueBlocked = yield* Deferred.make<void>();
      const releaseFirstValue = yield* Deferred.make<void>();
      const firstValue = { source: "first", index: 1 } as unknown as ServerLifecycleStreamEvent;
      const bufferedFirstValue = {
        source: "first",
        index: 2,
      } as unknown as ServerLifecycleStreamEvent;
      const secondValue = { source: "second", index: 1 } as unknown as ServerLifecycleStreamEvent;
      const firstClient = {
        [WS_METHODS.subscribeServerLifecycle]: () =>
          Stream.fromEffect(Deferred.succeed(firstSubscribed, undefined)).pipe(
            Stream.drain,
            Stream.concat(Stream.fromIterable([firstValue, bufferedFirstValue])),
            Stream.concat(Stream.never),
          ),
      } as unknown as WsRpcProtocolClient;
      const secondClient = {
        [WS_METHODS.subscribeServerLifecycle]: () =>
          Stream.fromEffect(Deferred.succeed(secondSubscribed, undefined)).pipe(
            Stream.drain,
            Stream.concat(Stream.make(secondValue)),
            Stream.concat(Stream.never),
          ),
      } as unknown as WsRpcProtocolClient;
      const firstSession = session(firstClient);
      const secondSession = session(secondClient);
      const { activeSession, supervisor } = yield* makeHarness();

      const resultFiber = yield* subscribeDynamicWithSession(
        WS_METHODS.subscribeServerLifecycle,
        () => Effect.succeed({}),
      ).pipe(
        Stream.mapEffect(([producerSession, value]) =>
          value === firstValue
            ? Deferred.succeed(firstValueBlocked, undefined).pipe(
                Effect.andThen(Deferred.await(releaseFirstValue)),
                Effect.as([producerSession, value] as const),
              )
            : Effect.succeed([producerSession, value] as const),
        ),
        Stream.take(3),
        Stream.runCollect,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );

      yield* SubscriptionRef.set(activeSession, Option.some(firstSession));
      yield* Deferred.await(firstSubscribed);
      yield* Deferred.await(firstValueBlocked);
      yield* SubscriptionRef.set(activeSession, Option.some(secondSession));
      yield* Deferred.await(secondSubscribed);
      yield* Deferred.succeed(releaseFirstValue, undefined);

      const result = yield* Fiber.join(resultFiber);
      expect(result).toEqual([
        [firstSession, firstValue],
        [firstSession, bufferedFirstValue],
        [secondSession, secondValue],
      ]);
    }),
  );

  it.effect("keeps durable subscriptions alive across a transport failure and new session", () =>
    Effect.gen(function* () {
      const subscriptions: string[] = [];
      const firstClient = {
        [WS_METHODS.subscribeTerminalEvents]: () => {
          subscriptions.push("first");
          return Stream.fail(
            new RpcClientError.RpcClientError({
              reason: new RpcClientError.RpcClientDefect({
                message: "socket closed",
                cause: new Error("socket closed"),
              }),
            }),
          );
        },
      } as unknown as WsRpcProtocolClient;
      const secondClient = {
        [WS_METHODS.subscribeTerminalEvents]: () => {
          subscriptions.push("second");
          return Stream.never;
        },
      } as unknown as WsRpcProtocolClient;
      const { activeSession, retryCount, supervisor } = yield* makeHarness();

      const subscriptionFiber = yield* subscribe(WS_METHODS.subscribeTerminalEvents, {}).pipe(
        Stream.runDrain,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      yield* SubscriptionRef.set(activeSession, Option.some(session(firstClient)));
      for (let attempt = 0; attempt < 100 && subscriptions.length < 1; attempt += 1) {
        yield* Effect.yieldNow;
      }
      yield* SubscriptionRef.set(activeSession, Option.none());
      yield* SubscriptionRef.set(activeSession, Option.some(session(secondClient)));

      for (let attempt = 0; attempt < 100 && subscriptions.length < 2; attempt += 1) {
        yield* Effect.yieldNow;
      }
      yield* Fiber.interrupt(subscriptionFiber);

      expect(subscriptions).toEqual(["first", "second"]);
      expect(yield* Ref.get(retryCount)).toBe(0);
    }),
  );

  it.effect("surfaces domain subscription failures without reconnecting", () =>
    Effect.gen(function* () {
      const domainError = new Error("terminal subscription rejected");
      const client = {
        [WS_METHODS.subscribeTerminalEvents]: () => Stream.fail(domainError),
      } as unknown as WsRpcProtocolClient;
      const { activeSession, retryCount, supervisor } = yield* makeHarness();

      yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
      const error = yield* subscribe(WS_METHODS.subscribeTerminalEvents, {}).pipe(
        Stream.runDrain,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.flip,
      );

      expect(error).toBe(domainError);
      expect(yield* Ref.get(retryCount)).toBe(0);
    }),
  );

  it.effect("keeps handled domain failures dormant until a replacement session arrives", () =>
    Effect.gen(function* () {
      const domainError = new Error("terminal subscription rejected");
      const subscriptions: string[] = [];
      const observedFailures: Error[] = [];
      const firstClient = {
        [WS_METHODS.subscribeTerminalEvents]: () => {
          subscriptions.push("first");
          return Stream.fail(domainError);
        },
      } as unknown as WsRpcProtocolClient;
      const secondClient = {
        [WS_METHODS.subscribeTerminalEvents]: () => {
          subscriptions.push("second");
          return Stream.never;
        },
      } as unknown as WsRpcProtocolClient;
      const { activeSession, retryCount, supervisor } = yield* makeHarness();

      yield* SubscriptionRef.set(activeSession, Option.some(session(firstClient)));
      const subscriptionFiber = yield* subscribe(
        WS_METHODS.subscribeTerminalEvents,
        {},
        {
          onExpectedFailure: (cause) =>
            Effect.sync(() => {
              observedFailures.push(Cause.squash(cause) as Error);
            }),
        },
      ).pipe(
        Stream.runDrain,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      for (let attempt = 0; attempt < 100 && observedFailures.length < 1; attempt += 1) {
        yield* Effect.yieldNow;
      }

      expect(subscriptions).toEqual(["first"]);
      expect(observedFailures).toEqual([domainError]);

      yield* SubscriptionRef.set(activeSession, Option.some(session(secondClient)));
      for (let attempt = 0; attempt < 100 && subscriptions.length < 2; attempt += 1) {
        yield* Effect.yieldNow;
      }
      yield* Fiber.interrupt(subscriptionFiber);

      expect(subscriptions).toEqual(["first", "second"]);
      expect(yield* Ref.get(retryCount)).toBe(0);
    }),
  );

  it("backs expected-failure retries off from 250 ms to a 4 s cap", () => {
    expect([1, 2, 3, 4, 5, 6, 20].map(expectedFailureRetryDelay)).toEqual([
      250, 500, 1_000, 2_000, 4_000, 4_000, 4_000,
    ]);
  });

  it.effect("backs off repeated expected failures and resets after a delivered value", () =>
    Effect.gen(function* () {
      const startedAt: number[] = [];
      const client = {
        [WS_METHODS.subscribeTerminalEvents]: () =>
          Stream.unwrap(
            Effect.sync(() => {
              startedAt.push(startedAt.length);
              const attempt = startedAt.length;
              // Attempts 1 to 3 fail, attempt 4 delivers a value then fails,
              // and attempt 5 fails again.
              if (attempt === 4) {
                return Stream.concat(
                  Stream.make({ type: "output" } as never),
                  Stream.fail(new Error("dropped again")),
                );
              }
              return attempt >= 6 ? Stream.never : Stream.fail(new Error("not ready"));
            }),
          ),
      } as unknown as WsRpcProtocolClient;
      const { activeSession, supervisor } = yield* makeHarness();
      yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
      const fiber = yield* subscribe(
        WS_METHODS.subscribeTerminalEvents,
        {},
        {
          onExpectedFailure: () => Effect.void,
          retryExpectedFailureAfter: expectedFailureRetryDelay,
        },
      ).pipe(
        Stream.runDrain,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      const settle = Effect.gen(function* () {
        for (let index = 0; index < 50; index += 1) yield* Effect.yieldNow;
      });
      const attemptsAfter = Effect.fn("attemptsAfter")(function* (millis: number) {
        yield* TestClock.adjust(millis);
        yield* settle;
        return startedAt.length;
      });

      yield* settle;
      expect(startedAt.length).toBe(1);
      expect(yield* attemptsAfter(249)).toBe(1);
      expect(yield* attemptsAfter(1)).toBe(2);
      expect(yield* attemptsAfter(499)).toBe(2);
      expect(yield* attemptsAfter(1)).toBe(3);
      expect(yield* attemptsAfter(999)).toBe(3);
      expect(yield* attemptsAfter(1)).toBe(4);
      // Attempt 4 delivered a value, so its failure restarts at 250 ms.
      expect(yield* attemptsAfter(249)).toBe(4);
      expect(yield* attemptsAfter(1)).toBe(5);
      expect(yield* attemptsAfter(499)).toBe(5);
      expect(yield* attemptsAfter(1)).toBe(6);
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("retries handled domain failures within the same session when configured", () =>
    Effect.gen(function* () {
      const domainError = new Error("thread not found yet");
      const subscriptionCount = yield* Ref.make(0);
      const expectedFailureCount = yield* Ref.make(0);
      const client = {
        [WS_METHODS.subscribeTerminalEvents]: () =>
          Stream.unwrap(
            Ref.getAndUpdate(subscriptionCount, (count) => count + 1).pipe(
              Effect.map((count) => (count === 0 ? Stream.fail(domainError) : Stream.never)),
            ),
          ),
      } as unknown as WsRpcProtocolClient;
      const { activeSession, supervisor } = yield* makeHarness();

      yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
      const subscriptionFiber = yield* subscribe(
        WS_METHODS.subscribeTerminalEvents,
        {},
        {
          onExpectedFailure: () => Ref.update(expectedFailureCount, (count) => count + 1),
          retryExpectedFailureAfter: "100 millis",
        },
      ).pipe(
        Stream.runDrain,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if ((yield* Ref.get(expectedFailureCount)) >= 1) {
          break;
        }
        yield* Effect.yieldNow;
      }

      expect(yield* Ref.get(subscriptionCount)).toBe(1);
      expect(yield* Ref.get(expectedFailureCount)).toBe(1);

      yield* TestClock.adjust("100 millis");
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if ((yield* Ref.get(subscriptionCount)) >= 2) {
          break;
        }
        yield* Effect.yieldNow;
      }
      yield* Fiber.interrupt(subscriptionFiber);

      expect(yield* Ref.get(subscriptionCount)).toBe(2);
      expect(yield* Ref.get(expectedFailureCount)).toBe(1);
    }),
  );

  it.effect.each(["input", "stream"] as const)(
    "does not classify %s subscription defects as expected failures",
    (where) =>
      Effect.gen(function* () {
        const defect = new Error("subscription invariant failed");
        let expectedFailureCount = 0;
        let inputs = 0;
        let streams = 0;
        const observedDefects: unknown[] = [];
        const client = {
          [WS_METHODS.subscribeTerminalEvents]: () => {
            streams += 1;
            return where === "stream" ? Stream.die(defect) : Stream.never;
          },
        } as unknown as WsRpcProtocolClient;
        const { activeSession, supervisor } = yield* makeHarness();

        yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
        const exit = yield* subscribeDynamicWithSession(
          WS_METHODS.subscribeTerminalEvents,
          () =>
            Effect.sync(() => {
              inputs += 1;
            }).pipe(Effect.andThen(where === "input" ? Effect.die(defect) : Effect.succeed({}))),
          {
            onDefect: (cause) =>
              Effect.sync(() => {
                observedDefects.push(Cause.squash(cause));
              }),
            onExpectedFailure: () =>
              Effect.sync(() => {
                expectedFailureCount += 1;
              }),
            retryExpectedFailureAfter: "250 millis",
          },
        ).pipe(
          Stream.runDrain,
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.exit,
        );

        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.hasDies(exit.cause)).toBe(true);
          expect(Cause.squash(exit.cause)).toBe(defect);
        }
        expect(inputs).toBe(1);
        expect(streams).toBe(where === "input" ? 0 : 1);
        expect(expectedFailureCount).toBe(0);
        expect(observedDefects).toEqual([defect]);
      }),
  );

  it.effect("reports an initializer defect once after an expected failure retries", () =>
    Effect.gen(function* () {
      const defect = new Error("Synthetic retry initializer defect");
      const expectedFailure = yield* Deferred.make<void>();
      const observations: string[] = [];
      const observedDefects: unknown[] = [];
      let inputs = 0;
      const client = {
        [WS_METHODS.subscribeTerminalEvents]: () => {
          observations.push("stream");
          return Stream.fail(new Error("subscription not ready"));
        },
      } as unknown as WsRpcProtocolClient;
      const { activeSession, supervisor } = yield* makeHarness();
      yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
      const fiber = yield* subscribeDynamicWithSession(
        WS_METHODS.subscribeTerminalEvents,
        () =>
          Effect.sync(() => {
            inputs += 1;
            observations.push(`input ${inputs}`);
            return inputs;
          }).pipe(
            Effect.flatMap((attempt) => (attempt === 1 ? Effect.succeed({}) : Effect.die(defect))),
          ),
        {
          onDefect: (cause) =>
            Effect.sync(() => {
              observations.push("defect");
              observedDefects.push(Cause.squash(cause));
            }),
          onExpectedFailure: () =>
            Effect.sync(() => {
              observations.push("expected failure");
            }).pipe(Effect.andThen(Deferred.succeed(expectedFailure, undefined)), Effect.asVoid),
          retryExpectedFailureAfter: "250 millis",
        },
      ).pipe(
        Stream.runDrain,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.exit,
        Effect.forkChild,
      );
      yield* Deferred.await(expectedFailure);
      yield* TestClock.adjust("250 millis");
      const exit = yield* Fiber.join(fiber);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.hasDies(exit.cause)).toBe(true);
        expect(Cause.squash(exit.cause)).toBe(defect);
      }
      expect(observations).toEqual(["input 1", "stream", "expected failure", "input 2", "defect"]);
      expect(observedDefects).toEqual([defect]);
    }),
  );

  const RECONNECTING: SupervisorConnectionState = {
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    network: "online",
    phase: "connecting",
    stage: "preparing",
    attempt: 1,
    generation: 1,
    sessionLostAt: 0,
  };

  it.effect("sends a request made during a brief reconnect once, on the replacement session", () =>
    Effect.gen(function* () {
      const calls = yield* Ref.make(0);
      const client = {
        [WS_METHODS.cloudGetRelayClientStatus]: () =>
          Ref.update(calls, (count) => count + 1).pipe(
            Effect.as({ status: "available", version: "2026.6.0" }),
          ),
      } as unknown as WsRpcProtocolClient;
      const { activeSession, state, supervisor } = yield* makeHarness();
      yield* SubscriptionRef.set(state, RECONNECTING);

      const pending = yield* request(WS_METHODS.cloudGetRelayClientStatus, {}).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      yield* TestClock.adjust("4 seconds");
      expect(yield* Ref.get(calls)).toBe(0);

      yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
      expect(yield* Fiber.join(pending)).toEqual({ status: "available", version: "2026.6.0" });
      expect(yield* Ref.get(calls)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("reports the environment as not connected when the reconnect outlasts the grace", () =>
    Effect.gen(function* () {
      const { state, supervisor } = yield* makeHarness();
      yield* SubscriptionRef.set(state, RECONNECTING);

      const pending = yield* request(WS_METHODS.cloudGetRelayClientStatus, {}).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.flip,
        Effect.forkChild,
      );
      yield* TestClock.adjust(RECONNECT_REQUEST_GRACE_MS);

      expect(yield* Fiber.join(pending)).toMatchObject({
        _tag: "EnvironmentRpcUnavailableError",
        message: "Test environment is not connected.",
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("stops waiting as soon as the phone goes offline", () =>
    Effect.gen(function* () {
      const { state, supervisor } = yield* makeHarness();
      yield* SubscriptionRef.set(state, RECONNECTING);

      const pending = yield* request(WS_METHODS.cloudGetRelayClientStatus, {}).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.flip,
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      yield* SubscriptionRef.set(state, {
        ...RECONNECTING,
        phase: "offline" as const,
        network: "offline" as const,
      });

      expect((yield* Fiber.join(pending))._tag).toBe("EnvironmentRpcUnavailableError");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("fails at once for an environment that has no session on the way", () =>
    Effect.gen(function* () {
      const { state, supervisor } = yield* makeHarness();
      const failNow = request(WS_METHODS.cloudGetRelayClientStatus, {}).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.flip,
      );

      // Switched off.
      expect((yield* failNow)._tag).toBe("EnvironmentRpcUnavailableError");
      // Still on its first connection, or unreachable since long ago.
      yield* SubscriptionRef.set(state, { ...RECONNECTING, sessionLostAt: null });
      expect((yield* failNow)._tag).toBe("EnvironmentRpcUnavailableError");
      yield* TestClock.adjust("1 minute");
      yield* SubscriptionRef.set(state, { ...RECONNECTING, phase: "backoff" as const });
      expect((yield* failNow)._tag).toBe("EnvironmentRpcUnavailableError");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it("bounds the reconnect grace by when the last session ended", () => {
    expect(reconnectGraceRemainingMs({ phase: "backoff", sessionLostAt: 1_000 }, 4_000)).toBe(
      RECONNECT_REQUEST_GRACE_MS - 3_000,
    );
    expect(
      reconnectGraceRemainingMs(
        { phase: "connecting", sessionLostAt: 1_000 },
        1_000 + RECONNECT_REQUEST_GRACE_MS,
      ),
    ).toBe(0);
    expect(reconnectGraceRemainingMs({ phase: "connecting" }, 0)).toBe(0);
    expect(reconnectGraceRemainingMs({ phase: "blocked", sessionLostAt: 0 }, 0)).toBe(0);
  });

  it.effect(
    "skips resubscribe churn on application-active-probe while resubscribing on application-active and replacement sessions",
    () =>
      Effect.gen(function* () {
        const subscriptions: string[] = [];
        const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
        const makeClient = (label: string) =>
          ({
            [WS_METHODS.subscribeServerLifecycle]: () => {
              subscriptions.push(label);
              return Stream.never;
            },
          }) as unknown as WsRpcProtocolClient;
        const { activeSession, supervisor } = yield* makeHarness();

        const fiber = yield* subscribeDynamicWithSession(
          WS_METHODS.subscribeServerLifecycle,
          () => Effect.succeed({}),
          {
            resubscribe: Stream.fromQueue(wakeups).pipe(
              Stream.filter(ConnectionWakeups.shouldResubscribeAfterWakeup),
            ),
          },
        ).pipe(
          Stream.runDrain,
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkChild,
        );

        yield* SubscriptionRef.set(activeSession, Option.some(session(makeClient("first"))));
        for (let attempt = 0; attempt < 100 && subscriptions.length < 1; attempt += 1) {
          yield* Effect.yieldNow;
        }
        expect(subscriptions).toEqual(["first"]);

        yield* Queue.offer(wakeups, "application-active-probe");
        for (let attempt = 0; attempt < 20; attempt += 1) {
          yield* Effect.yieldNow;
        }
        expect(subscriptions).toEqual(["first"]);

        yield* Queue.offer(wakeups, "application-active");
        for (let attempt = 0; attempt < 100 && subscriptions.length < 2; attempt += 1) {
          yield* Effect.yieldNow;
        }
        expect(subscriptions).toEqual(["first", "first"]);

        yield* SubscriptionRef.set(activeSession, Option.some(session(makeClient("second"))));
        for (let attempt = 0; attempt < 100 && subscriptions.length < 3; attempt += 1) {
          yield* Effect.yieldNow;
        }
        expect(subscriptions).toEqual(["first", "first", "second"]);

        yield* Fiber.interrupt(fiber);
      }),
  );
});
