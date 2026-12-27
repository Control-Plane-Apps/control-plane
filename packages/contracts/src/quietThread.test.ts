import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import {
  QuietSummaryItem,
  quietRevisionText,
  quietPageState,
  quietReceiptLabel,
  quietLine,
  quietFold,
  quietItemLabel,
  quietHasStopHistory,
  quietOwner,
  quietStopList,
  quietVisibleMessages,
  quietMessageGroups,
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
  const report = [
    { id: "reply", role: "assistant", turnId: "automatic" },
    { id: "file", role: "assistant", turnId: "automatic", attachments: [{}] },
  ];
  expect(
    quietMessageGroups({
      coordinator: true,
      messages: report,
      quietThread: {
        ...quietThread,
        activity: [{ ...quietThread.activity[0]!, boardStatusId: "site", threadId: "worker" }],
      },
    }).visible,
  ).toEqual(report);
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
  expect(updated.line).toBe("Site · Review · 6 need you");
  expect(updated.accessibleLine).toBe("Hold · Site · Review · 6 need you");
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

it("chooses the highest priority signal without changing numbered order", () => {
  const at = "2026-12-20T00:00:00.000Z";
  const row = (kind: string) => ({
    kind,
    id: kind,
    projectId: "p",
    projectTitle: "Site",
    statusId: kind,
    updatedAt: at,
    title: kind,
    text: "details",
  });
  const decision = {
    ...row("decision"),
    openedAt: at,
    version: at,
    question: "Ship?",
    recommendation: "Wait",
  };
  const state: QuietThreadState = {
    revision: 2,
    readRevision: 1,
    items: [
      row("waiting"),
      row("done"),
      row("your-move"),
      row("delayed"),
      { ...row("failed"), id: "handoff:x" },
    ],
    decisions: [decision],
    updatedAt: at,
    activity: [],
    history: [],
    activeCount: 6,
    alertIds: [],
  };
  const urgent = { ...decision, id: "u", blocking: true, question: "Stop?" };
  const mixed = { ...state, decisions: [decision, urgent] };
  expect(quietLine({ ...mixed, items: [...state.items, row("hold")] }, true)).toMatchObject({
    text: "Hold · Site · hold",
    alarm: false,
  });
  expect(quietLine(mixed, true)).toMatchObject({ text: "Site · Stop?", alarm: true });
  expect(mixed.decisions[0]).toBe(decision);
  expect(
    quietLine(
      { ...state, decisions: [{ ...decision, deadline: at }] },
      false,
      Date.parse(at) - 30000,
    )?.alarm,
  ).toBe(true);
  expect(quietLine(state, true)).toMatchObject({ text: "Site · failed", alarm: true });
  const next = { ...state, items: state.items.slice(0, 4) };
  expect(quietLine(next)?.icon).toBe("delay");
  const ordinary = { ...state, items: state.items.slice(0, 3) };
  expect(quietLine(ordinary, true)?.text).toBe("2 need you · 1 waiting");
  expect(quietLine(ordinary)?.text).toBe("Ship?");
  expect(quietLine({ ...ordinary, decisions: [] })?.text).toBe("your-move");
  const progress = { ...ordinary, decisions: [], items: state.items.slice(0, 2) };
  expect(quietLine(progress)?.text).toBe("done");
  expect(quietLine(progress, true)).toBeNull();
  const read = { ...progress, readRevision: 2 };
  expect(quietLine(read)?.text).toBe("Coordinating 6 agents");
  expect(quietLine({ ...read, activeCount: 0 })?.text).toBe("waiting");
  expect(quietLine({ ...read, activeCount: 0, items: [] })).toBeNull();
});
it("groups six reporting threads without counting command rows as extra agents", () => {
  const reports = Array.from({ length: 6 }, (_, i) => ({
    id: String(i),
    threadId: String(i),
    source: "Worker",
    action: "Reported",
    at: "2026-12-20T00:00:00Z",
  }));
  expect(
    quietFold([...reports, { id: "cmd", action: "Build", source: "", at: "2026-12-20T00:46:00Z" }]),
  ).toBe("Coordinated 6 agents for 46m");
});

it("offers retry only for the live, latest unanswered user message", () => {
  const at = "2026-12-20T00:00:00Z";
  const failed = {
    projectId: "p",
    coordinatorThreadId: "c",
    statusId: "s",
    messageId: "answer",
    version: at,
    answeredAt: at,
    stage: "failed" as const,
    retryable: true,
  };
  const state = {
    revision: 1,
    readRevision: 1,
    updatedAt: at,
    activeCount: 0,
    items: [],
    decisions: [],
    history: [],
    activity: [],
    alertIds: [],
  };
  const live = { ...state, answerReceipts: [failed] };
  const answer = { id: "answer", role: "user", turnId: null, quietEvidence: { answers: [failed] } };
  const retry = (s: QuietThreadState, messages: Parameters<typeof quietPageState>[1]) =>
    quietReceiptLabel(quietPageState(s, messages).answerReceipts, "answer");
  expect(retry(state, [answer])).toMatchObject({ text: "Not delivered", retryable: false });
  expect(
    retry(live, [answer, { id: "report", role: "user", source: { kind: "agent" } }])?.retryable,
  ).toBe(true);
  expect(retry(live, [{ ...answer, turnId: "adopted" }])?.retryable).toBe(false);
  expect(
    retry(live, [
      { id: "answer", role: "user" },
      { id: "later", role: "user" },
    ])?.retryable,
  ).toBe(false);
  expect(
    retry(live, [{ ...answer, quietEvidence: { answers: [{ ...failed, statusId: "other" }] } }])
      ?.retryable,
  ).toBe(false);
});

it("hides only a bare no-change reply to an agent in a coordinator conversation", () => {
  const at = "2026-12-24T00:00:00Z";
  const quietThread: QuietThreadState = {
    revision: 0,
    readRevision: 0,
    activeCount: 0,
    items: [],
    decisions: [],
    history: [],
    alertIds: [],
    updatedAt: at,
    activity: [{ id: "1", source: "Worker", action: "Agent turn", at, turnId: "t" }],
  };
  const report = {
    id: "report",
    role: "user",
    source: { kind: "agent", quietOrigin: true },
  };
  const reply = { id: "reply", role: "assistant", turnId: "t", text: "No change." };
  const shown = (
    messages: Parameters<typeof quietMessageGroups>[0]["messages"],
    state: QuietThreadState = quietThread,
  ) =>
    quietMessageGroups({ coordinator: true, quietThread: state, messages }).visible.some(
      (m) => m.id === "reply",
    );

  for (const text of ["No change.", "No change", " No change.\n"])
    expect(shown([report, { ...reply, text }])).toBe(false);
  // Streaming holds back a possible match, then shows it as soon as it differs.
  for (const text of ["No", "No change", "No change."])
    expect(shown([report, { ...reply, text, streaming: true }])).toBe(false);
  expect(shown([report, { ...reply, text: "No changes", streaming: true }])).toBe(true);

  for (const text of ["No", "no change.", "No change. The build failed.", "No change?", ""])
    expect(shown([report, { ...reply, text }])).toBe(true);
  expect(shown([report, { ...reply, attachments: [{}] }])).toBe(true);
  // A reply to a person, a steered turn, a schedule or an unknown origin always shows.
  const human = { id: "human", role: "user" };
  expect(shown([human, { ...reply, turnId: "direct" }])).toBe(true);
  expect(shown([report, human, reply])).toBe(true);
  expect(shown([report, { ...reply, quiet: false }])).toBe(true);
  expect(
    shown([report, reply], {
      ...quietThread,
      activity: [
        ...quietThread.activity,
        { id: "2", source: "User", action: "Direct steer", at, turnId: "t" },
      ],
    }),
  ).toBe(true);
  expect(shown([{ ...report, source: { ...report.source, scheduleId: "brief" } }, reply])).toBe(
    true,
  );
  expect(shown([report, { ...reply, turnId: "unknown" }])).toBe(true);
  // An older page can start at the reply. The server's own marker still identifies it.
  expect(shown([{ ...reply, quiet: true }], { ...quietThread, activity: [] })).toBe(false);
  expect(quietMessageGroups({ coordinator: true, messages: [report, reply] }).visible).toHaveLength(
    2,
  );
});

it("keeps a no-change reply to a message sent into an agent's turn, even when no steer was recorded", () => {
  const at = "2026-12-24T00:00:00Z";
  const event = (turnId: string) => ({
    id: turnId,
    source: "Worker",
    action: "Agent turn",
    at,
    turnId,
  });
  const quietThread: QuietThreadState = {
    revision: 0,
    readRevision: 0,
    activeCount: 0,
    items: [],
    decisions: [],
    history: [],
    alertIds: [],
    updatedAt: at,
    activity: [event("t1"), event("t2")],
  };
  const report = (id: string) => ({
    id,
    role: "user",
    source: { kind: "agent", quietOrigin: true },
  });
  const human = { id: "human", role: "user", turnId: null };
  const says = (id: string, turnId: string, text: string) => ({
    id,
    role: "assistant",
    turnId,
    text,
  });
  const visible = (...messages: Parameters<typeof quietMessageGroups>[0]["messages"][number][]) =>
    quietMessageGroups({ coordinator: true, quietThread, messages }).visible.map((m) => m.id);

  const reply = says("reply", "t1", "No change.");
  expect(visible(report("r1"), human, report("r2"), reply)).toEqual(["human", "reply"]);
  // A first line before the tools does not settle it: the turn's last word still counts.
  expect(
    visible(report("r1"), human, says("first", "t1", "Checking now."), report("r2"), reply),
  ).toEqual(["human", "first", "reply"]);
  // Text from before the message is not an answer to it.
  expect(
    visible(report("r1"), says("early", "t1", "Working."), human, report("r2"), {
      ...reply,
      turnId: "t2",
    }),
  ).toEqual(["early", "human", "reply"]);
  // Once answered, a later agent's turn is hidden again.
  expect(
    visible(report("r1"), human, reply, report("r2"), says("later", "t2", "No change.")),
  ).toEqual(["human", "reply"]);
  // An agent's note is not a person waiting for an answer.
  expect(
    visible({ id: "note", role: "user", source: { kind: "agent" } }, report("r1"), reply),
  ).toEqual([]);
});
