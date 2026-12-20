import { collectAskCards } from "@t3tools/client-runtime/state/assistant-home";
import {
  quietRevisionText,
  quietHasStopHistory,
  quietStopList,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnId,
  type QuietThreadState,
  type OrchestrationMessage,
  type OrchestrationThreadActivity,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  cardForDecision,
  loadedQuietActivity,
  quietConversation,
  quietStateFor,
  visibleSummary,
} from "./quietThread";
import type { NeedsYouItem } from "../assistant/useMobileNeedsYou";
import { askSheetState } from "../tasks/askAssistant";

const at = "2026-12-19T20:00:00.000Z";
const turnId = TurnId.make("turn");
const decision = {
  id: "site-terms",
  version: at,
  projectId: ProjectId.make("site"),
  statusId: "terms",
  openedAt: at,
  question: "Keep the site together?",
  recommendation: "Keep one project",
  answer: "Keep one",
};
const state: QuietThreadState = {
  revision: 7,
  updatedAt: at,
  activity: Array.from({ length: 200 }, (_, i) => ({
    id: String(i),
    messageId: String(i),
    turnId,
    at,
    source: "worker",
    action: "Agent turn",
  })),
  decisions: [decision],
  items: [],
  readRevision: 6,
  activeCount: 1,
  alertIds: [],
  history: [],
};
function message(id: string, role: OrchestrationMessage["role"]): OrchestrationMessage {
  return {
    id: MessageId.make(id),
    role,
    text: id,
    createdAt: at,
    updatedAt: at,
    turnId,
    streaming: false,
  };
}
const event: OrchestrationThreadActivity = {
  id: EventId.make("tool"),
  kind: "tool.completed",
  summary: "check",
  tone: "info",
  turnId,
  createdAt: at,
  payload: {},
};
const raw = {
  messages: [
    ...state.activity.map((row) => message(row.id, "assistant")),
    { ...message("question", "user"), turnId: TurnId.make("direct") },
    { ...message("answer", "assistant"), turnId: TurnId.make("direct") },
  ],
  activities: [event, { ...event, kind: "approval.requested" }],
};
const environmentId = EnvironmentId.make("home");
const card: NeedsYouItem = {
  environmentId,
  homeId: environmentId,
  projectId: decision.projectId,
  projectTitle: "Site",
  coordinatorThreadId: ThreadId.make("coord"),
  machineLabel: "Local",
  stale: false,
  canAsk: true,
  direct: true,
  project: {
    id: decision.projectId,
    environmentId,
    title: "Site",
    projectIcon: null,
    faviconPath: null,
    workspaceRoot: null,
  },
  status: {
    id: "terms",
    title: "Terms",
    state: "needs-you",
    updatedAt: at,
    summary: "Terms",
    decision,
  },
};
describe("quiet thread projection", () => {
  it("keeps direct requests, approval prompts and direct replies with 200 routine events, leaving the source intact", () => {
    const shown = quietConversation(raw, state);
    expect(shown.messages.map((m) => m.text)).toEqual(["question", "answer"]);
    expect(shown.activities.map((a) => a.kind)).toEqual(["approval.requested"]);
    expect(raw.messages).toHaveLength(202);
    expect(raw.activities).toHaveLength(2);
  });
  it("preserves tools and replies if a human intervenes during automation", () => {
    const messages = [
      message("intervention", "user"),
      { ...message("reply", "assistant"), quiet: true },
    ];
    expect(quietConversation({ messages, activities: [event] }, state)).toEqual({
      messages,
      activities: [event],
    });
  });
  it("never masks a human or system prompt even with a bad reference", () => {
    const messages = [message("1", "user"), message("2", "system")];
    expect(quietConversation({ ...raw, messages }, state).messages).toEqual(messages);
  });
  it("keeps scheduled prompts, intervention requests and errors when an old agent turn rolls out of the activity window", () => {
    const source = {
      kind: "agent" as const,
      quietOrigin: true as const,
      threadId: ThreadId.make("worker"),
    };
    const scheduled = {
      ...message("scheduled", "user"),
      turnId: TurnId.make("scheduled"),
      source: { ...source, scheduleId: "daily" },
    };
    const activities = [
      { ...event, tone: "approval" as const },
      { ...event, tone: "error" as const },
    ];
    const history = {
      messages: [
        scheduled,
        { ...message("receipt", "user"), source },
        { ...message("automated", "assistant"), quiet: true },
      ],
      activities: [event, ...activities],
    };
    const result = quietConversation(history, { ...state, activity: [] });
    expect(result.messages).toEqual([scheduled]);
    expect(result.activities).toEqual(activities);
  });
  it("preserves all history for workers and when the server lacks a projection", () => {
    const worker = { id: ThreadId.make("worker"), quietThread: state };
    expect(quietConversation(raw, quietStateFor("coord", worker, worker))).toBe(raw);
    expect(quietConversation(raw, undefined)).toBe(raw);
  });
  it("takes the latest coordinator revision across a reconnect", () => {
    const detail = { id: ThreadId.make("coord"), quietThread: state };
    const shell = { ...detail, quietThread: { ...state, revision: 8 } };
    expect(quietStateFor("coord", detail, shell)?.revision).toBe(8);
    expect(quietStateFor("coord", shell, detail)?.revision).toBe(8);
    expect(
      quietStateFor("coord", detail, { ...detail, quietThread: { ...state, readRevision: 7 } })
        ?.readRevision,
    ).toBe(7);
  });
  it("selects the exact card after reordering and rejects ambiguous, changed or answered cards", () => {
    const other = { ...card, projectId: ProjectId.make("other") };
    expect(cardForDecision(decision, [other, card])).toBe(card);
    expect(cardForDecision(decision, [card, other])).toBe(card);
    expect(cardForDecision(decision, [card, card])).toBeUndefined();
    for (const patch of [
      { answer: "Split" },
      { openedAt: "later" },
      { question: "Split?" },
      { recommendation: "Split" },
      { answeredAt: at },
    ]) {
      expect(
        cardForDecision(decision, [
          { ...card, status: { ...card.status, decision: { ...decision, ...patch } } },
        ]),
      ).toBeUndefined();
    }
  });
  it("keeps routine completion text out of the Tasks reply preview", () => {
    const messages = [
      { ...message("question", "user"), turnId: TurnId.make("direct") },
      { ...message("answer", "assistant"), turnId: TurnId.make("direct") },
      message("1", "assistant"),
    ];
    const result = askSheetState(
      { messages, activities: [], session: null, latestTurn: null, quietThread: state },
      "question",
    );
    expect(result.reply?.text).toBe("answer");
  });
});

