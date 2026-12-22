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
import {
  ProjectStatus,
  ProjectStatusUpdate,
  StatusResponse,
  ProjectStatusDecision,
  ProjectStatusId,
  statusKindOf,
  statusKindSince,
} from "./projectStatus.ts";

/** Titles of referenced threads in this Project, when the board owner supplied them. */
export const StatusAgentTitles = Schema.Record(Schema.String, Schema.String);

/** An open question together with its server-owned routing identity. */
export const AssistantNeedsYouEntry = Schema.Struct({
  environmentId: EnvironmentId,
  machineLabel: Schema.String,
  projectId: ProjectId,
  projectTitle: Schema.String,
  mark: Schema.optional(Schema.String),
  coordinatorThreadId: ThreadId,
  agentTitles: Schema.optional(StatusAgentTitles),
  status: Schema.Struct({ ...ProjectStatus.fields, decision: ProjectStatusDecision }),
  stale: Schema.Boolean,
});
export type AssistantNeedsYouEntry = typeof AssistantNeedsYouEntry.Type;

export const AssistantNeedsYouMachine = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  /** Source snapshot version, including empty boards, for comparing cached copies. */
  snapshotSequence: Schema.optional(NonNegativeInt),
  statusCard: Schema.optionalKey(Schema.Boolean),
  statusActions: Schema.optionalKey(Schema.Boolean),
  statusQuestions: Schema.optionalKey(Schema.Boolean),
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
  agentTitles: Schema.optional(StatusAgentTitles),
  stale: Schema.Boolean,
  statuses: Schema.Array(ProjectStatus),
  failedAnswerIds: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type AssistantStatusBoard = typeof AssistantStatusBoard.Type;

export const AssistantStatusActionInput = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
  coordinatorThreadId: ThreadId,
  statusId: ProjectStatusId,
  version: IsoDateTime,
  taskId: Schema.optionalKey(TaskId),
  action: Schema.Literals(["prepare-task", "task-added", "done", "undo-done"]),
});
export type AssistantStatusActionInput = typeof AssistantStatusActionInput.Type;
export const AssistantStatusActionResult = Schema.Struct({
  taskId: Schema.optional(TaskId),
  alreadyAdded: Schema.optionalKey(Schema.Boolean),
});
export type AssistantStatusActionResult = typeof AssistantStatusActionResult.Type;

/** Confirm a lost reply only from the exact action version or reserved task. */
export function reconciledStatusAction(
  input: AssistantStatusActionInput,
  row: ProjectStatus | undefined,
): AssistantStatusActionResult | undefined {
  if (!row || row.id !== input.statusId) return undefined;
  const kind = statusKindOf(row);
  switch (input.action) {
    case "prepare-task":
      if (kind === "done" && row.taskAddedFrom === input.version && row.taskId)
        return { taskId: row.taskId, alreadyAdded: true };
      return kind === "your-move" && statusKindSince(row) === input.version && row.taskId
        ? { taskId: row.taskId }
        : undefined;
    case "task-added":
      return kind === "done" &&
        !row.userDoneFrom &&
        row.taskId &&
        (row.taskAddedFrom === undefined
          ? row.taskId === input.taskId
          : row.taskAddedFrom === input.version &&
            (input.taskId === undefined || row.taskId === input.taskId))
        ? {}
        : undefined;
    case "done":
      return kind === "done" && row.userDoneFrom === input.version ? {} : undefined;
    case "undo-done":
      return kind === "your-move" && row.userUndoFrom === input.version ? {} : undefined;
  }
}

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
  /** Answers name the decision version. Questions have their own stable retry id instead. */
  openedAt: Schema.optionalKey(IsoDateTime),
  questionId: Schema.optionalKey(Schema.String.check(Schema.isUUID())),
  text: TrimmedNonEmptyString.check(Schema.isMaxLength(20_000)),
}).check(
  Schema.makeFilter((input) => (input.openedAt === undefined) !== (input.questionId === undefined)),
);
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

const statusTarget = {
  environmentId: EnvironmentId,
  projectId: ProjectId,
  statusId: ProjectStatusId,
};
export const StatusHistoryInput = Schema.Struct({
  ...statusTarget,
  before: Schema.optionalKey(NonNegativeInt),
  limit: Schema.optionalKey(NonNegativeInt),
});
export type StatusHistoryInput = typeof StatusHistoryInput.Type;
export const StatusHistoryResult = Schema.Struct({
  updates: Schema.Array(ProjectStatusUpdate),
  before: Schema.optionalKey(NonNegativeInt),
});
export type StatusHistoryResult = typeof StatusHistoryResult.Type;
export const StatusMoveInput = Schema.Struct({
  ...statusTarget,
  nextDeploy: Schema.Boolean,
  updatedAt: IsoDateTime,
});
export type StatusMoveInput = typeof StatusMoveInput.Type;
export const StatusMoveResult = Schema.Struct({ moved: Schema.Boolean });
export const StatusSubmitInput = Schema.Union([
  Schema.Struct({
    ...statusTarget,
    coordinatorThreadId: ThreadId,
    reply: Schema.Struct({
      id: Schema.String.check(Schema.isUUID()),
      text: TrimmedNonEmptyString.check(Schema.isMaxLength(20_000)),
    }),
  }),
  Schema.Struct({
    ...statusTarget,
    coordinatorThreadId: ThreadId,
    answers: Schema.Array(StatusResponse).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
  }),
]);
export type StatusSubmitInput = typeof StatusSubmitInput.Type;
export const StatusUpdatingInput = Schema.Struct({ projectId: ProjectId });
export const StatusUpdatingResult = Schema.Struct({
  ids: Schema.Array(ProjectStatusId),
  /** Plain words for why the board is not being kept up to date. Absent while it is. */
  paused: Schema.optionalKey(Schema.String),
});
