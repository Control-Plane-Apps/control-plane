import { describe, expect, it } from "vite-plus/test";

import { resolveBrowserAddress } from "@t3tools/shared/browserAddress";

import { buildAddressSuggestions, splitMatch } from "./addressSuggestions";
import { appendAskText, splitCompletion, withSearchSuggestions } from "./addressSuggestions";

const history = [
  { url: "http://localhost:3000/settings/booking", title: "Booking settings" },
  { url: "https://github.com/acme/app/pull/12", title: "Booking and quotes, pull request" },
  { url: "https://weather.gov/boise", title: "Boise weather, 7 day forecast" },
];

describe("buildAddressSuggestions", () => {
  it("orders the typed search first, then history matches, then Ask", () => {
    const rows = buildAddressSuggestions({ text: "book", engine: "google", history });
    expect(rows.map((row) => row.kind)).toEqual(["typed", "history", "history", "ask"]);
    expect(rows[0]).toMatchObject({ kind: "typed", text: "book", hint: "Google" });
    expect(rows.at(-1)).toEqual({ kind: "ask", text: "book" });
  });

  it("puts bookmark matches between the typed row and history", () => {
    const rows = buildAddressSuggestions({
      text: "boise",
      engine: "duckduckgo",
      history,
      bookmarks: [{ url: "https://weather.gov/boise", title: "Boise forecast" }],
    });
    expect(rows.map((row) => row.kind)).toEqual(["typed", "bookmark", "ask"]);
    expect(rows[0]).toMatchObject({ hint: "DuckDuckGo" });
  });

  it("labels a site as Open and does not repeat it from history", () => {
    const rows = buildAddressSuggestions({
      text: "localhost:3000/settings/booking",
      engine: "google",
      history,
    });
    expect(rows[0]).toMatchObject({ kind: "typed", hint: "Open" });
    expect(rows.filter((row) => row.kind === "history")).toHaveLength(0);
  });

  it("shows nothing for blank text", () => {
    expect(buildAddressSuggestions({ text: "  ", engine: "google", history })).toEqual([]);
  });
});

describe("splitMatch", () => {
  it("finds the typed text regardless of case", () => {
    expect(splitMatch("Booking page", "book")).toEqual({
      before: "",
      match: "Book",
      after: "ing page",
    });
  });
});

describe("withSearchSuggestions", () => {
  it("puts at most four suggestions between the typed search and saved pages", () => {
    const rows = withSearchSuggestions(
      buildAddressSuggestions({
        text: "boise wea",
        engine: "google",
        history,
        bookmarks: [{ url: "https://example.com/boise-wea", title: "Boise wea bookmark" }],
      }),
      [
        "boise weather",
        "Boise Wea",
        "boise weather radar",
        "boise weather hourly",
        "boise w 4",
        "boise w 5",
      ],
    );
    expect(rows.map((row) => row.kind)).toEqual([
      "typed",
      "search",
      "search",
      "search",
      "search",
      "bookmark",
      "history",
      "ask",
    ]);
    expect(rows.filter((row) => row.kind === "search").map((row) => row.text)).toEqual([
      "boise weather",
      "boise weather radar",
      "boise weather hourly",
      "boise w 4",
    ]);
  });

  it("adds nothing when the typed text opens as a site or there are no suggestions", () => {
    const site = buildAddressSuggestions({ text: "hometrace.co", engine: "google", history });
    expect(withSearchSuggestions(site, ["hometrace.com"])).toEqual(site);
    const search = buildAddressSuggestions({ text: "boise", engine: "google", history });
    expect(withSearchSuggestions(search, [])).toEqual(search);
  });

  it("keeps the suggestion text as is, so picking it follows the address rules and engine", () => {
    const rows = withSearchSuggestions(
      buildAddressSuggestions({ text: "boise", engine: "duckduckgo", history: [] }),
      ["boise weather", "boise.gov"],
    );
    const picked = rows.flatMap((row) =>
      row.kind === "search" ? [resolveBrowserAddress(row.text, "duckduckgo")] : [],
    );
    expect(picked).toEqual([
      {
        _tag: "Search",
        url: "https://duckduckgo.com/?q=boise%20weather",
        query: "boise weather",
      },
      { _tag: "Open", url: "https://boise.gov/" },
    ]);
  });
});

describe("splitCompletion", () => {
  it("separates the typed prefix from the completion", () => {
    expect(splitCompletion("Boise weather", "boise wea")).toEqual({
      prefix: "Boise wea",
      completion: "ther",
    });
    expect(splitCompletion("weather in boise", "boise")).toEqual({
      prefix: "weather in boise",
      completion: "",
    });
  });
});

describe("appendAskText", () => {
  it("starts an empty draft with the asked text", () => {
    expect(appendAskText("", "book")).toBe("book");
    expect(appendAskText("  \n ", "book")).toBe("book");
  });

  it("follows a draft after one space", () => {
    expect(appendAskText("Look at", "book")).toBe("Look at book");
    expect(appendAskText("Look at   ", "book")).toBe("Look at book");
  });

  it("starts a new line when the draft ends a line, without a blank line", () => {
    expect(appendAskText("First idea\n", "book")).toBe("First idea\nbook");
    expect(appendAskText("First idea\n\n  ", "book")).toBe("First idea\nbook");
  });
});
