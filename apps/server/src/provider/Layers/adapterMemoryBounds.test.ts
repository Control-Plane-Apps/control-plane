import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import {
  DEFAULT_MAX_RETAINED_PROMPT_BLOCKS,
  DEFAULT_MAX_RETAINED_TURN_TEXT_CHARS,
  addBoundedSetEntry,
  makeKeyedSemaphore,
  pushBoundedTurn,
  pushBoundedTurnItem,
  setBoundedMapEntry,
  slimAcpPromptTurnItem,
} from "./adapterMemoryBounds.ts";

it.effect("keyed semaphore serializes same-key work and evicts idle keys", () =>
  Effect.gen(function* () {
    const locks = makeKeyedSemaphore<string>();
    const firstEntered = yield* Deferred.make<void>();
    const releaseFirst = yield* Deferred.make<void>();
    const order: Array<string> = [];

    const first = yield* locks
      .withPermit(
        "thread-1",
        Effect.gen(function* () {
          order.push("first-start");
          yield* Deferred.succeed(firstEntered, undefined);
          yield* Deferred.await(releaseFirst);
          order.push("first-end");
        }),
      )
      .pipe(Effect.forkChild);

    yield* Deferred.await(firstEntered);
    assert.strictEqual(locks.size(), 1);

    const second = yield* locks
      .withPermit(
        "thread-1",
        Effect.sync(() => {
          order.push("second");
        }),
      )
      .pipe(Effect.forkChild);

    // Different key executes concurrently without waiting for thread-1.
    yield* locks.withPermit(
      "thread-2",
      Effect.sync(() => {
        order.push("other-thread");
      }),
    );
    assert.strictEqual(locks.size(), 1);

    yield* Deferred.succeed(releaseFirst, undefined);
    yield* Fiber.join(first);
    yield* Fiber.join(second);

    assert.deepStrictEqual(order, ["first-start", "other-thread", "first-end", "second"]);
    assert.strictEqual(locks.size(), 0);
  }),
);

it.effect("keyed semaphore cleans up keys across failures, interrupts, and many sessions", () =>
  Effect.gen(function* () {
    const locks = makeKeyedSemaphore<string>();

    const failed = yield* locks.withPermit("fail-key", Effect.fail("boom")).pipe(Effect.exit);
    assert.strictEqual(failed._tag, "Failure");
    assert.strictEqual(locks.size(), 0);

    const entered = yield* Deferred.make<void>();
    const blocked = yield* locks
      .withPermit(
        "interrupt-key",
        Effect.gen(function* () {
          yield* Deferred.succeed(entered, undefined);
          return yield* Effect.never;
        }),
      )
      .pipe(Effect.forkChild);
    yield* Deferred.await(entered);
    assert.strictEqual(locks.size(), 1);
    yield* Fiber.interrupt(blocked);
    assert.strictEqual(locks.size(), 0);

    for (let index = 0; index < 500; index += 1) {
      yield* locks.withPermit(`session-${index}`, Effect.void);
    }
    assert.strictEqual(locks.size(), 0);
  }),
);

it.effect("bounded map and set helpers evict LRU entries while respecting protected entries", () =>
  Effect.sync(() => {
    const map = new Map<string, { readonly live: boolean }>();
    setBoundedMapEntry(map, "live-1", { live: true }, 2, (_k, v) => !v.live);
    setBoundedMapEntry(map, "done-1", { live: false }, 2, (_k, v) => !v.live);
    setBoundedMapEntry(map, "done-2", { live: false }, 2, (_k, v) => !v.live);
    assert.deepStrictEqual([...map.keys()], ["live-1", "done-2"]);

    // Refresh done-2, then add done-3: done-2 becomes oldest evictable and is evicted.
    setBoundedMapEntry(map, "done-3", { live: false }, 2, (_k, v) => !v.live);
    assert.deepStrictEqual([...map.keys()], ["live-1", "done-3"]);

    const set = new Set<string>();
    addBoundedSetEntry(set, "root", 2, (value) => value !== "root");
    addBoundedSetEntry(set, "child-1", 2, (value) => value !== "root");
    addBoundedSetEntry(set, "child-2", 2, (value) => value !== "root");
    assert.deepStrictEqual([...set], ["root", "child-2"]);

    const turns: Array<number> = [];
    for (let index = 0; index < 25; index += 1) {
      pushBoundedTurn(turns, index, 4);
    }
    assert.deepStrictEqual(turns, [21, 22, 23, 24]);

    const items: Array<number> = [];
    for (let index = 0; index < 10; index += 1) {
      pushBoundedTurnItem(items, index, 3);
    }
    assert.deepStrictEqual(items, [7, 8, 9]);
  }),
);

it.effect("slimAcpPromptTurnItem keeps short text verbatim and strips large binary payloads", () =>
  Effect.sync(() => {
    const hugeText = "x".repeat(DEFAULT_MAX_RETAINED_TURN_TEXT_CHARS + 500);
    const hugeImageBase64 = "A".repeat(100_000);
    const slim = slimAcpPromptTurnItem(
      [
        { type: "text", text: "short prompt" },
        { type: "text", text: hugeText },
        { type: "image", mimeType: "image/png", data: hugeImageBase64 },
        {
          type: "resource",
          resource: {
            uri: "file:///tmp/blob.bin",
            mimeType: "application/octet-stream",
            blob: hugeImageBase64,
          },
        },
        ...Array.from({ length: DEFAULT_MAX_RETAINED_PROMPT_BLOCKS + 5 }, (_, index) => ({
          type: "text" as const,
          text: `extra-${index}`,
        })),
      ],
      { stopReason: "end_turn" },
    );

    assert.strictEqual(slim.prompt.length, DEFAULT_MAX_RETAINED_PROMPT_BLOCKS);
    assert.deepStrictEqual(slim.prompt[0], { type: "text", text: "short prompt" });
    assert.deepStrictEqual(slim.prompt[1], {
      type: "text",
      text: `${"x".repeat(DEFAULT_MAX_RETAINED_TURN_TEXT_CHARS)}...`,
    });
    assert.deepStrictEqual(slim.prompt[2], { type: "image", mimeType: "image/png" });
    assert.deepStrictEqual(slim.prompt[3], {
      type: "resource",
      resource: { uri: "file:///tmp/blob.bin", mimeType: "application/octet-stream" },
    });
    assert.deepStrictEqual(slim.result, { stopReason: "end_turn" });
  }),
);
