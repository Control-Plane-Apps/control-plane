import { assert, describe, it } from "@effect/vitest";
import type {
  OrchestrationSessionStatus,
  OrchestrationShellStreamItem,
  OrchestrationThreadShell,
} from "@cp/contracts";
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

describe("makeUnchangedThreadFilter while a session runs", () => {
  const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
  const row = (
    status: OrchestrationSessionStatus | null,
    second: number,
    fields: Partial<OrchestrationThreadShell> = {},
    sessionSecond = 0,
  ): OrchestrationThreadShell =>
    ({
      id: "a",
      title: "One",
      session: status === null ? null : { status, updatedAt: at(sessionSecond) },
      hasPendingApprovals: false,
      hasActionableProposedPlan: false,
      updatedAt: at(second),
      ...fields,
    }) as unknown as OrchestrationThreadShell;
  /** One subscription that starts on a running thread. Returns the rows each update sends. */
  const subscribe = () => {
    const filter = makeUnchangedThreadFilter();
    let sequence = 0;
    const send = (next: OrchestrationThreadShell) =>
      filter([{ kind: "thread-upserted", sequence: ++sequence, thread: next }]).flatMap((item) =>
        item.kind === "thread-upserted" ? [item.thread] : [],
      );
    assert.equal(send(row("running", 1)).length, 1);
    return send;
  };

  it("sends nothing when only the time moved, and every change a client can see", () => {
    const send = subscribe();
    assert.deepStrictEqual(send(row("running", 2)), []);
    assert.deepStrictEqual(send(row("running", 3)), []);
    const changes: ReadonlyArray<Partial<OrchestrationThreadShell>> = [
      { hasPendingApprovals: true },
      { hasActionableProposedPlan: true },
      { title: "Renamed" },
      { planProgress: { step: "Test", completedSteps: 1, totalSteps: 2 } },
    ];
    changes.forEach((fields, index) => {
      const next = row("running", 10 + index, fields);
      assert.deepStrictEqual(send(next), [next]);
      assert.deepStrictEqual(send(row("running", 20 + index, fields)), []);
    });
    // A new turn in the same running session.
    const steered = row("running", 30, {}, 30);
    assert.deepStrictEqual(send(steered), [steered]);
  });

  it.each(["idle", "starting", "ready", "interrupted", "stopped", "error", null] as const)(
    "sends the current time when the session goes from running to %s and back",
    (status) => {
      const send = subscribe();
      assert.deepStrictEqual(send(row("running", 2)), []);
      const ended = row(status, 2);
      assert.deepStrictEqual(send(ended), [ended]);
      assert.deepStrictEqual(send(ended), []);
      const resumed = row("running", 2);
      assert.deepStrictEqual(send(resumed), [resumed]);
      assert.deepStrictEqual(send(row("running", 3)), []);
      const endedAgain = row(status, 3);
      assert.deepStrictEqual(send(endedAgain), [endedAgain]);
    },
  );

  // Clients show a linked agent's finished plan only while the row they hold has
  // exactly the time its home recorded (remoteProjectAgentRow in client-runtime).
  it("still sends a change of the time alone once the turn ended, so a finished plan stays visible", () => {
    const send = subscribe();
    const plan = { hasActionableProposedPlan: true };
    send(row("running", 2, plan));
    let held = send(row("ready", 3, plan)).at(-1);
    // A late token count or checkpoint note moves the stored time, and the home records it.
    const stored = row("ready", 4, plan);
    held = send(stored).at(-1) ?? held;
    assert.equal(held?.updatedAt, stored.updatedAt);
  });

  it("compares each running thread on its own", () => {
    const send = subscribe();
    const other = row("running", 1, { id: "b" as never });
    assert.deepStrictEqual(send(other), [other]);
    assert.deepStrictEqual(send(row("running", 2)), []);
  });
});
