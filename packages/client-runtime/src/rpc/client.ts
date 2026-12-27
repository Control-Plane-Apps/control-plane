import { ORCHESTRATION_WS_METHODS, WS_METHODS } from "@cp/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { RpcClientError } from "effect/unstable/rpc";

import type { SupervisorConnectionState } from "../connection/model.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";

export class EnvironmentRpcUnavailableError extends Schema.TaggedError<EnvironmentRpcUnavailableError>()(
  "EnvironmentRpcUnavailableError",
  {
    environmentId: Schema.String,
    message: Schema.String,
  },
) {}

export interface EnvironmentRpcRequestObservation {
  readonly environmentId: string;
  readonly method: string;
}

export class EnvironmentRpcRequestObserver extends Context.Reference<{
  readonly observe: (
    request: EnvironmentRpcRequestObservation,
  ) => Effect.Effect<Effect.Effect<void>>;
}>("@cp/client-runtime/rpc/EnvironmentRpcRequestObserver", {
  defaultValue: () => ({
    observe: () => Effect.succeed(Effect.void),
  }),
}) {}

export type EnvironmentRpcTag = keyof WsRpcProtocolClient & string;
type RpcMethod<TTag extends EnvironmentRpcTag> = WsRpcProtocolClient[TTag];

export type EnvironmentSubscriptionRpcTag =
  | typeof WS_METHODS.providerAuthSubscribe
  | typeof WS_METHODS.providerInstallSubscribe
  | typeof ORCHESTRATION_WS_METHODS.subscribeShell
  | typeof ORCHESTRATION_WS_METHODS.subscribeThread
  | typeof WS_METHODS.subscribeAuthAccess
  | typeof WS_METHODS.subscribeServerConfig
  | typeof WS_METHODS.subscribeServerLifecycle
  | typeof WS_METHODS.subscribeTerminalEvents
  | typeof WS_METHODS.subscribeTerminalMetadata
  | typeof WS_METHODS.subscribePreviewEvents
  | typeof WS_METHODS.subscribeDiscoveredLocalServers
  | typeof WS_METHODS.subscribeDeviceState
  | typeof WS_METHODS.subscribeStatusUpdating
  | typeof WS_METHODS.subscribeResourceTelemetry
  | typeof WS_METHODS.pullRequestsSubscribeRefreshes
  | typeof WS_METHODS.previewAutomationConnect
  | typeof WS_METHODS.subscribeVcsStatus
  | typeof WS_METHODS.subscribeWorktreeSetup
  | typeof WS_METHODS.subscribeProjectClones
  | typeof WS_METHODS.terminalAttach;

export type EnvironmentStreamCommandRpcTag =
  | typeof WS_METHODS.cloudInstallRelayClient
  | typeof WS_METHODS.serverUpdateServerWithProgress
  | typeof WS_METHODS.gitRunStackedAction;

export type EnvironmentStreamRpcTag =
  | EnvironmentSubscriptionRpcTag
  | EnvironmentStreamCommandRpcTag;

export type EnvironmentUnaryRpcTag = Exclude<EnvironmentRpcTag, EnvironmentStreamRpcTag>;

export interface EnvironmentRpcSubscriptionObservation {
  readonly environmentId: string;
  readonly method: EnvironmentSubscriptionRpcTag;
  readonly input: unknown;
}

export class EnvironmentRpcSubscriptionObserver extends Context.Reference<{
  readonly observe: (
    subscription: EnvironmentRpcSubscriptionObservation,
  ) => Effect.Effect<Effect.Effect<void>>;
}>("@cp/client-runtime/rpc/EnvironmentRpcSubscriptionObserver", {
  defaultValue: () => ({
    observe: () => Effect.succeed(Effect.void),
  }),
}) {}

export const isRpcClientError = Schema.is(RpcClientError.RpcClientError);

export type EnvironmentRpcInput<TTag extends EnvironmentRpcTag> = Parameters<RpcMethod<TTag>>[0];

export type EnvironmentRpcSuccess<TTag extends EnvironmentUnaryRpcTag> =
  RpcMethod<TTag> extends (input: any, options?: any) => Effect.Effect<infer A, any, any>
    ? A
    : never;

export type EnvironmentRpcFailure<TTag extends EnvironmentUnaryRpcTag> =
  RpcMethod<TTag> extends (input: any, options?: any) => Effect.Effect<any, infer E, any>
    ? E
    : never;

export type EnvironmentRpcStreamValue<TTag extends EnvironmentStreamRpcTag> =
  RpcMethod<TTag> extends (input: any, options?: any) => Stream.Stream<infer A, any, any>
    ? A
    : never;

export type EnvironmentRpcStreamFailure<TTag extends EnvironmentStreamRpcTag> =
  RpcMethod<TTag> extends (input: any, options?: any) => Stream.Stream<any, infer E, any>
    ? E
    : never;

