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
import type { WorkLogEntry } from "../../session-logic";
import { quietTimeline, quietState, matchDecision } from "./quietThread.logic";

// Work since the last direct send folds into one inline row, never a footer.
const tailOf = (view: { work: readonly WorkLogEntry[] }) =>
  view.work.find((e) => e.id === "quiet:tail")?.quietReceipt?.entries ?? [];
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
    expect(view.messages.map((m) => m.id)).toEqual(["person", "reply", "unknown"]);
    expect(view.hidden.map((m) => m.id)).toEqual(["request", "routine"]);
    expect(plain(view)).toEqual(work.slice(1));
    expect(
      tailOf(view)
        .slice(1)
        .map((e) => e.id),
    ).toEqual(["quiet:event:auto", "quiet:message:request", "quiet:message:routine"]);
    expect(messages).toHaveLength(5);
  });
  it("keeps overlapping same-label commands separate and joins only exact reports after reload", () => {
    const commands = ["first", "second", "later"].map((id, index) => ({
      id,
      label: "Running ssh",
      command: "ssh " + id,
      detail: id + " result",
      tone: "tool" as const,
      createdAt: new Date(Date.parse(at) + index * 1000).toISOString(),
      turnId: TurnId.make(index === 2 ? "later" : "auto"),
    }));
    const report = {
      id: "report",
      source: "Agent",
      action: "Reported",
      at,
      messageId: "request",
      result: "Nothing",
    };
    const snapshot = {
      ...state,
      activity: [
        ...state.activity,
        report,
        report,
        { id: "unrelated", source: "Other", action: "Reported", at, result: "Independent" },
      ],
    };
    const view = quietTimeline(snapshot, messages, commands);
    const tail = tailOf(view);
    expect(tail.filter((e) => e.id === "quiet:event:report")).toHaveLength(1);
    expect([...tail, ...view.work].filter((e) => !e.quietReceipt)).toEqual(commands);
    expect(tail.filter((e) => e.detail?.includes("Nothing new"))).toHaveLength(2);
    expect(tail.find((e) => e.id === "quiet:event:report")?.quietReceipt?.threadId).toBe("worker");
    expect(tail.find((e) => e.id === "quiet:event:unrelated")?.label).toContain(
      "Other · Independent · ",
    );
    expect(tailOf(quietTimeline(snapshot, messages, commands, true))).toEqual([]);
    expect(tail.find((e) => e.id === "quiet:event:unrelated")?.turnId).toBeNull();
    expect(
      quietTimeline(structuredClone(snapshot), structuredClone(messages), structuredClone(commands))
        .work,
    ).toEqual(view.work);
  });
  it("never rebuilds Assistant reports or automated commands", () => {
    const result = quietTimeline(state, messages, work, true);
    expect(result.hidden).toEqual([]);
    expect(result.work).toEqual([]);
    expect(result.messages.map((m) => m.id)).toEqual(["person", "reply", "unknown"]);
  });
  it("freezes completed work once before a direct send", () => {
    const result = quietTimeline(
      state,
      [...messages.slice(0, 2), { ...messages[2]!, createdAt: "2026-12-19T22:46:00.000Z" }],
      work,
    );
    expect(result.work.filter((e) => e.id.startsWith("quiet:before:"))).toHaveLength(1);
    expect(tailOf(result)).toEqual([]);
    // Agents still running after the send keep an inline progress row.
    expect(result.work.find((e) => e.id === "quiet:tail")?.quietReceipt?.active).toBe(true);
  });
  it("shows running agents as one inline progress row with no work yet", () => {
    const view = quietTimeline({ ...state, activity: [], decisions: [], activeCount: 2 }, [], []);
    const progress = view.work.filter((e) => e.quietReceipt?.active);
    expect(progress.map((e) => [e.id, e.label, e.createdAt])).toEqual([
      ["quiet:tail", "Coordinating agents", at],
    ]);
    const idle = quietTimeline({ ...state, activity: [], decisions: [], activeCount: 0 }, [], []);
    expect(idle.work.some((e) => e.quietReceipt?.active)).toBe(false);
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
  const folds = (view: { work: readonly WorkLogEntry[] }) =>
    view.work.filter((e) => e.quietReceipt?.entries);
  const ids = (entries: readonly WorkLogEntry[] | undefined) =>
    (entries ?? []).map((e) => e.id.replace(/^quiet:event:/, ""));

  it("folds all calls including failed tools in order around visible replies", () => {
    const view = quietTimeline(snapshot, messages, work);
    expect(view.messages).toBe(messages);
    expect(plain(view)).toEqual([]);
    const [first, last] = folds(view);
    expect(ids(first!.quietReceipt!.entries)).toEqual([
      "s1",
      "m1",
      "c1",
      "t1",
      "r1",
      "mem",
      "l1",
      "s2",
      "bash",
      "broken",
      "propose",
      "browse",
      "r2",
    ]);
    expect(first!.id).toBe("quiet:before:answer");
    expect(first!.label).toBe("Coordinated 2 agents for 5m");
    expect(ids(last!.quietReceipt!.entries)).toEqual(["s3", "m2", "t2", "mem2", "r3"]);
    expect(last!.label).toBe("Coordinated 1 agent");
    // Every routine call appears exactly once, and only inside a fold.
    const folded = folds(view).flatMap((e) => e.quietReceipt!.entries!);
    expect(new Set(folded.map((e) => e.id)).size).toBe(folded.length);
  });

  it("keeps a live call ordered across a visible reply", () => {
    const running = call("wait", 3, "cp_thread_send", { toolLifecycleStatus: "inProgress" });
    const view = quietTimeline({ ...snapshot, activeCount: 1 }, messages, [...work, running]);
    const tail = view.work.find((e) => e.id === "quiet:tail")!;
    expect(tail.quietReceipt?.active).toBe(true);
    expect(ids(tail.quietReceipt!.entries)).not.toContain("wait");
    expect(ids(folds(view)[0]!.quietReceipt!.entries)).toContain("wait");
    // The running call started at minute 3; r1 and r2 still belong to the earlier fold only.
    expect(folds(view)[0]!.label).toBe("Coordinated 2 agents for 5m");
    const finished = quietTimeline(snapshot, messages, [
      ...work,
      { ...running, toolLifecycleStatus: "completed" },
    ]);
    expect(ids(folds(finished)[0]!.quietReceipt!.entries)).toContain("wait");
    expect(finished.work.find((e) => e.id === "quiet:tail")).toBeUndefined();
  });

  it("rebuilds the same folds after reload and keeps their ids when earlier turns load", () => {
    const view = quietTimeline(snapshot, messages, work);
    expect(
      quietTimeline(structuredClone(snapshot), structuredClone(messages), structuredClone(work))
        .work,
    ).toEqual(view.work);
    // Only the later half of the first group is loaded before Load earlier turns.
    const page = quietTimeline(
      snapshot,
      [answer, next, reply],
      work.filter((e) => e.createdAt >= time(6)),
    );
    expect(folds(page).map((e) => e.id)).toEqual(folds(view).map((e) => e.id));
    expect(plain(page).some((e) => e.id.startsWith("s") || e.id.startsWith("m"))).toBe(false);
    expect(ids(folds(page)[0]!.quietReceipt!.entries)).toEqual(
      expect.arrayContaining(["mem", "l1", "s2"]),
    );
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
  expect(alone.work[0]?.label).toBe("Coordinated work");
  expect(tailOf(alone)).toEqual([queued]);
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
  expect(view.work.find((e) => e.id === "quiet:before:user")?.quietReceipt?.entries).toEqual([
    queued,
    error,
  ]);
  expect(tailOf(view)).toEqual([later]);
  expect(quietTimeline(structuredClone(idle), [direct], structuredClone(mixed))).toEqual(view);
  const full = {
    ...idle,
    activity: Array.from({ length: 200 }, (_, i) => ({
      id: "event" + i,
      source: "Agent",
      action: "Reported",
      at,
    })),
  };
  const earlier = { ...queued, createdAt: "2026-12-18T10:00:00.000Z" };
  expect(
    tailOf(quietTimeline(full, [], [earlier, earlier])).filter((e) => e.id === queued.id),
  ).toHaveLength(1);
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
    expect(tailOf(view)).toEqual(markers);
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
    expect(view.work).toHaveLength(1);
    expect(tailOf(view).filter((e) => e.id.startsWith("quiet:event:answer:"))).toHaveLength(1);
    expect(tailOf(view).filter((e) => !e.quietReceipt)).toEqual(page);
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
  expect(view.messages).toEqual([answer]);
  expect(tailOf(view).map((e) => e.id)).toContain("quiet:event:answer:answer");
  expect(tailOf(view).map((e) => e.id)).toContain("quiet:message:old");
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
