import { statusTrigger, statusWrite } from "./statusModel.ts";
import { makeStatusUpdating } from "./statusUpdates.ts";
import * as DateTime from "effect/DateTime";
import * as NodeSqlite from "node:sqlite";
import { QuietThreadEngine } from "../quietThreads/engine.ts";
import * as Effect from "effect/Effect";
import {
  isThreadAlert,
  coordinatorAlerts,
  type OrchestrationEvent,
  pulseReplyId,
  quoteReplyText,
  quoteReplyForProvider,
  clarificationDestinationMatches,
  EnvironmentId,
  MessageId,
  ProjectId,
  quietReceiptLabel,
  ThreadId,
  type AssistantStatusBoard,
  type ProjectStatus,
  type QuietThreadState,
} from "@cp/contracts";
import { expect, it } from "@effect/vitest";
import {
  answerReceipts,
  automaticStatusId,
  assistantBoards,
  assistantCorrections,
  holdAssistantAnswers,
  numberedChoices,
  parseNumberedAnswers,
  correctedAnswers,
  quietStatus,
} from "./quietStatus.ts";

const at = "2026-12-19T20:00:00.000Z";
const question = {
  question: "Keep the marketing site in one project?",
  recommendation: "Keep it together",
  answer: "Keep one project",
  openedAt: at,
};
const row: ProjectStatus = {
  id: "marketing-site",
  title: "Marketing site",
  state: "needs-you",
  kind: "decide",
  summary: "Awaiting a decision",
  updatedAt: at,
  decision: question,
};
const board = (machine: string, status = row): AssistantStatusBoard => ({
  projectId: ProjectId.make("site"),
  projectTitle: "Site",
  environmentId: EnvironmentId.make(machine),
  machineLabel: machine,
  coordinatorThreadId: ThreadId.make("owner"),
  stale: false,
  statuses: [status],
});
const first = board("one");
const second = board("two");
const snapshot = (boards: AssistantStatusBoard[], revision: number) => ({
  ...quietStatus(boards, true, new Set(), new Set()),
  revision,
  updatedAt: at,
});
const state: QuietThreadState = {
  ...snapshot([second, first], 2),
  history: [snapshot([first, second], 1)],
  activity: [],
  readRevision: 0,
  activeCount: 0,
  alertIds: [],
};

it("keeps machine identities separate and excludes revoked, ambiguous and offline boards", () => {
  const machines = [first, second].map((b) => ({
    environmentId: b.environmentId,
    label: b.machineLabel,
    state: "online" as const,
  }));
  const read = (...boards: AssistantStatusBoard[]) =>
    assistantBoards({ boards, machines, items: [] });
  expect(read(first, first, second, board("offline"))).toEqual([first, second]);
  expect(read({ ...first, stale: true }, second)).toEqual([second]);
  expect(read(first, { ...first, coordinatorThreadId: ThreadId.make("other") })).toEqual([]);
});

it("holds a partial batch once and respects the quoted question version", () => {
  const answerMessageId = MessageId.make("batch");
  const answered = { ...question, answeredAt: at, answerMessageId };
  const second = { ...answered, openedAt: "2026-12-19T20:00:01.000Z" };
  const pending = { ...question, openedAt: "2026-12-19T20:00:02.000Z" };
  const partial = { ...row, decision: pending, questions: [answered, second, pending] };
  expect(correctedAnswers("Stop", [partial])).toEqual([answerMessageId]);
  const targets = [board("one", partial)];
  expect(assistantCorrections("Stop", targets)).toMatchObject([{ openedAt: at }]);
  const stop = (version: string) =>
    `Re: Marketing site [status:marketing-site@${Date.parse(version)}]\n\nStop`;
  expect(assistantCorrections(stop(second.openedAt), targets)).toMatchObject([
    { openedAt: second.openedAt },
  ]);
  expect(correctedAnswers(stop(pending.openedAt), [partial])).toEqual([]);
});

