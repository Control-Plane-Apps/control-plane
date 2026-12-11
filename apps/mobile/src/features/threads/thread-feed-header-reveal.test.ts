import { describe, expect, it } from "vite-plus/test";

import { threadFeedHeaderVisible } from "./thread-feed-header-reveal";

describe("threadFeedHeaderVisible", () => {
  const base = {
    listMountKey: "env:thread:filled",
    loadedListKey: null,
    expiredListKey: null,
    feedLength: 12,
  };

  it("hides the Assistant overview while the conversation is still positioning", () => {
    expect(threadFeedHeaderVisible(base)).toBe(false);
  });

  it("shows it once the list has revealed its rows", () => {
    expect(threadFeedHeaderVisible({ ...base, loadedListKey: "env:thread:filled" })).toBe(true);
  });

  it("hides it again for a remounted list until that instance loads", () => {
    expect(
      threadFeedHeaderVisible({
        ...base,
        listMountKey: "env:other:filled",
        loadedListKey: "env:thread:filled",
      }),
    ).toBe(false);
  });

  it("never hides it for long when the list does not report a load", () => {
    expect(threadFeedHeaderVisible({ ...base, expiredListKey: "env:thread:filled" })).toBe(true);
  });

  it("shows it at once for an empty conversation, where nothing can scroll it away", () => {
    expect(threadFeedHeaderVisible({ ...base, feedLength: 0 })).toBe(true);
  });
});
