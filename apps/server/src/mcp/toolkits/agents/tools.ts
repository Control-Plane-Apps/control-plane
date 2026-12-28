import {
  AssignmentContext,
  AgentWorkloadEstimate,
  IsoDateTime,
  MessageId,
  McpCapabilityUnavailableError,
  PROJECT_STATUS_ANSWER_MAX,
  PROJECT_STATUS_DETAIL_MAX,
  PROJECT_STATUS_LINE_MAX,
  PROJECT_STATUS_QUESTION_MAX,
  PROJECT_STATUS_SUMMARY_MAX,
  PROJECT_STATUS_TITLE_MAX,
  PROJECT_STATUS_WHY_MAX,
  ProjectStatus,
  ProjectId,
  ProjectStatusId,
  ProjectStatusRank,
  ProjectStatusOutcome,
  ProjectStatusKind,
  Task,
  TaskHorizon,
  TaskId,
  TaskIntent,
  TaskLinks,
  TaskRecurrence,
  ProjectStatusState,
  PROJECT_SCHEDULE_NAME_MAX,
  PROJECT_SCHEDULE_PROMPT_MAX,
  ProjectScheduleActor,
  ProjectScheduleRun,
  ProjectScheduleTarget,
  RuntimeMode,
  ThreadId,
  TrimmedNonEmptyString,
} from "@cp/contracts";
import * as Schema from "effect/Schema";
import * as Tool from "effect/unstable/ai/Tool";
import * as Toolkit from "effect/unstable/ai/Toolkit";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as OrchestrationEngine from "../../../orchestration/Services/OrchestrationEngine.ts";
import * as ProjectionSnapshotQuery from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ProviderRegistry from "../../../provider/Services/ProviderRegistry.ts";
import { AgentPhase } from "../../../agentMachines/agentPhase.ts";
import * as RemoteAgents from "../../../agentMachines/RemoteAgents.ts";

// Fork-owned. Parameters stay flat primitives: OpenCode stringifies nested unions.

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  OrchestrationEngine.OrchestrationEngineService,
  ProjectionSnapshotQuery.ProjectionSnapshotQuery,
  ProviderRegistry.ProviderRegistry,
  RemoteAgents.RemoteAgents,
];

export class AgentsUnavailableError extends Schema.TaggedError<AgentsUnavailableError>()(
  "AgentsUnavailableError",
  { detail: Schema.optionalKey(Schema.String) },
) {
  override get message(): string {
    return (
      this.detail ??
      "Only an active Project's coordinator and its standing agents can manage agents."
    );
  }
}

export class StandingAgentNotAllowedError extends Schema.TaggedError<StandingAgentNotAllowedError>()(
  "StandingAgentNotAllowedError",
  {},
) {
  override get message(): string {
    return "A standing agent can start only one-off agents. Ask the coordinator for a standing one.";
  }
}

export class UnknownModelError extends Schema.TaggedError<UnknownModelError>()(
  "UnknownModelError",
  { model: Schema.String, available: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return this.available.length === 0
      ? `Model '${this.model}' is not available. Omit model to use the Project's default.`
      : `Model '${this.model}' is not available. Try one of: ${this.available.join(", ")}.`;
  }
}

export class ClientRequestIdConflictError extends Schema.TaggedError<ClientRequestIdConflictError>()(
  "ClientRequestIdConflictError",
  { clientRequestId: Schema.String, threadId: ThreadId },
) {
  override get message(): string {
    return `clientRequestId '${this.clientRequestId}' already started agent ${this.threadId} with a different title.`;
  }
}

export class AgentNotFoundError extends Schema.TaggedError<AgentNotFoundError>()(
  "AgentNotFoundError",
  { agent: Schema.String },
) {
  override get message(): string {
    return `No agent in this Project matched '${this.agent}'.`;
  }
}

export class AgentAmbiguousError extends Schema.TaggedError<AgentAmbiguousError>()(
  "AgentAmbiguousError",
  { agent: Schema.String },
) {
  override get message(): string {
    return `Several agents are titled '${this.agent}'. Pass threadId instead.`;
  }
}

export class NotYourAgentError extends Schema.TaggedError<NotYourAgentError>()(
  "NotYourAgentError",
  { agent: Schema.String },
) {
  override get message(): string {
    return `'${this.agent}' is not an agent you manage.`;
  }
}

export class AgentBusyError extends Schema.TaggedError<AgentBusyError>()("AgentBusyError", {
  agent: Schema.String,
  phase: Schema.String,
}) {
  override get message(): string {
    return `'${this.agent}' is ${this.phase} and cannot be settled while it has work in flight. Wait for its report, or stop it with cp_agent_stop.`;
  }
}

export class AgentToolFailedError extends Schema.TaggedError<AgentToolFailedError>()(
  "AgentToolFailedError",
  {
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
    unsent: Schema.optionalKey(Schema.Literal(true)),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export const AgentToolError = Schema.Union([
  McpCapabilityUnavailableError,
  AgentsUnavailableError,
  StandingAgentNotAllowedError,
  UnknownModelError,
  ClientRequestIdConflictError,
  AgentNotFoundError,
  AgentAmbiguousError,
  NotYourAgentError,
  AgentBusyError,
  AgentToolFailedError,
]);
export type AgentToolError = typeof AgentToolError.Type;

export class SchedulesCoordinatorOnlyError extends Schema.TaggedError<SchedulesCoordinatorOnlyError>()(
  "SchedulesCoordinatorOnlyError",
  {},
) {
  override get message(): string {
    return "Only the Project's coordinator can manage schedules.";
  }
}

export class ScheduleNotFoundError extends Schema.TaggedError<ScheduleNotFoundError>()(
  "ScheduleNotFoundError",
  { id: Schema.String },
) {
  override get message(): string {
    return `This Project has no schedule '${this.id}'. Use cp_schedule_list for ids.`;
  }
}

export class ScheduleTurnOnNotRequestedError extends Schema.TaggedError<ScheduleTurnOnNotRequestedError>()(
  "ScheduleTurnOnNotRequestedError",
  {},
) {
  override get message(): string {
    return "Nothing was saved. Only a turn started by the user's own message can turn a schedule on, and an agent result, peer message or schedule run started this one (or arrived just before the user's message). Leave enabled out to save it paused, then ask the user: they can turn it on in the Schedules panel, or ask you directly.";
  }
}

export const ScheduleToolError = Schema.Union([
  McpCapabilityUnavailableError,
  SchedulesCoordinatorOnlyError,
  ScheduleNotFoundError,
  ScheduleTurnOnNotRequestedError,
  AgentNotFoundError,
  AgentAmbiguousError,
  AgentToolFailedError,
]);
export type ScheduleToolError = typeof ScheduleToolError.Type;

export class StatusCoordinatorOnlyError extends Schema.TaggedError<StatusCoordinatorOnlyError>()(
  "StatusCoordinatorOnlyError",
  {},
) {
  override get message(): string {
    return "Only the Project's coordinator and authorized Assistant channels can access Status. Send decisions to your assigned manager or, if none, the Project coordinator. Managers escalate to the coordinator.";
  }
}

/** A coordinator named a Project other than its own; only the Assistant crosses Projects. */
export class StatusOtherProjectError extends Schema.TaggedError<StatusOtherProjectError>()(
  "StatusOtherProjectError",
  {},
) {
  override get message(): string {
    return "Only the user's Assistant can read or write another Project's Status. Omit projectId to use this Project's board. Send decisions to the owning Project's coordinator.";
  }
}

export const StatusToolError = Schema.Union([
  McpCapabilityUnavailableError,
  StatusCoordinatorOnlyError,
  StatusOtherProjectError,
  AgentToolFailedError,
]);
export type StatusToolError = typeof StatusToolError.Type;

/** The user's Assistant settings keep the caller from this task action. */
export class TaskAccessDeniedError extends Schema.TaggedError<TaskAccessDeniedError>()(
  "TaskAccessDeniedError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

export const TaskToolError = Schema.Union([
  McpCapabilityUnavailableError,
  StatusCoordinatorOnlyError,
  TaskAccessDeniedError,
  AgentToolFailedError,
]);
export type TaskToolError = typeof TaskToolError.Type;

const AgentRef = TrimmedNonEmptyString.annotate({
  description: "The agent's threadId (preferred) or its exact title.",
});

export { AgentPhase };

export const AgentCreateInput = Schema.Struct({
  assignmentContext: Schema.optional(
    AssignmentContext.annotate({
      description:
        "Optional scope for a new assignment or explicit follow-up. References are informational and grant no permission. Reuse unchanged on retry.",
    }),
  ),
  estimate: Schema.optional(
    AgentWorkloadEstimate.annotate({
      description:
        "Optional and ignored for capacity: placement and the launch check use only each machine's live consumption. Accepted for compatibility with older linked machines. Reuse on retry if you sent one.",
    }),
  ),
  title: TrimmedNonEmptyString.annotate({ description: "A short name for the agent." }),
  message: TrimmedNonEmptyString.annotate({ description: "The agent's first message: its task." }),
  manager: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Coordinator only. Create a manager for one assignment on a verified development machine. This pins the manager automatically. Reuse manager: true on retry.",
    }),
  ),
  standing: Schema.optional(
    Schema.Boolean.annotate({
      description: "Pin the agent as a reusable role that survives manual settlement.",
    }),
  ),
  model: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "Model slug or name. Defaults to the Project's model.",
    }),
  ),
  runtimeMode: Schema.optional(
    RuntimeMode.annotate({
      description: "Defaults to the coordinator's. Never looser than yours.",
    }),
  ),
  clientRequestId: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(256)).annotate({
      description: "Makes a retried call return the agent it already started.",
    }),
  ),
  machine: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description:
        'Run the agent on a linked machine (its name), or "local" for this one. Omit to follow the user\'s Agent machines setting, which also limits what you may choose. For workers and explicit managers. Other standing roles stay local.',
    }),
  ),
});
export type AgentCreateInput = typeof AgentCreateInput.Type;

