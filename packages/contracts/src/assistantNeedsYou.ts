import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { TaskId } from "./taskId.ts";
import { ProjectStatus, ProjectStatusDecision, ProjectStatusId } from "./projectStatus.ts";

/** An open question together with its server-owned routing identity. */
export const AssistantNeedsYouEntry = Schema.Struct({
  environmentId: EnvironmentId,
  machineLabel: Schema.String,
  projectId: ProjectId,
  projectTitle: Schema.String,
  mark: Schema.optional(Schema.String),
  coordinatorThreadId: ThreadId,
  status: Schema.Struct({ ...ProjectStatus.fields, decision: ProjectStatusDecision }),
  stale: Schema.Boolean,
});
export type AssistantNeedsYouEntry = typeof AssistantNeedsYouEntry.Type;

export const AssistantNeedsYouMachine = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  /** Source snapshot version, including empty boards, for comparing cached copies. */
  snapshotSequence: Schema.optional(NonNegativeInt),
  state: Schema.Literals(["online", "offline", "error"]),
  detail: Schema.optional(Schema.String),
});
export type AssistantNeedsYouMachine = typeof AssistantNeedsYouMachine.Type;

export const AssistantStatusBoard = Schema.Struct({
  environmentId: EnvironmentId,
  machineLabel: Schema.String,
  projectId: ProjectId,
  projectTitle: Schema.String,
  mark: Schema.optional(Schema.String),
  coordinatorThreadId: ThreadId,
  stale: Schema.Boolean,
  statuses: Schema.Array(ProjectStatus),
});
export type AssistantStatusBoard = typeof AssistantStatusBoard.Type;

export const AssistantStatusActionInput = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
  coordinatorThreadId: ThreadId,
  statusId: ProjectStatusId,
  version: IsoDateTime,
  action: Schema.Literals(["prepare-task", "task-added", "done", "undo-done"]),
});
export type AssistantStatusActionInput = typeof AssistantStatusActionInput.Type;
export const AssistantStatusActionResult = Schema.Struct({ taskId: Schema.optional(TaskId) });
export type AssistantStatusActionResult = typeof AssistantStatusActionResult.Type;

export const AssistantNeedsYouResult = Schema.Struct({
  boards: Schema.optional(Schema.Array(AssistantStatusBoard)),
  items: Schema.Array(AssistantNeedsYouEntry),
  machines: Schema.Array(AssistantNeedsYouMachine),
});
export type AssistantNeedsYouResult = typeof AssistantNeedsYouResult.Type;

export const AssistantNeedsYouReplyInput = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
  coordinatorThreadId: ThreadId,
  statusId: ProjectStatusId,
  openedAt: IsoDateTime,
  text: TrimmedNonEmptyString.check(Schema.isMaxLength(20_000)),
});
export type AssistantNeedsYouReplyInput = typeof AssistantNeedsYouReplyInput.Type;

export const AssistantNeedsYouReplyResult = Schema.Struct({ queued: Schema.Boolean });
export type AssistantNeedsYouReplyResult = typeof AssistantNeedsYouReplyResult.Type;

export class AssistantNeedsYouError extends Schema.TaggedError<AssistantNeedsYouError>()(
  "AssistantNeedsYouError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}
