import { coordinatorThinkingSince } from "@cp/client-runtime/state/session-activity";
import { collectAskCards } from "@cp/client-runtime/state/assistant-home";
import {
  quietRevisionText,
  quietHasStopHistory,
  quietStopList,
  EnvironmentId,
  EventId,
  quietReceiptLabel,
  MessageId,
  ProjectId,
  ThreadId,
  TurnId,
  type QuietThreadState,
  type OrchestrationMessage,
  type OrchestrationThreadActivity,
} from "@cp/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  cardForDecision,
  quietMobileHistory,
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
    threadId: "worker",
    boardStatusId: "site",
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
  it("keeps requests, approval prompts and every coordinator reply with 200 routine events, leaving the source intact", () => {
    const shown = quietConversation(raw, state);
    expect(shown.messages).toEqual(raw.messages);
    expect(shown.activities.map((a) => a.kind)).toEqual(["approval.requested"]);
    expect(raw.messages).toHaveLength(202);
    expect(raw.activities).toHaveLength(2);
  });
  it("folds tools but preserves replies if a human intervenes", () => {
    const messages = [
      message("intervention", "user"),
      { ...message("reply", "assistant"), quiet: true },
    ];
    expect(quietConversation({ messages, activities: [event] }, state)).toEqual({
      messages,
      activities: [],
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
    expect(result.messages).toEqual([scheduled, history.messages[2]]);
    expect(result.activities).toEqual([activities[0]]);
  });
  it.each([
    ["live", undefined],
    ["after a reload", true],
  ] as const)("shows the answer to a delegated question %s", (_when, quiet) => {
    const asked = TurnId.make("asked");
    const source = {
      kind: "agent" as const,
      quietOrigin: true as const,
      threadId: ThreadId.make("worker"),
    };
    const detail = {
      messages: [
        { ...message("ask", "user"), turnId: asked },
        { ...message("delegated", "assistant"), turnId: asked },
        { ...message("result", "user"), source },
        message("thinking", "reasoning"),
        { ...message("final", "assistant"), ...(quiet ? { quiet } : {}) },
      ],
      activities: raw.activities,
    };
    const turn = { id: "turn", at, source: "worker", action: "Agent turn", turnId };
    // The answer also survives once its turn leaves the bounded activity window.
    for (const activity of [state.activity, [turn], []]) {
      const view = quietConversation(detail, { ...state, activity });
      expect(view.messages.map((m) => m.id)).toEqual(["ask", "delegated", "final"]);
      expect(view.activities.map((a) => a.kind)).toEqual(["approval.requested"]);
    }
    expect(quietConversation(detail, state, true).messages.map((m) => m.id)).toEqual([
      "ask",
      "delegated",
    ]);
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

it("retains loaded activity and hidden messages beyond 200 without exposing direct replies", () => {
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
  expect(quietMobileHistory({ ...state, decisions: [] }, messages).updates.tail).toEqual([]);
  expect(state.activity).toHaveLength(200);
  expect(messages.at(-1)?.id).toBe("direct");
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

it("places each coordinator update inline at its time and keeps decisions on the latest", () => {
  const t = (minute: number) => `2026-12-19T20:${String(minute).padStart(2, "0")}:00.000Z`;
  const item = (id: string, text: string) => ({
    id,
    kind: "update" as const,
    text,
    projectId: "site",
    statusId: id,
    updatedAt: at,
  });
  const updates: QuietThreadState = {
    ...state,
    revision: 3,
    readRevision: 3,
    activeCount: 0,
    activity: [],
    updatedAt: t(30),
    items: [item("b", "Second update")],
    history: [
      { ...state, revision: 1, updatedAt: t(5), decisions: [], items: [item("a", "First update")] },
      // An unchanged repeat is not shown twice.
      { ...state, revision: 2, updatedAt: t(6), decisions: [], items: [item("a", "First update")] },
    ],
  };
  const reply = { ...message("reply", "user"), createdAt: t(10), turnId: TurnId.make("direct") };
  const history = quietMobileHistory(updates, [reply]);
  const before = history.updates.before.get("reply") ?? [];
  expect(before).toEqual([]);
  expect(history.updates.tail.map((u) => u.id)).toEqual(["quiet:update:3"]);
  expect(history.updates.tail[0]?.decisions).toEqual([decision]);
  expect(quietMobileHistory({ ...updates, activeCount: 2 }, [reply])).toEqual(history);
});

it("keeps the current question without replaying status between direct messages", () => {
  const t = (minute: number) => `2026-12-19T21:${String(minute).padStart(2, "0")}:00.000Z`;
  const item = (id: string, text: string) => ({
    id,
    kind: "update" as const,
    text,
    projectId: "site",
    statusId: id,
    updatedAt: at,
  });
  const revision = (n: number, minute: number, text: string) => ({
    ...state,
    revision: n,
    updatedAt: t(minute),
    decisions: [],
    items: [item("u", text)],
  });
  const updates: QuietThreadState = {
    ...state,
    revision: 6,
    readRevision: 2,
    activeCount: 0,
    updatedAt: t(30),
    // Work from an automated turn between the two direct messages.
    activity: [
      { id: "w", messageId: "w", turnId, at: t(12), source: "worker", action: "Agent turn" },
    ],
    items: [item("u", "Last update")],
    history: [
      revision(1, 12, "Between ask and reply"),
      // Unchanged repeat, still before the reply: not shown twice.
      revision(2, 13, "Between ask and reply"),
      // Same instant as the reply: the reply stays first.
      revision(3, 15, "Tied with reply"),
      revision(4, 16, "After reply A"),
      revision(5, 16, "After reply B"),
    ],
  };
  const direct = TurnId.make("direct");
  const ask = { ...message("ask", "user"), createdAt: t(10), turnId: direct };
  const reply = { ...message("reply", "assistant"), createdAt: t(15), turnId: direct };
  const next = {
    ...message("next", "user"),
    createdAt: t(20),
    turnId: TurnId.make("direct-2"),
  };
  const worker = { ...message("w", "assistant"), createdAt: t(12) };
  const history = quietMobileHistory(updates, [ask, worker, reply, next]);
  const ids = (key: string) => (history.updates.before.get(key) ?? []).map((u) => u.id);
  expect(ids("ask")).toEqual([]);
  expect(ids("reply")).toEqual([]);
  expect(ids("next")).toEqual([]);
  expect(history.updates.tail.map((u) => u.id)).toEqual(["quiet:update:6"]);
  // Decisions stay on the latest update only, and no row shows an unread dot.
  const all = [...history.updates.before.values()].flat().concat(history.updates.tail);
  expect(all.filter((u) => u.decisions.length).map((u) => u.id)).toEqual(["quiet:update:6"]);
  expect(all.every((u) => !u.line.unread)).toBe(true);
  expect(history.updates.before.size).toBe(0);
});

describe("open decisions in the coordinator feed", () => {
  const t = (minute: number) => `2026-12-19T22:${String(minute).padStart(2, "0")}:00.000Z`;
  // Same visible text in every version: only decision metadata or handoffs change.
  const revision = (n: number, minute: number, decisions: QuietThreadState["decisions"]) => ({
    ...state,
    revision: n,
    updatedAt: t(minute),
    decisions,
    items: [],
  });
  const feed = (latest: QuietThreadState) => {
    const history = quietMobileHistory(latest, []);
    return [...history.updates.before.values()].flat().concat(history.updates.tail);
  };
  const answerable = (rows: ReturnType<typeof feed>) => rows.filter((u) => u.decisions.length);

  it("keeps the Answer when the newest update repeats the previous text", () => {
    const latest: QuietThreadState = {
      ...revision(2, 10, [decision]),
      readRevision: 2,
      activeCount: 0,
      activity: [],
      history: [revision(1, 5, [decision])],
    };
    const rows = feed(latest);
    // The repeat is still folded into one row, which now carries the decision.
    expect(rows.map((u) => u.id)).toEqual(["quiet:update:2"]);
    expect(answerable(rows)).toHaveLength(1);
    expect(rows[0]?.decisions).toEqual([decision]);
    expect(cardForDecision(rows[0]!.line.decision ?? rows[0]!.decisions[0]!, [card])).toBe(card);
  });

  it("shows only the latest decision version once when version, deadline or blocking change", () => {
    const next = {
      ...decision,
      version: t(10),
      openedAt: t(10),
      deadline: t(40),
      blocking: true,
    };
    const latest: QuietThreadState = {
      ...revision(3, 10, [next]),
      readRevision: 3,
      activeCount: 0,
      activity: [],
      history: [revision(1, 5, [decision]), revision(2, 7, [{ ...decision, deadline: t(30) }])],
    };
    const rows = feed(latest);
    expect(rows).toHaveLength(1);
    const [row] = answerable(rows);
    expect(answerable(rows)).toHaveLength(1);
    expect(row?.decisions).toEqual([next]);
    // Answer opens the card for the current version, never the superseded one.
    expect(row?.line.decision).toEqual(next);
    const current = { ...card, status: { ...card.status, decision: next } };
    expect(cardForDecision(row!.line.decision!, [card, current])).toBe(current);
  });

  it("removes every Answer once the decision is resolved", () => {
    const latest: QuietThreadState = {
      ...revision(3, 12, []),
      readRevision: 3,
      activeCount: 0,
      activity: [],
      history: [revision(1, 5, [decision]), revision(2, 8, [decision])],
    };
    const rows = feed(latest);
    expect(rows).toEqual([]);
    expect(answerable(rows)).toEqual([]);
  });
});

describe("coordinator interactions in a steered turn", () => {
  const steered = TurnId.make("steered");
  const call = (id: string, tool: string, extra: Partial<OrchestrationThreadActivity> = {}) =>
    ({
      ...event,
      id: EventId.make(id),
      summary: "cplane · " + tool,
      tone: "tool",
      turnId: steered,
      payload: { itemType: "mcp_tool_call", data: { item: { server: "cplane", tool } } },
      ...extra,
    }) as OrchestrationThreadActivity;
  const quiet = { ...state, activity: [], activeCount: 0 };
  const ask = { ...message("ask", "user"), turnId: steered };
  const activities = [
    call("send", "cp_agent_message"),
    call("status", "cp_status_set"),
    call("broken", "cp_agent_message", { tone: "error" }),
    call("browse", "preview_click"),
  ];

  it("hides internal activity without hiding requests or Assistant commands", () => {
    const view = quietConversation({ messages: [ask], activities }, quiet);
    expect(view.activities).toEqual([]);
    const claim = {
      ...event,
      kind: "agent-instruction.claim",
      summary: "Reserved a coordinator instruction",
      tone: "info" as const,
    };
    const requests = ["approval.requested", "user-input.requested", "auth.required"].map(
      (kind) => ({ ...claim, kind }),
    );
    const failure = { ...claim, kind: "session.error", tone: "error" as const };
    const undelivered = { ...failure, kind: "user-message.undelivered" };
    const mixed = {
      messages: [ask],
      activities: [claim, ...requests, ...activities, failure, undelivered],
    };
    expect(quietConversation(mixed, quiet).activities).toEqual([...requests, failure, undelivered]);
    expect(quietConversation(mixed, undefined)).toBe(mixed);
    for (const activeCount of [0, 3]) {
      const history = quietMobileHistory({ ...quiet, activeCount, decisions: [] }, [ask]);
      expect(history.updates.before.size).toBe(0);
      expect(history.updates.tail).toEqual([]);
    }
    // The Assistant keeps its own calls inline.
    expect(quietConversation({ messages: [ask], activities }, quiet, true).activities).toEqual(
      activities,
    );
  });
});

it("filters a replayed pulse without hiding an open decision", () => {
  const pulse = {
    id: "agent:pulse",
    statusId: "agent:pulse",
    projectId: "site",
    kind: "progress",
    updatedAt: "2026-12-19T20:02:00.000Z",
    text: "The build passed. Review is still running.",
  };
  const first = { ...state, revision: 1, activity: [] };
  const source = { ...pulse, id: "agent:build", kind: "done", text: "Build finished" };
  const progress = { ...first, revision: 2, items: [pulse, source], updatedAt: pulse.updatedAt };
  const reply = { ...message("reply", "user"), createdAt: "2026-12-19T20:03:00.000Z" };
  const detail = {
    id: "pulse:coordinator:2",
    at: pulse.updatedAt,
    source: "Coordinator",
    action: "Progress update",
    result: "Both build targets passed.",
  };
  const current = structuredClone({
    ...progress,
    activity: [detail, detail],
    revision: 3,
    updatedAt: "2026-12-19T20:04:00.000Z",
    history: [progress, first, progress],
    items: [{ ...pulse, updatedAt: "2026-12-19T20:04:00.000Z" }],
  });
  const { updates } = quietMobileHistory(current, [reply]);
  const rows = updates.before.get("reply") ?? [];
  expect(rows.map((row) => row.line.visibleText)).toEqual([decision.question]);
  expect(rows[0]?.decisions).toEqual([decision]);
  expect(updates.tail).toEqual([]);
});

it("does not recreate old pulse targets after replay", () => {
  const revision = (n: number) => {
    const updatedAt = `2026-12-19T21:0${n}:00Z`;
    return {
      ...state,
      revision: n,
      updatedAt,
      decisions: [],
      items: [
        {
          id: "agent:pulse",
          statusId: "agent:pulse",
          projectId: "p",
          kind: "progress",
          updatedAt,
          text: "Update " + n,
        },
      ],
    };
  };
  const current = {
    ...revision(2),
    history: [revision(1), revision(1)],
    activity: [2, 1, 2].map((n) => ({
      id: "pulse:t:" + n,
      source: "Coordinator",
      action: "Progress update",
      at: revision(n).updatedAt,
      result: "Detail " + n,
    })),
  };
  expect(
    quietMobileHistory(current, []).updates.tail.map((row) => [
      row.line.visibleText,
      row.reply?.revision,
    ]),
  ).toEqual([]);
});

it("keeps null-turn deliveries off the coordinator feed across replay", () => {
  const idle = { ...state, activity: [], activeCount: 0 };
  const queued = {
    ...event,
    id: EventId.make("queued"),
    turnId: null,
    kind: "agent-results.queued",
    summary: "Result queued for linked manager",
    payload: { detail: "Review reported to Coordinator updates." },
  };
  const alone = { messages: [], activities: [queued, queued] };
  expect(quietConversation(alone, idle).activities).toEqual([]);
  expect(quietMobileHistory(idle, []).updates.before.size).toBe(0);
  const direct = { ...message("user", "user"), createdAt: "2026-12-19T20:01:00.000Z" };
  const later = {
    ...queued,
    id: EventId.make("later"),
    createdAt: "2026-12-19T20:02:00.000Z",
    kind: "agent-results.reconciled",
  };
  const error = { ...queued, id: EventId.make("error"), tone: "error" as const };
  const approval = {
    ...queued,
    id: EventId.make("approval"),
    tone: "approval" as const,
    kind: "approval.requested",
  };
  const mixed = { messages: [direct], activities: [queued, queued, error, approval, later] };
  expect(quietConversation(mixed, idle)).toEqual({
    messages: [direct],
    activities: [approval],
  });
  expect(quietConversation(structuredClone(mixed), structuredClone(idle))).toEqual({
    messages: [direct],
    activities: [approval],
  });
  expect(quietConversation(alone, idle, true)).toEqual(alone);
});

it("folds turn receipts once without replaying unverified finishes or inferring resolution", () => {
  const old = {
    id: "agent:m",
    statusId: "agent:m",
    projectId: "one",
    kind: "done",
    updatedAt: at,
    text: "manager: PDF delivery finished",
  };
  const pulse = { ...old, id: "agent:pulse", kind: "progress", text: "PDF delivery finished." };
  const snapshot = {
    ...state,
    decisions: [],
    activeCount: 0,
    revision: 2,
    history: [{ revision: 1, updatedAt: at, items: [old, pulse], decisions: [] }],
    items: [],
    activity: [
      { id: "pulse:t:1", source: "Coordinator", action: "Progress update", at, result: old.text },
    ],
  };
  const markers = ["turn.started", "turn.completed"].map((kind) => ({
    ...event,
    kind,
    id: EventId.make(kind),
    summary: kind,
  }));
  for (const replay of [snapshot, structuredClone(snapshot)]) {
    const activities = [...markers, markers[0]!];
    expect(quietConversation({ messages: [], activities }, replay).activities).toEqual([]);
    const history = quietMobileHistory(replay, []);
    expect(history.updates.tail).toEqual([]);
    const confirmed = {
      ...replay,
      items: [{ ...old, id: '["one","pdf"]', statusId: "pdf", text: "PDF delivered" }],
    };
    expect(quietMobileHistory(confirmed, []).updates.tail.map((u) => u.line.visibleText)).toEqual(
      [],
    );
  }
});

it("suppresses current and historical holds alongside synthetic bullets", () => {
  const pulse = {
    id: "agent:pulse",
    statusId: "agent:pulse",
    projectId: "site",
    kind: "progress",
    updatedAt: at,
    text: "• Signing awaits a certificate.",
  };
  const hold = {
    ...pulse,
    id: "hold",
    kind: "hold",
    text: "Signing awaits a certificate",
    updatedAt: "2026-12-18T12:00:00Z",
  };
  const overflow = { ...pulse, id: "other", text: "Checks passed. Review is next." };
  const view = quietMobileHistory(
    {
      ...state,
      history: [{ ...state, decisions: [], items: [hold] }],
      decisions: [],
      items: [pulse, hold, overflow],
    },
    [],
  );
  expect(view.updates.tail).toEqual([]);
});

it("suppresses automatic progress from every source after reload", () => {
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
    const rows = quietMobileHistory(snapshot, []).updates.tail;
    expect(rows).toEqual([]);
  }
});

it("restores an older answer and classified reply after the last 200 events", () => {
  const old = {
    ...message("old", "assistant"),
    turnId: TurnId.make("prior"),
    quiet: true,
    quietEvidence: {
      activity: {
        id: "turn:prior",
        action: "Agent turn",
        at,
        source: "Worker",
        turnId: "prior",
        threadId: "worker",
        boardStatusId: "row",
      },
    },
  };
  const answer = {
    ...message("answer", "user"),
    turnId: null,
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
  const detail = {
    id: ThreadId.make("c"),
    messages: [answer, old],
    quietThread: state,
    activities: [],
  };
  const current = quietStateFor("c", detail, detail)!;
  expect(quietConversation(detail, current).messages).toEqual([answer, old]);
  expect(current.answerReceipts?.some((r) => r.messageId === "answer")).toBe(true);
  expect(
    quietConversation({ ...detail, messages: [answer, { ...old, quiet: false }] }, current)
      .messages,
  ).toHaveLength(2);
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
    ...message("answer", "user"),
    turnId: null,
    quietEvidence: { answers: [receipt] },
  };
  const retry = (quietThread: QuietThreadState) => {
    const detail = { id: ThreadId.make("c"), quietThread, messages: [answer] };
    const current = quietStateFor("c", detail, detail);
    return quietReceiptLabel(current?.answerReceipts, "answer")?.retryable;
  };
  expect(retry(state)).toBe(false);
  expect(retry({ ...state, answerReceipts: [receipt] })).toBe(true);
});

it("shows Thinking only for a live coordinator turn, never for an idle session or a finished turn", () => {
  const turn = { state: "running" as const, startedAt: at, requestedAt: at, completedAt: null };
  expect(coordinatorThinkingSince(turn)).toBe(at);
  expect(coordinatorThinkingSince({ ...turn, completedAt: at })).toBeNull();
  expect(coordinatorThinkingSince({ ...turn, state: "completed" })).toBeNull();
  expect(coordinatorThinkingSince(undefined)).toBeNull();
});
