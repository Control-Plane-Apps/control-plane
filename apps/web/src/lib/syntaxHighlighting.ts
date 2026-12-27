import {
  getSharedHighlighter,
  type DiffsHighlighter,
  type HighlighterTypes,
  type SupportedLanguages,
} from "@pierre/diffs";

import { resolveDiffThemeName } from "./diffRendering";

/**
 * Always highlight with the Oniguruma WASM engine — the JS regex engine can
 * backtrack catastrophically and hang the tokenizing thread. The shared
 * highlighter is a first-caller-wins singleton, so every creation site must
 * pass this value.
 */
export const PREFERRED_HIGHLIGHTER: HighlighterTypes = "shiki-wasm";

export const MAX_HIGHLIGHTER_PROMISE_CACHE_ENTRIES = 64;

const highlighterPromiseCache = new Map<string, Promise<DiffsHighlighter>>();

function setCachedHighlighterPromise(language: string, promise: Promise<DiffsHighlighter>): void {
  if (highlighterPromiseCache.has(language)) {
    highlighterPromiseCache.delete(language);
  } else if (highlighterPromiseCache.size >= MAX_HIGHLIGHTER_PROMISE_CACHE_ENTRIES) {
    const oldestKey = highlighterPromiseCache.keys().next().value;
    if (oldestKey !== undefined) {
      highlighterPromiseCache.delete(oldestKey);
    }
  }
  highlighterPromiseCache.set(language, promise);
}

export function getSyntaxHighlighterPromise(language: string): Promise<DiffsHighlighter> {
  const cached = highlighterPromiseCache.get(language);
  if (cached) {
    // Refresh recency for LRU eviction.
    highlighterPromiseCache.delete(language);
    highlighterPromiseCache.set(language, cached);
    return cached;
  }

  const promise = getSharedHighlighter({
    themes: [resolveDiffThemeName("dark"), resolveDiffThemeName("light")],
    langs: [language as SupportedLanguages],
    preferredHighlighter: PREFERRED_HIGHLIGHTER,
  }).catch((error) => {
    if (language === "text") {
      highlighterPromiseCache.delete(language);
      // "text" itself failed — Shiki cannot initialize at all, surface the error
      throw error;
    }
    // Language not supported by Shiki — fall back to "text"
    return getSyntaxHighlighterPromise("text");
  });
  setCachedHighlighterPromise(language, promise);
  return promise;
}

export function getSyntaxHighlighterPromiseCacheSizeForTests(): number {
  return highlighterPromiseCache.size;
}

export function clearSyntaxHighlighterPromiseCacheForTests(): void {
  highlighterPromiseCache.clear();
}
