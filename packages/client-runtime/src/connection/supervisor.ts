import { withRelayClientTracing } from "@cp/shared/relayTracing";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Tracer from "effect/Tracer";

import type { ConnectionCatalogEntry } from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  type ConnectionAttemptError,
  type ConnectionTarget,
  ConnectionTransientError,
  type NetworkStatus,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "./model.ts";
import * as RpcSession from "../rpc/session.ts";
import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import { NETWORK_BLOCKING_HINT } from "../errors/network.ts";
import * as ConnectionWakeups from "./wakeups.ts";

const RETRY_DELAYS_MS = [3_000, 4_000, 8_000, 16_000] as const;
// A session that had been up long enough to count as stable usually dropped
// because the network moved under it (a cellular handoff, a changed route),
// so its first retry goes out quickly. It still waits a moment so a server
// that dropped sessions because it was overloaded is not hit again at once.
// A session that flaps keeps the normal ladder.
const STABLE_SESSION_FIRST_RETRY_DELAY_MS = 2_000;
// Slow servers (a large first sync, a busy host) can take a while to finish
// setup. Giving up early only restarts the same expensive work.
const CONNECTION_ESTABLISHMENT_TIMEOUT = "30 seconds";
const CONNECTION_PROBE_TIMEOUT = "25 seconds";
// Mobile OSes routinely freeze sockets while backgrounded without delivering a
// close event. Silence alone does not tell a dead socket from a slow link or a
// busy server, so after this long the server is also asked over plain HTTP.
// Asking at once closed a working socket on a lossy link: the answer overtook a
// health check that was waiting for lost packets.
const MOBILE_ASK_SERVER_AFTER_MS = 2_000;
// Once the server has answered there, the socket gets as long as that answer
// took, and at least this long so one lost packet does not decide.
const MOBILE_MIN_GRACE_MS = 2_000;
// Silence on both paths means a stalled server or no route. Long enough to sit
// out a 12 s stall.
const MOBILE_SILENCE_LIMIT_MS = 15_000;
// A connection setup the user came back to is stuck when the server answered
// over HTTP and no new stage came within three such answers, and at least this
// long. One stage takes up to two round trips.
const MOBILE_MIN_SETUP_WAIT_MS = 3_000;
// A list is one large frame that holds back everything behind it, and only
// shows once it is complete. An answer over HTTP then says nothing about the
// socket.
const MOBILE_LIST_LIMIT_MS = 30_000;
// A foreground wake on desktop or web skips the health check when the socket
// has delivered a frame this recently: the transport is evidently alive.
const WAKE_PROBE_RECENT_FRAME_MS = 10_000;
const BACKOFF_RESET_AFTER_MS = 30_000;

interface SupervisorIntent {
  readonly desired: boolean;
  readonly network: NetworkStatus;
}

type SupervisorSignal =
  | { readonly _tag: "ConnectRequested" }
  | { readonly _tag: "DisconnectRequested" }
  | { readonly _tag: "RetryRequested" }
  | { readonly _tag: "NetworkChanged"; readonly network: NetworkStatus }
  | { readonly _tag: "Wakeup"; readonly reason: ConnectionWakeups.ConnectionWakeup };

interface PendingRetryTrace {
  readonly previousAttempt: Tracer.Span;
  readonly failureCount: number;
  readonly delayMs: number;
  readonly reason: ConnectionAttemptError["reason"];
}

interface TracedAttemptFailure {
  readonly error: ConnectionAttemptError;
  readonly attemptSpan: Option.Option<Tracer.Span>;
}

type AttemptOutcome =
  | {
      readonly _tag: "Interrupted";
      readonly established: boolean;
      readonly stable: boolean;
      readonly resetRetry: boolean;
    }
  | {
      readonly _tag: "Failure";
      readonly established: boolean;
      readonly stable: boolean;
      readonly failure: TracedAttemptFailure;
    };

type EstablishmentEvent =
  | {
      readonly _tag: "Completed";
      readonly exit: Exit.Exit<
        {
          readonly attemptSpan: Option.Option<Tracer.Span>;
          readonly lease: ConnectionDriver.EnvironmentConnectionLease;
        },
        TracedAttemptFailure
      >;
    }
  | { readonly _tag: "Interrupted"; readonly resetRetry: boolean }
  | { readonly _tag: "TimedOut" };

type WakeProbeFailureKind = "none" | "desktop" | "mobile";

