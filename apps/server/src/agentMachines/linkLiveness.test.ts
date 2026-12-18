import { describe, expect, it } from "@effect/vitest";

import {
  ANSWERS_TO_UP,
  LINK_UP,
  MISSES_TO_DOWN,
  classifyMiss,
  localStallMs,
  observeLink,
  type LinkObservation,
} from "./linkLiveness.ts";

const run = (observations: ReadonlyArray<LinkObservation>) =>
  observations.reduce(observeLink, LINK_UP);

describe("observeLink", () => {
  it("goes down only after consecutive misses", () => {
    expect(run(Array(MISSES_TO_DOWN - 1).fill("missed")).down).toBe(false);
    expect(run(Array(MISSES_TO_DOWN).fill("missed")).down).toBe(true);
    // An answer between misses starts the count again.
    expect(run(["missed", "missed", "answered", "missed", "missed"]).down).toBe(false);
  });

  it("ignores inconclusive calls in both directions", () => {
    expect(run(["missed", "missed", "inconclusive", "inconclusive"]).misses).toBe(2);
    const down = run(Array(MISSES_TO_DOWN).fill("missed"));
    expect(observeLink(down, "inconclusive")).toBe(down);
  });

  it("needs consecutive answers to come back up", () => {
    const down = run(Array(MISSES_TO_DOWN).fill("missed"));
    expect(observeLink(down, "answered").down).toBe(ANSWERS_TO_UP > 1);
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

describe("localStallMs", () => {
  it("measures a synchronous block of this event loop", async () => {
    const before = localStallMs();
    const until = performance.now() + 300;
    while (performance.now() < until) {
      // Block the loop, as a long synchronous SQLite call would.
    }
    expect(localStallMs() - before).toBeGreaterThanOrEqual(150);
    // Once the sampler catches up, the stall it recorded stays counted.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(localStallMs() - before).toBeGreaterThanOrEqual(150);
  });
});
