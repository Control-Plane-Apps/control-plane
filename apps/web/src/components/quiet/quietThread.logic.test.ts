import { coordinatorThinkingSince } from "@cp/client-runtime/state/session-activity";
import { assistantUpdateState, quietUpdates, insertQuietUpdates } from "./quietUpdates";
import { describe, expect, it } from "vite-plus/test";
import {
  coordinatorAlerts,
  quietReceiptLabel,
  MessageId,
  TurnId,
  ThreadId,
  type QuietDecision,
  type QuietThreadState,
  type AssistantNeedsYouEntry,
} from "@cp/contracts";
import type { ChatMessage } from "../../types";
import { deriveTimelineEntries, type WorkLogEntry } from "../../session-logic";
import { deriveMessagesTimelineRows } from "../chat/MessagesTimeline.logic";
import { quietTimeline, quietState, matchDecision } from "./quietThread.logic";

const plain = (view: { work: readonly WorkLogEntry[] }) =>
  view.work.filter((e) => !e.id.startsWith("quiet:"));

const at = "2026-12-19T22:00:00.000Z";
const question: QuietDecision = {
  projectId: "one",
  statusId: "site",
  id: "one/site",
  openedAt: at,
  version: at,
  question: "Keep one project?",
  recommendation: "Keep it",
  answer: "Keep one project",
};
const state: QuietThreadState = {
  revision: 1,
  updatedAt: at,
  decisions: [question],
  activity: [
    {
      id: "auto",
      at,
      source: "Agent",
      action: "Agent turn",
      turnId: "auto",
      threadId: "worker",
      boardStatusId: "site",
    },
  ],
  items: [],
  alertIds: [],
  readRevision: 0,
  history: [],
  activeCount: 1,
};
const message = (
  id: string,
  role: ChatMessage["role"],
  turn: string,
  agent = false,
): ChatMessage => ({
  role,
  id: MessageId.make(id),
  turnId: TurnId.make(turn),
  text: "Nothing new",
  createdAt: at,
  updatedAt: at,
  streaming: false,
  ...(agent
    ? {
        source: {
          kind: "agent" as const,
          quietOrigin: true as const,
          threadId: ThreadId.make("worker"),
        },
      }
    : {}),
});
const work: WorkLogEntry[] = [
  {
    id: "receipt",
    sourceActivityKind: "tool.completed",
    createdAt: at,
    label: "tool",
    tone: "tool",
    turnId: TurnId.make("auto"),
  },
  {
    id: "permission",
    createdAt: at,
    label: "permission",
    tone: "tool",
    turnId: TurnId.make("auto"),
    sourceActivityKind: "approval.requested",
  },
  { id: "failure", createdAt: at, label: "failed", tone: "error", turnId: TurnId.make("auto") },
];
describe("quiet coordinator timeline", () => {
  const messages = [
    message("request", "user", "auto", true),
    message("routine", "assistant", "auto"),
    message("person", "user", "direct"),
    message("reply", "assistant", "direct"),
    message("unknown", "assistant", "uncertain"),
  ];
  it("leaves a worker, ordinary thread and an old server untouched", () => {
    for (const view of [
      quietState("agent", state),
      quietState(null, state),
      quietState("coordinator"),
    ]) {
      const result = quietTimeline(view, messages, work);
      expect(result.messages).toBe(messages);
      expect(result.work).toBe(work);
    }
  });
  it("keeps direct and uncertain answers, errors and permissions, with raw receipts available", () => {
    const view = quietTimeline(quietState("coordinator", state), messages, work);
    expect(view.messages.map((m) => m.id)).toEqual(["routine", "person", "reply", "unknown"]);
    expect(view.hidden.map((m) => m.id)).toEqual(["request"]);
    expect(plain(view)).toEqual(work.slice(1));
    expect(view.work).toEqual(work.slice(1));
    expect(messages).toHaveLength(5);
  });
  it("leaves no work or gaps across live, finished and repeated no-reply turns", () => {
    const internal = [
      "agent-instruction.claim",
      "agent-results.queued",
      "turn.started",
      "tool.completed",
      "turn.completed",
    ].map((kind, i) => ({
      ...work[0]!,
      id: kind,
      turnId: TurnId.make(String(i)),
      tone: "info" as const,
      sourceActivityKind: kind,
    }));
    for (const activeCount of [0, 2]) {
      const result = quietTimeline({ ...state, activeCount }, messages, internal);
      expect(result.work).toEqual([]);
      expect(result.messages.map((m) => m.id)).toEqual(["routine", "person", "reply", "unknown"]);
    }
    expect(quietTimeline(undefined, messages, internal).work).toBe(internal);
    expect(quietTimeline(state, messages, internal, true).work).toEqual(internal);
  });
  it("shows the user that their own message was not delivered, unlike an agent's", () => {
    const row = (kind: string) => ({
      ...work[0]!,
      id: kind,
      tone: "error" as const,
      sourceActivityKind: kind,
    });
    const own = [row("user-message.undelivered"), row("user-message.waiting")];
    const result = quietTimeline(state, messages, [row("agent-send.waiting"), ...own]);
    expect(result.work).toEqual(own);
  });
  it("never rebuilds Assistant reports or automated commands", () => {
    const result = quietTimeline(state, messages, work, true);
    expect(result.hidden).toEqual([]);
    expect(result.work).toEqual([]);
    expect(result.messages.map((m) => m.id)).toEqual(["person", "reply", "unknown"]);
  });
  it("keeps a reply to a person who steers an automated turn", () => {
    const view = quietTimeline(state, [...messages, message("steer", "user", "auto")], work);
    expect(view.hidden.map((m) => m.id)).toEqual(["request"]);
  });
  it("keeps uncertain replies without board evidence and retains schedules", () => {
    const past = { ...message("old", "assistant", "past"), quiet: true };
    const scheduled = {
      ...message("schedule", "user", "brief", true),
      source: { kind: "agent" as const, threadId: ThreadId.make("home"), scheduleId: "brief" },
    };
    const unknown = {
      ...message("unknown", "user", "other"),
      source: { kind: "agent" as const, threadId: ThreadId.make("worker") },
    };
    expect(quietTimeline(state, [past, scheduled, unknown], []).messages).toEqual([
      past,
      scheduled,
    ]);
  });
  it.each([
    ["live", undefined],
    ["after a reload", true],
  ] as const)("shows the answer to a delegated question %s", (_when, quiet) => {
    const thread = [
      message("ask", "user", "asked"),
      message("delegated", "assistant", "asked"),
      message("result", "user", "auto", true),
      message("thinking", "reasoning", "auto"),
      { ...message("final", "assistant", "auto"), ...(quiet ? { quiet } : {}) },
    ];
    const unlinked = {
      ...state,
      activity: [{ id: "auto", at, source: "Agent", action: "Agent turn", turnId: "auto" }],
    };
    // The answer also survives once its turn leaves the bounded activity window.
    for (const current of [state, unlinked, { ...state, activity: [] }]) {
      const view = quietTimeline(current, thread, work);
      expect(view.messages.map((m) => m.id)).toEqual(["ask", "delegated", "final"]);
      expect(view.hidden.map((m) => m.id)).toEqual(["result", "thinking"]);
      expect(view.work).toEqual(work.slice(1));
    }
    const assistant = quietTimeline(state, thread, work, true).messages.map((m) => m.id);
    expect(assistant).toEqual(["ask", "delegated"]);
  });
  it("ignores older detail snapshots while preserving cross-device reads", () => {
    const newer = { ...state, revision: 2 };
    const read = { ...newer, readRevision: 2 };
    expect(quietState("coordinator", newer, state)).toBe(newer);
    expect(quietState("coordinator", state, newer)).toBe(newer);
    expect(quietState("coordinator", read, newer)).toBe(read);
  });
  it("matches the exact card after reorder, rejects changed meaning or ambiguity", () => {
    const entry = (projectId: string, changes: Partial<QuietDecision> = {}) =>
      ({
        projectId,
        status: { id: "site", decision: { ...question, ...changes } },
      }) as unknown as AssistantNeedsYouEntry;
    const target = entry("one");
    expect(matchDecision([entry("two"), target], question)).toBe(target);
    expect(matchDecision([target, entry("one")], question)).toBeUndefined();
    expect(matchDecision([entry("one", { answer: "Split" })], question)).toBeUndefined();
    expect(
      matchDecision([entry("one", { openedAt: "2026-12-19T22:01:00.000Z" })], question),
    ).toBeUndefined();
  });
});