export const AgentCreateResult = Schema.Struct({
  threadId: ThreadId,
  title: TrimmedNonEmptyString,
  runtimeMode: RuntimeMode,
  created: Schema.Boolean.annotate({
    description: "False when clientRequestId matched an agent started earlier.",
  }),
  machineLabel: Schema.NullOr(Schema.String).annotate({
    description: "The machine the agent runs on, or null for this one.",
  }),
  placement: Schema.optional(
    Schema.String.annotate({
      description: "Present when the agent did not start where the settings asked, and why.",
    }),
  ),
});
export type AgentCreateResult = typeof AgentCreateResult.Type;

export const AgentListInput = Schema.Struct({
  includeSettled: Schema.optional(
    Schema.Boolean.annotate({ description: "Also list agents that have been settled." }),
  ),
});
export type AgentListInput = typeof AgentListInput.Type;

export const AgentListEntry = Schema.Struct({
  notice: Schema.optionalKey(Schema.String),
  threadId: ThreadId,
  title: TrimmedNonEmptyString,
  standing: Schema.Boolean,
  phase: AgentPhase,
  settled: Schema.Boolean,
  lastActivityAt: Schema.String,
  machine: Schema.NullOr(Schema.String).annotate({
    description: "The machine the agent runs on, or null for this one.",
  }),
});
export type AgentListEntry = typeof AgentListEntry.Type;

export const AgentListResult = Schema.Struct({ agents: Schema.Array(AgentListEntry) });
export type AgentListResult = typeof AgentListResult.Type;

export const AgentReadInput = Schema.Struct({
  agent: AgentRef,
  turns: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 })).annotate({
      description: "How many recent requests to read, 1 to 5. Defaults to 1.",
    }),
  ),
});
export type AgentReadInput = typeof AgentReadInput.Type;

export const AgentReadResult = Schema.Struct({
  threadId: ThreadId,
  title: TrimmedNonEmptyString,
  phase: AgentPhase,
  turns: Schema.Array(
    Schema.Struct({
      state: Schema.Literals(["queued", "running", "completed", "failed", "interrupted"]),
      request: Schema.String,
      result: Schema.NullOr(Schema.String).annotate({
        description: "The agent's final message for this request, or null if it has none yet.",
      }),
    }),
  ),
});
export type AgentReadResult = typeof AgentReadResult.Type;

export const AgentStopInput = Schema.Struct({
  agent: AgentRef,
  archive: Schema.optional(
    Schema.Boolean.annotate({ description: "Also archive the agent's thread." }),
  ),
});
export type AgentStopInput = typeof AgentStopInput.Type;

export const AgentStopResult = Schema.Struct({
  threadId: ThreadId,
  stopped: Schema.Boolean.annotate({
    description:
      "True when the agent was working, or had messages from you waiting, and was stopped. Those messages are dropped.",
  }),
  archived: Schema.Boolean,
  statusReminder: Schema.optional(
    Schema.String.annotate({
      description:
        "Set when this agent is linked to a Status workstream that still says it is moving. Update that row now.",
    }),
  ),
});
export type AgentStopResult = typeof AgentStopResult.Type;

export const AgentSettleInput = Schema.Struct({
  agent: AgentRef,
  archive: Schema.optional(
    Schema.Boolean.annotate({ description: "Also archive the agent's thread." }),
  ),
  dismiss: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Coordinator only, linked agents only: mark a stuck idle agent lost, like Dismiss in Settings, when its machine is gone or never reports it idle (a stale hold, Stop or phase). Refused while a request or result is outstanding or its machine reports it working.",
    }),
  ),
});
export type AgentSettleInput = typeof AgentSettleInput.Type;

export const AgentSettleResult = Schema.Struct({
  receiptReminder: Schema.optionalKey(Schema.String),
  threadId: ThreadId,
  settled: Schema.Literal(true),
  archived: Schema.Boolean,
  dismissed: Schema.optional(Schema.Literal(true)),
  statusReminder: Schema.optional(
    Schema.String.annotate({
      description:
        "Set when this agent is linked to a Status workstream that still says it is moving. Update that row now.",
    }),
  ),
});
export type AgentSettleResult = typeof AgentSettleResult.Type;

export const AgentReassignInput = Schema.Struct({
  agent: AgentRef,
  manager: TrimmedNonEmptyString.annotate({
    description:
      "The new manager: a standing agent in this Project, or an active manager on a linked machine (thread ID or exact title).",
  }),
});
export type AgentReassignInput = typeof AgentReassignInput.Type;

export const AgentReassignResult = Schema.Struct({
  threadId: ThreadId,
  manager: ThreadId,
});
export type AgentReassignResult = typeof AgentReassignResult.Type;

