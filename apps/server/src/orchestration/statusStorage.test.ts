import { fleetOnRelease } from "./StatusDeadlineReactor.ts";
import { statusExpiry } from "./statusDecider.ts";
import {
  CommandId,
  MessageId,
  ProjectId,
  ThreadId,
  statusReplyText,
  type OrchestrationReadModel,
  type ProjectStatus,
  type ProjectStatusChange,
} from "@cp/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import {
  applyStatusUpsert,
  decideStatusSet,
  statusReplyEvents,
  STATUS_DECISION_OWNER_ONLY,
  withStatus,
} from "./statusDecider.ts";
import { answerReceipts } from "./quietStatus.ts";
import { makeStatusUpdating } from "./statusUpdates.ts";
import * as Legacy from "../reach/status139.fixture.ts";

const now = "2026-12-21T00:00:00.000Z";
const projectId = ProjectId.make("acme");
const threadId = ThreadId.make("owner");
const commandId = CommandId.make("set");
const messageId = MessageId.make("reply");
const model = (statuses: readonly ProjectStatus[]) =>
  ({
    projects: [
      { id: projectId, deletedAt: null, assistant: { coordinatorThreadId: threadId, statuses } },
    ],
    threads: [{ id: threadId, projectId, deletedAt: null, archivedAt: null }],
  }) as unknown as OrchestrationReadModel;
const row = { kind: "upsert", id: "ship", title: "Ship", summary: "Ready" } as const;
const questions = [
  { question: "Change the name?", answer: "Rename", recommendation: "Rename", rank: "normal" },
  { question: "Release?", answer: "Yes", recommendation: "Yes", rank: "deploy" },
  { question: "Archive?", answer: "Archive", recommendation: "Archive", rank: "irreversible" },
] as const;
const create = () => {
  const result = applyStatusUpsert({
    readModel: model([]),
    projectId,
    statuses: [],
    change: { ...row, questions },
    now,
  });
  if (typeof result === "string") throw new Error(result);
  return result;
};

it("adds, reopens and asks questions alongside a thousand visible workstreams", () => {
  const statuses: ProjectStatus[] = Array.from({ length: 1000 }, (_, i) => ({
    id: `row-${i}`,
    title: `Row ${i}`,
    summary: "Started",
    state: "working",
    updatedAt: now,
  }));
  statuses.push({ id: "old", title: "Old", state: "done", summary: "Finished", updatedAt: now });
  const write = (change: Extract<ProjectStatusChange, { kind: "upsert" }>) => {
    const result = applyStatusUpsert({
      readModel: model(statuses),
      projectId,
      statuses,
      change,
      now,
    });
    if (typeof result === "string") throw new Error(result);
    return result;
  };
  statuses.push(write({ ...row, statusKind: "queued" }));
  const reopened = write({ kind: "upsert", id: "old", statusKind: "in-progress" });
  expect(reopened.kind).toBe("in-progress");
  const asked = write({ ...row, id: "review", title: "Review", questions });
  expect(asked.questions).toHaveLength(3);
  expect(Legacy.decodeStatus(asked).decision?.question).toBe("Release?");
});