it.each(["Assistant", "Coordinator"])("interleaves %s changes once after reload", (role) => {
  const time = (minute: number) => new Date(Date.parse(at) + minute * 60000).toISOString();
  const hold = {
    id: "site",
    statusId: "site",
    projectId: "one",
    kind: "hold",
    text: "Preview batch",
    updatedAt: time(1),
    ...(role === "Assistant"
      ? { environmentId: "remote", coordinatorThreadId: "coordinator", projectTitle: "Project" }
      : {}),
  };
  const first = { ...state, items: [hold, hold], updatedAt: time(2) };
  const repeated = {
    ...first,
    revision: 2,
    updatedAt: time(4),
    items: [{ ...hold, updatedAt: time(4) }],
  };
  const resolved = {
    ...repeated,
    revision: 3,
    updatedAt: time(6),
    decisions: [],
    items:
      role === "Assistant" ? [] : [{ ...hold, kind: "done", text: "Complete", updatedAt: time(5) }],
    history: [first, first, repeated],
  };
  const updates = quietUpdates(structuredClone(resolved));
  expect(updates.map((row) => row.createdAt)).toEqual(
    role === "Assistant" ? [at, time(1)] : [at, time(1), time(5)],
  );
  expect(
    updates.flatMap((row) => row.snapshot.items).filter((item) => item.kind === "hold"),
  ).toEqual([hold]);
  const rows = [3, 7].map((minute) => ({ createdAt: time(minute), id: "message" + minute }));
  expect(insertQuietUpdates(rows, updates).map((row) => row.id)).toEqual([
    updates[0]!.id,
    updates[1]!.id,
    "message3",
    ...(updates[2] ? [updates[2].id] : []),
    "message7",
  ]);
});