it("withdraws only the named handoff and leaves delivery failures unresolved", () => {
  const answerMessageId = MessageId.make("answer");
  const answered = { ...row, decision: { ...question, answeredAt: at, answerMessageId } };
  const other = {
    ...answered,
    id: "invoice",
    title: "Invoice",
    decision: { ...answered.decision, answerMessageId: MessageId.make("different") },
  };
  const correction = "Correction: don't split the marketing site.";
  expect(correctedAnswers(correction, [answered, other])).toEqual([answerMessageId]);
  expect(correctedAnswers("How is the marketing site?", [answered])).toEqual([]);
  expect(correctedAnswers(correction, [row])).toEqual([]);
  const target = board("two", answered);
  expect(assistantCorrections(correction, [target])).toEqual([
    {
      environmentId: target.environmentId,
      projectId: target.projectId,
      coordinatorThreadId: target.coordinatorThreadId,
      statusId: row.id,
      openedAt: at,
    },
  ]);
  expect(assistantCorrections(correction, [target, board("one", answered)])).toHaveLength(2);
  const shared = (id: string) =>
    quietStatus([{ ...target, failedAnswerIds: [id] }], true, new Set(), new Set());
  expect(shared(answerMessageId).items).toMatchObject([
    { kind: "failed", text: "Answer not delivered" },
  ]);
  expect(shared(answerMessageId).items[0]).not.toHaveProperty("answerMessageId");
  const received = answerReceipts("site", "owner", [], [answered], new Map());
  expect(received[0]?.stage).toBe("received");
  const next = (state: string) =>
    answerReceipts("site", "owner", received, [], new Map([[answerMessageId, state]]));
  expect(next("correction-requested")[0]?.stage).toBe("received");
  expect(next("corrected")[0]?.stage).toBe("held");
  expect(next("dropped")[0]?.retryable).toBeUndefined();
  const dropped = answerReceipts(
    "site",
    "owner",
    received,
    [answered],
    new Map([[answerMessageId, "dropped"]]),
  );
  expect(dropped[0]).toMatchObject({ stage: "failed", retryable: true });
  expect(answerReceipts("site", "owner", dropped, [], new Map())[0]?.retryable).toBeUndefined();
  expect(next("interrupted")[0]?.retryable).toBeUndefined();
  expect(next("pending")[0]?.stage).toBe("queued");
  const delivered = next("completed");
  expect(delivered[0]?.stage).toBe("delivered");
  expect(answerReceipts("site", "owner", delivered, [], new Map())).toEqual(delivered);
  expect(answerReceipts("site", "other", received, [], new Map())).toEqual([]);
  const replacement = {
    ...answered,
    decision: { ...answered.decision, answerMessageId: MessageId.make("new") },
  };
  expect(
    answerReceipts("site", "owner", received, [replacement], new Map()).map((r) => r.stage),
  ).toEqual(["replaced", "received"]);
});

it("treats a user Hold as a reply without claiming delivery was held", () => {
  const id = MessageId.make("hold");
  const hold = { ...row, decision: { ...question, heldAt: at, answerMessageId: id } };
  const received = answerReceipts("site", "owner", [], [hold], new Map());
  expect(received[0]?.stage).toBe("received");
  expect(quietReceiptLabel(received, id)?.text).toBe("Received");
  const delivered = answerReceipts("site", "owner", received, [hold], new Map([[id, "completed"]]));
  expect(quietReceiptLabel(delivered, id)?.text).toBe("Delivered");
});

it("replaces a blocked answer even when the delivery hold is still recorded", () => {
  const id = MessageId.make("blocked");
  const answered = { ...row, decision: { ...question, answeredAt: at, answerMessageId: id } };
  const delivery = new Map([[id, "corrected"]]);
  const blocked = answerReceipts("site", "owner", [], [answered], delivery);
  expect(quietReceiptLabel(blocked, id)?.text).toBe("Delivery held");
  const newer = MessageId.make("newer");
  const replacement = {
    ...row,
    decision: { ...question, answeredAt: "2026-12-19T20:01:00.000Z", answerMessageId: newer },
  };
  const receipts = answerReceipts("site", "owner", blocked, [replacement], delivery);
  expect(quietReceiptLabel(receipts, id)).toEqual({
    text: "Replaced by your newer answer",
    failed: false,
    retryable: false,
  });
  expect(quietReceiptLabel(receipts, newer)?.text).toBe("Received");
});

