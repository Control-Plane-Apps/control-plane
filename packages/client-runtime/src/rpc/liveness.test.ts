import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Socket from "effect/unstable/socket/Socket";

import { makeSocketLiveness } from "./liveness.ts";

type Batch = readonly [string, ...Array<string>];

// Keepalive frames as the JSON serialization writes them.
const PING = '{"_tag":"Ping"}';
const PONG = '{"_tag":"Pong"}';

// The default Effect scheduler runs fibers on setImmediate in Node. The
// package's types do not include Node globals.
const { setImmediate } = globalThis as typeof globalThis & {
  readonly setImmediate: (callback: () => void) => unknown;
};

// Runs `f` after `turns` event loop turns, outside any fiber, the way a
// WebSocket message event arrives.
const afterTurns = (turns: number, f: () => void): void => {
  if (turns === 0) return f();
  setImmediate(() => afterTurns(turns - 1, f));
};

// Lets every fiber the default scheduler has queued run to completion.
const settle = Effect.promise(() => new Promise<void>((resolve) => afterTurns(10, resolve)));

const receiveAroundLocalPong = (frameDelayTurns: number) =>
  Effect.gen(function* () {
    let deliver: ((batch: Effect.Effect<Batch, Socket.SocketError>) => void) | undefined;
    const inner = Socket.make({
      reader: Effect.succeed({
        pull: Effect.callback<Batch, Socket.SocketError>((resume) => {
          deliver = resume;
          return Effect.sync(() => {
            if (deliver === resume) deliver = undefined;
          });
        }),
        upgrade: Socket.SocketUpgradeError.unsupported,
      }),
      writer: Effect.succeed({ write: () => Effect.void, writeAll: () => Effect.void }),
    });
    const liveness = yield* makeSocketLiveness(inner);
    const reader = yield* liveness.socket.reader;
    const writer = yield* liveness.socket.writer;
    const received: Array<string | Uint8Array> = [];
    const loop = yield* Effect.forkChild(
      Effect.forever(Effect.map(reader.pull, (batch) => received.push(...batch))),
    );
    yield* settle;

    // The ping queues a local pong while the server's frame is in flight.
    yield* Effect.forkChild(writer.write(PING));
    yield* Effect.sync(() =>
      afterTurns(frameDelayTurns, () => deliver?.(Effect.succeed(["first"]))),
    );
    yield* settle;
    deliver?.(Effect.succeed(["second"]));
    yield* settle;
    yield* Fiber.interrupt(loop);
    return received.filter((frame) => frame !== PONG);
  }).pipe(Effect.scoped);

