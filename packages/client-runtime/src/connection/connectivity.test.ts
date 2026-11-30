import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { settleOffline } from "./connectivity.ts";
import type { NetworkStatus } from "./model.ts";

const makeHarness = Effect.gen(function* () {
  const reports = yield* Queue.unbounded<NetworkStatus>();
  const settled = yield* Queue.unbounded<NetworkStatus>();
  yield* settleOffline(Stream.fromQueue(reports), "2 seconds").pipe(
    Stream.runForEach((status) => Queue.offer(settled, status)),
    Effect.forkScoped,
  );
  // The first report passing through proves the stream is running.
  yield* Queue.offer(reports, "online");
  expect(yield* Queue.take(settled)).toBe("online");
  return { reports, settled };
});

describe("settleOffline", () => {
  it.effect("drops an offline report that is replaced before it settles", () =>
    Effect.gen(function* () {
      const { reports, settled } = yield* makeHarness;

      yield* Queue.offer(reports, "offline");
      yield* TestClock.adjust("1999 millis");
      yield* Queue.offer(reports, "online");
      expect(yield* Queue.take(settled)).toBe("online");
      yield* TestClock.adjust("5 seconds");

      expect(yield* Queue.size(settled)).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect("reports offline once it has lasted", () =>
    Effect.gen(function* () {
      const { reports, settled } = yield* makeHarness;

      yield* Queue.offer(reports, "offline");
      yield* TestClock.adjust("1999 millis");
      expect(yield* Queue.size(settled)).toBe(0);
      yield* TestClock.adjust("1 milli");

      expect(yield* Queue.take(settled)).toBe("offline");
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );
});