it("keeps a requested correction distinct from a proven hold during delivery races", () => {
  const id = MessageId.make("reply");
  const answered = { ...row, decision: { ...question, answeredAt: at, answerMessageId: id } };
  const queued = answerReceipts("site", "owner", [], [answered], new Map([[id, "pending"]]));
  const requested = answerReceipts(
    "site",
    "owner",
    queued,
    [],
    new Map([[id, "correction-requested"]]),
  );
  expect(requested).toEqual(queued);
  const completed = new Map([[id, "completed"]]);
  expect(answerReceipts("site", "owner", requested, [], completed)[0]?.stage).toBe("delivered");
  const held = answerReceipts("site", "owner", requested, [], new Map([[id, "corrected"]]));
  expect(held[0]?.stage).toBe("held");
  expect(answerReceipts("site", "owner", held, [], completed)).toEqual(held);
});

it("confirms only the acknowledged version and preserves it on reconnect", () => {
  const id = MessageId.make("reply");
  const answered = { ...row, decision: { ...question, answeredAt: at, answerMessageId: id } };
  const delivered = answerReceipts("site", "owner", [], [answered], new Map([[id, "completed"]]));
  const confirmed = { ...answered, decision: { ...answered.decision, confirmedAt: at } };
  const newer = {
    ...confirmed,
    decision: { ...confirmed.decision, openedAt: "2026-12-19T20:01:00.000Z" },
  };
  const other = answerReceipts("site", "owner", delivered, [newer], new Map());
  expect(other.map((r) => r.stage)).toEqual(["delivered", "confirmed"]);
  const matched = answerReceipts("site", "owner", delivered, [confirmed], new Map());
  expect(matched[0]?.stage).toBe("confirmed");
  expect(answerReceipts("site", "owner", matched, [], new Map([[id, "pending"]]))).toEqual(matched);
});

it("keeps explicit holds separate from approvals and rejects duplicate choices", () => {
  expect(parseNumberedAnswers("Yes to 1 and 3, hold off on 2")?.choices).toEqual(
    new Map([
      [1, true],
      [3, true],
      [2, false],
    ]),
  );
  expect(parseNumberedAnswers("yes to 1, hold off on 1")).toHaveProperty("error");
  expect(parseNumberedAnswers("yes to 1, maybe 2")).toHaveProperty("error");
});

it.effect(
  "holds all matching answers on Stop, including partial failure, and flags ambiguous corrections",
  () =>
    Effect.gen(function* () {
      const answered = {
        ...row,
        decision: { ...question, answeredAt: at, answerMessageId: MessageId.make("shared") },
      };
      const targets = [board("one", { ...answered, title: "Stop" }), board("two", answered)];
      const calls: string[] = [];
      const receipt = yield* holdAssistantAnswers("Stop", targets, (input) => {
        calls.push(input.environmentId);
        return Effect.succeed(input.environmentId === first.environmentId);
      });
      expect(calls.sort()).toEqual(["one", "two"]);
      expect(receipt).toContain("1 of 2");
      expect(receipt).toContain("unconfirmed");
      expect(
        yield* holdAssistantAnswers("Correction: keep the marketing site", targets, () =>
          Effect.succeed(true),
        ),
      ).toContain("Clarify");
      expect(
        assistantCorrections("Stop", [board("one", row), { ...targets[1]!, stale: true }]),
      ).toEqual([]);
    }),
);

it("preserves conversational replies, older clients and explicitly empty snapshots", () => {
  expect(parseNumberedAnswers("Yes 2 days works")).toBeUndefined();
  expect(numberedChoices("Yes 2 days works", 2, state, undefined)).toBeUndefined();
  expect(numberedChoices("yes to 2", undefined, state, undefined)).toBeUndefined();
  expect(numberedChoices("yes to 2", 2, { ...state, decisions: [] }, undefined)).toBeUndefined();
  expect(numberedChoices("yes to 2", 1, state, undefined)).toHaveProperty("error");
});

it("uses the production adapter to group routine questions but surface blockers and imminent deadlines immediately", () => {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  let now = Date.parse(at);
  try {
    const engine = new QuietThreadEngine(db, () => now);
    const sync = (id: string, decision = question as NonNullable<ProjectStatus["decision"]>) => {
      const source = board("one", { ...row, decision });
      const status = quietStatus([source], true, new Set(), new Set(), new Map());
      return engine.sync(id, {
        ...status,
        assistantRoutes: new Set([
          JSON.stringify([source.environmentId, source.projectId, source.coordinatorThreadId]),
        ]),
      });
    };
    expect(sync("ordinary").revision).toBe(0);
    expect(sync("blocked", { ...question, blocking: true }).revision).toBe(1);
    expect(
      sync("deadline", {
        ...question,
        deadline: DateTime.formatIso(DateTime.makeUnsafe(now + 20000)),
      }).revision,
    ).toBe(1);
    now += 29000;
    expect(sync("ordinary").revision).toBe(0);
    now += 1000;
    expect(sync("ordinary").revision).toBe(1);
  } finally {
    db.close();
  }
});

