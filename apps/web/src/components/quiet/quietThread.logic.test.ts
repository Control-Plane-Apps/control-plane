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
    expect(view.work.map((e) => e.id)).toEqual(["permission", "failure"]);
    expect(view.details.map((e) => e.id)).toEqual(["receipt"]);
    expect(messages).toHaveLength(5);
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