describe("makeSocketLiveness", () => {
  it.live("keeps a frame that arrives while a local pong is being delivered", () =>
    Effect.gen(function* () {
      // The overlap depends on scheduler turns, so cover several offsets.
      for (let turns = 0; turns <= 4; turns++) {
        expect(yield* receiveAroundLocalPong(turns)).toEqual(["first", "second"]);
      }
    }),
  );

  /**
   * Reads a socket that goes silent, with a clock that can jump ahead of its
   * timers the way it does for an app that was frozen.
   */
  const silentReader = Effect.fnUntraced(function* (options?: { readonly thawGraceMs: number }) {
    const testClock = yield* Clock.Clock;
    let frozenMs = 0;
    const clock: Clock.Clock = {
      currentTimeMillisUnsafe: () => testClock.currentTimeMillisUnsafe() + frozenMs,
      currentTimeMillis: Effect.map(testClock.currentTimeMillis, (now) => now + frozenMs),
      currentTimeNanosUnsafe: () =>
        testClock.currentTimeNanosUnsafe() + BigInt(frozenMs) * 1_000_000n,
      currentTimeNanos: Effect.map(
        testClock.currentTimeNanos,
        (now) => now + BigInt(frozenMs) * 1_000_000n,
      ),
      // The monotonic clock stands still while the app is frozen.
      monotonicTimeNanosUnsafe: () => testClock.monotonicTimeNanosUnsafe(),
      monotonicTimeNanos: testClock.monotonicTimeNanos,
      sleep: (duration) => testClock.sleep(duration),
    };
    let deliver: ((batch: Effect.Effect<Batch, Socket.SocketError>) => void) | undefined;
    const inner = Socket.make({
      reader: Effect.succeed({
        pull: Effect.callback<Batch, Socket.SocketError>((resume) => {
          deliver = resume;
        }),
        upgrade: Socket.SocketUpgradeError.unsupported,
      }),
      writer: Effect.succeed({ write: () => Effect.void, writeAll: () => Effect.void }),
    });
    const liveness = yield* makeSocketLiveness(inner, options).pipe(
      Effect.provideService(Clock.Clock, clock),
    );
    const reader = yield* liveness.socket.reader.pipe(Effect.provideService(Clock.Clock, clock));
    const loop = yield* Effect.forever(reader.pull).pipe(
      Effect.provideService(Clock.Clock, clock),
      Effect.forkChild,
    );
    yield* Effect.yieldNow;
    return {
      closed: () => loop.pollUnsafe() !== undefined,
      freeze: (ms: number) => {
        frozenMs += ms;
      },
      frame: () => deliver?.(Effect.succeed(["frame"])),
    };
  });

  it.effect("closes at 45 seconds of ordinary silence", () =>
    Effect.gen(function* () {
      const socket = yield* silentReader();
      yield* TestClock.adjust("44999 millis");
      expect(socket.closed()).toBe(false);
      yield* TestClock.adjust("1 milli");
      expect(socket.closed()).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("gives waiting frames five seconds after the app was frozen", () =>
    Effect.gen(function* () {
      const socket = yield* silentReader();
      yield* TestClock.adjust("40 seconds");
      socket.freeze(60_000);
      yield* TestClock.adjust("5 seconds");
      expect(socket.closed()).toBe(false);
      yield* TestClock.adjust("4999 millis");
      expect(socket.closed()).toBe(false);
      yield* TestClock.adjust("1 milli");
      expect(socket.closed()).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the connection when a waiting frame arrives after a freeze", () =>
    Effect.gen(function* () {
      const socket = yield* silentReader();
      yield* TestClock.adjust("40 seconds");
      socket.freeze(60_000);
      yield* TestClock.adjust("5 seconds");
      socket.frame();
      yield* TestClock.adjust("44 seconds");
      expect(socket.closed()).toBe(false);
      yield* TestClock.adjust("1 second");
      expect(socket.closed()).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("closes a dead socket although every timer fires late", () =>
    Effect.gen(function* () {
      const socket = yield* silentReader();
      yield* TestClock.adjust("40 seconds");
      // A hidden tab runs its timers once a minute.
      socket.freeze(55_000);
      yield* TestClock.adjust("5 seconds");
      expect(socket.closed()).toBe(false);
      socket.freeze(55_000);
      yield* TestClock.adjust("5 seconds");
      expect(socket.closed()).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("allows a new grace once a frame arrived", () =>
    Effect.gen(function* () {
      const socket = yield* silentReader();
      yield* TestClock.adjust("40 seconds");
      socket.freeze(60_000);
      yield* TestClock.adjust("5 seconds");
      socket.frame();
      yield* TestClock.adjust("40 seconds");
      socket.freeze(60_000);
      yield* TestClock.adjust("9999 millis");
      expect(socket.closed()).toBe(false);
      yield* TestClock.adjust("1 milli");
      expect(socket.closed()).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("waits as long as the platform asks for after a freeze", () =>
    Effect.gen(function* () {
      const socket = yield* silentReader({ thawGraceMs: 15_000 });
      yield* TestClock.adjust("44 seconds");
      socket.freeze(60_000);
      yield* TestClock.adjust("1 second");
      yield* TestClock.adjust("14999 millis");
      expect(socket.closed()).toBe(false);
      yield* TestClock.adjust("1 milli");
      expect(socket.closed()).toBe(true);
    }).pipe(Effect.scoped),
  );
});
