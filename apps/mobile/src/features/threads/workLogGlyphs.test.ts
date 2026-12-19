import { describe, expect, it } from "vite-plus/test";

import {
  WORK_LOG_GLYPH_SIZE,
  WORK_LOG_GLYPH_STROKE,
  presentationGlyphName,
  toolGroupSummaryGlyphName,
  workRowGlyphName,
} from "./workLogGlyphs";

describe("phone chat row glyphs (Icons board, In a chat)", () => {
  it.each([
    ["read", "read"],
    ["code-search", "search"],
    ["command", "commands"],
    ["edit", "edit"],
    ["search", "web"],
    ["browser", "browser"],
    ["pull-request", "pull-request"],
    ["agent-tool", "agent-messages"],
    ["other", "tools"],
    ["dynamic-tool", "tools"],
    ["tone-tool", "tools"],
    ["mixed", "tools"],
  ] as const)("draws a %s group as %s", (kind, glyph) => {
    expect(toolGroupSummaryGlyphName(kind)).toBe(glyph);
  });

  it("splits Messaged <agent> from questions", () => {
    expect(presentationGlyphName("agent-messages")).toBe("agent-messages");
    expect(presentationGlyphName("message-circle")).toBe("questions");
    expect(workRowGlyphName("message")).toBe("questions");
  });

  it("maps single rows to design glyphs", () => {
    expect(workRowGlyphName("eye")).toBe("read");
    expect(workRowGlyphName("command")).toBe("commands");
    expect(workRowGlyphName("globe")).toBe("web");
    expect(workRowGlyphName("search")).toBe("search");
    expect(workRowGlyphName("computer")).toBe("computer");
    expect(workRowGlyphName("warning")).toBe("problem");
    expect(workRowGlyphName("agent")).toBe("agent-messages");
    for (const tool of ["hammer", "wrench", "zap"] as const) {
      expect(workRowGlyphName(tool)).toBe("tools");
    }
  });

  it("draws an 18pt glyph with a 1.1pt pen", () => {
    expect(WORK_LOG_GLYPH_SIZE).toBe(18);
    expect(WORK_LOG_GLYPH_STROKE).toBeCloseTo(1.467, 2);
  });
});
