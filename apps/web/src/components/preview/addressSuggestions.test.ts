import { describe, expect, it } from "vite-plus/test";

import { buildAddressSuggestions, splitMatch } from "./addressSuggestions";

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
