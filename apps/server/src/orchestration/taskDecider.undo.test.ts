import {
  ASSISTANT_TASK_CHANGE_ACTIVITY_KIND,
  ASSISTANT_TASK_UNDO_ACTIVITY_KIND,
  CommandId,
  ProjectId,
  ProviderInstanceId,
  TaskId,
  ThreadId,
  TurnId,
  type AssistantTaskChangePayload,
  type AssistantTaskUndoPayload,
  type OrchestrationCommand,
  type OrchestrationProject,
  type OrchestrationReadModel,
  type OrchestrationThread,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { decideOrchestrationCommand } from "./decider.ts";
import { projectEvent } from "./projector.ts";

const NOW = "2026-12-19T12:00:00.000Z";
const LATER = "2026-12-19T12:05:00.000Z";
const UNDO_AT = "2026-12-19T12:10:00.000Z";
const ASSISTANT_PROJECT = ProjectId.make("assistant");
const OTHER_PROJECT = ProjectId.make("hometrace");
const ASSISTANT_ID = ThreadId.make("assistant-today");
const COORDINATOR_ID = ThreadId.make("hometrace-coordinator");
const TURN = TurnId.make("turn-1");

function thread(id: ThreadId, projectId: ProjectId): OrchestrationThread {
  return {
    id,
    projectId,
    title: "Thread",
    modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "claude-opus-5-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    pullRequests: [],
    branch: null,
    worktreePath: null,
    latestTurn: {
      turnId: TURN,
      state: "running",
      requestedAt: NOW,
      startedAt: NOW,
      completedAt: null,
      assistantMessageId: null,
    },
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    messages: [],
    proposedPlans: [],
    activities: [],
    checkpoints: [],
    session: null,
  };
}

const project = (id: ProjectId, coordinator: ThreadId, scope: "global" | "project") =>
  ({
    id,
    title: id,
    workspaceRoot: `/tmp/${id}`,
    defaultModelSelection: null,
    assistant: { coordinatorThreadId: coordinator, scope, statuses: [] },
    scripts: [],
    createdAt: NOW,
    updatedAt: NOW,
    deletedAt: null,
  }) as unknown as OrchestrationProject;

const baseModel: OrchestrationReadModel = {
  snapshotSequence: 0,
  projects: [
    project(ASSISTANT_PROJECT, ASSISTANT_ID, "global"),
    project(OTHER_PROJECT, COORDINATOR_ID, "project"),
  ],
  threads: [thread(ASSISTANT_ID, ASSISTANT_PROJECT), thread(COORDINATOR_ID, OTHER_PROJECT)],
  updatedAt: NOW,
};

let counter = 0;
const cmd = (command: Record<string, unknown>, createdAt = NOW) =>
  ({
    commandId: CommandId.make(`cmd-${(counter += 1)}`),
    createdAt,
    ...command,
  }) as unknown as OrchestrationCommand;

const run = (readModel: OrchestrationReadModel, command: OrchestrationCommand) =>
  Effect.gen(function* () {
    const decided = yield* decideOrchestrationCommand({ command, readModel });
    let next = readModel;
    for (const event of Array.isArray(decided) ? decided : [decided]) {
      next = yield* projectEvent(next, { ...event, sequence: next.snapshotSequence + 1 });
    }
    return next;
  });

const userCreate = (taskId: string, extra: Record<string, unknown> = {}) =>
  cmd({
    type: "task.create",
    taskId: TaskId.make(taskId),
    title: `Task ${taskId}`,
    home: { kind: "date", date: "2026-12-19" },
    ...extra,
  });

const agent = (type: string, fields: Record<string, unknown>, at = LATER) =>
  cmd({ type, actorThreadId: ASSISTANT_ID, ...fields }, at);

const changeActivities = (model: OrchestrationReadModel) =>
  model.threads
    .find((entry) => entry.id === ASSISTANT_ID)!
    .activities.filter((activity) => activity.kind === ASSISTANT_TASK_CHANGE_ACTIVITY_KIND);

const task = (model: OrchestrationReadModel, id: string) =>
  model.tasks?.find((entry) => entry.id === id);

const seed = Effect.gen(function* () {
  let model = baseModel;
  for (const id of ["move", "finish", "drop"]) model = yield* run(model, userCreate(id));
  return model;
});

it.layer(NodeServices.layer)("Assistant task Undo", (it) => {
  it.effect("logs each Assistant write under its turn and undoes them together", () =>
    Effect.gen(function* () {
      let model = yield* seed;
      const before = {
        move: task(model, "move")!,
        finish: task(model, "finish")!,
        drop: task(model, "drop")!,
      };
      model = yield* run(
        model,
        agent("task.agent.create", {
          taskId: TaskId.make("new"),
          title: "Call Dana",
          home: { kind: "date", date: "2026-12-20" },
        }),
      );
      model = yield* run(
        model,
        agent("task.agent.update", {
          taskId: TaskId.make("move"),
          patch: { home: { kind: "date", date: "2026-12-22" } },
        }),
      );
      model = yield* run(
        model,
        agent("task.agent.update", {
          taskId: TaskId.make("finish"),
          patch: { status: "completed" },
        }),
      );
      model = yield* run(model, agent("task.agent.delete", { taskId: TaskId.make("drop") }));

      const logged = changeActivities(model);
      expect(logged.map((activity) => activity.turnId)).toEqual([TURN, TURN, TURN, TURN]);
      expect(
        logged.flatMap((activity) =>
          (activity.payload as AssistantTaskChangePayload).changes.map((change) => [
            change.taskId,
            change.change,
          ]),
        ),
      ).toEqual([
        ["new", "added"],
        ["move", "moved"],
        ["finish", "completed"],
        ["drop", "deleted"],
      ]);

      model = yield* run(
        model,
        cmd({ type: "task.undo-turn", threadId: ASSISTANT_ID, turnId: TURN }, UNDO_AT),
      );
      expect(task(model, "new")).toBeUndefined();
      expect(task(model, "move")).toEqual({ ...before.move, updatedAt: UNDO_AT });
      expect(task(model, "finish")).toEqual({ ...before.finish, updatedAt: UNDO_AT });
      expect(task(model, "drop")).toEqual({ ...before.drop, updatedAt: UNDO_AT });
      const undo = model.threads
        .find((entry) => entry.id === ASSISTANT_ID)!
        .activities.find((activity) => activity.kind === ASSISTANT_TASK_UNDO_ACTIVITY_KIND)!;
      expect(undo.turnId).toBe(TURN);
      expect((undo.payload as AssistantTaskUndoPayload).skipped).toEqual([]);
      // The user's own undo writes are not logged as Assistant changes.
      expect(changeActivities(model)).toHaveLength(4);

      const again = yield* Effect.flip(
        run(model, cmd({ type: "task.undo-turn", threadId: ASSISTANT_ID, turnId: TURN })),
      );
      expect(again.message).toContain("already undone");
    }),
  );

  it.effect("leaves a task the user changed afterwards and reports it skipped", () =>
    Effect.gen(function* () {
      let model = yield* seed;
      model = yield* run(
        model,
        agent("task.agent.update", { taskId: TaskId.make("move"), patch: { title: "Renamed" } }),
      );
      model = yield* run(
        model,
        agent("task.agent.update", { taskId: TaskId.make("finish"), patch: { title: "Also" } }),
      );
      model = yield* run(
        model,
        cmd(
          { type: "task.update", taskId: TaskId.make("move"), patch: { title: "Mine" } },
          UNDO_AT,
        ),
      );
      model = yield* run(
        model,
        cmd({ type: "task.undo-turn", threadId: ASSISTANT_ID, turnId: TURN }, UNDO_AT),
      );
      expect(task(model, "move")?.title).toBe("Mine");
      expect(task(model, "finish")?.title).toBe("Task finish");
      const undo = model.threads
        .find((entry) => entry.id === ASSISTANT_ID)!
        .activities.find((activity) => activity.kind === ASSISTANT_TASK_UNDO_ACTIVITY_KIND)!;
      expect(undo.payload).toEqual({ turnId: TURN, reverted: ["finish"], skipped: ["move"] });
    }),
  );

  it.effect("undoing a completed repeating task removes the occurrence it opened", () =>
    Effect.gen(function* () {
      let model = yield* run(
        baseModel,
        userCreate("daily", { recurrence: { frequency: "daily", interval: 1 } }),
      );
      const original = task(model, "daily")!;
      model = yield* run(
        model,
        agent("task.agent.update", {
          taskId: TaskId.make("daily"),
          patch: { status: "completed" },
        }),
      );
      expect(model.tasks).toHaveLength(2);
      model = yield* run(
        model,
        cmd({ type: "task.undo-turn", threadId: ASSISTANT_ID, turnId: TURN }, UNDO_AT),
      );
      expect(model.tasks).toEqual([{ ...original, updatedAt: UNDO_AT }]);
    }),
  );

  it.effect("does not log coordinator writes, and refuses Undo outside the Assistant", () =>
    Effect.gen(function* () {
      let model = yield* run(
        baseModel,
        cmd({
          type: "task.propose",
          taskId: TaskId.make("proposal"),
          projectId: OTHER_PROJECT,
          actorThreadId: COORDINATOR_ID,
          title: "Proposed",
          home: { kind: "date", date: "2026-12-19" },
        }),
      );
      model = yield* run(
        model,
        cmd({
          type: "task.agent.update",
          taskId: TaskId.make("proposal"),
          actorThreadId: COORDINATOR_ID,
          patch: { title: "Proposed again" },
        }),
      );
      expect(model.threads.flatMap((entry) => entry.activities)).toEqual([]);
      const refused = yield* Effect.flip(
        run(model, cmd({ type: "task.undo-turn", threadId: COORDINATOR_ID, turnId: TURN })),
      );
      expect(refused.message).toContain("Only the Assistant");
      const nothing = yield* Effect.flip(
        run(model, cmd({ type: "task.undo-turn", threadId: ASSISTANT_ID, turnId: TURN })),
      );
      expect(nothing.message).toContain("did not change any tasks");
    }),
  );
});
