import { QUOTE_REPLY_SELF_LABEL } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  clearReplyContext,
  readReplyContext,
  setQuoteReply,
  setStatusReplyTag,
} from "./replyContextStore";

describe("replyContextStore", () => {
  it("holds one quote per thread and clears it", () => {
    const quote = {
      messageId: "msg-9",
      label: QUOTE_REPLY_SELF_LABEL,
      text: "my earlier point",
      displayLabel: "You",
    };
    expect(readReplyContext("env:a")).toBeNull();
    setQuoteReply("env:a", quote);
    expect(readReplyContext("env:a")).toEqual({ kind: "quote", quote });
    expect(readReplyContext("env:b")).toBeNull();

    setStatusReplyTag("env:a", { title: "Review", statusId: "review" });
    expect(readReplyContext("env:a")).toEqual({
      kind: "status",
      tag: { title: "Review", statusId: "review" },
    });
    const replaced = { ...quote, messageId: "msg-10" };
    setQuoteReply("env:a", replaced);
    expect(readReplyContext("env:a")).toEqual({ kind: "quote", quote: replaced });

    clearReplyContext("env:a");
    expect(readReplyContext("env:a")).toBeNull();
    clearReplyContext("env:a");
    expect(readReplyContext("env:a")).toBeNull();
  });
});