function exitUnlessInterrupted<A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<Exit.Exit<A, E>, never, R> {
  return Effect.matchCauseEffect(effect, {
    onFailure: (cause) =>
      Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.succeed(Exit.failCause(cause)),
    onSuccess: (value) => Effect.succeed(Exit.succeed(value)),
  });
}

export interface EnvironmentSupervisorOptions {
  readonly initiallyDesired?: boolean;
}

function retryDelayMs(failureCount: number): number {
  return RETRY_DELAYS_MS[Math.min(failureCount, RETRY_DELAYS_MS.length - 1)] ?? 16_000;
}

function annotateTarget(target: ConnectionTarget) {
  return Effect.annotateCurrentSpan({
    "environment.id": target.environmentId,
    "environment.label": target.label,
    "environment.target.kind": target._tag,
  });
}

function availableState(intent: SupervisorIntent, generation: number): SupervisorConnectionState {
  return {
    desired: false,
    network: intent.network,
    phase: "available",
    stage: null,
    attempt: 0,
    generation,
    lastFailure: null,
    retryAt: null,
  };
}

function offlineState(
  intent: SupervisorIntent,
  generation: number,
  attempt: number,
  lastFailure: ConnectionAttemptError | null,
): SupervisorConnectionState {
  return {
    desired: true,
    network: intent.network,
    phase: "offline",
    stage: null,
    attempt,
    generation,
    lastFailure,
    retryAt: null,
  };
}

function connectingState(
  intent: SupervisorIntent,
  generation: number,
  attempt: number,
  lastFailure: ConnectionAttemptError | null,
  stage: SupervisorConnectionState["stage"] = "preparing",
): SupervisorConnectionState {
  return {
    desired: true,
    network: intent.network,
    phase: "connecting",
    stage,
    attempt,
    generation,
    lastFailure,
    retryAt: null,
  };
}

function failureFromExit<A>(
  target: ConnectionTarget,
  exit: Exit.Exit<A, TracedAttemptFailure>,
  established: boolean,
  stable: boolean,
): AttemptOutcome {
  if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) {
    return { _tag: "Interrupted", established, stable, resetRetry: false };
  }
  const typedFailure = exit.cause.reasons.find(Cause.isFailReason);
  if (typedFailure) {
    return {
      _tag: "Failure",
      established,
      stable,
      failure: typedFailure.error,
    };
  }
  return {
    _tag: "Failure",
    established,
    stable,
    failure: {
      error: new ConnectionTransientError({
        reason: "transport",
        detail: `${target.label} connection failed unexpectedly.`,
      }),
      attemptSpan: Option.none(),
    },
  };
}

export class EnvironmentSupervisor extends Context.Service<
  EnvironmentSupervisor,
  {
    readonly target: ConnectionTarget;
    readonly state: SubscriptionRef.SubscriptionRef<SupervisorConnectionState>;
    readonly session: SubscriptionRef.SubscriptionRef<Option.Option<RpcSession.RpcSession>>;
    readonly prepared: SubscriptionRef.SubscriptionRef<Option.Option<PreparedConnection>>;
    readonly connect: Effect.Effect<void>;
    readonly disconnect: Effect.Effect<void>;
    readonly retryNow: Effect.Effect<void>;
  }
>()("@cp/client-runtime/connection/supervisor/EnvironmentSupervisor") {}

interface ServerAnswer {
  readonly at: number;
  readonly took: number;
}

const timeServerAnswer = Effect.fnUntraced(function* (
  ask: Effect.Effect<void, ConnectionAttemptError>,
) {
  const askedAt = yield* Clock.currentTimeMillis;
  yield* ask;
  const at = yield* Clock.currentTimeMillis;
  return { at, took: at - askedAt } satisfies ServerAnswer;
});

/** Waits for an answer in the background. No answer decides nothing: a silence limit covers it. */
const awaitInBackground = Effect.fnUntraced(function* (
  answered: Effect.Effect<ServerAnswer, ConnectionAttemptError>,
) {
  const answer = yield* Deferred.make<ServerAnswer>();
  yield* answered.pipe(
    Effect.flatMap((first) => Deferred.succeed(answer, first)),
    Effect.ignore,
    Effect.forkChild,
  );
  return answer;
});

/**
 * Fails once a silent mobile socket has to be given up. Race it with the
 * session's probe, whose answer is what proves the socket works. A frame only
 * moves the deadline: it may have been waiting on the phone since before the
 * socket died.
 */
