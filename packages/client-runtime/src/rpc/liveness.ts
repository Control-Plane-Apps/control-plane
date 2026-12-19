import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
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
 * once nothing has arrived for `timeoutMs`.
 */
export const makeSocketLiveness = Effect.fnUntraced(function* (
  inner: Socket.Socket,
  options?: { readonly timeoutMs?: number },
) {
  const timeoutMs = options?.timeoutMs ?? SOCKET_LIVENESS_TIMEOUT_MS;
  const localPongs = yield* Queue.sliding<void>(1);
  let lastInboundAt: number | null = null;

  const isAlive = Effect.map(
    Clock.currentTimeMillis,
    (now) => lastInboundAt !== null && now - lastInboundAt < timeoutMs,
  );
  const markInbound = Effect.map(Clock.currentTimeMillis, (now) => {
    lastInboundAt = now;
  });

  const reader: Socket.Socket["reader"] = Effect.gen(function* () {
    const innerReader = yield* inner.reader;
    // The socket just opened: that is the first sign of life.
    yield* markInbound;
    yield* Queue.clear(localPongs);

    const silenceTimeout = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const remaining = (lastInboundAt ?? now) + timeoutMs - now;
      if (remaining > 0) {
        yield* Effect.sleep(remaining);
      }
      return yield* new Socket.SocketError({
        reason: new Socket.SocketReadError({
          cause: new Error(`No frames received for ${Math.round(timeoutMs / 1000)} seconds.`),
        }),
      });
    });

    return {
      pull: Effect.raceFirst(
        Effect.tap(innerReader.pull, () => markInbound),
        Effect.raceFirst(Effect.as(Queue.take(localPongs), [PONG_FRAME] as const), silenceTimeout),
      ),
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
