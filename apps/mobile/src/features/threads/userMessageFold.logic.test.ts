import { describe, expect, it } from "vite-plus/test";

import {
  nextUserMessageFoldMeasurement,
  userMessageFolds,
  type UserMessageFoldMeasurement,
} from "./userMessageFold.logic";

describe("userMessageFolds", () => {
  it("keeps messages of up to 6 lines whole", () => {
    expect(userMessageFolds(25 * 6, 25, 6)).toBe(false);
    expect(userMessageFolds(25 * 6 + 8, 25, 6)).toBe(false);
  });

  it("folds a 7 line message", () => {
    expect(userMessageFolds(25 * 7, 25, 6)).toBe(true);
  });

  it("does not fold before the first measurement", () => {
    expect(userMessageFolds(0, 25, 6)).toBe(false);
    expect(userMessageFolds(400, 0, 6)).toBe(false);
  });
});

describe("nextUserMessageFoldMeasurement", () => {
  const lineHeight = 22;
  const foldLines = 6;
  const foldLimit = lineHeight * foldLines;

  it("does not oscillate when Yoga clamps the inner view to maxHeight while clipped", () => {
    const key = `${lineHeight}:280:long-message`;
    const naturalHeight = lineHeight * 10;
    let state: UserMessageFoldMeasurement = { key, height: 0 };

    // Simulate repeated layout passes: unclipped measures full height, clipped clamps to foldLimit.
    for (let pass = 0; pass < 10; pass += 1) {
      const folds = userMessageFolds(state.height, lineHeight, foldLines);
      const clipped = folds;
      const measuredHeight = clipped ? foldLimit : naturalHeight;
      const next = nextUserMessageFoldMeasurement(state, { key, measuredHeight, clipped });

      if (pass === 0) {
        expect(next.height).toBe(naturalHeight);
        expect(userMessageFolds(next.height, lineHeight, foldLines)).toBe(true);
      } else {
        // Every clamped pass must be a no-op returning the exact same state object.
        expect(next).toBe(state);
        expect(userMessageFolds(next.height, lineHeight, foldLines)).toBe(true);
      }
      state = next;
    }
  });

  it("ignores a stale clamped onLayout arriving right after Show more opens", () => {
    const key = `${lineHeight}:280:long-message`;
    const folded: UserMessageFoldMeasurement = { key, height: lineHeight * 10 };

    const afterStaleClampedEvent = nextUserMessageFoldMeasurement(folded, {
      key,
      measuredHeight: foldLimit,
      clipped: false,
    });
    expect(afterStaleClampedEvent).toBe(folded);
    expect(userMessageFolds(afterStaleClampedEvent.height, lineHeight, foldLines)).toBe(true);
  });

  it("re-measures cleanly when the reset key changes (width, font size, or text edit)", () => {
    const portraitKey = `${lineHeight}:280:message`;
    const landscapeKey = `${lineHeight}:520:message`;
    const portraitFolded: UserMessageFoldMeasurement = { key: portraitKey, height: lineHeight * 8 };

    const landscapeMeasured = nextUserMessageFoldMeasurement(portraitFolded, {
      key: landscapeKey,
      measuredHeight: lineHeight * 4,
      clipped: false,
    });
    expect(landscapeMeasured).toEqual({ key: landscapeKey, height: lineHeight * 4 });
    expect(userMessageFolds(landscapeMeasured.height, lineHeight, foldLines)).toBe(false);
  });

  it("ignores zero or non-finite heights", () => {
    const key = `${lineHeight}:280:message`;
    const current: UserMessageFoldMeasurement = { key, height: lineHeight * 8 };
    expect(
      nextUserMessageFoldMeasurement(current, { key, measuredHeight: 0, clipped: false }),
    ).toBe(current);
    expect(
      nextUserMessageFoldMeasurement(current, { key, measuredHeight: Number.NaN, clipped: false }),
    ).toBe(current);
  });
});