it("ignores replayed holds across an empty revision but keeps a new occurrence", () => {
  const hold = {
    id: "x",
    projectId: "p",
    statusId: "x",
    kind: "hold",
    text: "Preview",
    updatedAt: at,
  };
  const initial = { ...state, decisions: [], items: [hold] };
  const empty = { ...initial, revision: 2, items: [] };
  const replay = { ...initial, revision: 3 };
  const next = {
    ...initial,
    revision: 5,
    history: [initial, empty, replay, { ...empty, revision: 4 }],
  };
  expect(quietUpdates(next)).toHaveLength(1);
  expect(
    quietUpdates({ ...next, items: [{ ...hold, updatedAt: "2026-12-20T01:00:00Z" }] }),
  ).toHaveLength(2);
});

it("keeps Assistant history scoped and preserves a new hold after an empty revision", () => {
  const hold = {
    id: "i",
    projectId: "p",
    statusId: "s",
    updatedAt: at,
    text: "Private worker output",
    kind: "hold",
  };
  const first = { ...state, decisions: [], items: [hold], revision: 1 };
  const safe = assistantUpdateState({
    ...first,
    revision: 3,
    history: [first, { ...first, revision: 2, items: [] }],
    items: [{ ...hold, updatedAt: "2026-12-20T01:00:00Z" }],
  });
  expect(safe.activity).toEqual([]);
  expect(quietUpdates(safe).map((row) => row.snapshot.items[0]?.text)).toEqual([
    "On hold",
    "On hold",
  ]);
});

