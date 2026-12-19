import { describe, expect, it } from "vite-plus/test";

import { userMessageFolds } from "./userMessageFold.logic";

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