/**
 * How long a request waits for the replacement of a session that just ended.
 * A reconnect normally lands inside this window, so a tap made while the
 * phone is switching networks or returning to the foreground is sent on the
 * new session instead of failing as "not connected".
 */
export const RECONNECT_REQUEST_GRACE_MS = 10_000;

/**
 * How much longer a request may wait for the supervisor's next session. Zero
 * when no session is on its way: the environment is off, the phone is
 * offline, the connection is blocked, or the last session ended too long ago.
 */
export function reconnectGraceRemainingMs(
  state: Pick<SupervisorConnectionState, "phase" | "sessionLostAt">,
  nowMs: number,
): number {
  switch (state.phase) {
    case "available":
    case "offline":
    case "blocked":
      return 0;
    case "connected":
      // The session was just released and its replacement has not started.
      return RECONNECT_REQUEST_GRACE_MS;
    case "connecting":
    case "backoff": {
      const lostAt = state.sessionLostAt ?? null;
      if (lostAt === null) return 0;
      return Math.max(
        0,
        Math.min(RECONNECT_REQUEST_GRACE_MS, lostAt + RECONNECT_REQUEST_GRACE_MS - nowMs),
      );
    }
  }
}

const currentSession = Effect.fn("EnvironmentRpc.currentSession")(function* () {
  const supervisor = yield* EnvironmentSupervisor;
  const unavailable = new EnvironmentRpcUnavailableError({
    environmentId: supervisor.target.environmentId,
    message: `${supervisor.target.label} is not connected.`,
  });
  const existing = yield* SubscriptionRef.get(supervisor.session);
  if (Option.isSome(existing)) {
    return existing.value;
  }
  const graceMs = reconnectGraceRemainingMs(
    yield* SubscriptionRef.get(supervisor.state),
    yield* Clock.currentTimeMillis,
  );
  if (graceMs <= 0) {
    return yield* unavailable;
  }
  // Nothing has been sent yet, so waiting cannot deliver a request twice.
  const nextSession = SubscriptionRef.changes(supervisor.session).pipe(
    Stream.filter(Option.isSome),
    Stream.runHead,
    Effect.map(Option.flatten),
  );
  const gaveUp = SubscriptionRef.changes(supervisor.state).pipe(
    Stream.filter((state) => reconnectGraceRemainingMs(state, 0) === 0),
    Stream.runHead,
    Effect.as(Option.none<RpcSession>()),
  );
  const waited = yield* Effect.raceFirst(nextSession, gaveUp).pipe(
    Effect.timeoutOption(graceMs),
    Effect.map(Option.flatten),
  );
  return yield* Option.match(waited, {
    onNone: () => Effect.fail(unavailable),
    onSome: Effect.succeed,
  });
});

export const request = Effect.fn("EnvironmentRpc.request")(function* <
  TTag extends EnvironmentUnaryRpcTag,
>(tag: TTag, input: EnvironmentRpcInput<TTag>) {
  const supervisor = yield* EnvironmentSupervisor;
  yield* Effect.annotateCurrentSpan({
    "environment.id": supervisor.target.environmentId,
    "rpc.method": tag,
  });
  const session = yield* currentSession();
  if (
    tag === WS_METHODS.serverStatusHistory &&
    !(yield* session.initialConfig.pipe(
      Effect.map((config) => config.environment.capabilities.statusCard === true),
      Effect.orElseSucceed(() => false),
    ))
  ) {
    return { updates: [] } as EnvironmentRpcSuccess<TTag>;
  }
  const observer = yield* EnvironmentRpcRequestObserver;
  const method = session.client[tag] as (
    input: EnvironmentRpcInput<TTag>,
  ) => Effect.Effect<EnvironmentRpcSuccess<TTag>, EnvironmentRpcFailure<TTag>>;
  const completeObservation = yield* observer.observe({
    environmentId: supervisor.target.environmentId,
    method: tag,
  });
  return yield* method(input).pipe(Effect.ensuring(completeObservation));
});

export function runStream<TTag extends EnvironmentStreamCommandRpcTag>(
  tag: TTag,
  input: EnvironmentRpcInput<TTag>,
): Stream.Stream<
  EnvironmentRpcStreamValue<TTag>,
  EnvironmentRpcStreamFailure<TTag> | EnvironmentRpcUnavailableError,
  EnvironmentSupervisor
> {
  return Stream.unwrap(
    currentSession().pipe(
      Effect.map((session) => {
        const method = session.client[tag] as (
          input: EnvironmentRpcInput<TTag>,
        ) => Stream.Stream<EnvironmentRpcStreamValue<TTag>, EnvironmentRpcStreamFailure<TTag>>;
        return method(input);
      }),
    ),
  ).pipe(
    Stream.withSpan("EnvironmentRpc.runStream", {
      attributes: { "rpc.method": tag },
    }),
  );
}