describe("coordinator interactions in a steered turn", () => {
  const time = (minute: number) => new Date(Date.parse(at) + minute * 60000).toISOString();
  const call = (
    id: string,
    minute: number,
    tool: string,
    extra: Partial<WorkLogEntry> = {},
  ): WorkLogEntry => ({
    id,
    createdAt: time(minute),
    label: "cplane · " + tool,
    tone: "tool",
    itemType: "mcp_tool_call",
    toolData: { server: "cplane", tool, arguments: {} },
    toolLifecycleStatus: "completed",
    turnId: TurnId.make(minute < 30 ? "steered" : "later"),
    ...extra,
  });
  const ask = { ...message("ask", "user", "steered"), createdAt: time(0) };
  const answer = { ...message("answer", "assistant", "steered"), createdAt: time(20) };
  const next = { ...message("next", "user", "later"), createdAt: time(30) };
  const reply = { ...message("reply", "assistant", "later"), createdAt: time(50) };
  const report = (id: string, minute: number, threadId: string) => ({
    id,
    at: time(minute),
    source: "Worker " + threadId,
    action: "Reported",
    result: "Done",
    threadId,
  });
  const snapshot: QuietThreadState = {
    ...state,
    activeCount: 0,
    activity: [report("r1", 5, "a"), report("r2", 10, "b"), report("r3", 35, "c")],
  };
  // Seven routine calls, then the next direct send, then four more, as in Nick's thread.
  const before = [
    call("s1", 1, "cp_status_set"),
    call("m1", 2, "cp_agent_message"),
    call("c1", 3, "cp_agent_create"),
    call("t1", 4, "cp_thread_send"),
    call("mem", 6, "memory_record"),
    call("l1", 7, "cp_agent_list"),
    call("s2", 8, "cp_status_set"),
  ];
  const after = [
    call("s3", 31, "cp_status_set"),
    call("m2", 32, "cp_agent_message"),
    call("t2", 33, "cp_thread_send"),
    call("mem2", 34, "memory_record"),
  ];
  const kept = [
    {
      id: "bash",
      createdAt: time(9),
      label: "Ran ls",
      tone: "tool",
      turnId: TurnId.make("steered"),
    } satisfies WorkLogEntry,
    call("broken", 9, "cp_agent_message", { tone: "error" }),
    call("propose", 9, "cp_task_propose"),
    call("browse", 9, "preview_click"),
  ];
  const messages = [ask, answer, next, reply];
  const work = [...before, ...kept, ...after];
  it("hides tools and reports across replay, including a live tool after the last reply", () => {
    for (const activeCount of [0, 1]) {
      const view = quietTimeline({ ...snapshot, activeCount }, messages, [
        ...work,
        call("running", 55, "cp_agent_read", { toolLifecycleStatus: "inProgress" }),
      ]);
      expect(view.messages).toEqual(messages);
      expect(view.work).toEqual([]);
      expect(
        quietTimeline({ ...snapshot, activeCount }, messages.slice(1), structuredClone(work)).work,
      ).toEqual([]);
    }
  });
  it("leaves the global Assistant's own calls untouched", () => {
    const view = quietTimeline(snapshot, messages, work, true);
    expect(view.work.map((e) => e.id)).toEqual(work.map((e) => e.id));
  });
});

it("folds standalone and repeated linked receipts once per interval while preserving action rows", () => {
  const queued: WorkLogEntry = {
    id: "queued",
    createdAt: at,
    turnId: null,
    tone: "info",
    label: "Result queued for linked manager",
    detail: "Review reported to Coordinator updates.",
    sourceActivityKind: "agent-results.queued",
  };
  const idle = { ...state, activity: [], activeCount: 0 };
  const alone = quietTimeline(idle, [], [queued, queued]);
  expect(plain(alone)).toEqual([]);
  expect(alone.work).toEqual([]);
  const direct = { ...message("user", "user", "human"), createdAt: "2026-12-19T22:01:00.000Z" };
  const later = {
    ...queued,
    id: "later",
    createdAt: "2026-12-19T22:02:00.000Z",
    sourceActivityKind: "agent-results.reconciled",
  };
  const error = { ...queued, id: "error", tone: "error" as const };
  const approval = { ...queued, id: "approval", sourceActivityKind: "approval.requested" };
  const mixed = [queued, queued, error, approval, later];
  const view = quietTimeline(idle, [direct], mixed);
  expect(plain(view)).toEqual([approval]);
  expect(view.messages).toEqual([direct]);
  expect(view.work).toEqual([approval]);
  expect(quietTimeline(structuredClone(idle), [direct], structuredClone(mixed))).toEqual(view);
  expect(quietTimeline(idle, [], [queued], true).work).toEqual([queued]);
});

