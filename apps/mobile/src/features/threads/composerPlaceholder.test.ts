import { describe, expect, it } from "vite-plus/test";

import { chatComposerPlaceholder } from "./composerPlaceholder";

const message = { type: "message", id: "m1" };
const thinking = { type: "thinking", id: "t1" };

describe("chatComposerPlaceholder", () => {
  it("asks anything in a new chat", () => {
    expect(chatComposerPlaceholder([])).toBe("Ask anything");
    expect(chatComposerPlaceholder([thinking])).toBe("Ask anything");
  });

  it("says Send a message once the chat has messages", () => {
    expect(chatComposerPlaceholder([message])).toBe("Send a message");
  });
});
