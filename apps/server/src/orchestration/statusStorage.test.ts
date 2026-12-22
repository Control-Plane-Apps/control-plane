import packageJson from "../../package.json" with { type: "json" };
import { fleetOnRelease } from "./StatusDeadlineReactor.ts";
import { withStatusPlacements } from "../agentMachines/statusPlacements.ts";
import {
  CommandId,
  EnvironmentId,
  isStatusProgress,
  statusDisplayUpdates,
  MessageId,
  ProjectId,
  TaskId,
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
  plannedRelease,
  statusExpiry,
  decideStatusAction,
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
const model = (statuses: readonly ProjectStatus[], project: object = { title: "Acme" }) =>
  ({
    projects: [
      {
        ...project,
        id: projectId,
        deletedAt: null,
        assistant: { coordinatorThreadId: threadId, statuses },
      },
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
    kindSince: undefined,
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

it("accepts a version at or above the target and blocks older, offline or unknown machines", () => {
  expect(fleetOnRelease("0.0.142", ["0.0.142", "0.0.143", "0.1.0"])).toBe(true);
  expect(fleetOnRelease("0.0.99", ["0.0.142"])).toBe(true);
  for (const version of [null, "", "unknown", "0.0.99", "0.0.141", "0.0.142-beta.1"])
    expect(fleetOnRelease("0.0.142", ["0.0.142", version])).toBe(false);
  expect(fleetOnRelease("unknown", ["0.0.142"])).toBe(false);
});

it("uses a planned release only on entry, retains its target and never binds legacy updates", () => {
  const outcomes = ["Search works", "Tested", "In the build"].map((label) => ({
    label,
    complete: false,
  }));
  const write = (
    statuses: ProjectStatus[],
    change: Extract<ProjectStatusChange, { kind: "upsert" }>,
  ) => {
    const result = applyStatusUpsert({
      readModel: model(statuses, { title: "Control Plane" }),
      statuses,
      projectId,
      now,
      change,
    });
    if (typeof result === "string") throw new Error(result);
    return result;
  };
  const planned = write([], { ...row, statusKind: "in-progress", outcomes });
  expect(planned.nextDeploy).toBe(true);
  const research = ["Interviewed users", "Reviewed findings", "Shared recommendations"].map(
    (label, i) => ({ label, complete: i < 2 }),
  );
  expect(
    write([], { ...row, statusKind: "in-progress", nextDeploy: false, outcomes: research }),
  ).toMatchObject({ nextDeploy: false, outcomes: research });
  expect(planned.deployVersion).toMatch(/^\d+\.\d+\.\d+$/);
  expect(plannedRelease("2.3.9")).toBe("2.3.10");
  expect(plannedRelease("unknown")).toBeUndefined();
  const assigned = write([planned], { ...row, deployVersion: "4.2.1", statusKind: "done" });
  expect(write([assigned], { ...row, statusKind: "done" }).deployVersion).toBe("4.2.1");
  expect(write([assigned], { ...row, statusKind: "in-progress" }).deployVersion).not.toBe("4.2.1");
  const { deployVersion: _, ...legacy } = assigned;
  expect(write([legacy], { ...row, statusKind: "done" }).deployVersion).toBeUndefined();
  expect(write([assigned], { ...row, nextDeploy: false }).deployVersion).toBeUndefined();
});

it.effect.each([
  { name: "another Project", project: { title: "Acme" }, own: false },
  {
    name: "another Project's repository",
    project: {
      title: "Acme",
      repositoryIdentity: { canonicalKey: "github.com/acme/control-plane" },
    },
    own: false,
  },
  { name: "Control Plane", project: { title: "Control Plane" }, own: true },
  {
    name: "Control Plane's repository",
    project: {
      title: "App",
      repositoryIdentity: { canonicalKey: "github.com/control-plane-apps/control-plane" },
    },
    own: true,
  },
])("plans this app's next release only for its own Project: $name", ({ project, own }) =>
  Effect.gen(function* () {
    const planned = own ? plannedRelease(packageJson.version) : undefined;
    const outcomes = ["Search works", "Tested", "In the build"].map((label) => ({
      label,
      complete: true,
    }));
    const write = (
      statuses: ProjectStatus[],
      change: Partial<Extract<ProjectStatusChange, { kind: "upsert" }>>,
    ) => {
      const result = applyStatusUpsert({
        readModel: model(statuses, project),
        statuses,
        projectId,
        now,
        change: { ...row, outcomes, ...change },
      });
      if (typeof result === "string") throw new Error(result);
      return result;
    };
    const act = (status: ProjectStatus, action: "next-deploy" | "done", version: string) =>
      decideStatusAction(model([status], project), {
        type: "project.status.action",
        commandId,
        projectId,
        coordinatorThreadId: threadId,
        statusId: status.id,
        version,
        action,
        taskId: TaskId.make("task"),
        createdAt: now,
      }).pipe(Effect.map((event) => (event.payload as { status: ProjectStatus }).status));

    const entered = write([], { statusKind: "in-progress", nextDeploy: true });
    expect(entered.nextDeploy).toBe(true);
    expect(entered.deployVersion).toBe(planned);
    expect(write([entered], { statusKind: "done" }).deployVersion).toBe(planned);
    const later = write([], { statusKind: "in-progress", nextDeploy: false });
    expect((yield* act(later, "next-deploy", later.updatedAt)).deployVersion).toBe(planned);

    // A version the coordinator supplied stays, however it compares with this server's.
    for (const deployVersion of ["0.0.1", "18.45.0"]) {
      const chosen = { deployVersion, deployVersionExplicit: true };
      const move = write([], {
        statusKind: "your-move",
        action: "Check it.",
        nextDeploy: true,
        deployVersion,
      });
      expect(move).toMatchObject(chosen);
      expect(yield* act(move, "done", move.kindSince!)).toMatchObject(chosen);
      const done = write([move], { statusKind: "done" });
      expect(done).toMatchObject(chosen);
      if (!own) expect(write([done], { statusKind: "in-progress" })).toMatchObject(chosen);
      // Rows written before supplied versions were marked are not moved to this app's release.
      const { deployVersionExplicit: _, ...unmarked } = move;
      if (!own)
        expect((yield* act(unmarked, "done", move.kindSince!)).deployVersion).toBe(deployVersion);
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it("keeps a queued manager in progress while a linked child runs", () => {
  const queued: ProjectStatus = {
    ...create(),
    agents: [threadId],
    kind: "queued",
    state: "queued",
  };
  const agent = {
    machineId: EnvironmentId.make("host"),
    threadId: ThreadId.make("worker"),
    createdByThreadId: threadId,
    createdAt: now,
    endedAt: null,
    lastActivityAt: now,
    machineLabel: "Host",
    title: "Test",
    phase: "running",
    state: "open",
  } as const;
  expect(withStatusPlacements(queued, [agent]).kind).toBe("in-progress");
  expect(withStatusPlacements(queued, [{ ...agent, threadId }]).kind).toBe("in-progress");
  expect(withStatusPlacements(queued, [{ ...agent, state: "settled" }]).kind).toBe("queued");
});

it("filters old diagnostics on both card surfaces without losing authored progress", () => {
  for (const text of [
    "PR #123",
    "scope v2",
    "5 of 6 passed",
    "phaseId 1",
    "Receipt abcdef0123",
    "Build 1.2.3",
    "The team reported progress.",
  ])
    expect(isStatusProgress(text)).toBe(false);
  const status = {
    ...create(),
    detail: "abc (scope v2). Delivered.",
    summary: "Phone checks passed. Desktop checks are next.",
  };
  expect(
    statusDisplayUpdates(status, [{ text: "Receipt received.", at: now, actor: "coordinator" }]),
  ).toEqual([{ text: status.summary, at: status.updatedAt }]);
});