it("keeps the release hold visible while writing and beyond the three-item cutoff", () => {
  const items = ["progress", "review", "progress", "hold"].map((kind) => ({
    id: kind,
    kind,
    updatedAt: at,
    text: kind,
    projectId: "site",
    statusId: "terms",
  }));
  const busy = { ...state, items };
  expect(visibleSummary(busy, false, true).items.map((item) => item.kind)).toEqual(["hold"]);
  expect(visibleSummary(busy, false, false).hidden).toBe(1);
  expect(visibleSummary(busy, true, true).items).toEqual(items);
});

it("reconstructs older loaded receipts and multi-part answers beyond 200 without duplicating recent activity", () => {
  const old = TurnId.make("older");
  const messages = [
    {
      ...message("report", "user"),
      turnId: null,
      source: {
        kind: "agent" as const,
        quietOrigin: true as const,
        threadId: ThreadId.make("worker"),
      },
    },
    { ...message("first", "assistant"), turnId: old, quiet: true },
    { ...message("second", "assistant"), turnId: old, quiet: true },
    { ...message("recent", "assistant"), quiet: true },
    { ...message("direct", "assistant"), turnId: TurnId.make("direct") },
  ];
  const expanded = loadedQuietActivity(state, messages);
  expect(expanded).toHaveLength(202);
  expect(expanded.slice(0, 2).map((event) => event.id)).toEqual(["report", "turn:older"]);
  expect(expanded.slice(2)).toEqual(state.activity);
});

it("matches an Assistant ask against raw detail while its trusted result stays out of the feed", () => {
  const askId = "abc123def456";
  const detail = {
    activities: [
      {
        ...event,
        kind: "assistant.ask",
        payload: {
          askId,
          question: "What shipped?",
          targets: [{ projectId: "a", title: "A", coordinatorThreadId: "a-coord" }],
        },
      },
    ],
    messages: [
      {
        ...message(`cp-push:a-coord:cp-send:a-coord:ask:${askId}:uuid`, "user"),
        source: {
          kind: "agent" as const,
          quietOrigin: true as const,
          threadId: ThreadId.make("a-coord"),
        },
        text: 'Result from agent "A" (threadId a-coord): completed\n\nE-sign shipped.',
      },
    ],
  };
  const feed = quietConversation(detail, state);
  expect(feed.messages).toEqual([]);
  expect(collectAskCards(detail.activities, detail.messages)[0]?.targets[0]?.answer?.text).toBe(
    "E-sign shipped.",
  );
});

it("keeps mobile revision history available after an explicit hold returns to waiting", () => {
  const item = {
    id: "i",
    projectId: "p",
    statusId: "s",
    updatedAt: at,
    text: "Review",
    kind: "hold",
  };
  const prior = { ...state, decisions: [], items: [item] };
  const waiting = {
    ...prior,
    revision: 8,
    history: [prior],
    items: [{ ...item, kind: "waiting" }],
  };
  const [current] = visibleSummary(prior, false, true).items;
  expect(quietRevisionText(current!)).toBe("Hold · Review");
  expect(quietStopList(waiting).line).toBe("");
  expect(quietHasStopHistory(waiting)).toBe(true);
  expect(quietRevisionText(waiting.history[0]!.items[0]!)).toBe("Hold · Review");
});
