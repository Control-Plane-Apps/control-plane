import { assert, describe, it } from "@effect/vitest";
import type { OrchestrationShellStreamItem, OrchestrationThreadShell } from "@cp/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { batchShellLiveQueue, makeUnchangedThreadFilter } from "./ShellLiveBatches.ts";

interface Item {
  readonly id: number;
  readonly key?: string;
}

const setup = Effect.gen(function* () {
  const queue = yield* Queue.unbounded<Item>();
  const batches: Array<ReadonlyArray<number>> = [];
  yield* batchShellLiveQueue(queue, {
    maxItems: 512,
    window: Duration.millis(50),
    throttleWindow: Duration.millis(250),
    throttleKey: (item) => item.key,
  }).pipe(
    Stream.runForEach((batch) => Effect.sync(() => batches.push(batch.map((item) => item.id)))),
    Effect.forkScoped,
  );
  yield* Effect.yieldNow;
  // Let the batching fiber observe each step before asserting.
  const settle = Effect.repeat(Effect.yieldNow, { times: 20 });
  const offer = (item: Item) => Queue.offer(queue, item).pipe(Effect.andThen(settle));
  const advance = (ms: number) =>
    TestClock.adjust(Duration.millis(ms)).pipe(Effect.andThen(settle));
  return { batches, offer, advance };
});

describe("batchShellLiveQueue", () => {
  it.effect("emits unthrottled items within the short window", () =>
    Effect.gen(function* () {
      const { batches, offer, advance } = yield* setup;
      yield* offer({ id: 1 });
      yield* offer({ id: 2, key: "thread-a" });
      yield* advance(49);
      assert.deepStrictEqual(batches, []);
      yield* advance(1);
      assert.deepStrictEqual(batches, [[1, 2]]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "sends a streaming thread at most every 250 ms and always flushes its last change",
    () =>
      Effect.gen(function* () {
        const { batches, offer, advance } = yield* setup;
        // Leading edge: a quiet thread goes out within the short window.
        yield* offer({ id: 1, key: "thread-a" });
        yield* advance(50);
        assert.deepStrictEqual(batches, [[1]]);

        // Deltas inside the throttle window wait for it.
        yield* offer({ id: 2, key: "thread-a" });
        yield* advance(50);
        yield* offer({ id: 3, key: "thread-a" });
        yield* advance(100);
        assert.deepStrictEqual(batches, [[1]]);

        yield* advance(99);
        assert.deepStrictEqual(batches, [[1]]);

        // No further input arrives: the trailing change still goes out 250 ms after the last send.
        yield* advance(1);
        assert.deepStrictEqual(batches, [[1], [2, 3]]);
      }).pipe(Effect.scoped),
  );

  it.effect("does not delay other threads or structural items behind a throttled one", () =>
    Effect.gen(function* () {
      const { batches, offer, advance } = yield* setup;
      yield* offer({ id: 1, key: "thread-a" });
      yield* advance(50);
      yield* offer({ id: 2, key: "thread-a" });
      yield* advance(10);
      yield* offer({ id: 3, key: "thread-b" });
      yield* advance(40);
      // The batch closes on the short window once it holds a quiet key, in queue order.
      assert.deepStrictEqual(batches, [[1], [2, 3]]);
    }).pipe(Effect.scoped),
  );
});

const thread = (id: string, title: string) =>
  ({ id, title }) as unknown as OrchestrationThreadShell;
const upsert = (id: string, title: string, sequence: number): OrchestrationShellStreamItem => ({
  kind: "thread-upserted",
  sequence,
  thread: thread(id, title),
});

describe("makeUnchangedThreadFilter", () => {
  it("drops an upsert identical to the last one sent and forgets removed threads", () => {
    const filter = makeUnchangedThreadFilter();
    assert.deepStrictEqual(
      filter([upsert("a", "One", 1), upsert("b", "Two", 2)]).map((item) => item.kind),
      ["thread-upserted", "thread-upserted"],
    );
    assert.deepStrictEqual(filter([upsert("a", "One", 3)]), []);
    assert.deepStrictEqual(filter([upsert("a", "Renamed", 4)]).length, 1);
    const removed: OrchestrationShellStreamItem = {
      kind: "thread-removed",
      sequence: 5,
      threadId: "b" as never,
    };
    assert.deepStrictEqual(filter([removed]), [removed]);
    assert.deepStrictEqual(filter([upsert("b", "Two", 6)]).length, 1);
    filter([
      {
        kind: "snapshot",
        snapshot: {
          snapshotSequence: 7,
          projects: [],
          threads: [],
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      },
    ]);
    assert.equal(filter([upsert("a", "Renamed", 8)]).length, 1);
    assert.deepStrictEqual(filter([{ kind: "synchronized" }]), [{ kind: "synchronized" }]);
  });
});