/**
 * Retry delay for durable subscriptions after an expected failure: 250 ms,
 * doubling per consecutive failure, capped at 4 s. Fast enough to recover from
 * a one-off error, slow enough not to hammer a server that keeps failing.
 */
export function expectedFailureRetryDelay(consecutiveFailures: number): Duration.Input {
  const exponent = Math.max(0, Math.min(consecutiveFailures - 1, 4));
  return Math.min(250 * 2 ** exponent, 4_000);
}

interface SubscriptionOptions<TTag extends EnvironmentSubscriptionRpcTag> {
  /** Reports protocol or programming defects without changing their recovery policy. */
  readonly onDefect?: (
    cause: Cause.Cause<EnvironmentRpcStreamFailure<TTag>>,
  ) => Effect.Effect<void, never, never>;
  readonly onExpectedFailure?: (
    cause: Cause.Cause<EnvironmentRpcStreamFailure<TTag>>,
  ) => Effect.Effect<void, never, never>;
  /**
   * Delay before retrying after an expected failure. A function receives the
   * number of consecutive failures on the current session (1 for the first)
   * and can back off; the count resets once a retry delivers a value.
   */
  readonly retryExpectedFailureAfter?:
    | Duration.Input
    | ((consecutiveFailures: number) => Duration.Input);
  /** Reopen a terminated subscription on the current session without replaying requests. */
  readonly restartAfter?: Duration.Input;
  readonly resubscribe?: Stream.Stream<unknown, never, never>;
}

function subscribeDynamicMapped<TTag extends EnvironmentSubscriptionRpcTag, A>(
  tag: TTag,
  makeInput: (session: RpcSession) => Effect.Effect<EnvironmentRpcInput<TTag>>,
  mapStream: (
    session: RpcSession,
    stream: Stream.Stream<EnvironmentRpcStreamValue<TTag>, EnvironmentRpcStreamFailure<TTag>>,
  ) => Stream.Stream<A, EnvironmentRpcStreamFailure<TTag>>,
  options?: SubscriptionOptions<TTag>,
): Stream.Stream<A, EnvironmentRpcStreamFailure<TTag>, EnvironmentSupervisor> {
  return Stream.unwrap(
    Effect.gen(function* () {
      const supervisor = yield* EnvironmentSupervisor;
      const observer = yield* EnvironmentRpcSubscriptionObserver;
      const sessionChanges = SubscriptionRef.changes(supervisor.session);
      const sessions =
        options?.resubscribe === undefined
          ? sessionChanges
          : Stream.merge(
              sessionChanges,
              options.resubscribe.pipe(
                Stream.mapEffect(() => SubscriptionRef.get(supervisor.session)),
              ),
            );
      return sessions.pipe(
        Stream.switchMap(
          Option.match({
            onNone: () => Stream.empty,
            onSome: (session) => {
              const method = (
                tag === WS_METHODS.subscribeServerConfig
                  ? session.subscribeServerConfig
                  : session.client[tag]
              ) as (
                input: EnvironmentRpcInput<TTag>,
              ) => Stream.Stream<
                EnvironmentRpcStreamValue<TTag>,
                EnvironmentRpcStreamFailure<TTag>
              >;
              const subscribeToSession = (
                previousFailures = 0,
              ): Stream.Stream<A, EnvironmentRpcStreamFailure<TTag>> => {
                let consecutiveFailures = previousFailures;
                const retrySubscription = (
                  retryAfter: NonNullable<SubscriptionOptions<TTag>["retryExpectedFailureAfter"]>,
                ): Stream.Stream<A, EnvironmentRpcStreamFailure<TTag>> => {
                  consecutiveFailures += 1;
                  const delay =
                    typeof retryAfter === "function" ? retryAfter(consecutiveFailures) : retryAfter;
                  return Stream.fromEffect(Effect.sleep(delay)).pipe(
                    Stream.drain,
                    Stream.concat(Stream.suspend(() => subscribeToSession(consecutiveFailures))),
                  );
                };
                return Stream.suspend(() =>
                  Stream.unwrap(
                    Effect.gen(function* () {
                      const input = yield* makeInput(session);
                      const completeObservation = yield* observer.observe({
                        environmentId: supervisor.target.environmentId,
                        method: tag,
                        input,
                      });
                      return mapStream(session, method(input)).pipe(
                        Stream.onFirst(() =>
                          Effect.sync(() => {
                            consecutiveFailures = 0;
                          }),
                        ),
                        Stream.ensuring(completeObservation),
                      );
                    }),
                  ).pipe(
                    Stream.tapCause((cause) =>
                      options?.onDefect !== undefined &&
                      cause.reasons.some(
                        (reason) =>
                          reason._tag === "Die" ||
                          (reason._tag === "Fail" &&
                            isRpcClientError(reason.error) &&
                            reason.error.reason._tag === "RpcClientDefect"),
                      )
                        ? options.onDefect(cause)
                        : Effect.void,
                    ),
                    Stream.catchCause((cause) => {
                      // A broker eviction interrupts just this remote stream,
                      // while its WebSocket session remains usable. Local
                      // cancellation still interrupts the subscription owner.
                      // Closing an RPC client interrupts its streams too, and
                      // that can land before the next session is published.
                      // Failing here would end the subscription for good, so
                      // retry or wait for that session instead.
                      if (Cause.hasInterruptsOnly(cause)) {
                        const retryAfter = options?.retryExpectedFailureAfter;
                        if (options?.restartAfter !== undefined || retryAfter === undefined) {
                          return Stream.empty;
                        }
                        return retrySubscription(retryAfter);
                      }
                      const hasOnlyExpectedFailures =
                        cause.reasons.length > 0 &&
                        cause.reasons.every((reason) => reason._tag === "Fail");
                      const isTransportFailure =
                        hasOnlyExpectedFailures &&
                        cause.reasons.every(
                          (reason) => reason._tag === "Fail" && isRpcClientError(reason.error),
                        );
                      if (isTransportFailure) {
                        return Stream.fromEffect(
                          Effect.logWarning(
                            options?.restartAfter === undefined
                              ? "Durable RPC subscription lost its transport; waiting for the next session."
                              : "Durable RPC subscription ended; reopening on the current session.",
                            {
                              cause: Cause.pretty(cause),
                              method: tag,
                              environmentId: supervisor.target.environmentId,
                            },
                          ),
                        ).pipe(Stream.drain);
                      }
                      if (hasOnlyExpectedFailures && options?.onExpectedFailure !== undefined) {
                        const handled = Stream.fromEffect(options.onExpectedFailure(cause)).pipe(
                          Stream.drain,
                        );
                        const retryAfter = options.retryExpectedFailureAfter;
                        if (retryAfter === undefined) {
                          return handled;
                        }
                        return handled.pipe(Stream.concat(retrySubscription(retryAfter)));
                      }
                      return Stream.failCause(cause);
                    }),
                  ),
                );
              };
              const restartAfter = options?.restartAfter;
              if (restartAfter === undefined) return subscribeToSession();
              const restartSubscription = (): Stream.Stream<A, EnvironmentRpcStreamFailure<TTag>> =>
                subscribeToSession().pipe(
                  Stream.concat(Stream.fromEffect(Effect.sleep(restartAfter)).pipe(Stream.drain)),
                  Stream.concat(Stream.suspend(restartSubscription)),
                );
              return restartSubscription();
            },
          }),
        ),
      );
    }),
  ).pipe(
    Stream.withSpan("EnvironmentRpc.subscribe", {
      attributes: { "rpc.method": tag },
    }),
  );
}