const ScheduleRef = TrimmedNonEmptyString.annotate({
  description: "The schedule's id, from cp_schedule_list.",
});
const ScheduleName = TrimmedNonEmptyString.annotate({
  description: `A short name, at most ${PROJECT_SCHEDULE_NAME_MAX} characters.`,
});
const SchedulePrompt = TrimmedNonEmptyString.annotate({
  description: `The message each run sends, at most ${PROJECT_SCHEDULE_PROMPT_MAX} characters.`,
});
const ScheduleCron = TrimmedNonEmptyString.annotate({
  description: `Five-field cron in the host's local time. "*/10 * * * *" is every 10 minutes. "0 9 * * 1-5" is weekdays at 9:00.`,
});
const ScheduleEnabled = Schema.Boolean.annotate({
  description:
    "Leave it out when the user asked for this schedule: it starts on in a turn the user's own message started, and is saved paused in any other turn. false saves or pauses it (a draft, or the user asked to pause it). true turns a paused schedule on when the user asks; refused in a turn the user did not start. It first runs at its next run time, not now.",
});
const ScheduleNextRun = Schema.NullOr(IsoDateTime).annotate({
  description: "When it next runs. Null while paused.",
});
const ScheduleTargetRef = TrimmedNonEmptyString.annotate({
  description: `"coordinator" (you, the default), or a standing agent's threadId or exact title. A standing agent's result comes back to you.`,
});

export const ScheduleListEntry = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  prompt: Schema.String,
  cron: Schema.String,
  cadence: Schema.String.annotate({ description: "The cron in words." }),
  target: ProjectScheduleTarget,
  enabled: Schema.Boolean,
  nextRun: ScheduleNextRun,
  createdBy: ProjectScheduleActor,
  updatedBy: ProjectScheduleActor,
  lastRun: Schema.NullOr(ProjectScheduleRun),
});
export type ScheduleListEntry = typeof ScheduleListEntry.Type;

export const ScheduleListResult = Schema.Struct({ schedules: Schema.Array(ScheduleListEntry) });
export type ScheduleListResult = typeof ScheduleListResult.Type;

const ScheduleProjectId = Schema.optional(
  Schema.String.annotate({
    description:
      "Assistant only: the Project whose schedules to manage, from cp_assistant_overview, on this machine or a linked one. Omit for your own Project.",
  }),
);

export const ScheduleListInput = Schema.Struct({ projectId: ScheduleProjectId });
export type ScheduleListInput = typeof ScheduleListInput.Type;

export const ScheduleCreateInput = Schema.Struct({
  projectId: ScheduleProjectId,
  name: ScheduleName,
  prompt: SchedulePrompt,
  cron: ScheduleCron,
  target: Schema.optional(ScheduleTargetRef),
  enabled: Schema.optional(ScheduleEnabled),
});
export type ScheduleCreateInput = typeof ScheduleCreateInput.Type;

export const ScheduleCreateResult = Schema.Struct({
  id: Schema.String,
  enabled: Schema.Boolean,
  nextRun: ScheduleNextRun,
  note: Schema.String,
});
export type ScheduleCreateResult = typeof ScheduleCreateResult.Type;

export const ScheduleUpdateInput = Schema.Struct({
  projectId: ScheduleProjectId,
  id: ScheduleRef,
  name: Schema.optional(ScheduleName),
  prompt: Schema.optional(SchedulePrompt),
  cron: Schema.optional(ScheduleCron),
  target: Schema.optional(ScheduleTargetRef),
  enabled: Schema.optional(ScheduleEnabled),
  pause: Schema.optional(
    Schema.Boolean.annotate({ description: "Deprecated: use enabled. true pauses the schedule." }),
  ),
});
export type ScheduleUpdateInput = typeof ScheduleUpdateInput.Type;

export const ScheduleUpdateResult = Schema.Struct({
  id: Schema.String,
  enabled: Schema.Boolean,
  nextRun: ScheduleNextRun,
  note: Schema.optional(Schema.String),
});
export type ScheduleUpdateResult = typeof ScheduleUpdateResult.Type;

export const ScheduleDeleteInput = Schema.Struct({ projectId: ScheduleProjectId, id: ScheduleRef });
export type ScheduleDeleteInput = typeof ScheduleDeleteInput.Type;

export const ScheduleDeleteResult = Schema.Struct({
  id: Schema.String,
  deleted: Schema.Literal(true),
});
export type ScheduleDeleteResult = typeof ScheduleDeleteResult.Type;

const StatusProjectId = Schema.optional(
  Schema.String.annotate({
    description:
      "Assistant only: the Project whose board to use, from cp_assistant_overview. Omit for your own board. A coordinator cannot name another Project.",
  }),
);

export const StatusListInput = Schema.Struct({
  projectId: StatusProjectId,
  includeHidden: Schema.optional(Schema.Boolean),
  stale: Schema.optional(Schema.Boolean),
});
export type StatusListInput = typeof StatusListInput.Type;

