import { describe, expect, it } from "vite-plus/test";

import { decidePeerBudget, type PeerWindowMessage } from "./agentPeers.ts";

// 136 regression (repro e878a098): duplicate detection compared text only, so
// a second "0.0.135 release cleared" handoff to marketing with its own request
// id was folded into the old message and never delivered.
const CLEARED = "0.0.135 release cleared. Proceed.";
const earlier: PeerWindowMessage = {
  messageId: "cp-remote-send:marketing:peer:req-old",
  role: "user",
  text: CLEARED,
  senderThreadId: "coordinator",
};

describe("decidePeerBudget handoff identity", () => {
  it("delivers a new request that repeats an earlier handoff's wording", () => {
    expect(
      decidePeerBudget({
        window: [earlier],
        senderThreadId: "coordinator",
        text: CLEARED,
        messageId: "cp-remote-send:marketing:peer:req-new",
      }),
    ).toEqual({ kind: "send" });
  });

  it("still folds a retry or late replay of the same request into the original", () => {
    for (const text of [CLEARED, "late replay with drifted wording"]) {
      expect(
        decidePeerBudget({
          window: [earlier],
          senderThreadId: "coordinator",
          text,
          messageId: earlier.messageId,
        }),
      ).toEqual({ kind: "duplicate", messageId: earlier.messageId });
    }
  });

  it("does not let another sender's id or text count as this sender's duplicate", () => {
    expect(
      decidePeerBudget({
        window: [earlier],
        senderThreadId: "other-agent",
        text: CLEARED,
        messageId: earlier.messageId,
      }).kind,
    ).toBe("send");
  });

  it("without an id, absorbs a resend only while the earlier message is still held", () => {
    const decide = (delivered: boolean | undefined) =>
      decidePeerBudget({
        window: [{ ...earlier, delivered }],
        senderThreadId: "coordinator",
        text: CLEARED,
      });
    expect(decide(undefined).kind).toBe("duplicate");
    expect(decide(false).kind).toBe("duplicate");
    expect(decide(true).kind).toBe("send");
  });

  it("keeps per-sender and recipient budgets for repeated wording", () => {
    const window = Array.from({ length: 4 }, (_, index) => ({
      ...earlier,
      messageId: `cp-remote-send:marketing:peer:req-${index}`,
      delivered: true,
    }));
    const limits = { total: 6, perSender: 4 };
    expect(
      decidePeerBudget({
        limits,
        window,
        senderThreadId: "coordinator",
        text: CLEARED,
        messageId: "cp-remote-send:marketing:peer:req-5",
      }),
    ).toEqual({ kind: "pair-exhausted", limit: 4 });
    expect(
      decidePeerBudget({ limits, window, senderThreadId: "coordinator", text: CLEARED }),
    ).toEqual({ kind: "pair-exhausted", limit: 4 });
  });
});
