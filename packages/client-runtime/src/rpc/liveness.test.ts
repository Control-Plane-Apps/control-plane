import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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
});