it("folds turn markers and excludes old generated finishes without hiding verified outcomes", () => {
  const old = {
    id: "agent:m",
    statusId: "agent:m",
    projectId: "one",
    kind: "done",
    updatedAt: at,
    text: "manager: PDF delivery finished",
  };
  const pulse = { ...old, id: "agent:pulse", kind: "progress", text: "PDF delivery finished." };
  const history = [{ ...state, items: [old, pulse], decisions: [] }];
  const snapshot = {
    ...state,
    revision: 2,
    history,
    items: [
      { ...old, id: '["one","pilot"]', statusId: "pilot", title: "Pilot", text: "Pilot approved" },
    ],
    activity: [
      { id: "pulse:t:1", source: "Coordinator", action: "Progress update", at, result: old.text },
    ],
  };
  const markers = ["turn.started", "turn.completed"].map((kind): WorkLogEntry => ({
    id: kind,
    sourceActivityKind: kind,
    label: kind,
    tone: "info",
    createdAt: at,
    turnId: TurnId.make("t"),
  }));
  for (const replay of [snapshot, structuredClone(snapshot)]) {
    const view = quietTimeline(replay, [], [...markers, markers[0]!]);
    expect(plain(view)).toEqual([]);
    expect(view.work).toEqual([]);
    const updates = quietUpdates(replay);
    expect(updates.flatMap((u) => u.snapshot.items.map((i) => i.text))).toEqual(["Pilot approved"]);
    expect(updates.flatMap((u) => u.snapshot.decisions)).toEqual([question]);
  }
});

it("drops old watchdog and clipped progress without hiding the decision", () => {
  const pulse = {
    id: "agent:pulse",
    statusId: "agent:pulse",
    projectId: "one",
    kind: "progress",
    updatedAt: at,
    text: "Packaging has no confirmed progress in five minutes. The reason is unknown",
  };
  for (const text of [pulse.text, "New desktop build 0.0.14…", "manager: release review"]) {
    const updates = quietUpdates({
      ...state,
      history: [],
      decisions: [question],
      items: [{ ...pulse, text }],
    });
    expect(updates.flatMap((u) => u.snapshot.items)).toEqual([]);
    expect(updates.flatMap((u) => u.snapshot.decisions)).toEqual([question]);
  }
});

it("keeps the original progress timestamp when a later snapshot only adds a decision", () => {
  const item = {
    id: "agent:pulse",
    statusId: "agent:pulse",
    projectId: "one",
    kind: "progress",
    updatedAt: at,
    text: "• Checks passed. Review is next.\n• Signing waits for a certificate.",
  };
  const next = "2026-12-22T04:00:00Z";
  const updates = quietUpdates({
    ...state,
    revision: 3,
    updatedAt: next,
    history: [{ revision: 2, updatedAt: at, items: [item], decisions: [] }],
    items: [{ ...item, updatedAt: next }],
    decisions: [{ ...question, openedAt: next }],
  });
  expect(
    updates.map((row) => [row.createdAt, row.snapshot.items.length, row.snapshot.decisions.length]),
  ).toEqual([
    [at, 1, 0],
    [next, 0, 1],
  ]);
});

