import { describe, expect, it } from "vite-plus/test";

import { plusMenuFrame, plusMenuHeight } from "./composerPlusMenuLayout";

const base = {
  windowWidth: 402,
  windowHeight: 874,
  safeTop: 62,
  safeBottom: 34,
  rowCount: 3,
};

describe("plusMenuFrame", () => {
  it("is 24pt padding around 44pt rows 24pt apart", () => {
    expect(plusMenuHeight(3)).toBe(228);
    expect(plusMenuHeight(2)).toBe(160);
  });

  it("centers on the plus and lines up with the composer's left edge", () => {
    const frame = plusMenuFrame({
      ...base,
      anchor: { x: 16, y: 300, height: 44 },
      keyboardHeight: 0,
    });
    expect(frame.top).toBe(322 - 114);
    expect(frame.left).toBe(12);
  });

  it("stays above the open keyboard", () => {
    const frame = plusMenuFrame({
      ...base,
      anchor: { x: 16, y: 488, height: 44 },
      keyboardHeight: 336,
    });
    expect(frame.top + frame.height).toBe(874 - 336 - 8);
  });

  it("stays above the home indicator when the pill sits low", () => {
    const frame = plusMenuFrame({
      ...base,
      anchor: { x: 24, y: 760, height: 44 },
      keyboardHeight: 0,
    });
    expect(frame.top + frame.height).toBe(874 - 34 - 8);
    expect(frame.left).toBe(20);
  });
});