export const StatusSetInput = Schema.Struct({
  update: Schema.optionalKey(TrimmedNonEmptyString),
  nextDeploy: Schema.optionalKey(Schema.Boolean),
  deployVersion: Schema.optionalKey(TrimmedNonEmptyString),
  outcomes: Schema.optionalKey(Schema.Array(ProjectStatusOutcome)),
  rank: Schema.optionalKey(ProjectStatusRank),
  questions: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        question: TrimmedNonEmptyString,
        recommendation: TrimmedNonEmptyString,
        answer: TrimmedNonEmptyString,
        rank: Schema.optionalKey(ProjectStatusRank),
      }),
    ),
  ),
  kind: Schema.optional(
    ProjectStatusKind.annotate({
      description:
        "Required for every write: decide, your-move, in-progress, waiting, queued or done.",
    }),
  ),
  action: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "Exact action only the user can take. Explain what it unblocks in detail.",
    }),
  ),
  url: Schema.optional(
    Schema.String.annotate({
      description: "Optional http(s) link for Your move. Empty removes it.",
    }),
  ),
  signal: Schema.optional(
    Schema.Literals(["hold", "risk", "clear"]).annotate({
      description:
        "Waiting only. Mark an explicit hold or risk, or clear it. Omit for routine waiting.",
    }),
  ),
  waitingOn: Schema.optional(
    TrimmedNonEmptyString.annotate({ description: "Waiting: who or what this is waiting on." }),
  ),
  scheduleId: Schema.optional(
    Schema.NullOr(Schema.String).annotate({
      description:
        "Link this record to a schedule in this Project. Scheduled work is hidden from Status. Empty or null removes the link.",
    }),
  ),
  pinned: Schema.optional(
    Schema.Boolean.annotate({
      description: "Legacy flag. Done and scheduled records stay retrievable with includeHidden.",
    }),
  ),
  projectId: StatusProjectId,
  id: ProjectStatusId.annotate({
    description:
      'The workstream\'s stable id: 1-40 lowercase letters, digits or hyphens, such as "payouts". Reuse it for every update.',
  }),
  title: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: `A short name, at most ${PROJECT_STATUS_TITLE_MAX} characters, unique in the Project. Required for a new workstream.`,
    }),
  ),
  state: Schema.optional(
    ProjectStatusState.annotate({
      description: "Legacy client display state. Use kind for every write.",
    }),
  ),
  summary: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: `One line on where it stands, always visible. Required for a new workstream. At most ${PROJECT_STATUS_SUMMARY_MAX} characters: compress, and put the rest in detail.`,
    }),
  ),
  detail: Schema.optional(
    Schema.String.annotate({
      description: `Shown only when the user expands the row: what is moving, what is not. At most ${PROJECT_STATUS_DETAIL_MAX} characters. Empty removes it.`,
    }),
  ),
  agents: Schema.optional(
    Schema.Array(ThreadId).annotate({
      description:
        "threadIds of the agents on this workstream (at most 8). The panel shows their live state. An empty list removes them.",
    }),
  ),
  question: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: `A decision only the user can make, as one plain question. At most ${PROJECT_STATUS_QUESTION_MAX} characters. Needs a recommendation and an answer label.`,
    }),
  ),
  recommendation: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: `The full action you recommend, which is what you receive if the user goes with it. At most ${PROJECT_STATUS_LINE_MAX} characters.`,
    }),
  ),
  confirmAnswer: Schema.optional(
    Schema.Struct({ messageId: MessageId, openedAt: IsoDateTime }).annotate({
      description:
        "Acknowledge receipt of the exact decision answer from Status. Pass its answerMessageId and openedAt. This does not confirm completion of the work.",
    }),
  ),
  secondAnswer: Schema.optional(
    Schema.String.annotate({
      description: "Optional second button. Its label is the exact reply. Empty removes it.",
    }),
  ),
  answer: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: `Your recommended answer written as its button label, such as "Amend first". At most ${PROJECT_STATUS_ANSWER_MAX} characters. Required whenever you ask or change a question.`,
    }),
  ),
  why: Schema.optional(
    Schema.String.annotate({
      description: `One or two sentences on why you recommend it, shown when the row is expanded. At most ${PROJECT_STATUS_WHY_MAX} characters. Empty removes it.`,
    }),
  ),
  blocking: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Decisions only. Set true when work cannot proceed safely without an immediate answer. Other questions are grouped for up to 30 seconds.",
    }),
  ),
  deadline: Schema.optional(
    Schema.String.annotate({
      description:
        "ISO date-time by which you need the answer, in the future. Empty removes it. When it passes without a reply you get one reminder and the question stays open, unless the user opted in to your recommendation for this decision, in which case it is sent to you as their answer. Changing the question, recommendation, answer or deadline cancels that opt-in.",
    }),
  ),
  clearDecision: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Owning coordinator only. Set true to remove the question once the user has answered.",
    }),
  ),
  remove: Schema.optional(
    Schema.Boolean.annotate({ description: "true removes the workstream from the board." }),
  ),
  close: Schema.optionalKey(
    Schema.Literals(["shipped", "closed", "reopen"]).annotate({
      description:
        "For a row already saved as done, sent with kind done. Takes it off the board: shipped once the work is live, closed when there is nothing to deploy. The row and when it closed stay retrievable with includeHidden. reopen puts back a row closed by mistake or, in a turn the user started, any finished row that is off the board.",
    }),
  ),
  revision: Schema.optionalKey(
    IsoDateTime.annotate({
      description:
        "The row's updatedAt from cp_status_list. Pass it when a save says the row changed, after checking that your update still holds.",
    }),
  ),
});
export type StatusSetInput = typeof StatusSetInput.Type;

export const StatusSetResult = Schema.Struct({
  stale: Schema.optional(
    Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String, reason: Schema.String })),
  ),
  staleRemaining: Schema.optional(Schema.Int),
  boardWarning: Schema.optional(Schema.String),
  id: Schema.String,
  status: Schema.NullOr(ProjectStatus).annotate({
    description: "The saved record, or null once removed.",
  }),
  needsYou: Schema.Int.annotate({ description: "Workstreams now waiting on the user." }),
  warning: Schema.optional(
    Schema.String.annotate({
      description:
        "Set when the saved row claims work no running agent is doing. Fix the row, or link the agent that is on it.",
    }),
  ),
});
export type StatusSetResult = typeof StatusSetResult.Type;

export const StatusListResult = Schema.Struct({
  statuses: Schema.Array(
    Schema.Struct({ ...ProjectStatus.fields, stale: Schema.optional(Schema.String) }),
  ),
  stalled: Schema.optional(
    Schema.Array(Schema.Struct({ id: Schema.String, reason: Schema.String })).annotate({
      description:
        "Rows the user sees as Stalled: working with no agent running. Update or close each one.",
    }),
  ),
});
export type StatusListResult = typeof StatusListResult.Type;

/** Relative homes, counted from the server's local today. */
export const TaskWhen = Schema.Literals([
  "today",
  "tomorrow",
  "this-week",
  "next-week",
  "this-month",
  "next-month",
  "this-year",
  "next-year",
  "backlog",
  "week-backlog",
  "month-backlog",
  "year-backlog",
]);
export type TaskWhen = typeof TaskWhen.Type;

const TASK_HOME_HELP =
  "Where the task lives: give either `when` or `date` (with optional `period`), not both. Resolve words like 'Monday' or 'the 3rd' to a YYYY-MM-DD date yourself, in the user's time zone, before calling.";

/** The flat home fields both task tools take. */
const taskHomeFields = {
  when: TaskWhen.annotate({
    description:
      "A relative home: today, tomorrow; this-week / next-week, this-month / next-month, this-year / next-year (a commitment for that whole period); week-backlog, month-backlog, year-backlog (that horizon's backlog); or backlog (the general backlog).",
  }).pipe(Schema.optional),
  date: Schema.String.annotate({
    description:
      "A specific calendar day, YYYY-MM-DD (for example 2026-11-16 for Monday the 16th). Alone, the task is due that day. With `period`, the task is a commitment for the week, month or year containing that day.",
  }).pipe(Schema.optional),
  period: Schema.Literals(["week", "month", "year"])
    .annotate({
      description:
        "With `date`: commit to the whole week (weeks start on the user's week-start day), month or year containing it instead of the single day.",
    })
    .pipe(Schema.optional),
};

const RECURRENCE_HELP =
  "Repeat rule for a task on a single day (`date` alone, today or tomorrow): frequency daily / weekly / monthly, interval (every N), daysOfWeek (weekly, 0-6 Sunday first) or dayOfMonth (monthly, 1-31, clamped to short months), and optionally how it ends: endAfterCount (stop after N occurrences, 1-999; skipped ones do not count, as in Lucive) and/or endAfterDate (YYYY-MM-DD, no occurrence after that day). Omit both to repeat forever. Give the whole rule each time (it replaces the old one); `occurrence` is kept by Control Plane and ignored. The day is the series' first occurrence; only one occurrence is open at a time, and completing (or skipping) it opens the next unless the series has ended.";

const taskRecurrenceField = TaskRecurrence.annotate({ description: RECURRENCE_HELP });

const taskLinksField = TaskLinks.annotate({
  description:
    "What the task is about: a projectId, a threadId (its Project is filled in), and optionally a statusId workstream on that Project's board.",
});

export const TaskProposeInput = Schema.Struct({
  title: TrimmedNonEmptyString.annotate({
    description:
      "A short imperative title, such as 'Confirm Stripe retry email copy'. At most 200 characters.",
  }),
  ...taskHomeFields,
  reminderTime: Schema.String.annotate({
    description:
      "Optional reminder, 24h local HH:MM (for example 09:30). Only for a task on a single day (`date` alone, today or tomorrow).",
  }).pipe(Schema.optional),
  notes: Schema.optional(
    Schema.String.annotate({
      description: "Optional context the user sees when opening the task.",
    }),
  ),
  statusId: Schema.optional(
    ProjectStatusId.annotate({
      description: "The Status workstream this task belongs to, if any.",
    }),
  ),
  recurrence: taskRecurrenceField.pipe(Schema.optional),
  links: taskLinksField
    .annotate({
      description:
        "The Assistant can assign a Project with links.projectId. Omit it for a personal task. When adding directly it may also link a thread or workstream. A coordinator's proposal belongs to its own Project.",
    })
    .pipe(Schema.optional),
}).annotate({ description: `${TASK_HOME_HELP} Defaults to this-week.` });
export type TaskProposeInput = typeof TaskProposeInput.Type;

