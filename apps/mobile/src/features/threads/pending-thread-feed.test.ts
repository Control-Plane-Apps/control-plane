import { describe, expect, it } from "vite-plus/test";
import { CommandId, ComposerContextId, EnvironmentId, MessageId, ThreadId } from "@cp/contracts";
import type { QueuedThreadMessage } from "../../state/thread-outbox-model";
import {
  deriveThreadFeedPresentation,
  LIVE_ACTIVITY_ROW_ID,
  type ThreadFeedEntry,
} from "../../lib/threadActivity";
import { appendPendingThreadMessages } from "./pending-thread-feed";

const pending = (id: string): QueuedThreadMessage => ({
  environmentId: EnvironmentId.make("env"),
  threadId: ThreadId.make("thread"),
  messageId: MessageId.make(id),
  commandId: CommandId.make(id),
  text: id,
  attachments: [],
  createdAt: "2026-09-06T10:00:00.000Z",
});

describe("pending timeline messages", () => {
  it("replaces Pending once when a long chat catches up before outbox cleanup", () => {
    const queued = pending("sent");
    const next = { ...pending("next"), text: queued.text };
    const history = Array.from({ length: 4_000 }, (_, index) => ({
      type: "thinking" as const,
      turnId: null,
      id: "old-" + index,
      createdAt: queued.createdAt,
    }));
    const waiting = appendPendingThreadMessages(history, history, [queued, next]);
    expect(waiting.at(-2)?.pendingMessage).toBe(queued);
    const delivered = { ...waiting.at(-2)!, pendingMessage: undefined };
    const caughtUp = [...history, delivered];
    for (const outbox of [[queued, next], [next]]) {
      const visible = appendPendingThreadMessages(caughtUp.slice(-50), caughtUp, outbox);
      expect(visible.filter((entry) => entry.id === queued.messageId)).toEqual([delivered]);
      expect(visible.at(-1)?.pendingMessage).toBe(next);
    }
  });

  it("keeps one live line under the message from pending to delivered", () => {
    const sent = pending("sent");
    const live = (feed: ThreadFeedEntry[]) =>
      deriveThreadFeedPresentation(feed, null, new Set(), new Set(), sent.createdAt);
    const waiting = appendPendingThreadMessages(live([]), [], [sent]);
    const { pendingMessage: _pending, ...delivered } = waiting[0]!;
    const arrived = appendPendingThreadMessages(live([delivered]), [delivered], []);
    for (const rows of [waiting, arrived])
      expect(rows.map((row) => row.id)).toEqual(["sent", LIVE_ACTIVITY_ROW_ID]);
  });

  it("retains context records while a message is waiting for delivery", () => {
    const record = {
      version: 1 as const,
      kind: "mention" as const,
      contextId: ComposerContextId.make("setup-file"),
      label: "Checkout.tsx",
      path: "src/Checkout.tsx",
    };
    const context = { version: 1 as const, records: [record] };
    const text = "[Checkout.tsx](t3-context://v1/mention/setup-file)";
    const entries = appendPendingThreadMessages([], [], [{ ...pending("context"), text, context }]);
    const entry = entries[0];
    expect(entry?.type).toBe("message");
    if (entry?.type !== "message") throw new Error("Expected a pending message");
    expect(entry.message.text).toBe(text);
    expect(entry.message.context).toEqual(context);
  });

  it("keeps pending messages after newer agent activity in queue order", () => {
    const activity = {
      type: "thinking",
      turnId: null,
      id: "thinking",
      createdAt: "2026-09-06T11:00:00.000Z",
    } as const;
    const entries = appendPendingThreadMessages(
      [activity],
      [],
      [pending("first"), pending("second")],
    );
    expect(entries.map((entry) => entry.id)).toEqual(["thinking", "first", "second"]);
    expect(entries[1]?.pendingMessage?.text).toBe("first");
  });

  it("reuses the message id and suppresses the pending copy when delivery appears", () => {
    const queued = pending("sent");
    const optimistic = appendPendingThreadMessages([], [], [queued])[0]!;
    const delivered = { ...optimistic, pendingMessage: undefined };
    expect(appendPendingThreadMessages([delivered], [delivered], [queued])).toEqual([delivered]);
    // Folded messages still count as delivered even when absent from the presented rows.
    expect(appendPendingThreadMessages([], [delivered], [queued])).toEqual([]);
  });
});
