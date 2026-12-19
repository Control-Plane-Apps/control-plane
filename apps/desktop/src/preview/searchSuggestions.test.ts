import { describe, expect, it, vi } from "vite-plus/test";

import {
  fetchSearchSuggestions,
  makeSearchSuggestionsService,
  parseSearchSuggestions,
  searchSuggestionsUrl,
} from "./searchSuggestions.ts";

const okResponse = (body: string, headers: Record<string, string> = {}) =>
  new Response(body, { status: 200, headers });

describe("parseSearchSuggestions", () => {
  it("reads up to four distinct suggestions and drops the typed text", () => {
    const body = JSON.stringify([
      "boise wea",
      [
        "boise weather",
        "Boise Weather",
        "boise wea",
        "boise weather radar",
        "boise weather this weekend",
        "boise weather hourly",
        "boise weather tomorrow",
      ],
    ]);
    expect(parseSearchSuggestions(body, "boise wea")).toEqual([
      "boise weather",
      "boise weather radar",
      "boise weather this weekend",
      "boise weather hourly",
    ]);
  });

  it("returns nothing for malformed payloads", () => {
    expect(parseSearchSuggestions("not json", "bo")).toEqual([]);
    expect(parseSearchSuggestions("{}", "bo")).toEqual([]);
    expect(parseSearchSuggestions('["bo"]', "bo")).toEqual([]);
    expect(parseSearchSuggestions('["bo", "boise"]', "bo")).toEqual([]);
    expect(parseSearchSuggestions("x".repeat(40_000), "bo")).toEqual([]);
  });

  it("skips entries that are not usable strings", () => {
    const body = JSON.stringify(["bo", [1, null, "", "  ", "x".repeat(300), "boise", { a: 1 }]]);
    expect(parseSearchSuggestions(body, "bo")).toEqual(["boise"]);
  });
});

describe("fetchSearchSuggestions", () => {
  it("sends only the query with no credentials or referrer", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
      okResponse(JSON.stringify(["boise wea", ["boise weather"]])),
    );
    await expect(fetchSearchSuggestions(" boise wea ", { fetch })).resolves.toEqual([
      "boise weather",
    ]);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(searchSuggestionsUrl("boise wea"));
    const parsed = new URL(url);
    expect(parsed.origin + parsed.pathname).toBe(
      "https://suggestqueries.google.com/complete/search",
    );
    expect([...parsed.searchParams.keys()].toSorted()).toEqual(["client", "ie", "oe", "q"]);
    expect(parsed.searchParams.get("q")).toBe("boise wea");
    expect(init).toMatchObject({
      method: "GET",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-store",
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([
    "localhost",
    "localhost:3000",
    "127.0.0.1:3000",
    "office-1:3000",
    "hometrace.co",
    "https://example.com/search?q=x",
    "b",
    "  ",
  ])("never sends %j", async (text) => {
    const fetch = vi.fn(async () => okResponse("[]"));
    await expect(fetchSearchSuggestions(text, { fetch })).resolves.toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("returns nothing when the request fails", async () => {
    const rejected = vi.fn(async () => {
      throw new TypeError("network down");
    });
    await expect(fetchSearchSuggestions("boise", { fetch: rejected })).resolves.toEqual([]);
    const notOk = vi.fn(async () => new Response("nope", { status: 503 }));
    await expect(fetchSearchSuggestions("boise", { fetch: notOk })).resolves.toEqual([]);
    const huge = vi.fn(async () =>
      okResponse(JSON.stringify(["boise", ["boise weather"]]), { "content-length": "999999" }),
    );
    await expect(fetchSearchSuggestions("boise", { fetch: huge })).resolves.toEqual([]);
  });
});

describe("makeSearchSuggestionsService", () => {
  it("aborts the previous request from the same window", async () => {
    const signals: AbortSignal[] = [];
    const fetch = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          const signal = init.signal!;
          signals.push(signal);
          signal.addEventListener("abort", () => reject(signal.reason));
          if (signals.length > 1) resolve(okResponse(JSON.stringify(["boise", ["boise idaho"]])));
        }),
    );
    const service = makeSearchSuggestionsService(fetch);
    const stale = service("bois", 1);
    const otherWindow = service("weather", 2);
    const fresh = service("boise", 1);
    await expect(stale).resolves.toEqual([]);
    await expect(fresh).resolves.toEqual(["boise idaho"]);
    expect(signals[0]!.aborted).toBe(true);
    // A request from another window is left alone.
    expect(signals[1]!.aborted).toBe(false);
    void otherWindow;
  });
});