const giveUpOnSilentMobileSocket = Effect.fnUntraced(function* (
  session: RpcSession.RpcSession,
  askServer: Effect.Effect<void, ConnectionAttemptError>,
) {
  const startedAt = yield* Clock.currentTimeMillis;
  yield* Effect.sleep(MOBILE_ASK_SERVER_AFTER_MS);
  const firstAnswer = yield* awaitInBackground(timeServerAnswer(askServer));
  let answer: ServerAnswer | undefined;
  for (;;) {
    const lastInboundAt = yield* session.lastInboundAt ?? Effect.succeed(null);
    const lastSignAt = Math.max(startedAt, lastInboundAt ?? startedAt);
    const loadingList = yield* session.loadingList ?? Effect.succeed(false);
    const silenceLimit = lastSignAt + MOBILE_SILENCE_LIMIT_MS;
    const deadline = loadingList
      ? lastSignAt + MOBILE_LIST_LIMIT_MS
      : answer === undefined
        ? silenceLimit
        : Math.min(
            Math.max(answer.at, lastSignAt) + Math.max(MOBILE_MIN_GRACE_MS, answer.took),
            Math.max(silenceLimit, answer.at + MOBILE_MIN_GRACE_MS),
          );
    const remaining = deadline - (yield* Clock.currentTimeMillis);
    if (remaining <= 0) return;
    answer = yield* Effect.raceFirst(
      Effect.sleep(remaining).pipe(Effect.as(answer)),
      answer === undefined ? Deferred.await(firstAnswer) : Effect.never,
    );
  }
});

