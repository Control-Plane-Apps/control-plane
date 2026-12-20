import { expect, it } from "vite-plus/test";
import { quietStopList, quietVisibleMessages, type QuietThreadState } from "./quietThread.ts";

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

it("keeps a directly steered reply visible live and on an older page with no user turn ID", () => {
  const at = "2026-12-20T00:00:00Z";
  const automatic = { id: "1", source: "Worker", action: "Agent turn", at, turnId: "t" };
  const accepted = { ...automatic, id: "2", action: "Direct steer" };
  const state = {
    revision: 0,
    readRevision: 0,
    activeCount: 1,
    items: [],
    decisions: [],
    history: [],
    alertIds: [],
    updatedAt: at,
    activity: [automatic, accepted],
  };
  const messages = [
    { id: "human", role: "user", turnId: null },
    { id: "reply", role: "assistant", turnId: "t", quiet: true },
  ];
  expect(quietVisibleMessages({ messages, quietThread: state })).toEqual(messages);
  const page = [{ ...messages[1]!, quiet: false }];
  expect(
    quietVisibleMessages({ messages: page, quietThread: { ...state, activity: [automatic] } }),
  ).toEqual(page);
});

it("keeps 21 and 100 rows bounded, grouped by route and led by real stops", () => {
  const updatedAt = "2026-12-20T00:00:00Z";
  const decisions = [
    {
      id: "d",
      projectId: "p",
      statusId: "d",
      question: "Go?",
      recommendation: "Yes",
      version: updatedAt,
      openedAt: updatedAt,
    },
  ];
  for (const count of [21, 100]) {
    const need = count === 21 ? 4 : 14;
    const items = Array.from({ length: count - 1 }, (_, i) => ({
      id: String(i),
      projectId: String(i % 10),
      statusId: String(i),
      updatedAt,
      kind: i < need - 1 ? "your-move" : "waiting",
      text: "Legacy: do not parse",
    }));
    const state = { revision: 1, updatedAt, decisions, items };
    const list = quietStopList(state);
    expect(list.line).toBe(need + " need you · " + (count - need) + " waiting");
    expect(list.groups.size).toBe(10);
    expect(list.decisions.length + list.moves.length).toBe(Math.min(5, need));
    expect(quietStopList(state, true).moves).toHaveLength(need - 1);
    expect(quietStopList({ ...state, decisions: [], items: items.slice(need) }).line).toBe("");
    expect(
      quietStopList({
        ...state,
        items: [...items, { ...items[0]!, kind: "risk", text: "Stop release" }],
      }).line,
    ).toBe("Stop release · " + list.line);
  }
});
