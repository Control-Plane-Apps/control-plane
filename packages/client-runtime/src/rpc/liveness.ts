import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Socket from "effect/unstable/socket/Socket";

/**
 * How long a connected socket may go without receiving any frame before it is
 * treated as dead. A busy server can take well over the RPC client's built-in
 * ping window (three missed 5 s pongs) to answer, for example while it writes a
 * large snapshot ahead of the pong, and tearing the session down then only adds
 * a full resync to the load that caused the stall.
 */
export const SOCKET_LIVENESS_TIMEOUT_MS = 45_000;

// A deadline noticed this late means the whole app was frozen (a suspended
// phone, a sleeping laptop), so frames may be waiting that nobody could read.
const FROZEN_AFTER_MS = 2_000;
const DEFAULT_THAW_GRACE_MS = 5_000;

// The RPC protocol's keepalive frames under the JSON serialization this
// runtime uses (`RpcSerialization.layerJson`).
const PING_FRAME = JSON.stringify({ _tag: "Ping" });
const PONG_FRAME = JSON.stringify({ _tag: "Pong" });

export interface SocketLiveness {
  readonly socket: Socket.Socket;
  /** Clock time of the last frame received on the current connection. */
  readonly lastInboundAt: Effect.Effect<number | null>;
}

/**
 * Wraps a socket so that any inbound frame counts as liveness.
 *
 * The RPC client closes its socket after three unanswered pings, counting only
 * pong frames. This wrapper answers each ping with a local pong while the
 * server has sent anything within `timeoutMs`, still forwards the real ping so
 * an idle connection keeps producing traffic, and fails the read side itself
 * once nothing has arrived for `timeoutMs`. After the app itself was frozen past
 * that point, waiting frames get `thawGraceMs` to arrive first. That happens once
 * per silence: slowed timers in a hidden tab look like a freeze every time, and
 * would otherwise keep a dead socket open for ever.
 */
export const makeSocketLiveness = Effect.fnUntraced(function* (
  inner: Socket.Socket,
  options?: { readonly timeoutMs?: number; readonly thawGraceMs?: number | undefined },
) {
  const timeoutMs = options?.timeoutMs ?? SOCKET_LIVENESS_TIMEOUT_MS;
  const thawGraceMs = options?.thawGraceMs ?? DEFAULT_THAW_GRACE_MS;
  const localPongs = yield* Queue.sliding<void>(1);
  let lastInboundAt: number | null = null;
  let silentAt = 0;
  let graceUsed = false;

  /** Time left before the connection counts as silent, zero or less once it does. */
  const remainingMs = Effect.map(Clock.currentTimeMillis, (now) => {
    if (!graceUsed && now - silentAt > FROZEN_AFTER_MS) {
      graceUsed = true;
      silentAt = now + thawGraceMs;
    }
    return silentAt - now;
  });
  const isAlive = Effect.map(remainingMs, (remaining) => lastInboundAt !== null && remaining > 0);
  const markInbound = Effect.map(Clock.currentTimeMillis, (now) => {
    lastInboundAt = now;
    silentAt = now + timeoutMs;
    graceUsed = false;
  });

  const reader: Socket.Socket["reader"] = Effect.gen(function* () {
    const innerReader = yield* inner.reader;
    // The socket just opened: that is the first sign of life.
    yield* markInbound;
    yield* Queue.clear(localPongs);

    const silenceTimeout = Effect.gen(function* () {
      for (;;) {
        const remaining = yield* remainingMs;
        if (remaining <= 0) break;
        yield* Effect.sleep(remaining);
      }
      return yield* new Socket.SocketError({
        reason: new Socket.SocketReadError({
          cause: new Error(`No frames received for ${Math.round(timeoutMs / 1000)} seconds.`),
        }),
      });
    });

    // The inner pull runs in its own fiber that outlives a lost race. Racing
    // the inner pull directly would interrupt it, and a batch it had already
    // taken off the socket in the same tick as a local pong would be dropped.
    // Instead a pending pull is kept until its batch has been returned.
    const scope = yield* Effect.scope;
    let pending: Fiber.Fiber<Effect.Success<Socket.Reader["pull"]>, Socket.SocketError> | undefined;
    const pull = Effect.gen(function* () {
      if (pending === undefined) {
        pending = yield* Effect.forkIn(
          Effect.tap(innerReader.pull, () => markInbound),
          scope,
        );
      }
      const fiber = pending;
      const result = yield* Effect.raceFirst(
        Effect.map(Fiber.join(fiber), (chunk) => ({ chunk, fromSocket: true as const })),
        Effect.raceFirst(
          Effect.as(Queue.take(localPongs), {
            chunk: [PONG_FRAME] as const,
            fromSocket: false as const,
          }),
          silenceTimeout,
        ),
      );
      if (result.fromSocket && pending === fiber) pending = undefined;
      return result.chunk;
    });

    return {
      pull,
      upgrade: innerReader.upgrade,
    } satisfies Socket.Reader;
  });

  const writer: Socket.Socket["writer"] = Effect.map(inner.writer, (innerWriter) => ({
    write: (chunk) =>
      chunk === PING_FRAME
        ? innerWriter.write(chunk).pipe(
            Effect.andThen(isAlive),
            Effect.flatMap((alive) => (alive ? Queue.offer(localPongs, undefined) : Effect.void)),
            Effect.asVoid,
          )
        : innerWriter.write(chunk),
    writeAll: innerWriter.writeAll,
  }));

  return {
    socket: Socket.make({ reader, writer }),
    lastInboundAt: Effect.sync(() => lastInboundAt),
  } satisfies SocketLiveness;
});