export const TaskProposeResult = Schema.Struct({
  task: Task,
  added: Schema.Boolean.annotate({
    description:
      "True when the task went straight onto the user's list (the Assistant with 'Add directly' on); false when it waits as a proposal.",
  }),
  proposed: Schema.Int.annotate({
    description: "Proposals from this Project now waiting on the user.",
  }),
});
export type TaskProposeResult = typeof TaskProposeResult.Type;

/** Which tasks `cp_task_list` returns by where they live. */
export const TaskListRange = Schema.Literals([
  "today",
  "tomorrow",
  "overdue",
  "this-week",
  "next-week",
  "this-month",
  "next-month",
  "this-year",
  "next-year",
  "upcoming",
  "backlog",
  "week-backlog",
  "month-backlog",
  "year-backlog",
  "any-backlog",
]);
export type TaskListRange = typeof TaskListRange.Type;

export const TASK_LIST_LIMIT_DEFAULT = 50;
export const TASK_LIST_LIMIT_MAX = 200;

export const TaskListInput = Schema.Struct({
  status: Schema.Literals(["todo", "completed", "cancelled", "any"])
    .annotate({ description: "Default todo (open tasks). any returns every status." })
    .pipe(Schema.optional),
  date: Schema.String.annotate({
    description:
      "One calendar day, YYYY-MM-DD: tasks due that day plus week / month / year commitments covering it. Not with `range`.",
  }).pipe(Schema.optional),
  range: TaskListRange.annotate({
    description:
      "Where the tasks live, counted from the local today. Day spans (today, tomorrow, this-week ... next-year, upcoming) return tasks due on a day inside the span plus commitments whose period overlaps it. overdue: open tasks due before today. upcoming: today and the next `days` - 1 days. backlog is the general backlog; week-/month-/year-backlog that horizon's; any-backlog all of them.",
  }).pipe(Schema.optional),
  days: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 366 }))
    .annotate({ description: "With range: upcoming, how many days from today (default 7)." })
    .pipe(Schema.optional),
  text: Schema.String.annotate({
    description: "Case-insensitive search in the title and notes.",
  }).pipe(Schema.optional),
  projectId: ProjectId.annotate({
    description: "Only tasks linked to (or proposed by) this Project.",
  }).pipe(Schema.optional),
  threadId: ThreadId.annotate({ description: "Only tasks linked to this thread." }).pipe(
    Schema.optional,
  ),
  statusId: ProjectStatusId.annotate({
    description: "Only tasks linked to this Status workstream.",
  }).pipe(Schema.optional),
  repeating: Schema.Boolean.annotate({
    description: "true: only occurrences of repeating series; false: only one-off tasks.",
  }).pipe(Schema.optional),
  proposed: Schema.Boolean.annotate({
    description:
      "true: only proposals still waiting on the user (not on their list yet); false: only tasks on the user's list.",
  }).pipe(Schema.optional),
  handedOff: Schema.Boolean.annotate({
    description:
      "true: only tasks handed to the Assistant, a coordinator or an agent (`handoff` set); false: only tasks not handed off.",
  }).pipe(Schema.optional),
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: TASK_LIST_LIMIT_MAX }))
    .annotate({ description: `Page size, default ${TASK_LIST_LIMIT_DEFAULT}.` })
    .pipe(Schema.optional),
  cursor: Schema.String.annotate({
    description: "`nextCursor` from the previous page, with the same filters.",
  }).pipe(Schema.optional),
}).annotate({ description: "Every filter is optional; they combine with AND." });
export type TaskListInput = typeof TaskListInput.Type;

/** A listed task: the stored record plus whether it syncs with the user's account. */
export const TaskListItem = Schema.Struct({
  ...Task.fields,
  synced: Schema.Boolean.annotate({
    description:
      "True when the task syncs with the user's Lucive account: edits, cancels and deletes go to their other devices too.",
  }),
});
export type TaskListItem = typeof TaskListItem.Type;

export const TaskListResult = Schema.Struct({
  tasks: Schema.Array(TaskListItem).annotate({
    description:
      "Matching tasks in display order: by day, then commitments, then backlogs, each in the user's manual order. A coordinator sees only tasks linked to its Project plus its proposals; the Assistant sees every task. A task with a proposal and no acceptedAt is not on the user's list yet.",
  }),
  total: Schema.Int.annotate({ description: "Matching tasks across all pages." }),
  intents: Schema.Array(TaskIntent).annotate({
    description:
      "With `date` or a day range: the week / month / year intent (focus) lines whose period overlaps it.",
  }),
  nextCursor: Schema.optional(
    Schema.String.annotate({ description: "Pass as `cursor` for the next page." }),
  ),
});
export type TaskListResult = typeof TaskListResult.Type;

export const TaskUpdateInput = Schema.Struct({
  taskId: TaskId.annotate({ description: "The task's id, from cp_task_list or cp_task_propose." }),
  title: Schema.optional(
    TrimmedNonEmptyString.annotate({ description: "A new title. At most 200 characters." }),
  ),
  notes: Schema.optional(
    Schema.String.annotate({
      description: "New notes, replacing the old. An empty string clears.",
    }),
  ),
  ...taskHomeFields,
  reminderTime: Schema.NullOr(Schema.String)
    .annotate({
      description:
        "Reminder, 24h local HH:MM, for a task on a single day; null clears it. Without a new home it applies to the task's current day.",
    })
    .pipe(Schema.optional),
  status: Schema.Literals(["todo", "completed", "cancelled"])
    .annotate({
      description:
        "completed marks it done; cancelled drops it without doing it (it stays in the record, like the user's Cancel task); todo reopens or restores a completed or cancelled task. The Assistant only, and never for a proposal still waiting on the user.",
    })
    .pipe(Schema.optional),
  recurrence: Schema.NullOr(taskRecurrenceField)
    .annotate({
      description: `${RECURRENCE_HELP} Setting it on a plain task makes it repeat from its day; on an occurrence it edits the whole series' rule. null stops repeating: the series ends and this occurrence stays as a one-off. The Assistant only.`,
    })
    .pipe(Schema.optional),
  links: Schema.NullOr(taskLinksField)
    .annotate({ description: "Replaces the task's links; null clears them. The Assistant only." })
    .pipe(Schema.optional),
  completionPromptDismissed: Schema.Boolean.annotate({
    description:
      "true answers 'Not yet' to the 'workstream done, complete this task?' prompt (hidden until the workstream changes again); false shows it again. The Assistant only.",
  }).pipe(Schema.optional),
}).annotate({ description: `Omitted fields keep their value. ${TASK_HOME_HELP}` });
export type TaskUpdateInput = typeof TaskUpdateInput.Type;

export const TaskUpdateResult = Schema.Struct({ task: Task });
export type TaskUpdateResult = typeof TaskUpdateResult.Type;

const TaskRef = TaskId.annotate({ description: "The task's id, from cp_task_list." });

