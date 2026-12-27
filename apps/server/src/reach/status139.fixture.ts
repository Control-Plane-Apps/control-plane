// Frozen Status wire schemas from 0.0.139. Only shared primitive IDs and enums are imported.
import {
  AgentPhase,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  OrchestrationRemoteUserMessageSource,
  TaskId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@cp/contracts";
import * as Schema from "effect/Schema";
const ProjectStatusId = Schema.String.check(Schema.isPattern(/^[a-z0-9-]{1,40}$/));

const ProjectStatusState = Schema.Literals(["needs-you", "working", "done", "queued"]);

const ProjectStatusKind = Schema.Literals([
  "decide",
  "your-move",
  "in-progress",
  "waiting",
  "queued",
  "done",
]);

const kindFields = {
  kind: Schema.optional(ProjectStatusKind),
  action: Schema.optional(TrimmedNonEmptyString),
  url: Schema.optional(TrimmedNonEmptyString),
  signal: Schema.optional(Schema.Literals(["hold", "risk"])),
  waitingOn: Schema.optional(TrimmedNonEmptyString),
};

const ProjectStatusDeadlineOutcome = Schema.Literals(["reminded", "accepted"]);

const ProjectStatusDecision = Schema.Struct({
  question: TrimmedNonEmptyString,

  recommendation: TrimmedNonEmptyString,

  answer: Schema.optional(TrimmedNonEmptyString),
  secondAnswer: Schema.optional(TrimmedNonEmptyString),

  why: Schema.optional(TrimmedNonEmptyString),
  blocking: Schema.optional(Schema.Boolean),
  deadline: Schema.optional(IsoDateTime),
  openedAt: IsoDateTime,

  autoAccept: Schema.optional(Schema.Struct({ openedAt: IsoDateTime, enabledAt: IsoDateTime })),

  answeredAt: Schema.optional(IsoDateTime),

  answerMessageId: Schema.optionalKey(MessageId),
  heldAt: Schema.optionalKey(IsoDateTime),
  confirmedAt: Schema.optionalKey(IsoDateTime),

  answerSource: Schema.optional(OrchestrationRemoteUserMessageSource),

  answeredWith: Schema.optional(Schema.Literals(["recommendation", "reply"])),

  deadlineHandled: Schema.optional(
    Schema.Struct({ at: IsoDateTime, outcome: ProjectStatusDeadlineOutcome }),
  ),
});

const StatusRemoteAgent = Schema.Struct({
  threadId: ThreadId,
  machineId: EnvironmentId,
  machineLabel: TrimmedNonEmptyString,
  title: Schema.String,
  phase: AgentPhase,
  state: Schema.Literals(["pending", "open", "settled", "lost"]),
  createdAt: IsoDateTime,
  lastActivityAt: Schema.NullOr(IsoDateTime),
  endedAt: Schema.NullOr(IsoDateTime),
  unreachableSince: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  verificationRequired: Schema.optionalKey(Schema.Boolean),

  createdByThreadId: Schema.optionalKey(ThreadId),
});

export const ProjectStatus = Schema.Struct({
  ...kindFields,
  scheduleId: Schema.optional(TrimmedNonEmptyString),
  kindSince: Schema.optional(IsoDateTime),
  id: ProjectStatusId,
  title: TrimmedNonEmptyString,

  state: ProjectStatusState,

  summary: TrimmedNonEmptyString,

  detail: Schema.optional(TrimmedNonEmptyString),

  agents: Schema.optional(Schema.Array(ThreadId)),
  remoteAgents: Schema.optionalKey(Schema.Array(StatusRemoteAgent)),
  decision: Schema.optional(ProjectStatusDecision),
  taskId: Schema.optional(TaskId),
  taskAddedFrom: Schema.optional(IsoDateTime),
  userUndoFrom: Schema.optional(IsoDateTime),
  userDoneFrom: Schema.optional(IsoDateTime),
  pinned: Schema.optional(Schema.Boolean),
  doneAt: Schema.optional(IsoDateTime),
  updatedAt: IsoDateTime,

  dismissedAt: Schema.optional(IsoDateTime),
});

const StatusProjectId = Schema.optional(Schema.String);

export const StatusSetInput = Schema.Struct({
  kind: Schema.optional(ProjectStatusKind),
  action: Schema.optional(TrimmedNonEmptyString),
  url: Schema.optional(Schema.String),
  signal: Schema.optional(Schema.Literals(["hold", "risk", "clear"])),
  waitingOn: Schema.optional(TrimmedNonEmptyString),
  scheduleId: Schema.optional(Schema.NullOr(Schema.String)),
  pinned: Schema.optional(Schema.Boolean),
  projectId: StatusProjectId,
  id: ProjectStatusId,
  title: Schema.optional(TrimmedNonEmptyString),
  state: Schema.optional(ProjectStatusState),
  summary: Schema.optional(TrimmedNonEmptyString),
  detail: Schema.optional(Schema.String),
  agents: Schema.optional(Schema.Array(ThreadId)),
  question: Schema.optional(TrimmedNonEmptyString),
  recommendation: Schema.optional(TrimmedNonEmptyString),
  confirmAnswer: Schema.optional(Schema.Struct({ messageId: MessageId, openedAt: IsoDateTime })),
  secondAnswer: Schema.optional(Schema.String),
  answer: Schema.optional(TrimmedNonEmptyString),
  why: Schema.optional(Schema.String),
  blocking: Schema.optional(Schema.Boolean),
  deadline: Schema.optional(Schema.String),
  clearDecision: Schema.optional(Schema.Boolean),
  remove: Schema.optional(Schema.Boolean),
});

export const StatusSetResult = Schema.Struct({
  stale: Schema.optional(
    Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String, reason: Schema.String })),
  ),
  staleRemaining: Schema.optional(Schema.Int),
  boardWarning: Schema.optional(Schema.String),
  id: Schema.String,
  status: Schema.NullOr(ProjectStatus),
  needsYou: Schema.Int,
  warning: Schema.optional(Schema.String),
});

export const StatusListResult = Schema.Struct({
  statuses: Schema.Array(
    Schema.Struct({ ...ProjectStatus.fields, stale: Schema.optional(Schema.String) }),
  ),
  stalled: Schema.optional(
    Schema.Array(Schema.Struct({ id: Schema.String, reason: Schema.String })),
  ),
});

export const decodeStatus = Schema.decodeUnknownSync(ProjectStatus);
export const decodeWrite = Schema.decodeUnknownSync(StatusSetInput);

// Frozen 0.0.139 composer reply format.
export function replyText(status: typeof ProjectStatus.Type, body: string) {
  return `Re: ${status.title} [status:${status.id}@${Date.parse(status.decision!.openedAt)}]\n\n${body}`;
}
