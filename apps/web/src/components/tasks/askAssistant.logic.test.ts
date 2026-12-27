import { describe, expect, it } from "vite-plus/test";

import { askPlaceholder, replyFailed } from "./askAssistant.logic";

describe("replyFailed", () => {
  const waiting = { messageId: null, working: false };

  it("is true when the turn errored before any reply", () => {
    expect(replyFailed(waiting, { status: "error" })).toBe(true);
  });

  it("is false while working, after a reply, or without an error", () => {
    expect(replyFailed({ messageId: null, working: true }, { status: "error" })).toBe(false);
    expect(replyFailed({ messageId: "m1" as never, working: false }, { status: "error" })).toBe(
      false,
    );
    expect(replyFailed(waiting, { status: "ready" })).toBe(false);
    expect(replyFailed(null, { status: "error" })).toBe(false);
  });
});

describe("askPlaceholder", () => {
  it("names the range being asked about", () => {
    expect(askPlaceholder("today")).toBe("Ask about today");
    expect(askPlaceholder("upcoming")).toBe("Ask about what's coming up");
  });
});
