import { describe, expect, it } from "vite-plus/test";

import { decisionDeckView } from "./makeDecisions.logic";

const keyOf = (item: string) => item;

describe("decisionDeckView", () => {
  it("starts at the first open decision", () => {
    expect(
      decisionDeckView({ items: ["a", "b", "c"], keyOf, done: new Set(), answeredHere: 0 }),
    ).toEqual({ current: "a", position: 1, total: 3 });
  });

  it("advances to the next one after an answer, keeping the run's count", () => {
    expect(
      decisionDeckView({ items: ["a", "b", "c"], keyOf, done: new Set(["a"]), answeredHere: 1 }),
    ).toEqual({ current: "b", position: 2, total: 3 });
    // The coordinator cleared "a": the list shrank but the place holds.
    expect(
      decisionDeckView({ items: ["b", "c"], keyOf, done: new Set(["a"]), answeredHere: 1 }),
    ).toEqual({ current: "b", position: 2, total: 3 });
  });

  it("has nothing left after the last answer", () => {
    expect(
      decisionDeckView({ items: ["a"], keyOf, done: new Set(["a"]), answeredHere: 1 }).current,
    ).toBeNull();
  });
});