export const TaskDeleteInput = Schema.Struct({
  taskId: TaskRef,
  scope: Schema.Literals(["occurrence", "series"])
    .annotate({
      description:
        "Repeating tasks only. occurrence (default): skip this one; the series goes on and its next occurrence opens. series: stop repeating and delete this pending occurrence (completed ones stay).",
    })
    .pipe(Schema.optional),
});
export type TaskDeleteInput = typeof TaskDeleteInput.Type;

export const TaskDeleteResult = Schema.Struct({
  taskId: TaskId,
  title: Schema.String,
  synced: Schema.Boolean.annotate({
    description: "True when the delete also went to the user's synced account (as a tombstone).",
  }),
  withdrawn: Schema.optional(
    Schema.Boolean.annotate({
      description: "True when the task was a proposal still waiting on the user, now withdrawn.",
    }),
  ),
  next: Schema.optional(
    Task.annotate({ description: "After skipping one occurrence: the series' next one." }),
  ),
});
export type TaskDeleteResult = typeof TaskDeleteResult.Type;

export const TaskRestoreInput = Schema.Struct({ taskId: TaskRef });
export type TaskRestoreInput = typeof TaskRestoreInput.Type;

export const TaskRestoreResult = Schema.Struct({
  task: Task,
  restored: Schema.Literals(["deleted", "cancelled"]).annotate({
    description:
      "deleted: the deleted task came back exactly as it was; cancelled: a cancelled task is open again.",
  }),
});
export type TaskRestoreResult = typeof TaskRestoreResult.Type;

export const TaskIntentSetInput = Schema.Struct({
  horizon: TaskHorizon.annotate({ description: "week, month or year." }),
  when: Schema.Literals(["this", "next"])
    .annotate({ description: "The current or the next period. Not with `date`." })
    .pipe(Schema.optional),
  date: Schema.String.annotate({
    description: "Any YYYY-MM-DD inside the period. Not with `when`.",
  }).pipe(Schema.optional),
  text: Schema.String.annotate({
    description:
      "The one-line intent (focus) for that period, at most 280 characters. Empty clears it.",
  }),
});
export type TaskIntentSetInput = typeof TaskIntentSetInput.Type;

export const TaskIntentSetResult = Schema.Struct({
  horizon: TaskHorizon,
  startsOn: Schema.String,
  endsOn: Schema.String,
  intent: Schema.NullOr(TaskIntent),
});
export type TaskIntentSetResult = typeof TaskIntentSetResult.Type;

export const TaskReorderInput = Schema.Struct({
  taskId: TaskId.annotate({
    description: "The task to move. Give it with exactly one of `beforeTaskId` or `afterTaskId`.",
  }).pipe(Schema.optional),
  beforeTaskId: TaskId.annotate({
    description: "Place `taskId` directly above this task.",
  }).pipe(Schema.optional),
  afterTaskId: TaskId.annotate({
    description: "Place `taskId` directly below this task.",
  }).pipe(Schema.optional),
  orderedTaskIds: Schema.Array(TaskId)
    .annotate({
      description:
        "Instead of taskId: open tasks of one list in the order you want them at its top. Tasks of that list you leave out follow, in their current order.",
    })
    .pipe(Schema.optional),
  ...taskHomeFields,
  position: Schema.Literals(["top", "bottom"])
    .annotate({
      description:
        "With `taskId` and a home (`when`, or `date` with optional `period`) instead of an anchor: move the task to that list and put it at its top or bottom.",
    })
    .pipe(Schema.optional),
}).annotate({
  description:
    "Orders open tasks the way a drag does. Within one list (a day, a week / month / year commitment, or a backlog): `taskId` with `beforeTaskId` / `afterTaskId`, or `orderedTaskIds`. Across lists in one call: `taskId` with an anchor in another list moves it into that list next to the anchor (a day keeps its reminder), or `taskId` with a home and `position` top / bottom.",
});
export type TaskReorderInput = typeof TaskReorderInput.Type;

export const TaskReorderResult = Schema.Struct({
  tasks: Schema.Array(Task).annotate({ description: "The list's open tasks in their new order." }),
});
export type TaskReorderResult = typeof TaskReorderResult.Type;

/** One task's outcome in a call that names several. */
export const TaskBulkItem = Schema.Struct({
  taskId: TaskId,
  title: Schema.optional(Schema.String),
  ok: Schema.Boolean,
  task: Schema.optional(
    Schema.NullOr(Task).annotate({
      description: "The task as saved; null once deleted or dismissed.",
    }),
  ),
  error: Schema.optional(Schema.String.annotate({ description: "Why this task was not changed." })),
});
export type TaskBulkItem = typeof TaskBulkItem.Type;

export const TaskBulkResult = Schema.Struct({
  results: Schema.Array(TaskBulkItem).annotate({
    description: "One entry per task, in the order given. A failure on one leaves the others done.",
  }),
  succeeded: Schema.Int,
  failed: Schema.Int,
  delivered: Schema.optional(
    Schema.Array(ThreadId).annotate({
      description:
        "cp_task_handoff: the threads that were sent the tasks as one handoff message (queued until each is idle).",
    }),
  ),
});
export type TaskBulkResult = typeof TaskBulkResult.Type;

export const TASK_BULK_MAX = 100;

const TaskIds = Schema.Array(TaskId)
  .check(Schema.isMinLength(1), Schema.isMaxLength(TASK_BULK_MAX))
  .annotate({ description: `The tasks' ids, from cp_task_list (1-${TASK_BULK_MAX}).` });

export const TaskBulkInput = Schema.Struct({
  taskIds: TaskIds,
  action: Schema.Literals(["move", "complete", "cancel", "reopen", "delete", "restore"]).annotate({
    description:
      "move: to the home given (`when`, or `date` with optional `period`; `reminderTime` optional). complete, cancel, reopen (back to todo): as cp_task_update status. delete: as cp_task_delete (`scope` for repeating tasks; a waiting proposal is withdrawn). restore: as cp_task_restore.",
  }),
  ...taskHomeFields,
  reminderTime: Schema.NullOr(Schema.String)
    .annotate({ description: "With move: reminder HH:MM on a single day, null clears." })
    .pipe(Schema.optional),
  scope: Schema.Literals(["occurrence", "series"])
    .annotate({
      description: "With delete: as cp_task_delete, for the repeating tasks among them.",
    })
    .pipe(Schema.optional),
});
export type TaskBulkInput = typeof TaskBulkInput.Type;

export const TaskProposalRespondInput = Schema.Struct({
  taskIds: TaskIds.pipe(Schema.optional),
  projectId: ProjectId.annotate({
    description:
      "Instead of taskIds: every proposal from this Project still waiting (the user's Add all / Dismiss all).",
  }).pipe(Schema.optional),
  accept: Schema.Boolean.annotate({
    description: "true adds the proposals to the user's list; false dismisses (deletes) them.",
  }),
  ...taskHomeFields,
  reminderTime: Schema.String.annotate({
    description: "With accept: a reminder HH:MM, for a single day.",
  }).pipe(Schema.optional),
}).annotate({
  description: `Give \`taskIds\` or \`projectId\`. With accept, an optional home places the added tasks there instead of where they were proposed. ${TASK_HOME_HELP}`,
});
export type TaskProposalRespondInput = typeof TaskProposalRespondInput.Type;