export function subscribeDynamic<TTag extends EnvironmentSubscriptionRpcTag>(
  tag: TTag,
  makeInput: (session: RpcSession) => Effect.Effect<EnvironmentRpcInput<TTag>>,
  options?: SubscriptionOptions<TTag>,
): Stream.Stream<
  EnvironmentRpcStreamValue<TTag>,
  EnvironmentRpcStreamFailure<TTag>,
  EnvironmentSupervisor
> {
  return subscribeDynamicMapped(tag, makeInput, (_session, stream) => stream, options);
}

/** Tags each value before `switchMap` can buffer it across a session change. */
export function subscribeDynamicWithSession<TTag extends EnvironmentSubscriptionRpcTag>(
  tag: TTag,
  makeInput: (session: RpcSession) => Effect.Effect<EnvironmentRpcInput<TTag>>,
  options?: SubscriptionOptions<TTag>,
): Stream.Stream<
  readonly [session: RpcSession, value: EnvironmentRpcStreamValue<TTag>],
  EnvironmentRpcStreamFailure<TTag>,
  EnvironmentSupervisor
> {
  return subscribeDynamicMapped(
    tag,
    makeInput,
    (session, stream) => stream.pipe(Stream.map((value) => [session, value] as const)),
    options,
  );
}

export function subscribe<TTag extends EnvironmentSubscriptionRpcTag>(
  tag: TTag,
  input: EnvironmentRpcInput<TTag>,
  options?: SubscriptionOptions<TTag>,
): Stream.Stream<
  EnvironmentRpcStreamValue<TTag>,
  EnvironmentRpcStreamFailure<TTag>,
  EnvironmentSupervisor
> {
  return subscribeDynamic(tag, () => Effect.succeed(input), options);
}
