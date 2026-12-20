import { expect, it } from "vite-plus/test";
import { quietVisibleMessages, type QuietThreadState } from "./quietThread.ts";

it("leaves worker history untouched and folds only linked agent requests and their exact turns", () => {
  const at = "2026-12-20T00:00:00Z";
  const quietThread: QuietThreadState = {
    revision: 0,
    readRevision: 0,
    activeCount: 1,
    items: [],
    decisions: [],
    history: [],
    alertIds: [],
    updatedAt: at,
    activity: [{ id: "1", source: "Worker", action: "Agent turn", at, turnId: "automatic" }],
  };
  const messages = [
    { id: "human", role: "user" },
    {
      id: "report",
      role: "user",
      source: { kind: "agent", threadId: "worker", quietOrigin: true },
    },
    { id: "reply", role: "assistant", turnId: "direct" },
    { id: "automatic", role: "assistant", turnId: "automatic" },
    { id: "unknown", role: "user", source: { kind: "agent", threadId: "worker" } },
    {
      id: "brief",
      role: "user",
      source: { kind: "agent", threadId: "assistant", scheduleId: "morning-brief" },
    },
    { id: "prompt", role: "system", turnId: "automatic" },
  ];
  expect(quietVisibleMessages({ messages })).toBe(messages);
  expect(quietVisibleMessages({ messages, quietThread }).map((m) => m.id)).toEqual([
    "human",
    "reply",
    "unknown",
    "brief",
    "prompt",
  ]);
});