export const TaskHandoffInput = Schema.Struct({
  taskIds: TaskIds,
  to: Schema.Literals(["assistant", "coordinator", "agent", "none"]).annotate({
    description:
      "assistant: the Assistant's own thread (the user's Hand to Assistant). coordinator: the coordinator of `projectId`, or of the task's linked Project. agent: the agent thread `threadId`. none: clear the handoff.",
  }),
  projectId: ProjectId.annotate({ description: "With to: coordinator." }).pipe(Schema.optional),
  threadId: ThreadId.annotate({ description: "With to: agent." }).pipe(Schema.optional),
});
export type TaskHandoffInput = typeof TaskHandoffInput.Type;

const AgentCreateTool = Tool.make("cp_agent_create", {
  description:
    "Start an agent in this Project with a first message. Its final message comes back to you, and it stays available for follow-ups. Use cp_agent_settle when its work is complete and no follow-ups remain. It may run on another linked machine, per the user's settings.",
  parameters: AgentCreateInput,
  success: AgentCreateResult,
  failure: AgentToolError,
  dependencies,
})
  .annotate(Tool.Title, "Start an agent")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

const AgentListTool = Tool.make("cp_agent_list", {
  description: "List the agents you manage in this Project.",
  parameters: AgentListInput,
  success: AgentListResult,
  failure: AgentToolError,
  dependencies,
})
  .annotate(Tool.Title, "List agents")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const AgentReadTool = Tool.make("cp_agent_read", {
  description: "Read an agent's recent requests and results.",
  parameters: AgentReadInput,
  success: AgentReadResult,
  failure: AgentToolError,
  dependencies,
})
  .annotate(Tool.Title, "Read an agent")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const AgentStopTool = Tool.make("cp_agent_stop", {
  description:
    "Stop an agent. Coordinators can stop any Project agent. Standing managers can stop only one-off agents they created. Its unfinished result is not sent to you.",
  parameters: AgentStopInput,
  success: AgentStopResult,
  failure: AgentToolError,
  dependencies,
})
  .annotate(Tool.Title, "Stop an agent")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const AgentSettleTool = Tool.make("cp_agent_settle", {
  description:
    "Settle an idle agent after receiving its result and handling follow-ups. Coordinators can settle any Project agent. Standing managers can settle only one-off agents they created. Pending work blocks settlement. A settled agent stays readable and keeps its standing role if pinned. A new cp_thread_send message from you wakes it, unless it was stopped.",
  parameters: AgentSettleInput,
  success: AgentSettleResult,
  failure: AgentToolError,
  dependencies,
})
  .annotate(Tool.Title, "Settle an agent")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const AgentReassignTool = Tool.make("cp_agent_reassign", {
  description:
    "Coordinator only. Give a linked worker whose manager is stopped, settled or stuck to another manager. The new manager can then message, stop and settle it. Requests already sent keep their original reply route.",
  parameters: AgentReassignInput,
  success: AgentReassignResult,
  failure: AgentToolError,
  dependencies,
})
  .annotate(Tool.Title, "Reassign an agent")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const ScheduleListTool = Tool.make("cp_schedule_list", {
  description:
    "List this Project's schedules with their prompts, cadence, state, next and last run. The Assistant can pass projectId for any Project in its reach.",
  parameters: ScheduleListInput,
  success: ScheduleListResult,
  failure: ScheduleToolError,
  dependencies,
})
  .annotate(Tool.Title, "List schedules")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const ScheduleCreateTool = Tool.make("cp_schedule_create", {
  description:
    "Create a schedule that sends a prompt on a cadence, only when the user asks. It starts on when the user's own message started this turn, and is saved paused otherwise or with enabled: false.",
  parameters: ScheduleCreateInput,
  success: ScheduleCreateResult,
  failure: ScheduleToolError,
  dependencies,
})
  .annotate(Tool.Title, "Create a schedule")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

const ScheduleUpdateTool = Tool.make("cp_schedule_update", {
  description:
    "Change, pause or turn on a schedule, only when the user asks. A new prompt, cron or target keeps a running schedule on in a turn the user's own message started, and pauses it otherwise.",
  parameters: ScheduleUpdateInput,
  success: ScheduleUpdateResult,
  failure: ScheduleToolError,
  dependencies,
})
  .annotate(Tool.Title, "Update a schedule")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const ScheduleDeleteTool = Tool.make("cp_schedule_delete", {
  description: "Delete a schedule from this Project, only when the user asks.",
  parameters: ScheduleDeleteInput,
  success: ScheduleDeleteResult,
  failure: ScheduleToolError,
  dependencies,
})
  .annotate(Tool.Title, "Delete a schedule")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const StatusListTool = Tool.make("cp_status_list", {
  description:
    "List this Project's Status board: one record per workstream, including finished work not yet shipped, with stale reasons inline. Pass stale: true for only flagged rows, or includeHidden: true to also retrieve shipped, closed and scheduled rows. The Assistant can pass projectId to list any Project in its reach.",
  parameters: StatusListInput,
  success: StatusListResult,
  failure: StatusToolError,
  dependencies,
})
  .annotate(Tool.Title, "List status")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const StatusSetTool = Tool.make("cp_status_set", {
  description:
    "Write a Status line, set outcomes or nextDeploy, or ask ranked questions. No background model updates the lines, so write one when something really changed. Supply id and kind. Set three to six real, verifiable outcomes for every workstream on both tabs and update each as evidence arrives. Use nextDeploy true for approved release work and false for unslated work. Only Next deploy requires the final outcomes Tested and In the build. deployVersion (x.y.z) names a specific release. Use done only for work that is reviewed, tested and ready to ship. Finished lines stay until you close them: once the work is live, save kind done with close shipped, or close closed when there is nothing to deploy. Close a line as shipped only when its outcomes are complete. When you move a line back into Next deploy, give the current deployVersion. Track other work equally. Omit external waits like App Review. Write one or two plain sentences about what changed and what comes next, without IDs, versions, counts, receipts or jargon. For decide use question, recommendation and answer, or questions. Rank by deploy, irreversible, then normal. Only the top-level Project coordinator manages decisions. When an agent reports that only the user can unblock work, use your-move on that same line. Put the exact action in action and what it unblocks in detail. Include a working URL when available. For a required sign-in, name the agent's built-in browser and service. Never substitute an external login link for that browser. Once the agent confirms access, put the line back in progress in the next turn the user starts. A turn started by an agent cannot change it.",
  parameters: StatusSetInput,
  success: StatusSetResult,
  failure: StatusToolError,
  dependencies,
})
  .annotate(Tool.Title, "Set status")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const TaskListTool = Tool.make("cp_task_list", {
  description:
    "Find the user's tasks. Filters: status (todo by default, completed, cancelled, any), a `date` or a `range` (today, tomorrow, overdue, this/next week/month/year, upcoming with `days`, backlog kinds), `text` in title or notes, a linked projectId / threadId / statusId, `proposed` (waiting proposals only, or none), `handedOff`, and limit / cursor paging. Each result has its id, title, notes, home, status, order key, links, recurrence and `synced` (true when it syncs with the user's Lucive account). The Assistant sees every task unless the user turned its task access off; a coordinator sees only its Project's tasks and proposals.",
  parameters: TaskListInput,
  success: TaskListResult,
  failure: TaskToolError,
  dependencies,
})
  .annotate(Tool.Title, "List tasks")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const TaskProposeTool = Tool.make("cp_task_propose", {
  description:
    "Put a task on the user's own list: something only they should do. Home: `when` (today, tomorrow, this-week, next-week, this-month, next-month, this-year, next-year, week-backlog, month-backlog, year-backlog, backlog) or `date` YYYY-MM-DD (optionally `reminderTime` HH:MM, or `period` week/month/year to commit to the period containing that day). Resolve 'Monday' and similar to a date yourself. The Assistant can assign a Project with links.projectId. Omit it for a personal task. Adding directly also supports recurrence and thread or workstream links. From a coordinator it is a proposal until the user adds or dismisses it; withdraw one made by mistake with cp_task_delete. From the Assistant it is added directly when the user's Assistant settings say 'Add directly' (and allow editing tasks), else proposed; `added` in the result says which.",
  parameters: TaskProposeInput,
  success: TaskProposeResult,
  failure: TaskToolError,
  dependencies,
})
  .annotate(Tool.Title, "Propose a task")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