export const make = Effect.fn("EnvironmentSupervisor.make")(function* (
  entry: ConnectionCatalogEntry,
  options?: EnvironmentSupervisorOptions,
): Effect.fn.Return<
  EnvironmentSupervisor["Service"],
  never,
  | Connectivity.Connectivity
  | ConnectionDriver.ConnectionDriver
  | Scope.Scope
  | ConnectionWakeups.ConnectionWakeups
> {
  const target = entry.target;
  const setupTimeoutDetail = `${target.label} did not respond during connection setup.${
    target._tag === "RelayConnectionTarget" ? ` ${NETWORK_BLOCKING_HINT}` : ""
  }`;
  yield* annotateTarget(target);

  const connectivity = yield* Connectivity.Connectivity;
  const driver = yield* ConnectionDriver.ConnectionDriver;
  const wakeups = yield* ConnectionWakeups.ConnectionWakeups;
  const initialIntent: SupervisorIntent = {
    desired: options?.initiallyDesired ?? false,
    network: yield* connectivity.status,
  };
  const intent = yield* Ref.make(initialIntent);
  const signals = yield* Queue.unbounded<SupervisorSignal>();
  const resetRetryState = yield* Ref.make(false);
  // Set when a foreground wake probe fails or times out: the user is actively
  // returning to the app on a dead transport. Desktop keeps the short
  // stable-session delay; mobile reconnects immediately once (without resetting
  // the ladder, so repeated failures still back off).
  const wakeProbeFailed = yield* Ref.make<WakeProbeFailureKind>("none");
  // Set while a mobile wake probe is in flight so a dead socket that closes
  // immediately upon probe write also gets the immediate reconnect fast-path.
  const activeMobileWakeProbe = yield* Ref.make(false);
  // When the current attempt last reached a new setup stage.
  const setupProgressAt = yield* Ref.make(0);
  const state = yield* SubscriptionRef.make<SupervisorConnectionState>(
    !initialIntent.desired
      ? availableState(initialIntent, 0)
      : initialIntent.network === "offline"
        ? offlineState(initialIntent, 0, 0, null)
        : connectingState(initialIntent, 0, 1, null),
  );
  const session = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(Option.none());
  const prepared = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none());
  // When the last live session ended, until the next one is up. Published on
  // every state in between so requests can wait out a brief reconnect.
  const sessionLostAt = yield* Ref.make<number | null>(null);

  const clearLease = Effect.all(
    [SubscriptionRef.set(session, Option.none()), SubscriptionRef.set(prepared, Option.none())],
    { discard: true },
  );

  const setState = Effect.fn("EnvironmentSupervisor.setState")(function* (
    next: SupervisorConnectionState,
  ) {
    if (next.phase === "connected" || !next.desired) {
      yield* Ref.set(sessionLostAt, null);
      yield* SubscriptionRef.set(state, next);
      return;
    }
    const lostAt = yield* Ref.get(sessionLostAt);
    yield* SubscriptionRef.set(state, lostAt === null ? next : { ...next, sessionLostAt: lostAt });
  });

  const signal = Effect.fn("EnvironmentSupervisor.signal")(function* (next: SupervisorSignal) {
    yield* Queue.offer(signals, next);
  });

  const logManagedRelayAccountChange = Effect.logInfo(
    "Managed relay account changed; restarting the environment connection.",
  ).pipe(
    Effect.annotateLogs({
      "environment.id": target.environmentId,
      "environment.label": target.label,
    }),
  );

  const reportProgress = Effect.fn("EnvironmentSupervisor.reportProgress")(function* (
    attempt: number,
    generation: number,
    lastFailure: ConnectionAttemptError | null,
    progress: ConnectionDriver.ConnectionDriverProgress,
  ) {
    yield* Ref.set(setupProgressAt, yield* Clock.currentTimeMillis);
    if ("prepared" in progress) {
      yield* SubscriptionRef.set(prepared, Option.some(progress.prepared));
    }
    yield* setState(
      connectingState(yield* Ref.get(intent), generation, attempt, lastFailure, progress.stage),
    );
  });

  const establishConnection = Effect.fnUntraced(function* (
    attempt: number,
    generation: number,
    lastFailure: ConnectionAttemptError | null,
  ) {
    return yield* driver.connect(entry, (progress) =>
      reportProgress(attempt, generation, lastFailure, progress),
    );
  });

  const traceRelayEstablishment = (
    effect: Effect.Effect<
      ConnectionDriver.EnvironmentConnectionLease,
      ConnectionAttemptError,
      Scope.Scope
    >,
    attempt: number,
    generation: number,
    pendingRetry: Option.Option<PendingRetryTrace>,
  ) => {
    const traced = Effect.gen(function* () {
      const attemptSpan = yield* Effect.currentSpan.pipe(Effect.orDie);
      yield* annotateTarget(target);
      yield* Effect.annotateCurrentSpan({
        "connection.attempt": attempt,
        "connection.generation": generation,
        "connection.retry.failure_count": Option.match(pendingRetry, {
          onNone: () => 0,
          onSome: (retry) => retry.failureCount,
        }),
      });
      const lease = yield* effect.pipe(
        Effect.mapError((error): TracedAttemptFailure => ({
          error,
          attemptSpan: Option.some(attemptSpan),
        })),
      );
      return { attemptSpan: Option.some(attemptSpan), lease };
    }).pipe(Effect.withSpan("relay.connection.attempt", { root: true }));

    return Option.match(pendingRetry, {
      onNone: () => traced,
      onSome: (retry) =>
        traced.pipe(
          Effect.linkSpans(retry.previousAttempt, {
            "connection.retry.delay_ms": retry.delayMs,
            "connection.retry.reason": retry.reason,
          }),
        ),
    }).pipe(withRelayClientTracing);
  };

  const establishTracedConnection = Effect.fnUntraced(function* (
    attempt: number,
    generation: number,
    lastFailure: ConnectionAttemptError | null,
    pendingRetry: Option.Option<PendingRetryTrace>,
  ) {
    if (target._tag === "RelayConnectionTarget") {
      return yield* traceRelayEstablishment(
        establishConnection(attempt, generation, lastFailure),
        attempt,
        generation,
        pendingRetry,
      );
    }
    return yield* establishConnection(attempt, generation, lastFailure).pipe(
      Effect.map((lease) => ({
        attemptSpan: Option.none<Tracer.Span>(),
        lease,
      })),
      Effect.mapError((error): TracedAttemptFailure => ({
        error,
        attemptSpan: Option.none(),
      })),
    );
  });

  const askServer = SubscriptionRef.get(prepared).pipe(
    Effect.flatMap((current) => driver.askServer?.(entry, current) ?? Effect.never),
  );

  const waitForEstablishmentInterrupt = Effect.fnUntraced(function* () {
    // The first wake counts. Later ones neither extend nor shorten the wait,
    // and do not ask the server again.
    let wake:
      | { at: number; answer: Deferred.Deferred<ServerAnswer>; answerTook?: number }
      | undefined;
    for (;;) {
      let next: SupervisorSignal | undefined;
      if (wake === undefined) {
        next = yield* Queue.take(signals);
      } else {
        const current = wake;
        const wait =
          current.answerTook === undefined
            ? MOBILE_SILENCE_LIMIT_MS
            : Math.min(
                MOBILE_SILENCE_LIMIT_MS,
                Math.max(MOBILE_MIN_SETUP_WAIT_MS, 3 * current.answerTook),
              );
        const lastSignAt = Math.max(current.at, yield* Ref.get(setupProgressAt));
        const remaining = lastSignAt + wait - (yield* Clock.currentTimeMillis);
        if (remaining <= 0) return true;
        next = yield* Effect.raceAllFirst([
          Queue.take(signals),
          Effect.sleep(remaining).pipe(Effect.as(undefined)),
          current.answerTook === undefined
            ? Deferred.await(current.answer).pipe(
                Effect.map((answer) => {
                  current.answerTook = answer.took;
                  return undefined;
                }),
              )
            : Effect.never,
        ]);
      }
      // Progress or the answer may have moved the deadline meanwhile.
      if (next === undefined) continue;
      switch (next._tag) {
        case "DisconnectRequested":
        case "RetryRequested":
          return false;
        case "NetworkChanged":
          if (next.network === "offline") {
            return false;
          }
          break;
        case "ConnectRequested":
          break;
        case "Wakeup":
          // Resume can arrive while an old handshake is stuck. Let one that
          // still advances finish, but do not wait out the entire 30 s timeout.
          if (next.reason === "application-active-reconnect") return true;
          if (
            next.reason === "application-active-probe" ||
            next.reason === "network-path-changed"
          ) {
            wake ??= {
              at: yield* Clock.currentTimeMillis,
              // The first question may go out on a kept HTTP connection that
              // died with the old socket, so ask once more if it stays open.
              answer: yield* awaitInBackground(
                Effect.raceAll([
                  timeServerAnswer(askServer),
                  Effect.sleep(MOBILE_ASK_SERVER_AFTER_MS).pipe(
                    Effect.andThen(timeServerAnswer(askServer)),
                  ),
                ]),
              ),
            };
          }
          if (next.reason === "credentials-changed" && target._tag === "RelayConnectionTarget") {
            yield* logManagedRelayAccountChange;
            return false;
          }
          break;
      }
    }
  });

  const receivedFrameRecently = Effect.fnUntraced(function* (session: RpcSession.RpcSession) {
    if (session.lastInboundAt === undefined) return false;
    const lastInboundAt = yield* session.lastInboundAt;
    if (lastInboundAt === null) return false;
    return (yield* Clock.currentTimeMillis) - lastInboundAt < WAKE_PROBE_RECENT_FRAME_MS;
  });

  const monitorConnectedLease = Effect.fnUntraced(function* (
    lease: ConnectionDriver.EnvironmentConnectionLease,
  ) {
    for (;;) {
      const next = yield* Queue.take(signals);
      switch (next._tag) {
        case "DisconnectRequested":
        case "RetryRequested":
          return false;
        case "NetworkChanged":
          if (next.network === "offline") {
            return false;
          }
          break;
        case "Wakeup":
          if (next.reason === "credentials-changed" && target._tag === "RelayConnectionTarget") {
            yield* logManagedRelayAccountChange;
            return false;
          }
          if (next.reason === "application-active-reconnect") {
            // Mobile operating systems commonly suspend sockets without
            // delivering a close event. A long background resume deliberately
            // replaces that lease and starts a fresh attempt without backoff.
            return true;
          }
          if (
            next.reason === "application-active" &&
            (yield* receivedFrameRecently(lease.session))
          ) {
            break;
          }
          if (
            next.reason === "application-active" ||
            next.reason === "application-active-probe" ||
            next.reason === "network-path-changed"
          ) {
            const isMobileWakeProbe = next.reason !== "application-active";
            if (isMobileWakeProbe) {
              yield* Ref.set(activeMobileWakeProbe, true);
            }
            const probe = yield* Effect.raceFirst(
              lease.session.probe,
              (isMobileWakeProbe
                ? giveUpOnSilentMobileSocket(lease.session, askServer)
                : Effect.sleep(CONNECTION_PROBE_TIMEOUT)
              ).pipe(
                Effect.andThen(
                  Effect.fail(
                    new ConnectionTransientError({
                      reason: "timeout",
                      detail: `${target.label} did not respond to a connection health check.`,
                    }),
                  ),
                ),
              ),
            ).pipe(Effect.forkChild);
            for (;;) {
              const probeEvent = yield* Effect.raceFirst(
                Fiber.await(probe).pipe(
                  Effect.map((exit) => ({ _tag: "ProbeCompleted" as const, exit })),
                ),
                Queue.take(signals).pipe(
                  Effect.map((signal) => ({ _tag: "Signal" as const, signal })),
                ),
              );
              if (probeEvent._tag === "ProbeCompleted") {
                if (isMobileWakeProbe) {
                  yield* Ref.set(activeMobileWakeProbe, false);
                }
                if (Exit.isFailure(probeEvent.exit)) {
                  yield* Ref.set(wakeProbeFailed, isMobileWakeProbe ? "mobile" : "desktop");
                }
                yield* probeEvent.exit;
                break;
              }
              switch (probeEvent.signal._tag) {
                case "DisconnectRequested":
                case "RetryRequested":
                  if (isMobileWakeProbe) {
                    yield* Ref.set(activeMobileWakeProbe, false);
                  }
                  yield* Fiber.interrupt(probe);
                  return false;
                case "NetworkChanged":
                  if (probeEvent.signal.network === "offline") {
                    if (isMobileWakeProbe) {
                      yield* Ref.set(activeMobileWakeProbe, false);
                    }
                    yield* Fiber.interrupt(probe);
                    return false;
                  }
                  break;
                case "Wakeup":
                  if (probeEvent.signal.reason === "application-active-reconnect") {
                    if (isMobileWakeProbe) {
                      yield* Ref.set(activeMobileWakeProbe, false);
                    }
                    yield* Fiber.interrupt(probe);
                    return true;
                  }
                  if (
                    probeEvent.signal.reason === "credentials-changed" &&
                    target._tag === "RelayConnectionTarget"
                  ) {
                    if (isMobileWakeProbe) {
                      yield* Ref.set(activeMobileWakeProbe, false);
                    }
                    yield* Fiber.interrupt(probe);
                    return false;
                  }
                  break;
                case "ConnectRequested":
                  break;
              }
            }
          }
          break;
        case "ConnectRequested":
          break;
      }
    }
  });

  const runAttempt = Effect.fnUntraced(function* (
    attempt: number,
    generation: number,
    lastFailure: ConnectionAttemptError | null,
    pendingRetry: Option.Option<PendingRetryTrace>,
  ) {
    yield* SubscriptionRef.set(prepared, Option.none());
    const establishment = yield* Effect.raceAllFirst([
      exitUnlessInterrupted(
        establishTracedConnection(attempt, generation, lastFailure, pendingRetry),
      ).pipe(
        Effect.map((exit): EstablishmentEvent => ({
          _tag: "Completed",
          exit,
        })),
      ),
      waitForEstablishmentInterrupt().pipe(
        Effect.map((resetRetry): EstablishmentEvent => ({
          _tag: "Interrupted",
          resetRetry,
        })),
      ),
      Effect.sleep(CONNECTION_ESTABLISHMENT_TIMEOUT).pipe(
        Effect.as<EstablishmentEvent>({ _tag: "TimedOut" }),
      ),
    ]);

    if (establishment._tag === "Interrupted") {
      return {
        _tag: "Interrupted",
        established: false,
        stable: false,
        resetRetry: establishment.resetRetry,
      } satisfies AttemptOutcome;
    }
    if (establishment._tag === "TimedOut") {
      return {
        _tag: "Failure",
        established: false,
        stable: false,
        failure: {
          error: new ConnectionTransientError({
            reason: "timeout",
            detail: setupTimeoutDetail,
          }),
          attemptSpan: Option.none(),
        },
      } satisfies AttemptOutcome;
    }
    if (Exit.isFailure(establishment.exit)) {
      const isUnexpectedDefect =
        !Cause.hasInterruptsOnly(establishment.exit.cause) &&
        !establishment.exit.cause.reasons.some(Cause.isFailReason);
      const outcome = failureFromExit(target, establishment.exit, false, false);
      if (isUnexpectedDefect) {
        const defect = establishment.exit.cause.reasons.find(Cause.isDieReason)?.defect;
        yield* Effect.logError("Connection attempt failed with an unexpected defect.").pipe(
          Effect.annotateLogs({
            "environment.id": target.environmentId,
            "environment.label": target.label,
            "cause.reason_count": establishment.exit.cause.reasons.length,
            ...safeErrorLogAttributes(defect),
          }),
        );
      }
      return outcome;
    }

    const active = establishment.exit.value;
    const currentIntent = yield* Ref.get(intent);
    if (!currentIntent.desired || currentIntent.network === "offline") {
      return {
        _tag: "Interrupted",
        established: false,
        stable: false,
        resetRetry: false,
      } satisfies AttemptOutcome;
    }

    const connectedAt = yield* Clock.currentTimeMillis;
    yield* SubscriptionRef.set(prepared, Option.some(active.lease.prepared));
    yield* SubscriptionRef.set(session, Option.some(active.lease.session));
    yield* setState({
      desired: true,
      network: currentIntent.network,
      phase: "connected",
      stage: null,
      attempt,
      generation,
      lastFailure: null,
      retryAt: null,
    });

    const connectedExit = yield* Effect.raceFirst(
      active.lease.session.closed.pipe(
        Effect.mapError((error): TracedAttemptFailure => ({
          error,
          attemptSpan: active.attemptSpan,
        })),
      ),
      monitorConnectedLease(active.lease).pipe(
        Effect.mapError((error): TracedAttemptFailure => ({
          error,
          attemptSpan: active.attemptSpan,
        })),
      ),
    ).pipe(exitUnlessInterrupted);
    const endedAt = yield* Clock.currentTimeMillis;
    yield* Ref.set(sessionLostAt, endedAt);
    const connectedForMs = endedAt - connectedAt;
    if (Exit.isSuccess(connectedExit)) {
      return {
        _tag: "Interrupted",
        established: true,
        stable: connectedForMs >= BACKOFF_RESET_AFTER_MS,
        resetRetry: connectedExit.value,
      } satisfies AttemptOutcome;
    }
    return failureFromExit(target, connectedExit, true, connectedForMs >= BACKOFF_RESET_AFTER_MS);
  }, Effect.ensuring(clearLease));

  const waitForRetrySignal = Effect.fnUntraced(function* (delayMs: number) {
    return yield* Effect.raceFirst(
      Effect.sleep(delayMs).pipe(Effect.as(false)),
      Effect.gen(function* () {
        for (;;) {
          const next = yield* Queue.take(signals);
          switch (next._tag) {
            case "Wakeup":
              return (
                next.reason === "network-path-changed" ||
                ConnectionWakeups.isApplicationActiveWakeup(next.reason)
              );
            case "ConnectRequested":
            case "DisconnectRequested":
            case "RetryRequested":
            case "NetworkChanged":
              return false;
          }
        }
      }),
    );
  });

  const waitForSignal = Queue.take(signals).pipe(
    Effect.map(
      (next) => next._tag === "Wakeup" && ConnectionWakeups.isApplicationActiveWakeup(next.reason),
    ),
  );

  const run = Effect.fnUntraced(function* () {
    let failureCount = 0;
    let generation = 0;
    let latestFailure: ConnectionAttemptError | null = null;
    let pendingRetry = Option.none<PendingRetryTrace>();
    const resetRetryLadder = () => {
      failureCount = 0;
      pendingRetry = Option.none();
    };

    for (;;) {
      if (yield* Ref.getAndSet(resetRetryState, false)) {
        failureCount = 0;
        latestFailure = null;
        pendingRetry = Option.none();
      }
      const currentIntent = yield* Ref.get(intent);
      if (!currentIntent.desired) {
        resetRetryLadder();
        latestFailure = null;
        yield* clearLease;
        yield* setState(availableState(currentIntent, generation));
        yield* waitForSignal;
        continue;
      }
      if (currentIntent.network === "offline") {
        yield* clearLease;
        yield* setState(offlineState(currentIntent, generation, failureCount + 1, latestFailure));
        const applicationActivated = yield* waitForSignal;
        if (applicationActivated) {
          resetRetryLadder();
        }
        continue;
      }

      const attempt = failureCount + 1;
      const nextGeneration = generation + 1;
      const outcome: AttemptOutcome = yield* Effect.scoped(
        runAttempt(attempt, nextGeneration, latestFailure, pendingRetry),
      );
      // Consumed on every iteration so a stale marker can never leak into a
      // later, unrelated failure.
      const failedWakeProbe = yield* Ref.getAndSet(wakeProbeFailed, "none");
      const failedDuringMobileWakeProbe = yield* Ref.getAndSet(activeMobileWakeProbe, false);
      const immediateMobileWakeReconnect =
        failedWakeProbe === "mobile" || failedDuringMobileWakeProbe;
      const droppedStableSession = outcome.established && outcome.stable;
      if (outcome.established) {
        generation = nextGeneration;
        latestFailure = null;
        if (outcome.stable) resetRetryLadder();
      }
      if (outcome._tag === "Interrupted") {
        if (outcome.resetRetry) {
          resetRetryLadder();
        }
        continue;
      }

      const attemptSpan: Option.Option<Tracer.Span> = outcome.failure.attemptSpan;
      const error: ConnectionAttemptError = outcome.failure.error;
      latestFailure = error;
      if (error._tag === "ConnectionBlockedError") {
        const blockedIntent = yield* Ref.get(intent);
        yield* setState({
          desired: blockedIntent.desired,
          network: blockedIntent.network,
          phase: "blocked",
          stage: null,
          attempt,
          generation,
          lastFailure: error,
          retryAt: null,
        });
        const applicationActivated = yield* waitForSignal;
        if (applicationActivated) {
          resetRetryLadder();
        }
        continue;
      }

      failureCount += 1;
      // On mobile, a failed wake probe (or socket death while probing) means
      // the OS silently dropped the backgrounded transport: reconnect right
      // away once, while keeping failureCount so repeated failures back off.
      if (immediateMobileWakeReconnect) {
        pendingRetry = Option.map(attemptSpan, (previousAttempt) => ({
          previousAttempt,
          failureCount,
          delayMs: 0,
          reason: error.reason,
        }));
        continue;
      }
      // A failed desktop wake probe means the user is returning to a dead
      // transport, so retry after the short stable-session delay rather than
      // the ladder rung. The ladder keeps counting so repeated failures back off.
      const delayMs =
        droppedStableSession || failedWakeProbe === "desktop"
          ? Math.min(STABLE_SESSION_FIRST_RETRY_DELAY_MS, retryDelayMs(failureCount - 1))
          : retryDelayMs(failureCount - 1);
      pendingRetry = Option.map(attemptSpan, (previousAttempt) => ({
        previousAttempt,
        failureCount,
        delayMs,
        reason: error.reason,
      }));
      const failedIntent = yield* Ref.get(intent);
      yield* setState({
        desired: failedIntent.desired,
        network: failedIntent.network,
        phase: "backoff",
        stage: null,
        attempt,
        generation,
        lastFailure: error,
        retryAt: (yield* Clock.currentTimeMillis) + delayMs,
      });
      const applicationActivated = yield* waitForRetrySignal(delayMs);
      if (applicationActivated) {
        resetRetryLadder();
      }
    }
  });

  yield* connectivity.changes.pipe(
    Stream.runForEach((network) =>
      Ref.modify(intent, (current) =>
        current.network === network ? [false, current] : ([true, { ...current, network }] as const),
      ).pipe(
        Effect.flatMap((changed) =>
          changed ? signal({ _tag: "NetworkChanged", network }) : Effect.void,
        ),
      ),
    ),
    Effect.forkScoped,
  );
  yield* wakeups.changes.pipe(
    Stream.runForEach((reason) => signal({ _tag: "Wakeup", reason })),
    Effect.forkScoped,
  );
  yield* run().pipe(Effect.forkScoped);

  const connect = Ref.update(intent, (current) => ({
    ...current,
    desired: true,
  })).pipe(
    Effect.andThen(signal({ _tag: "ConnectRequested" })),
    Effect.withSpan("EnvironmentSupervisor.connect"),
  );

  const disconnect = Ref.update(intent, (current) => ({
    ...current,
    desired: false,
  })).pipe(
    Effect.andThen(signal({ _tag: "DisconnectRequested" })),
    Effect.withSpan("EnvironmentSupervisor.disconnect"),
  );

  const retryNow = Ref.set(resetRetryState, true).pipe(
    Effect.andThen(signal({ _tag: "RetryRequested" })),
    Effect.withSpan("EnvironmentSupervisor.retryNow"),
  );

  yield* Effect.addFinalizer(() => Queue.shutdown(signals).pipe(Effect.andThen(clearLease)));

  return EnvironmentSupervisor.of({
    target,
    state,
    session,
    prepared,
    connect,
    disconnect,
    retryNow,
  });
});
