import { describe, expect, it } from "vite-plus/test";
import { useStatusReplyStore } from "../status/statusReplyStore";
import { clearComposerReply, setComposerReply } from "./composerReplyContext";
import { readQuoteReplyDraft } from "./quoteReplyStore";

describe("composer reply context", () => {
  it("replaces a reply in either direction and clears only the active thread", () => {
    const quote = {
      messageId: "msg",
      label: "your earlier message",
      displayLabel: "Assistant",
      text: "Original",
      excerpt: false,
    };
    const status = { title: "Browser pairing", statusId: "pairing" };
    setComposerReply("other", { kind: "quote", draft: quote });
    setComposerReply("coordinator", { kind: "quote", draft: quote });
    setComposerReply("coordinator", { kind: "status", tag: status });
    expect(readQuoteReplyDraft("coordinator")).toBeNull();
    expect(useStatusReplyStore.getState().tagsByThreadKey.coordinator).toEqual(status);
    setComposerReply("coordinator", { kind: "quote", draft: quote });
    expect(useStatusReplyStore.getState().tagsByThreadKey.coordinator).toBeUndefined();
    expect(readQuoteReplyDraft("coordinator")).toEqual(quote);
    clearComposerReply("coordinator");
    expect(readQuoteReplyDraft("coordinator")).toBeNull();
    expect(readQuoteReplyDraft("other")).toEqual(quote);
    clearComposerReply("other");
  });
});
