import * as DateTime from "effect/DateTime";
import * as NodeSqlite from "node:sqlite";
import { QuietThreadEngine } from "../quietThreads/engine.ts";
import * as Effect from "effect/Effect";
import {
  AssistantNeedsYouError,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
  type AssistantStatusBoard,
  type ProjectStatus,
  type QuietThreadState,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import {
  deliverAssistantAnswers,
  assistantAnswers,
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

function assistantAnswer(
  text: string,
  revision: number,
  current: QuietThreadState,
  boards: AssistantStatusBoard[],
) {
  const choices = assistantAnswers(text, revision, current, boards);
  return choices?.length === 1 ? choices[0]?.input : undefined;
}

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
  expect(assistantAnswer("yes to 2", 1, state, read(second, first))).toMatchObject({
    environmentId: second.environmentId,
    statusId: row.id,
    openedAt: at,
    text: question.answer,
  });
  expect(assistantAnswer("yes to 2", 1, state, [first])).toBeUndefined();
  expect(assistantAnswer("yes to 2", 1, state, [second, second])).toBeUndefined();
  expect(
    assistantAnswer("yes to 2", 1, state, [
      board("two", {
        ...row,
        decision: { ...question, answer: "Split the site" },
      }),
    ]),
  ).toBeUndefined();
  for (const text of ["no to 2", "yes to 2, actually no", "yes to 0"]) {
    expect(assistantAnswer(text, 1, state, [first, second])).toBeUndefined();
  }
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
  expect(shared(answerMessageId).items).toMatchObject([{ kind: "failed", statusId: row.id }]);
  expect(shared("unrelated").items).toEqual([]);
  for (const stage of ["error", "interrupted", "corrected"]) {
    const outcome = quietStatus(
      [target],
      false,
      new Set(),
      new Set(),
      new Map([[answerMessageId, stage]]),
    );
    expect(outcome.decisions).toEqual([]);
    expect(outcome.items).toMatchObject([
      { kind: "failed", text: expect.stringContaining("coordinator") },
    ]);
  }
});

it("routes each affirmative once in frozen order, leaving revoked, changed and negative choices pending", () => {
  const third = { ...first, projectId: ProjectId.make("other") };
  const boards = [first, second, third];
  const current = {
    ...state,
    ...snapshot(boards.toReversed(), 2),
    history: [snapshot(boards, 1)],
  };
  const answers = (text: string, live = boards) => assistantAnswers(text, 1, current, live);
  expect(answers("yes to 1 and 2, no to 3")?.map((a) => a.input?.environmentId)).toEqual([
    "one",
    "two",
    undefined,
  ]);
  expect(answers("yes to 1, 2 and 3", [first, third])?.map((a) => a.input?.projectId)).toEqual([
    "site",
    undefined,
    "other",
  ]);
  const changed = board("one", {
    ...row,
    decision: { ...question, openedAt: "2026-12-19T21:00:00.000Z" },
  });
  expect(answers("yes to 1 and 2", [changed, second])?.map((a) => a.input?.environmentId)).toEqual([
    undefined,
    "two",
  ]);
  for (const text of [
    "yes to 1, no to 1",
    "yes 1 and 1",
    "yes to 1 or 2",
    "yes 1, actually wait",
  ]) {
    expect(answers(text)).toBeUndefined();
  }
  const wrongId = { ...current, decisions: current.decisions.map((d) => ({ ...d, id: "other" })) };
  expect(assistantAnswers("yes 1", 2, wrongId, boards)?.[0]?.input).toBeUndefined();
});

it.effect("returns one receipt when another Project becomes unavailable during delivery", () =>
  Effect.gen(function* () {
    const answers = assistantAnswers("yes to 1 and 2, no to 3", 1, state, [first, second])!;
    const sent: string[] = [];
    const receipt = yield* deliverAssistantAnswers(answers, (input) => {
      sent.push(input.environmentId);
      return input.environmentId === first.environmentId
        ? Effect.succeed({ queued: true })
        : Effect.fail(new AssistantNeedsYouError({ detail: "Permission revoked" }));
    });
    expect(sent).toEqual(["one", "two"]);
    expect(receipt.split("\n")).toEqual([
      "1. Keep one project. Queued for the coordinator.",
      "2. Delivery unconfirmed. Check Status before retrying.",
      "3. No alternative authorized. Choose Other to clarify.",
      "Verification pending.",
    ]);
  }),
);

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
      const status = quietStatus([source], true, new Set(), new Set(), new Map(), now);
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
