import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import {
  QuietSummaryItem,
  quietRevisionText,
  quietItemLabel,
  quietHasStopHistory,
  quietOwner,
  quietStopList,
  quietVisibleMessages,
  type QuietThreadState,
} from "./quietThread.ts";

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

it("caps six actions at five and keeps an explicit hold first through a live update", () => {
  const updatedAt = "2026-12-20T00:00:00Z";
  const items = Array.from({ length: 6 }, (_, i) => ({
    id: String(i),
    statusId: String(i),
    projectId: "p",
    text: "Review",
    kind: "your-move",
    updatedAt,
  }));
  const state = { items, updatedAt, decisions: [], revision: 1 };
  expect(quietStopList(state)).toMatchObject({ remaining: 1, line: "6 need you" });
  expect(quietStopList(state).moves).toHaveLength(5);
  const hold = { ...items[0]!, id: "hold", kind: "hold", title: "Review", projectTitle: "Site" };
  const updated = quietStopList({ ...state, items: [...items, hold] }, true);
  expect(updated.line).toBe("Hold · Site · Review · 6 need you");
  expect(updated.moves).toEqual(items);
});
it("only opens a live owner on the exact route", () => {
  const item = {
    id: "1",
    statusId: "1",
    projectId: "p",
    environmentId: "a",
    coordinatorThreadId: "owner",
    text: "Review",
    kind: "waiting",
    updatedAt: "2026-12-20T00:00:00Z",
  };
  const project = { id: "p", environmentId: "a", assistant: { coordinatorThreadId: "owner" } };
  expect(quietOwner(item, [project])).toBe(project);
  expect(quietOwner(item, [{ ...project, environmentId: "b" }])).toBeUndefined();
  expect(
    quietOwner(item, [{ ...project, assistant: { coordinatorThreadId: "other" } }]),
  ).toBeUndefined();
  expect(
    quietOwner(item, [
      { ...project, assistant: { ...project.assistant, retiredAt: item.updatedAt } },
    ]),
  ).toBeUndefined();
});

it("sorts waiting groups by size then name and keeps each distinct stop", () => {
  const updatedAt = "2026-12-20T00:00:00Z";
  const row = (projectTitle: string, id: string, kind = "waiting") => ({
    id,
    projectId: projectTitle,
    projectTitle,
    statusId: id,
    kind,
    text: "Legacy",
    title: "Review",
    updatedAt,
  });
  const state = {
    updatedAt,
    revision: 1,
    decisions: [],
    items: [
      row("Zulu", "1"),
      row("Beta", "2"),
      row("Alpha", "3"),
      row("Zulu", "4"),
      row("Site", "5", "risk"),
      row("Docs", "6", "hold"),
      row("App", "7", "risk"),
    ],
  };
  const list = quietStopList(state);
  expect([...list.groups.values()].map((group) => group[0]?.projectTitle)).toEqual([
    "Zulu",
    "Alpha",
    "Beta",
  ]);
  expect(list.stops.map((item) => item.id)).toEqual(["5", "6", "7"]);
  expect(list.line).toBe("Site · Review");
  expect(list.accessibleLine).toBe("Risk · Site · Review");
  const updated = quietStopList({ ...state, items: [...state.items, row("Beta", "8")] });
  expect([...updated.groups.values()].map((group) => group[0]?.projectTitle)).toEqual([
    "Beta",
    "Zulu",
    "Alpha",
  ]);
});

const decodeLegacyItem = Schema.decodeUnknownSync(
  Schema.Struct({
    id: Schema.String,
    projectId: Schema.String,
    statusId: Schema.String,
    text: Schema.String,
    kind: Schema.String,
    updatedAt: QuietSummaryItem.fields.updatedAt,
  }),
);
const decodeItem = Schema.decodeUnknownSync(QuietSummaryItem);

it("round trips explicit stops through a pre-title reader without double prefixes", () => {
  for (const signal of ["risk", "hold"]) {
    const label = signal === "risk" ? "Risk · Review" : "Hold · Review";
    const old = decodeLegacyItem({
      id: "i",
      projectId: "p",
      statusId: "s",
      kind: signal,
      title: "Review",
      text: label,
      updatedAt: "2026-12-20T00:00:00Z",
    });
    expect(old).not.toHaveProperty("title");
    const decoded = decodeItem(old);
    expect(quietRevisionText(decoded)).toBe(label);
    expect(quietItemLabel(decoded)).toBe(label);
    expect(quietRevisionText({ ...decoded, text: "Review" })).toBe(label);
    const prior = { revision: 1, updatedAt: decoded.updatedAt, decisions: [], items: [decoded] };
    const cleared = {
      ...prior,
      revision: 2,
      items: [],
      history: [prior],
      activity: [],
      readRevision: 1,
      activeCount: 0,
      alertIds: [],
    };
    expect(quietHasStopHistory(cleared)).toBe(true);
    expect(
      quietHasStopHistory({
        ...cleared,
        history: [{ ...prior, items: [{ ...decoded, kind: "waiting" }] }],
      }),
    ).toBe(false);
  }
});
