import * as NodeCrypto from "node:crypto";

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import {
  ANSWERS_TO_UP,
  LOCAL_STALL_INCONCLUSIVE_MS,
  LINK_UP,
  MISSES_TO_DOWN,
  MISS_SPACING_MS,
  classifyMiss,
  observeLink,
  startLocalStallMeter,
  type LinkObservation,
} from "./linkLiveness.ts";

/** One observation per poll interval. */
const run = (observations: ReadonlyArray<LinkObservation>) =>
  observations.reduce(
    (state, observation, i) => observeLink(state, observation, i * MISS_SPACING_MS),
    LINK_UP,
  );

describe("observeLink", () => {
  it("goes down only after consecutive misses", () => {
    expect(run(Array(MISSES_TO_DOWN - 1).fill("missed")).down).toBe(false);
    expect(run(Array(MISSES_TO_DOWN).fill("missed")).down).toBe(true);
    // An answer between misses starts the count again.
    expect(run(["missed", "missed", "answered", "missed", "missed"]).down).toBe(false);
  });

  it("counts concurrent failures of one network blip as one miss", () => {
    let state = LINK_UP;
    for (let i = 0; i < 5; i++) state = observeLink(state, "missed", 10_000 + i * 10);
    expect(state).toMatchObject({ down: false, misses: 1 });
    state = observeLink(state, "missed", 10_000 + MISS_SPACING_MS);
    state = observeLink(state, "missed", 10_000 + 2 * MISS_SPACING_MS);
    expect(state.down).toBe(true);
  });

  it("ignores inconclusive calls in both directions", () => {
    expect(run(["missed", "missed", "inconclusive", "inconclusive"]).misses).toBe(2);
    const down = run(Array(MISSES_TO_DOWN).fill("missed"));
    expect(observeLink(down, "inconclusive", 60_000)).toBe(down);
  });

  it("needs consecutive answers to come back up", () => {
    const down = run(Array(MISSES_TO_DOWN).fill("missed"));
    expect(observeLink(down, "answered", 60_000).down).toBe(ANSWERS_TO_UP > 1);
    expect(
      run([...Array(MISSES_TO_DOWN).fill("missed"), "answered", "missed", "answered"]).down,
    ).toBe(true);
    expect(
      run([...Array(MISSES_TO_DOWN).fill("missed"), ...Array(ANSWERS_TO_UP).fill("answered")]),
    ).toEqual(LINK_UP);
  });
});

describe("classifyMiss", () => {
  it("does not charge a timeout to the peer when this machine stalled", () => {
    expect(classifyMiss("timeout", 3_500)).toBe("inconclusive");
    expect(classifyMiss("timeout", 20)).toBe("missed");
    // A refused connection is the peer's state, whatever this machine did meanwhile.
    expect(classifyMiss("unreachable", 3_500)).toBe("missed");
  });
});

describe("startLocalStallMeter", () => {
  it.live("measures a synchronous block of this event loop", () =>
    Effect.gen(function* () {
      const localStallMs = yield* startLocalStallMeter;
      const before = localStallMs();
      yield* Effect.sync(() => {
        const until = performance.now() + 300;
        while (performance.now() < until) {
          // Block the loop, as a long synchronous SQLite call would.
        }
      });
      expect(localStallMs() - before).toBeGreaterThanOrEqual(150);
      // Once the sampler catches up, the stall it recorded stays counted.
      yield* Effect.sleep(150);
      expect(localStallMs() - before).toBeGreaterThanOrEqual(150);
    }),
  );

  it.live("counts a saturated thread pool while the event loop stays free", () =>
    Effect.gen(function* () {
      const localStallMs = yield* startLocalStallMeter;
      yield* Effect.sleep(250);
      // Occupy every libuv pool thread for over a second, as slow DNS or a stalled disk would.
      const probe = performance.now();
      NodeCrypto.pbkdf2Sync("x", "y", 20_000, 64, "sha512");
      const iterations = Math.ceil((20_000 * 2_500) / Math.max(1, performance.now() - probe));
      const threads = Number(process.env.UV_THREADPOOL_SIZE ?? 4);
      const before = localStallMs();
      const startedAt = performance.now();
      const loopLate: number[] = [];
      let last = performance.now();
      const ticker = yield* Effect.sleep(50).pipe(
        Effect.andThen(
          Effect.sync(() => {
            const at = performance.now();
            loopLate.push(at - last - 50);
            last = at;
          }),
        ),
        Effect.forever,
        Effect.forkScoped,
      );
      yield* Effect.all(
        Array.from({ length: threads }, () =>
          Effect.callback<void>((resume) => {
            NodeCrypto.pbkdf2("x", "y", iterations, 64, "sha512", () => resume(Effect.void));
          }),
        ),
        { concurrency: "unbounded" },
      );
      yield* Fiber.interrupt(ticker);
      const saturatedMs = performance.now() - startedAt;
      expect(saturatedMs).toBeGreaterThanOrEqual(LOCAL_STALL_INCONCLUSIVE_MS);
      expect(Math.max(...loopLate)).toBeLessThan(200);
      // The probe waits behind the busy threads for nearly the whole time.
      expect(localStallMs() - before).toBeGreaterThanOrEqual(saturatedMs - 300);
    }),
  );
});
