import { BUILT_IN_BROWSER_PROFILES, INCOGNITO_BROWSER_PROFILE_ID } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("~/hooks/useSettings", () => ({ useClientSettings: vi.fn() }));
vi.mock("./previewBridge", () => ({ previewBridge: null }));

import {
  SEARCH_SUGGESTIONS_DEBOUNCE_MS,
  createSearchSuggestionsRequester,
  isIncognitoBrowserProfile,
  searchSuggestionsLoader,
} from "./searchSuggestions";

function setup(load = vi.fn(async (query: string) => [`${query} one`, `${query} two`])) {
  const onResult = vi.fn();
  const requester = createSearchSuggestionsRequester({ load, onResult });
  return { load, onResult, requester };
}

describe("createSearchSuggestionsRequester", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("waits for typing to pause and only asks for the latest text", async () => {
    const { load, onResult, requester } = setup();
    requester.update("bo");
    await vi.advanceTimersByTimeAsync(SEARCH_SUGGESTIONS_DEBOUNCE_MS - 10);
    requester.update("boi");
    await vi.advanceTimersByTimeAsync(SEARCH_SUGGESTIONS_DEBOUNCE_MS - 10);
    requester.update("boise");
    expect(load).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(SEARCH_SUGGESTIONS_DEBOUNCE_MS);
    expect(load).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledWith("boise");
    expect(onResult).toHaveBeenLastCalledWith(["boise one", "boise two"]);
  });

  it("ignores an answer for text that has since changed", async () => {
    let resolveFirst: (value: string[]) => void = () => {};
    const load = vi
      .fn<(query: string) => Promise<string[]>>()
      .mockImplementationOnce(() => new Promise((resolve) => (resolveFirst = resolve)))
      .mockImplementationOnce(async () => ["boise idaho"]);
    const { onResult, requester } = setup(load);
    requester.update("bois");
    await vi.advanceTimersByTimeAsync(SEARCH_SUGGESTIONS_DEBOUNCE_MS);
    requester.update("boise");
    await vi.advanceTimersByTimeAsync(SEARCH_SUGGESTIONS_DEBOUNCE_MS);
    resolveFirst(["bois stale"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(onResult).toHaveBeenLastCalledWith(["boise idaho"]);
    expect(onResult).not.toHaveBeenCalledWith(["bois stale"]);
  });

  it.each([
    "b",
    " b ",
    "localhost",
    "127.0.0.1:3000",
    "office-1:3000",
    "hometrace.co",
    "https://hometrace.co",
  ])("never asks about %j", async (text) => {
    const { load, onResult, requester } = setup();
    requester.update(text);
    await vi.advanceTimersByTimeAsync(SEARCH_SUGGESTIONS_DEBOUNCE_MS * 2);
    expect(load).not.toHaveBeenCalled();
    expect(onResult.mock.calls.every(([suggestions]) => suggestions.length === 0)).toBe(true);
  });

  it("drops a pending request when the bar stops being typed in", async () => {
    const { load, onResult, requester } = setup();
    requester.update("boise");
    requester.update(null);
    await vi.advanceTimersByTimeAsync(SEARCH_SUGGESTIONS_DEBOUNCE_MS * 2);
    expect(load).not.toHaveBeenCalled();
    expect(onResult).toHaveBeenLastCalledWith([]);
  });

  it("shows nothing when the request fails", async () => {
    const { onResult, requester } = setup(vi.fn(async () => Promise.reject(new Error("offline"))));
    requester.update("boise");
    await vi.advanceTimersByTimeAsync(SEARCH_SUGGESTIONS_DEBOUNCE_MS);
    expect(onResult).toHaveBeenLastCalledWith([]);
  });

  it("keeps at most four suggestions", async () => {
    const { onResult, requester } = setup(vi.fn(async () => ["a1", "a2", "a3", "a4", "a5", "a6"]));
    requester.update("aa");
    await vi.advanceTimersByTimeAsync(SEARCH_SUGGESTIONS_DEBOUNCE_MS);
    expect(onResult).toHaveBeenLastCalledWith(["a1", "a2", "a3", "a4"]);
  });

  it("stops after dispose", async () => {
    const { load, requester } = setup();
    requester.update("boise");
    requester.dispose();
    await vi.advanceTimersByTimeAsync(SEARCH_SUGGESTIONS_DEBOUNCE_MS * 2);
    expect(load).not.toHaveBeenCalled();
  });
});

describe("searchSuggestionsLoader", () => {
  const bridge = { getSearchSuggestions: vi.fn(async () => ["boise weather"]) };

  it("asks the desktop app when the setting is on", async () => {
    const load = searchSuggestionsLoader({ enabled: true, incognito: false, bridge });
    await expect(load?.("boise")).resolves.toEqual(["boise weather"]);
    expect(bridge.getSearchSuggestions).toHaveBeenCalledWith("boise");
  });

  it("has no source when the setting is off, in incognito, or outside the desktop app", () => {
    expect(searchSuggestionsLoader({ enabled: false, incognito: false, bridge })).toBeUndefined();
    expect(searchSuggestionsLoader({ enabled: true, incognito: true, bridge })).toBeUndefined();
    expect(
      searchSuggestionsLoader({ enabled: true, incognito: false, bridge: null }),
    ).toBeUndefined();
  });

  it("recognizes the incognito profile", () => {
    expect(isIncognitoBrowserProfile(BUILT_IN_BROWSER_PROFILES, INCOGNITO_BROWSER_PROFILE_ID)).toBe(
      true,
    );
    expect(isIncognitoBrowserProfile([], INCOGNITO_BROWSER_PROFILE_ID)).toBe(true);
    expect(isIncognitoBrowserProfile(BUILT_IN_BROWSER_PROFILES, "default")).toBe(false);
  });
});