it.effect(
  "ranks open questions, projects one message atomically and accepts the remaining legacy reply",
  () =>
    Effect.gen(function* () {
      const status = create();
      const legacy = Legacy.decodeStatus(status);
      expect(legacy.decision?.question).toBe("Release?");
      const input = {
        messageId,
        threadId,
        commandId,
        createdAt: now,
        text: statusReplyText(legacy.title, "Answers", {
          statusId: legacy.id,
          openedAt: legacy.decision!.openedAt,
        }),
      };
      const answers = [
        { openedAt: status.questions![1]!.openedAt, response: "Yes" },
        { openedAt: status.questions![0]!.openedAt, response: "Keep it" },
      ];
      const events = yield* statusReplyEvents(model([status]), { ...input, answers });
      expect(events).toHaveLength(1);
      const payload = events[0]!.payload;
      if (!("statusId" in payload) || !("status" in payload) || !payload.status)
        throw new Error("Missing status");
      const marker = withStatus(
        { coordinatorThreadId: threadId, statuses: [status] },
        status.id,
        payload.status,
      );
      const partial = marker.statuses![0]!;
      expect(partial.decision?.question).toBe("Archive?");
      expect(partial.questions?.map((q) => q.response)).toEqual(["Keep it", "Yes", undefined]);
      expect(partial.questions?.[1]).toMatchObject({
        answerMessageId: messageId,
        answeredWith: "recommendation",
      });
      const acknowledge = (openedAt: string) =>
        applyStatusUpsert({
          readModel: model([partial]),
          projectId,
          statuses: [partial],
          now,
          change: {
            kind: "upsert",
            id: partial.id,
            statusKind: "decide",
            confirmAnswer: { messageId, openedAt },
          },
        });
      expect(acknowledge(partial.decision!.openedAt)).toContain("Review the current answer");
      const confirmed = acknowledge(answers[0]!.openedAt);
      if (typeof confirmed === "string") throw new Error(confirmed);
      expect(confirmed.questions?.map((q) => q.confirmedAt)).toEqual([undefined, now, undefined]);
      expect(answerReceipts(projectId, threadId, [], [confirmed], new Map())).toMatchObject([
        { version: answers[1]!.openedAt, stage: "received" },
        { version: answers[0]!.openedAt, stage: "confirmed" },
      ]);
      expect(confirmed.decision).toEqual(partial.decision);
      const remaining = Legacy.decodeStatus(partial);
      const last = yield* statusReplyEvents(model([partial]), {
        ...input,
        text: Legacy.replyText(remaining, "Archive"),
      });
      expect(last).toMatchObject([
        {
          payload: {
            status: {
              decision: { answeredAt: now },
              questions: [{ response: "Keep it" }, { response: "Yes" }, { response: "Archive" }],
            },
          },
        },
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("rejects indirect decision changes and untrusted model writes", () =>
  Effect.gen(function* () {
    const command = {
      type: "project.status.set",
      commandId,
      projectId,
      actor: "status-model",
      expectedRevision: null,
      createdAt: now,
    } as const;
    const blocked: ProjectStatusChange[] = [
      { ...row, statusKind: "done" },
      { ...row, summary: "Edited" },
      { ...row, clearDecision: true },
      { kind: "remove", id: row.id },
    ];
    for (const change of blocked) {
      const error = yield* Effect.flip(decideStatusSet(model([create()]), { ...command, change }));
      expect(error).toMatchObject({ detail: STATUS_DECISION_OWNER_ONLY });
    }
    for (const change of [
      { ...row, questions },
      { ...row, nextDeploy: true },
      { ...row, statusKind: "your-move" as const },
      { ...row, agents: [] },
      { ...row, detail: "hidden" },
      { ...row, outcomes: [{ label: "Made up", complete: true }] },
      { kind: "remove" as const, id: row.id },
    ]) {
      yield* Effect.flip(decideStatusSet(model([]), { ...command, change }));
    }
    yield* Effect.flip(
      decideStatusSet(model([]), { ...command, actorThreadId: threadId, change: row }),
    );
    expect(yield* decideStatusSet(model([]), { ...command, change: row })).toMatchObject({
      payload: { update: { actor: "status-model" } },
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it("validates deploy outcomes and sentence limits", () => {
  const outcomes = ["Ready", "Tested", "In the build"].map((label) => ({ label, complete: false }));
  const upsert = (items: typeof outcomes, update: string) =>
    applyStatusUpsert({
      readModel: model([]),
      projectId,
      statuses: [],
      change: { ...row, nextDeploy: true, outcomes: items, update },
      now,
    });
  expect(upsert(outcomes, "Ready. Checking now.")).toMatchObject({ nextDeploy: true, outcomes });
  expect(typeof upsert(outcomes.slice(1), "Ready.")).toBe("string");
  expect(typeof upsert(outcomes.toReversed(), "Ready.")).toBe("string");
  expect(typeof upsert(outcomes, "First. Second. Third.")).toBe("string");
});

it("forgets live indicators on restart and ignores stale completions", () => {
  const live = makeStatusUpdating();
  const finish = live.begin(projectId, row.id);
  const current = live.begin(projectId, row.id);
  finish();
  expect(live.has(projectId, row.id)).toBe(true);
  expect(makeStatusUpdating().has(projectId, row.id)).toBe(false);
  current();
  expect(live.has(projectId, row.id)).toBe(false);
});

it("keeps question versions on reorder and changes only the edited version", () => {
  const original = create();
  const result = applyStatusUpsert({
    readModel: model([original]),
    projectId,
    statuses: [original],
    now,
    change: { ...row, questions: [questions[2], { ...questions[1], answer: "Go" }, questions[0]] },
  });
  if (typeof result === "string") throw new Error(result);
  expect(result.questions?.[0]?.openedAt).toBe(original.questions?.[2]?.openedAt);
  expect(result.questions?.[2]?.openedAt).toBe(original.questions?.[0]?.openedAt);
  expect(original.questions?.map((q) => q.openedAt)).not.toContain(result.questions?.[1]?.openedAt);
});

it.effect(
  "refuses anonymous and stale writes and preserves answered versions after work resumes",
  () =>
    Effect.gen(function* () {
      const original = create();
      const answered = original.questions!.map((question) => ({
        ...question,
        answeredAt: now,
        response: "Yes",
      }));
      const status = { ...original, decision: answered[0]!, questions: answered };
      const command = {
        type: "project.status.set",
        commandId,
        projectId,
        createdAt: now,
        change: { ...row, statusKind: "in-progress" },
      } as const;
      yield* Effect.flip(decideStatusSet(model([]), command));
      const write = {
        ...command,
        actor: "status-model",
        expectedRevision: status.updatedAt,
      } as const;
      yield* Effect.flip(
        decideStatusSet(model([{ ...status, updatedAt: "2026-12-22T00:00:00.000Z" }]), write),
      );
      expect(yield* decideStatusSet(model([status]), write)).toMatchObject({
        payload: { status: { kind: "in-progress", questions: answered } },
      });
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("allows only attributed history on open questions and legacy user actions", () =>
  Effect.gen(function* () {
    const action: ProjectStatus = {
      id: row.id,
      title: row.title,
      summary: "Sign in",
      state: "needs-you",
      action: "Sign in",
      url: "https://example.org",
      updatedAt: now,
    };
    for (const stored of [create(), action]) {
      const write = {
        type: "project.status.set",
        commandId,
        projectId,
        actor: "status-model",
        expectedRevision: stored.updatedAt,
        createdAt: "2026-12-21T00:05:00.000Z",
        change: { kind: "upsert", id: stored.id, update: "The next check is ready." },
      } as const;
      const event = yield* decideStatusSet(model([stored]), write);
      if (!("payload" in event) || !("statusId" in event.payload) || !("status" in event.payload))
        throw new Error("Missing history event");
      expect(event.payload.status).toEqual(stored);
      expect(event.payload).toMatchObject({
        update: { actor: "status-model", text: write.change.update, at: write.createdAt },
      });
      for (const change of [
        { statusKind: "in-progress" as const },
        { title: "Renamed" },
        { action: "Changed" },
        { url: "https://example.com" },
        { summary: "Edited" },
        { clearDecision: true },
        { update: "One. Two. Three." },
      ]) {
        yield* Effect.flip(
          decideStatusSet(model([stored]), { ...write, change: { ...write.change, ...change } }),
        );
      }
      yield* Effect.flip(decideStatusSet(model([stored]), { ...write, expectedRevision: null }));
      yield* Effect.flip(decideStatusSet(model([stored]), { ...write, actorThreadId: threadId }));
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it("keeps scheduled, already hidden and unversioned deploy rows, using doneAt across edits", () => {
  const done = {
    ...create(),
    state: "done" as const,
    kind: "done" as const,
    doneAt: now,
    updatedAt: "2026-12-21T03:00:00Z",
  };
  const time = Date.parse(now) + 86_400_000;
  expect(statusExpiry(done, time)).toBeNull();
  expect(statusExpiry({ ...done, doneAt: undefined }, time)).toBeUndefined();
  expect(statusExpiry({ ...done, doneAt: undefined }, time + 10_800_000)).toBeNull();
  for (const patch of [
    { scheduleId: "daily" },
    { dismissedAt: now },
    { nextDeploy: true },
    { state: "working" as const },
  ])
    expect(statusExpiry({ ...done, ...patch }, time)).toBeUndefined();
});

it.effect("requires the exact running release on local and every configured peer", () =>
  Effect.gen(function* () {
    const machines = { a: { baseUrl: "one" }, b: { baseUrl: "two" }, c: { baseUrl: "three" } };
    const check = (local: string, last: string | null) =>
      fleetOnRelease("1.2.3", local, machines, (_url, id) =>
        id !== "c"
          ? Effect.succeed("1.2.3")
          : last === null
            ? Effect.fail("offline")
            : Effect.succeed(last),
      );
    for (const version of [null, "", "unknown", "1.2.2", "1.2.4"])
      expect(yield* check("1.2.3", version)).toBe(false);
    expect(yield* check("1.2.2", "1.2.3")).toBe(false);
    expect(yield* check("1.2.3", "1.2.3")).toBe(true);
  }),
);
