import { parseStatusReply, QUOTE_REPLY_SELF_LABEL } from "@cp/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  appendComposerDraftAttachments,
  getComposerDraftSnapshot,
  setComposerDraftText,
} from "../../state/use-composer-drafts";
import { statusReplyTagFor, applyStatusReplyTag } from "../status/projectStatus.logic";

import {
  clearReplyContext,
  readReplyContext,
  setQuoteReply,
  setStatusAskIfEmpty,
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

describe("typing with a different Status line open", () => {
  const askB = statusReplyTagFor({ id: "b", title: "Photos" }, "ask");

  it("preserves a versioned answer even before its first character", () => {
    const key = "linked:coordinator";
    const openedAt = "2026-12-21T10:00:00.000Z";
    const tag = statusReplyTagFor(
      {
        id: "a",
        title: "Release",
        decision: { openedAt, question: "Ready?", recommendation: "Wait" },
      },
      "answer",
    );
    setStatusReplyTag(key, tag);
    const original = readReplyContext(key);
    setStatusAskIfEmpty(key, askB);
    setComposerDraftText(key, "Wait");
    setStatusAskIfEmpty(key, askB);
    const reply = readReplyContext(key);
    expect(reply).toBe(original);
    expect(
      parseStatusReply(applyStatusReplyTag("Wait", reply?.kind === "status" ? reply.tag : null)),
    ).toMatchObject({
      statusId: "a",
      revision: Date.parse(openedAt),
    });
  });

  it("keeps a quoted message and leaves ordinary drafts untagged", () => {
    setQuoteReply("env:quoted", {
      messageId: "msg-a",
      label: QUOTE_REPLY_SELF_LABEL,
      text: "Earlier",
      displayLabel: "You",
    });
    const quote = readReplyContext("env:quoted");
    setStatusAskIfEmpty("env:quoted", askB);
    expect(readReplyContext("env:quoted")).toBe(quote);
    setComposerDraftText("env:plain", "Draft");
    setStatusAskIfEmpty("env:plain", askB);
    expect(readReplyContext("env:plain")).toBeNull();
    expect(getComposerDraftSnapshot("env:plain").text).toBe("Draft");
    appendComposerDraftAttachments("env:file", [
      {
        id: "file",
        type: "file",
        name: "note.txt",
        mimeType: "text/plain",
        sizeBytes: 1,
        fileUri: "file:///note.txt",
      },
    ]);
    setStatusAskIfEmpty("env:file", askB);
    expect(readReplyContext("env:file")).toBeNull();
  });

  it("starts an unversioned ask only in an empty composer", () => {
    setStatusAskIfEmpty("home:coordinator", askB);
    expect(readReplyContext("home:coordinator")).toEqual({
      kind: "status",
      tag: { statusId: "b", title: "Photos", asking: true },
    });
  });
});
