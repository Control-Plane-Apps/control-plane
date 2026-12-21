import { groupedReplyLabel, pulseReply } from "@t3tools/client-runtime/state/coordinatorPulse";
import { parseQuoteReply, parseStatusReply } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { useStatusReplyStore } from "../status/statusReplyStore";
import { clearComposerReply, setComposerReply } from "./composerReplyContext";
import { applyQuoteReply, readQuoteReplyDraft } from "./quoteReplyStore";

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

it("keeps a clarification tied to the selected update until sent or removed", () => {
  const item = {
    id: "agent:pulse",
    statusId: "agent:pulse",
    kind: "progress",
    projectId: "p",
    text: "• Desktop checks passed. Review starts next.\n• Mobile checks are blocked on signing.",
    updatedAt: "2026-12-21T20:00:00Z",
  };
  const draft = pulseReply({ item, revision: 4 }, "owner/1");
  expect(groupedReplyLabel(draft)).toBe("Coordinator update 4 · 2 items");
  setComposerReply("env:owner/1", { kind: "quote", draft });
  item.text = "Mobile checks passed.";
  const question = "Yes to 1?";
  const sent = applyQuoteReply(question, readQuoteReplyDraft("env:owner/1"));
  expect(parseQuoteReply(sent)).toMatchObject({
    messageId: "agent:pulse:4:2026-12-21T20:00:00Z:owner%2F1",
    text: "• Desktop checks passed. Review starts next.\n• Mobile checks are blocked on signing.",
    body: question,
  });
  expect(parseStatusReply(sent)).toBeNull();
  const longOwner = pulseReply({ item, revision: 5 }, "owner/".repeat(50));
  expect(parseQuoteReply(applyQuoteReply(question, longOwner))).toMatchObject({
    messageId: longOwner.messageId,
    text: "Mobile checks passed.",
    body: question,
  });
  expect(readQuoteReplyDraft("env:owner/2")).toBeNull();
  clearComposerReply("env:owner/1");
  expect(applyQuoteReply(question, readQuoteReplyDraft("env:owner/1"))).toBe(question);
});
