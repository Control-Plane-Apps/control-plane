import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  type OrchestrationReadModel,
  ProjectId,
  type ProjectStatus,
  TaskId,
  ThreadId,
} from "@cp/contracts";
import * as Effect from "effect/Effect";

import { applyStatusUpsert, decideStatusAction } from "./statusDecider.ts";

const NOW = "2026-10-28T12:00:00.000Z";
const LATER = "2026-10-28T12:01:00.000Z";
const PROJECT = ProjectId.make("project");
const COORDINATOR = ThreadId.make("coordinator");
const movedFrom = { at: NOW, nextDeploy: true, deployVersion: "1.2.3" };
/** A row the app moved from Next deploy to Everything else. */
const row: ProjectStatus = {
  id: "work",
  title: "Work",
  summary: "Being built",
  state: "working",
  kind: "in-progress",
  nextDeploy: false,
  movedFrom,
  updatedAt: NOW,
};
const readModel = {
  projects: [
    {
      id: PROJECT,
      deletedAt: null,
      assistant: { coordinatorThreadId: COORDINATOR, statuses: [row] },
    },
  ],
  threads: [],
} as unknown as OrchestrationReadModel;

const upsert = (change: { readonly summary?: string; readonly nextDeploy?: boolean }) => {
  const next = applyStatusUpsert({
    readModel,
    projectId: PROJECT,
    statuses: [row],
    change: { kind: "upsert", id: "work", statusKind: "in-progress", ...change },
    now: LATER,
  });
  if (typeof next === "string") throw new Error(next);
  return next;
};

it("remembers an app move until the coordinator moves the row", () => {
  assert.deepStrictEqual(upsert({ summary: "Still going" }).movedFrom, movedFrom);
  assert.deepStrictEqual(upsert({ nextDeploy: false }).movedFrom, movedFrom);
  assert.isUndefined(upsert({ nextDeploy: true }).movedFrom);
});

it.effect("forgets an app move once the user moves the row", () =>
  Effect.gen(function* () {
    const event = yield* decideStatusAction(readModel, {
      type: "project.status.action",
      commandId: CommandId.make("move"),
      projectId: PROJECT,
      coordinatorThreadId: COORDINATOR,
      statusId: "work",
      version: NOW,
      action: "next-deploy",
      taskId: TaskId.make("task"),
      createdAt: LATER,
    });
    const planned = Array.isArray(event) ? event[0] : event;
    assert.isTrue(planned.payload.status.nextDeploy);
    assert.notProperty(planned.payload.status, "movedFrom");
  }).pipe(Effect.provide(NodeServices.layer)),
);
