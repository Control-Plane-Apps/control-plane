import type { DiffsHighlighter } from "@pierre/diffs";
import { expect, it, vi } from "vite-plus/test";

const { getSharedHighlighter } = vi.hoisted(() => ({
  getSharedHighlighter: vi.fn(),
}));

vi.mock("@pierre/diffs", () => ({
  getSharedHighlighter,
}));

import {
  MAX_HIGHLIGHTER_PROMISE_CACHE_ENTRIES,
  clearSyntaxHighlighterPromiseCacheForTests,
  getSyntaxHighlighterPromise,
  getSyntaxHighlighterPromiseCacheSizeForTests,
} from "./syntaxHighlighting";

it("caches the recovered text highlighter for unsupported languages", async () => {
  const textHighlighter = {} as DiffsHighlighter;
  getSharedHighlighter.mockImplementation(({ langs }: { langs: string[] }) =>
    langs[0] === "text"
      ? Promise.resolve(textHighlighter)
      : Promise.reject(new Error("unsupported language")),
  );

  const first = getSyntaxHighlighterPromise("unsupported-test-language");
  await expect(first).resolves.toBe(textHighlighter);
  const second = getSyntaxHighlighterPromise("unsupported-test-language");

  expect(second).toBe(first);
  expect(getSharedHighlighter).toHaveBeenCalledTimes(2);
});

it("bounds highlighterPromiseCache size with LRU eviction", async () => {
  clearSyntaxHighlighterPromiseCacheForTests();
  const textHighlighter = {} as DiffsHighlighter;
  getSharedHighlighter.mockImplementation(() => Promise.resolve(textHighlighter));

  const total = MAX_HIGHLIGHTER_PROMISE_CACHE_ENTRIES + 20;
  for (let index = 0; index < total; index++) {
    await getSyntaxHighlighterPromise(`lang-${index}`);
  }

  expect(getSyntaxHighlighterPromiseCacheSizeForTests()).toBe(
    MAX_HIGHLIGHTER_PROMISE_CACHE_ENTRIES,
  );
  // Most recently used entry keeps exact promise identity.
  const hot = `lang-${total - 1}`;
  expect(getSyntaxHighlighterPromise(hot)).toBe(getSyntaxHighlighterPromise(hot));
});