it("only folds published rows and keeps overflow and actions across replay", () => {
  const row = (id: string, kind: string, text: string) => ({
    id,
    kind,
    text,
    projectId: "one",
    statusId: id,
    updatedAt: at,
  });
  const pulse = row(
    "agent:pulse",
    "progress",
    "• Checks passed. Review is next.\n• Signing is blocked.",
  );
  const review = {
    ...row("review", "review", "Checks passed. Build 0.0.140. Review is next."),
    updatedAt: "2026-12-17T01:00:00Z",
  };
  const blocked = row("blocked", "blocked", "Signing is blocked");
  const overflow = row("overflow", "progress", "Device checks passed. Packaging is next.");
  const action = row("action", "your-move", "Signing is blocked");
  const link = { ...row("link", "hold", "Signing is blocked"), url: "https://example.com" };
  const items = [review, blocked, overflow, action, link];
  const updates = quietUpdates({
    ...state,
    revision: 3,
    history: [{ revision: 2, updatedAt: at, items: [pulse, ...items], decisions: [] }],
    items: structuredClone(items),
    decisions: [question],
  });
  expect(updates.flatMap((u) => u.snapshot.items)).toEqual([pulse, overflow, action, link]);
  expect(updates.flatMap((u) => u.snapshot.decisions)).toEqual([question]);
});

it("keeps identical progress from different sources replyable after reload", () => {
  const publication = (revision: number, id: string, statusId: string, updatedAt = at) => ({
    revision,
    updatedAt,
    decisions: [],
    items: [
      {
        id: "agent:pulse",
        statusId: "agent:pulse",
        projectId: "p",
        kind: "progress",
        updatedAt,
        text: "• Checks passed. Review is next.",
        pulseSources: [{ id, statusId }],
      },
    ],
  });
  const first = publication(1, "runner", "web");
  const second = publication(2, "runner", "mobile");
  const third = publication(3, "reviewer", "mobile", "2026-12-20T00:00:00Z");
  const duplicate = publication(4, "reviewer", "mobile", "2026-12-20T00:01:00Z");
  const current = {
    ...state,
    ...duplicate,
    history: [first, second, second, third],
    activity: [],
    activeCount: 0,
  };
  for (const snapshot of [current, structuredClone(current)]) {
    const rows = quietUpdates(snapshot);
    const selections = rows.map(({ snapshot }) => ({
      revision: snapshot.revision,
      item: snapshot.items[0],
    }));
    expect(new Set(rows.map((row) => row.id)).size).toBe(3);
    expect(selections).toEqual(
      [first, second, third].map((row) => ({ revision: row.revision, item: row.items[0] })),
    );
  }
});

it("preserves every page of unknown calls, inter-agent errors and answer receipts across replay", () => {
  const entries: WorkLogEntry[] = Array.from({ length: 240 }, (_, i) => ({
    id: String(i),
    createdAt: new Date(Date.parse(at) + i).toISOString(),
    turnId: null,
    label: "Future tool",
    tone: i === 9 ? "error" : "tool",
    sourceActivityKind: i === 9 ? "agent-results.undelivered" : "tool.completed",
  }));
  const receipt = {
    messageId: "answer",
    statusId: "site",
    projectId: "one",
    coordinatorThreadId: "c",
    version: at,
    answeredAt: at,
    stage: "received" as const,
  };
  const input = { ...state, activity: [], answerReceipts: [receipt] };
  const direct = message("answer", "user", "direct");
  for (const page of [entries.slice(40), entries, structuredClone(entries)]) {
    const view = quietTimeline(input, [direct], page);
    expect(view.messages).toEqual([direct]);
    expect(view.work).toEqual([]);
    expect(input.answerReceipts).toEqual([receipt]);
  }
});

