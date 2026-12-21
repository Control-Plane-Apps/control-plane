import { assistantUpdateState, quietUpdates, insertQuietUpdates } from "./quietUpdates";
import { describe, expect, it } from "vite-plus/test";
import {
  MessageId,
  TurnId,
  ThreadId,
  type QuietDecision,
  type QuietThreadState,
  type AssistantNeedsYouEntry,
} from "@t3tools/contracts";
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
  activity: [{ id: "auto", at, source: "Agent", action: "Agent turn", turnId: "auto" }],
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
      ["quiet:tail", "Coordinating 2 agents", at],
    ]);
    const idle = quietTimeline({ ...state, activity: [], decisions: [], activeCount: 0 }, [], []);
    expect(idle.work.some((e) => e.quietReceipt?.active)).toBe(false);
  });
  it("keeps a reply to a person who steers an automated turn", () => {
    const view = quietTimeline(state, [...messages, message("steer", "user", "auto")], work);
    expect(view.hidden.map((m) => m.id)).toEqual(["request"]);
  });
  it("keeps old projected automation quiet beyond the activity window and retains schedules", () => {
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
      scheduled,
      unknown,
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