const TaskUpdateTool = Tool.make("cp_task_update", {
  description:
    "Edit or move one of the user's tasks: title, notes, home (`when`, or `date` YYYY-MM-DD with optional `period`), reminder (HH:MM, null clears), status (completed; cancelled, dropped but kept in the record; todo reopens a completed or cancelled task), recurrence (set, edit the series' rule, or null to stop repeating) links and completionPromptDismissed. Omitted fields keep their value. Repeating tasks, as in Lucive: edits act on this one occurrence; completing it opens the next; a repeating task moves only between days (stop the repeat first to commit it to a period or a backlog); recurrence edits apply to the whole series. Edits to a synced task reach the user's other devices. The Assistant may edit any task, including a waiting proposal's title, notes and home, when its task access is 'Read and edit'; a coordinator may edit only the title, notes, home and reminder of tasks its Project proposed. A waiting proposal's status never changes here: add or dismiss it with cp_task_proposal_respond, or withdraw it with cp_task_delete.",
  parameters: TaskUpdateInput,
  success: TaskUpdateResult,
  failure: TaskToolError,
  dependencies,
})
  .annotate(Tool.Title, "Edit a task")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const TaskDeleteTool = Tool.make("cp_task_delete", {
  description:
    "Delete one of the user's tasks, like the user's Delete task: it leaves every list, and a synced task is tombstoned in the user's Lucive account rather than erased. Undo with cp_task_restore. Prefer cp_task_update status cancelled when the user drops a task but may want the record. Repeating tasks: scope occurrence (default) skips this one and opens the next (`next` in the result); scope series stops repeating and deletes this pending occurrence. On a proposal still waiting on the user it withdraws it (`withdrawn` in the result; cp_task_restore brings it back waiting). The Assistant, with task access 'Read and edit', deletes any task or proposal; a coordinator withdraws only its own Project's waiting proposals.",
  parameters: TaskDeleteInput,
  success: TaskDeleteResult,
  failure: TaskToolError,
  dependencies,
})
  .annotate(Tool.Title, "Delete a task")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

const TaskRestoreTool = Tool.make("cp_task_restore", {
  description:
    "Bring back a task: a deleted one returns exactly as it was before the delete (same id, home, notes, links, repeat; a synced task's tombstone is lifted on the user's other devices), and a cancelled one is reopened. Restoring a skipped occurrence leaves the series' next occurrence in place. The Assistant only, with task access 'Read and edit'.",
  parameters: TaskRestoreInput,
  success: TaskRestoreResult,
  failure: TaskToolError,
  dependencies,
})
  .annotate(Tool.Title, "Restore a task")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

const TaskReorderTool = Tool.make("cp_task_reorder", {
  description:
    "Change the order of the user's open tasks the same way dragging does: `taskId` with `beforeTaskId` or `afterTaskId`, or `orderedTaskIds` for several at once within one list (a day, a week / month / year commitment, or a backlog). Move and place in one call: an anchor in another list moves `taskId` into that list beside it, or give `taskId` a home (`when`, or `date` with optional `period`) and `position` top or bottom. A repeating task moves only between days. Synced tasks keep the new order on the user's other devices. The Assistant only, with task access 'Read and edit'.",
  parameters: TaskReorderInput,
  success: TaskReorderResult,
  failure: TaskToolError,
  dependencies,
})
  .annotate(Tool.Title, "Reorder tasks")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const TaskIntentSetTool = Tool.make("cp_task_intent_set", {
  description:
    "Set or clear the user's one-line intent (focus) for a week, month or year, this or next (`when`) or the one containing any `date`: the line at the top of that period's plan, synced with Lucive. cp_task_list returns the intents overlapping a `date` or day range. The Assistant only, with task access 'Read and edit'.",
  parameters: TaskIntentSetInput,
  success: TaskIntentSetResult,
  failure: TaskToolError,
  dependencies,
})
  .annotate(Tool.Title, "Set a period intent")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const TaskBulkTool = Tool.make("cp_task_bulk", {
  description:
    "Act on many of the user's tasks in one call, like selecting several in the Tasks view: move (to one home), complete, cancel, reopen, delete or restore. Each task follows the same rules as the single-task tools (cp_task_update, cp_task_delete, cp_task_restore); a task that fails is reported in `results` and the others still change. Synced tasks reach the user's other devices. The Assistant with task access 'Read and edit'; a coordinator may only move or delete (withdraw) its own Project's waiting proposals.",
  parameters: TaskBulkInput,
  success: TaskBulkResult,
  failure: TaskToolError,
  dependencies,
})
  .annotate(Tool.Title, "Change several tasks")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

const TaskProposalRespondTool = Tool.make("cp_task_proposal_respond", {
  description:
    "Add (accept: true) or dismiss (accept: false) proposals still waiting on the user, by `taskIds` or every waiting one from a `projectId` (Add all / Dismiss all). Accepting may place them at a home of your choosing. Only when the user asks you to add or dismiss them: never on your own judgment, and never for a proposal another Project made unless the user asked. To take back a proposal you made by mistake, withdraw it with cp_task_delete instead. The Assistant only, with task access 'Read and edit'.",
  parameters: TaskProposalRespondInput,
  success: TaskBulkResult,
  failure: TaskToolError,
  dependencies,
})
  .annotate(Tool.Title, "Add or dismiss proposals")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

const TaskHandoffTool = Tool.make("cp_task_handoff", {
  description:
    "Hand one or more tasks off, like the user's Hand to agent menu: to the Assistant (Hand to Assistant), a Project's coordinator, or an agent thread; `none` clears it. Each task is linked to that thread (cp_task_list shows `handoff`) and the thread is sent the tasks (id, title, notes, home, links) as one handoff message, queued until it is idle, so it routes them; no message goes to your own thread (`delivered` lists the threads that got one). The Assistant only, with task access 'Read and edit'; not for waiting proposals.",
  parameters: TaskHandoffInput,
  success: TaskBulkResult,
  failure: TaskToolError,
  dependencies,
})
  .annotate(Tool.Title, "Hand tasks off")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

export const AgentsToolkit = Toolkit.make(
  AgentCreateTool,
  AgentListTool,
  AgentReadTool,
  AgentStopTool,
  AgentSettleTool,
  AgentReassignTool,
  ScheduleListTool,
  ScheduleCreateTool,
  ScheduleUpdateTool,
  ScheduleDeleteTool,
  StatusListTool,
  StatusSetTool,
  TaskListTool,
  TaskProposeTool,
  TaskUpdateTool,
  TaskDeleteTool,
  TaskRestoreTool,
  TaskReorderTool,
  TaskIntentSetTool,
  TaskBulkTool,
  TaskProposalRespondTool,
  TaskHandoffTool,
);