it("merges earlier answer and turn evidence once and respects a durable direct steer", () => {
  const old = {
    ...message("old", "assistant", "prior"),
    quiet: true,
    quietEvidence: {
      activity: { ...state.activity[0]!, id: "turn:prior", turnId: "prior" },
    },
  };
  const answer = {
    ...message("answer", "user", "direct"),
    quietEvidence: {
      answers: [
        {
          messageId: "answer",
          projectId: "p",
          coordinatorThreadId: "c",
          statusId: "row",
          version: at,
          answeredAt: at,
          stage: "confirmed" as const,
        },
      ],
    },
  };
  const page = [answer, old];
  const current = quietState("coordinator", state, state, page)!;
  const view = quietTimeline(current, page, []);
  expect(view.messages).toEqual([answer, old]);
  expect(view.work).toEqual([]);
  expect(current.answerReceipts).toEqual(answer.quietEvidence.answers);
  expect(quietTimeline(current, [answer, { ...old, quiet: false }], []).messages).toHaveLength(2);
});

it("shows Retry for the current failed answer only while its receipt is live", () => {
  const receipt = {
    messageId: "answer",
    projectId: "p",
    coordinatorThreadId: "c",
    statusId: "row",
    version: at,
    answeredAt: at,
    stage: "failed" as const,
    retryable: true,
  };
  const answer = {
    ...message("answer", "user", "direct"),
    turnId: null,
    quietEvidence: { answers: [receipt] },
  };
  const retry = (quietThread: QuietThreadState) => {
    const current = quietState("coordinator", quietThread, quietThread, [answer]);
    return quietReceiptLabel(current?.answerReceipts, "answer")?.retryable;
  };
  expect(retry(state)).toBe(false);
  expect(retry({ ...state, answerReceipts: [receipt] })).toBe(true);
});

it("removes current and historical board posts while preserving reply failures and decisions", () => {
  const items = ["hold", "release-hold", "risk", "blocked", "waiting", "your-move", "update"].map(
    (kind) => ({
      id: kind,
      kind,
      text: "Export needs a certificate.",
      projectId: "one",
      statusId: "export",
      updatedAt: at,
    }),
  );
  const raw = { ...state, items, decisions: [], history: [{ ...state, items, decisions: [] }] };
  expect(quietUpdates(coordinatorAlerts(raw))).toEqual([]);
  const failed = { ...items[0]!, kind: "failed", id: "handoff:export", answerMessageId: "answer" };
  const shown = coordinatorAlerts({ ...raw, items: [...items, failed], decisions: [question] });
  expect(shown.items).toEqual([failed]);
  expect(shown.decisions).toEqual([question]);
  expect(raw.history[0]?.items).toHaveLength(7);
});

it("shows Thinking only for a live coordinator turn, never for an idle session or a finished turn", () => {
  const turn = { state: "running" as const, startedAt: at, requestedAt: at, completedAt: null };
  expect(coordinatorThinkingSince(turn)).toBe(at);
  expect(coordinatorThinkingSince({ ...turn, completedAt: at })).toBeNull();
  expect(coordinatorThinkingSince({ ...turn, state: "completed" })).toBeNull();
  expect(coordinatorThinkingSince(undefined)).toBeNull();
});

it("keeps one live row for a coordinator's steps and none after the turn", () => {
  const turnId = TurnId.make("live");
  const work = [
    {
      id: "call",
      createdAt: at,
      turnId,
      label: "Command run",
      tone: "tool" as const,
      itemType: "command_execution" as const,
      toolLifecycleStatus: "inProgress" as const,
      sourceActivityKind: "tool.updated" as const,
      toolData: { command: "pnpm test" },
    },
  ];
  const view = quietTimeline(state, [message("ask", "user", "live")], work);
  expect(view.work).toEqual([]);
  const rows = (isWorking: boolean) =>
    deriveMessagesTimelineRows({
      timelineEntries: deriveTimelineEntries([...view.messages], [], [...view.work]),
      latestTurn: {
        turnId,
        state: isWorking ? "running" : "completed",
        startedAt: at,
        completedAt: isWorking ? null : at,
      },
      isWorking,
      activeTurnStartedAt: isWorking ? at : null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    }).map((row) => row.kind);
  expect(rows(true)).toEqual(["message", "thinking"]);
  expect(rows(false)).toEqual(["message"]);
});