it("projects waiting verbatim and escalates only explicit signals", () => {
  for (const signal of [undefined, "hold", "risk"] as const) {
    const status: ProjectStatus = {
      id: "watch",
      title: "Release hold?",
      summary: "Risk review",
      kind: "waiting",
      state: "working",
      waitingOn: "Approval",
      updatedAt: at,
      ...(signal ? { signal } : {}),
    };
    expect(
      quietStatus([{ ...board("m", status), mark: "ring" }], true, new Set(), new Set()).items,
    ).toMatchObject([
      {
        kind: signal ?? "waiting",
        projectMark: "ring",
        title: status.title,
        waitingOn: "Approval",
      },
    ]);
  }
});

it("keeps raw action, summary and worker details out of Assistant items", () => {
  const status: ProjectStatus = {
    id: "approval",
    title: "Review changes",
    summary: "Awaiting review",
    kind: "your-move",
    state: "needs-you",
    action: "Read the draft",
    detail: "Internal notes",
    updatedAt: at,
  };
  const result = quietStatus([board("m", status)], true, new Set(), new Set());
  expect(result.items[0]).toMatchObject({ title: status.title, since: at });
  for (const text of [status.summary, status.action, status.detail])
    expect(JSON.stringify(result.items)).not.toContain(text);
  const waiting = quietStatus(
    [board("m", { ...status, kind: "waiting", waitingOn: "Approval", state: "working" })],
    true,
    new Set(),
    new Set(),
  );
  expect(JSON.stringify(waiting.items)).not.toContain(status.summary);
  expect(
    quietStatus([{ ...board("m"), mark: "leaf" }], true, new Set(), new Set()).decisions[0]
      ?.projectMark,
  ).toBe("leaf");
});

it("distinguishes the same waiting text in legacy coordinator and Assistant revisions", () => {
  for (const signal of ["risk", "hold"] as const) {
    const status: ProjectStatus = {
      id: "gate",
      title: "Release",
      summary: "Internal review",
      updatedAt: at,
      state: "working",
      kind: "waiting",
      waitingOn: "Approval",
      signal,
    };
    const label = signal === "risk" ? "Risk" : "Hold";
    const project = board("one", status);
    expect(quietStatus([project], false, new Set(), new Set()).items[0]?.text).toBe(
      label + " · Internal review Approval",
    );
    expect(quietStatus([project], true, new Set(), new Set()).items[0]?.text).toBe(
      label + " · Site: Release",
    );
  }
});

it("binds a clarification to the seen update without answering or withdrawing a decision", () => {
  const item = {
    id: "agent:pulse",
    statusId: "agent:pulse",
    projectId: "site",
    kind: "progress",
    text: "Check the deployment",
    updatedAt: at,
  };
  const prior = { ...snapshot([first], 7), items: [item] };
  const current = { ...state, revision: 8, history: [prior] };
  const ref = {
    messageId: `agent:pulse:7:${at}:team`,
    label: "coordinator update 7",
    text: item.text,
  };
  const reply = quoteReplyText(ref, "yes 2");
  const owner = "team/".repeat(60);
  const longReply = quoteReplyText({ ...ref, messageId: pulseReplyId(7, at, owner) }, "why?");
  expect(clarificationDestinationMatches(longReply, owner, current)).toBe(true);
  expect(clarificationDestinationMatches(longReply, owner + "other", current)).toBe(false);
  expect(clarificationDestinationMatches(reply, "team", current)).toBe(true);
  expect(clarificationDestinationMatches(reply, "team-other", current)).toBe(false);
  expect(
    clarificationDestinationMatches(
      quoteReplyText({ ...ref, text: "other" }, "why?"),
      "team",
      current,
    ),
  ).toBe(false);
  expect(quoteReplyForProvider(reply)).toContain("Clarification only");
  expect(numberedChoices(reply, 7, current, undefined)).toBeUndefined();
  expect(parseNumberedAnswers(reply)).toBeUndefined();
  const answered = {
    ...row,
    decision: { ...question, answeredAt: at, answerMessageId: MessageId.make("a") },
  };
  expect(correctedAnswers(quoteReplyText(ref, "stop all"), [answered])).toEqual([]);
});

