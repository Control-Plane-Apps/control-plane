import { describe, expect, it } from "vite-plus/test";

import { meterWindowPhrase, pickMeterProvider, type MeterCandidate } from "./usageMeterPick.ts";

const claude: MeterCandidate = {
  driver: "claudeAgent",
  windows: [
    { kind: "session", remaining: 80 },
    { kind: "weekly", remaining: 41 },
  ],
};
const codex: MeterCandidate = {
  driver: "codex",
  windows: [
    { kind: "session", remaining: 73 },
    { kind: "weekly", remaining: 90 },
  ],
};
const grok: MeterCandidate = { driver: "grok", windows: [{ kind: "weekly", remaining: 96 }] };

describe("pickMeterProvider", () => {
  it("follows the provider with the most tokens in the last 7 days", () => {
    const pick = pickMeterProvider(
      [
        { provider: "claude", totalTokens: 1_000 },
        { provider: "codex", totalTokens: 5_000 },
      ],
      [claude, codex, grok],
    );
    expect(pick).toMatchObject({
      driver: "codex",
      remainingPct: 73,
      windowKind: "session",
      out: false,
      source: "usage",
    });
    expect(pick?.candidate).toBe(codex);
  });

  it("breaks a tie in meter order, Claude first, whatever order the client passes", () => {
    const pick = pickMeterProvider(
      [
        { provider: "codex", totalTokens: 500 },
        { provider: "claude", totalTokens: 500 },
      ],
      [codex, claude],
    );
    expect(pick).toMatchObject({ driver: "claudeAgent", source: "usage" });
  });

  it("falls back to the first provider with limits while usage is loading, empty or failed", () => {
    expect(pickMeterProvider(null, [grok, codex, claude])).toMatchObject({
      driver: "claudeAgent",
      remainingPct: 41,
      windowKind: "weekly",
      source: "fallback",
    });
    expect(pickMeterProvider([], [grok, codex])).toMatchObject({
      driver: "codex",
      source: "fallback",
    });
    expect(
      pickMeterProvider([{ provider: "codex", totalTokens: 0 }], [claude, codex]),
    ).toMatchObject({ driver: "claudeAgent", source: "fallback" });
  });

  it("skips a most-used provider that reports no limits", () => {
    const noLimits: MeterCandidate = { driver: "claudeAgent", windows: [] };
    expect(
      pickMeterProvider(
        [
          { provider: "claude", totalTokens: 9_000 },
          { provider: "grok", totalTokens: 10 },
        ],
        [noLimits, codex, grok],
      ),
    ).toMatchObject({ driver: "grok", remainingPct: 96, source: "usage" });
    expect(
      pickMeterProvider([{ provider: "claude", totalTokens: 9_000 }], [noLimits, codex]),
    ).toMatchObject({ driver: "codex", source: "fallback" });
  });

  it("returns null when no provider reports limits", () => {
    expect(pickMeterProvider([{ provider: "claude", totalTokens: 1 }], [])).toBeNull();
    expect(pickMeterProvider(null, [{ driver: "codex", windows: [] }])).toBeNull();
  });

  it("marks a provider out when the window that runs out first is empty", () => {
    const out: MeterCandidate = {
      driver: "claudeAgent",
      windows: [
        { kind: "session", remaining: 0 },
        { kind: "weekly", remaining: 60 },
      ],
    };
    expect(pickMeterProvider(null, [out])).toMatchObject({
      remainingPct: 0,
      windowKind: "session",
      out: true,
    });
  });

  it("names the window kind that binds: session when it is tighter, weekly otherwise", () => {
    const sessionTight: MeterCandidate = {
      driver: "claudeAgent",
      windows: [
        { kind: "weekly", remaining: 50 },
        { kind: "session", remaining: 12 },
      ],
    };
    expect(pickMeterProvider(null, [sessionTight])?.windowKind).toBe("session");
    expect(pickMeterProvider(null, [claude])?.windowKind).toBe("weekly");
  });
});

describe("meterWindowPhrase", () => {
  it("names the window in plain words", () => {
    expect(meterWindowPhrase("weekly")).toBe("this week");
    expect(meterWindowPhrase("session")).toBe("this session");
    expect(meterWindowPhrase("monthly")).toBe("this month");
    expect(meterWindowPhrase("other")).toBe("");
  });
});
