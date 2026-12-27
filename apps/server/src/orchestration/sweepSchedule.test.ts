import { expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";

import { nextSlotDelayMs, repeatOnSlots, SWEEP_OFFSETS } from "./sweepSchedule.ts";

it("skips missed slots and leaves at least half an interval of rest", () => {
  expect(nextSlotDelayMs(0, 0, 60_000)).toBe(60_000);
  expect(nextSlotDelayMs(20_000, 0, 60_000)).toBe(40_000);
  expect(nextSlotDelayMs(50_000, 0, 60_000)).toBe(70_000);
  expect(nextSlotDelayMs(150_000, 0, 60_000)).toBe(30_000);
  // Before the first slot, or after the clock moved back.
  expect(nextSlotDelayMs(0, 40_000, 60_000)).toBe(40_000);
});

it.effect("keeps sweeps that start together apart, however long each takes", () =>
  Effect.gen(function* () {
    const begun: Array<number> = [];
    for (const [index, offset] of Object.values(SWEEP_OFFSETS).entries()) {
      const sweep = Effect.gen(function* () {
        begun.push((yield* Clock.currentTimeMillis) / 1_000);
        yield* Effect.sleep(index * 2_000);
      });
      yield* Effect.forkScoped(repeatOnSlots(sweep, { offset, interval: "1 minute" }));
    }
    yield* TestClock.adjust("3 minutes");
    expect(begun).toEqual([0, 20, 40, 60, 80, 100, 120, 140, 160, 180]);
  }),
);

it.effect("stops waiting for its next slot when the server shuts down", () =>
  Effect.gen(function* () {
    let sweeps = 0;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const sweep = Effect.sync(() => void (sweeps += 1));
        yield* Effect.forkScoped(
          repeatOnSlots(sweep, { offset: "20 seconds", interval: "1 minute" }),
        );
        yield* TestClock.adjust("20 seconds");
        expect(sweeps).toBe(1);
      }),
    );
    yield* TestClock.adjust("10 minutes");
    expect(sweeps).toBe(1);
  }),
);
