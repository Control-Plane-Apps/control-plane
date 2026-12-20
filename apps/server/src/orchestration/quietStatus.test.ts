import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
  type AssistantStatusBoard,
  type ProjectStatus,
  type QuietThreadState,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import {
  assistantAnswer,
  assistantBoards,
  assistantCorrection,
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
  const read = (...boards: AssistantStatusBoard[]) => assistantBoards({ boards, machines, items: [] });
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
  expect(assistantAnswer("yes to 2", 1, state, [board("two", {
    ...row, decision: { ...question, answer: "Split the site" },
  })])).toBeUndefined();
  for (const text of ["no to 2", "yes to 1 and 2", "yes to 2, actually no", "yes to 0"]) {
    expect(assistantAnswer(text, 1, state, [first, second])).toBeUndefined();
  }
});

it("withdraws only the named handoff and leaves delivery failures unresolved", () => {
  const answerMessageId = MessageId.make("answer");
  const answered = { ...row, decision: { ...question, answeredAt: at, answerMessageId } };
  const other = {
    ...answered, id: "invoice", title: "Invoice",
    decision: { ...answered.decision, answerMessageId: MessageId.make("different") },
  };
  const correction = "Correction: don't split the marketing site.";
  expect(correctedAnswers(correction, [answered, other])).toEqual([answerMessageId]);
  expect(correctedAnswers("How is the marketing site?", [answered])).toEqual([]);
  expect(correctedAnswers(correction, [row])).toEqual([]);
  const target = board("two", answered);
  expect(assistantCorrection(correction, [target])).toEqual({
    environmentId: target.environmentId,
    projectId: target.projectId,
    coordinatorThreadId: target.coordinatorThreadId,
    statusId: row.id,
    openedAt: at,
  });
  expect(assistantCorrection(correction, [target, board("one", answered)])).toBeUndefined();
  const shared = (id: string) => quietStatus(
    [{ ...target, failedAnswerIds: [id] }], true, new Set(), new Set(),
  );
  expect(shared(answerMessageId).items).toMatchObject([{ kind: "failed", statusId: row.id }]);
  expect(shared("unrelated").items).toEqual([]);
  for (const stage of ["error", "interrupted", "corrected"]) {
    const outcome = quietStatus([target], false, new Set(), new Set(), new Map([[answerMessageId, stage]]));
    expect(outcome.decisions).toEqual([]);
    expect(outcome.items).toMatchObject([{ kind: "failed", text: expect.stringContaining("coordinator") }]);
  }
});