it("keeps a busy board live without publishing agent turns, deploy counts or silence as chat", () => {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  let now = Date.parse(at);
  const engine = new QuietThreadEngine(db, () => now);
  const updating = makeStatusUpdating();
  const statuses: ProjectStatus[] = [];
  try {
    for (const [index, status] of ["ready", "error", "running"].entries()) {
      const id = "sample-" + index;
      const trigger = statusTrigger({
        type: "thread.session-set",
        metadata: {},
        payload: { session: { threadId: id, status } },
      } as OrchestrationEvent);
      const line: ProjectStatus = {
        id,
        title: id,
        state: "working",
        kind: "in-progress",
        summary: "Checking",
        updatedAt: at,
      };
      if (trigger) {
        const end = updating.begin("site", id);
        expect(updating.has("site", id)).toBe(true);
        const summary = status === "ready" ? "Reviewing results" : "Retrying the check";
        const write = statusWrite(line, {
          id,
          title: id,
          statusKind: "in-progress",
          summary,
          update: summary,
        });
        expect(write?.change).toMatchObject({ id, summary });
        statuses.push({ ...line, summary });
        end();
      } else statuses.push(line);
    }
    expect(statuses.map((s) => s.summary)).toEqual([
      "Reviewing results",
      "Retrying the check",
      "Checking",
    ]);
    for (const elapsed of [0, 20_000, 120_000, 300_001, 600_001]) {
      now = Date.parse(at) + elapsed;
      const snapshot = quietStatus([{ ...first, statuses }], false, new Set(), new Set());
      const state = engine.sync("owner", {
        ...snapshot,
        items: snapshot.items.filter(isThreadAlert),
        agents: [],
        progress: null,
        immediateQuestions: true,
        activeCount: 1,
      });
      expect(state).toMatchObject({ revision: 0, items: [], history: [], alertIds: [] });
      expect(state.progress).toBeUndefined();
      expect(engine.nextDeadline()).toBeNull();
    }
    const urgent = quietStatus([first], false, new Set(), new Set());
    expect(
      engine.sync("owner", { ...urgent, immediateQuestions: true }).decisions[0]?.question,
    ).toBe(question.question);
  } finally {
    db.close();
  }
});

it("requires a single assignment and keeps disconnected workers out of the timeline", () => {
  const worker = ThreadId.make("worker");
  const active: ProjectStatus = {
    id: "one",
    title: "One",
    summary: "Working",
    state: "working",
    kind: "in-progress",
    updatedAt: at,
    agents: [worker],
    remoteAgents: [
      {
        threadId: worker,
        machineId: EnvironmentId.make("remote"),
        machineLabel: "Remote",
        title: "Worker",
        state: "open",
        phase: "stale",
        createdAt: at,
        lastActivityAt: at,
        unreachableSince: at,
        endedAt: null,
      },
    ],
  };
  expect(automaticStatusId([active], worker)).toBe("one");
  expect(automaticStatusId([active, { ...active, id: "two" }], worker)).toBeUndefined();
  expect(automaticStatusId([{ ...row, agents: [worker] }, active], worker)).toBeUndefined();
  const result = quietStatus([board("remote", active)], false, new Set(), new Set());
  const db = new NodeSqlite.DatabaseSync(":memory:");
  try {
    const engine = new QuietThreadEngine(db, () => Date.parse(at) + 600_000);
    expect(
      engine.sync("owner", { ...result, items: result.items.filter(isThreadAlert) }),
    ).toMatchObject({ revision: 0, items: [], alertIds: [] });
    expect(engine.nextDeadline()).toBeNull();
    const delay = {
      id: "checkpoint:one",
      statusId: "one",
      projectId: "site",
      kind: "delayed",
      text: "Contact lost",
      updatedAt: at,
    };
    const risk = { ...delay, id: "risk", kind: "risk" };
    const current = { ...engine.read("owner")!, items: [delay, risk] };
    const filtered = coordinatorAlerts({ ...current, history: [current] });
    expect(filtered.items).toEqual([]);
    expect(filtered.history).toEqual([]);
    expect(current.items).toEqual([delay, risk]);
  } finally {
    db.close();
  }
});
