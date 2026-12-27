import { describe, expect, it } from "vite-plus/test";

import { buildModelPickerSearchText, scoreModelPickerSearch } from "./modelPickerSearch";

describe("buildModelPickerSearchText", () => {
  it("uses the model's names only", () => {
    expect(buildModelPickerSearchText({ name: "Claude Opus 4.7", shortName: "Opus 4.7" })).toBe(
      "claude opus 4.7 opus 4.7",
    );
  });
});

describe("scoreModelPickerSearch", () => {
  it("matches model names, including multi-token queries", () => {
    expect(scoreModelPickerSearch({ name: "GPT-5.6 Luna" }, "luna")).not.toBeNull();
    expect(scoreModelPickerSearch({ name: "Claude Opus 4.7" }, "opus 4.7")).not.toBeNull();
    expect(
      scoreModelPickerSearch({ name: "Claude Opus 4.7", shortName: "Opus 4.7" }, "opu"),
    ).not.toBeNull();
  });

  it("does not match letters that only appear in order, like a legacy Claude for luna", () => {
    expect(scoreModelPickerSearch({ name: "Claude Sonnet 4 (Legacy)" }, "luna")).toBeNull();
    expect(scoreModelPickerSearch({ name: "Claude Opus 4.7" }, "coplt op")).toBeNull();
  });

  it("rejects results when any query token does not match", () => {
    expect(scoreModelPickerSearch({ name: "GPT-5.6 Luna" }, "luna opus")).toBeNull();
  });

  it("ranks exact and prefix matches ahead of matches inside a word", () => {
    const exact = scoreModelPickerSearch({ name: "Opus 4.7" }, "opus");
    const inside = scoreModelPickerSearch({ name: "Magnum-opus 4.7" }, "opus");
    expect(exact).not.toBeNull();
    expect(inside).not.toBeNull();
    expect(exact!).toBeLessThan(inside!);
  });

  it("gives favorite models a strong enough ranking boost for partial queries", () => {
    const favoriteScore = scoreModelPickerSearch(
      { name: "Claude Opus 4.7", isFavorite: true },
      "opu",
    );
    const nonFavoriteScore = scoreModelPickerSearch({ name: "Opus 4.5" }, "opu");
    expect(favoriteScore).not.toBeNull();
    expect(nonFavoriteScore).not.toBeNull();
    expect(favoriteScore!).toBeLessThan(nonFavoriteScore!);
  });

  it("does not let the favorite boost outrank clearly better textual matches", () => {
    const favoriteScore = scoreModelPickerSearch(
      { name: "Claude Opus 4.7", isFavorite: true },
      "opus 4.7",
    );
    const nonFavoriteExactScore = scoreModelPickerSearch({ name: "Opus 4.7" }, "opus 4.7");
    expect(favoriteScore).not.toBeNull();
    expect(nonFavoriteExactScore).not.toBeNull();
    expect(nonFavoriteExactScore!).toBeLessThan(favoriteScore!);
  });

  it("ignores provider and instance names", () => {
    expect(scoreModelPickerSearch({ name: "GPT-5 Codex" }, "personal")).toBeNull();
    expect(scoreModelPickerSearch({ name: "Claude Opus 4.7" }, "copilot")).toBeNull();
  });
});
