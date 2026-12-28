import * as Schema from "effect/Schema";

import {
  EventId,
  ForwardCompatibleOptional,
  IsoDateTime,
  type ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnId,
} from "./baseSchemas.ts";
import { ProjectStatus } from "./projectStatus.ts";

// Fork-owned. Imports only baseSchemas so orchestration.ts can import this
// module without a cycle.

export const PROJECT_SCHEDULE_LIMIT = 20;
export const PROJECT_SCHEDULE_PROMPT_MAX = 2_000;
export const PROJECT_SCHEDULE_NAME_MAX = 80;

/** Scheduled prompts: `cp-schedule:<projectId>:<scheduleId>:<slotIso>` or `...:manual:<uuid>`. */
export const SCHEDULE_MESSAGE_PREFIX = "cp-schedule:";

export function isScheduleMessageId(id: string): boolean {
  return id.startsWith(SCHEDULE_MESSAGE_PREFIX);
}

export const ProjectScheduleId = Schema.String.check(Schema.isPattern(/^[a-z0-9-]{1,40}$/));
export type ProjectScheduleId = typeof ProjectScheduleId.Type;

/** `"coordinator"` follows the role; a thread id names a standing agent. */
export const ProjectScheduleTarget = Schema.Union([Schema.Literal("coordinator"), ThreadId]);
export type ProjectScheduleTarget = typeof ProjectScheduleTarget.Type;

/** Who last wrote a schedule: the user, or the agent thread that called a schedule tool. */
export const ProjectScheduleActor = Schema.Union([Schema.Literal("user"), ThreadId]);
export type ProjectScheduleActor = typeof ProjectScheduleActor.Type;

/** A prompt the host sends on a cadence. Its prompt lives in `schedulePrompts`. */
export const ProjectSchedule = Schema.Struct({
  id: ProjectScheduleId,
  name: TrimmedNonEmptyString,
  /** Five-field cron, read in the host's time zone. */
  cron: TrimmedNonEmptyString,
  target: ProjectScheduleTarget,
  enabled: Schema.Boolean,
  createdBy: ProjectScheduleActor,
  updatedBy: ProjectScheduleActor,
  /** Server-stamped arming time: slots before it never run. */
  updatedAt: IsoDateTime,
});
export type ProjectSchedule = typeof ProjectSchedule.Type;

export const ProjectScheduleMissReason = Schema.Literals([
  "late",
  "busy",
  "target-missing",
  "rejected",
  "not-running",
  "no-fire",
  /** The Assistant's schedule did not run: another linked machine runs it, or that could not be ruled out. */
  "not-home",
]);
export type ProjectScheduleMissReason = typeof ProjectScheduleMissReason.Type;

/** A schedule's last run. Written only by the server. */
export const ProjectScheduleRun = Schema.Struct({
  slot: IsoDateTime,
  at: IsoDateTime,
  trigger: Schema.Literals(["cron", "manual"]),
  outcome: Schema.Literals(["sent", "missed", "failed"]),
  /**
   * On `"sent"`, only `"busy"`: the run waited for its target. A reason from a
   * newer server reads as absent rather than failing the whole Project.
   */
  reason: ForwardCompatibleOptional(ProjectScheduleMissReason),
  threadId: Schema.optional(ThreadId),
  /** Set only on `"failed"`. */
  turnId: Schema.optional(TurnId),
  /** On a `"not-home"` skip: the linked machine that also runs the Assistant. */
  machine: Schema.optional(Schema.String),
});
export type ProjectScheduleRun = typeof ProjectScheduleRun.Type;

/**
 * Marks a workspace project as a Project (the UI term): a named coordinator
 * thread plus every other thread in the folder as its agents. Absent or null
 * means a plain workspace.
 */
/**
 * `"global"` marks the one cross-Project Assistant: its coordinator thread is
 * the Assistant conversation, and clients show it above every Project rather
 * than in the Projects list. Absent is an ordinary Project.
 */
export const ProjectAssistantScope = Schema.Literal("global");
export type ProjectAssistantScope = typeof ProjectAssistantScope.Type;

export const DEFAULT_MAX_CONCURRENT_AGENTS = 10;
export const MaxConcurrentAgents = Schema.Int.check(
  Schema.isGreaterThan(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
);

export const DEFAULT_PEER_MESSAGE_LIMITS = { total: 6, perSender: 4 } as const;
export const MAX_PEER_MESSAGES = 1000;
export const MAX_PEER_MESSAGES_PER_SENDER = 100;
export const PeerMessageLimits = Schema.Struct({
  total: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_PEER_MESSAGES })),
  perSender: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: MAX_PEER_MESSAGES_PER_SENDER }),
  ),
}).check(
  Schema.makeFilter(
    ({ total, perSender }) => perSender <= total || "Per sender cannot exceed the total.",
  ),
);
export type PeerMessageLimits = typeof PeerMessageLimits.Type;

export const ProjectAssistant = Schema.Struct({
  peerMessageLimits: Schema.optional(PeerMessageLimits),
  maxConcurrentAgents: Schema.optional(MaxConcurrentAgents),
  coordinatorThreadId: ThreadId,
  /** Stable namespace of scheduled prompt and execution receipt IDs after coordinator migration. */
  scheduleProjectId: Schema.optional(TrimmedNonEmptyString),
  scope: Schema.optional(ProjectAssistantScope),
  /** The current coordinator's title from before it was promoted, restored if it is replaced. */
  formerTitle: Schema.optional(TrimmedNonEmptyString),
  archivedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  /**
   * The Assistant moved to another machine and this copy stays only as a
   * hidden rollback snapshot: listed nowhere, removed after a grace period.
   * Fork-owned.
   */
  retiredAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  schedules: Schema.optional(Schema.Array(ProjectSchedule)),
  /** Prompt per schedule id. Never on the shell; `schedules.status` returns them. */
  schedulePrompts: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  /** Last run per schedule id. */
  scheduleRuns: Schema.optional(Schema.Record(Schema.String, ProjectScheduleRun)),
  /** Prevent a recreated row from reusing a removed question's version. */
  removedStatusVersion: Schema.optionalKey(IsoDateTime),
  /**
   * The newest stored event of each Status row, and its newest edit that was not
   * automatic, so a save can check them without searching the board's history.
   * An older server drops this. Never on the shell.
   */
  statusEvents: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Struct({ last: EventId, edit: Schema.optionalKey(EventId) }),
    ),
  ),
  /** The Status board, written by the coordinator. */
  statuses: Schema.optional(Schema.Array(ProjectStatus)),
});
export type ProjectAssistant = typeof ProjectAssistant.Type;

/** A client's schedule entry. The server stamps authorship and arming time. */
export const ProjectScheduleInput = Schema.Struct({
  id: ProjectScheduleId,
  name: TrimmedNonEmptyString,
  cron: TrimmedNonEmptyString,
  target: ProjectScheduleTarget,
  enabled: Schema.Boolean,
  /** Omitted keeps the stored prompt. Required for a new id. */
  prompt: Schema.optional(Schema.String),
  /**
   * The stored `updatedAt` this entry was read at, echoed back. Required for an
   * existing id and absent for a new one. The server refuses the whole write
   * when it does not match, so a list built from a stale read cannot turn on
   * or overwrite an entry an agent changed in the meantime.
   */
  updatedAt: Schema.optional(IsoDateTime),
});
export type ProjectScheduleInput = typeof ProjectScheduleInput.Type;

/** `project.meta.update` input. The server resolves it into a full `ProjectAssistant`. */
export const ProjectAssistantPatch = Schema.Struct({
  /** Replace both counts together. Null restores both defaults. */
  peerMessageLimits: Schema.optional(Schema.NullOr(PeerMessageLimits)),
  /** Omit to preserve the override, or send null to restore the default. */
  maxConcurrentAgents: Schema.optional(Schema.NullOr(MaxConcurrentAgents)),
  coordinatorThreadId: Schema.optional(ThreadId),
  /** Set once, when the Assistant's Project is created; it never changes after. */
  scope: Schema.optional(ProjectAssistantScope),
  /** The server stamps `archivedAt`. */
  archived: Schema.optional(Schema.Boolean),
  /** The server stamps `retiredAt`; bringing the copy back (unarchiving) clears it. */
  retired: Schema.optional(Schema.Boolean),
  /** The whole list, like `scripts`. */
  schedules: Schema.optional(Schema.Array(ProjectScheduleInput)),
});
export type ProjectAssistantPatch = typeof ProjectAssistantPatch.Type;

/**
 * One agent write to one schedule. `enabled: true` turns it on; the schedule
 * tools send it only in a turn the user's own message started.
 */
export const ProjectScheduleAgentChange = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("upsert"),
    id: ProjectScheduleId,
    name: Schema.optional(TrimmedNonEmptyString),
    prompt: Schema.optional(Schema.String),
    cron: Schema.optional(TrimmedNonEmptyString),
    target: Schema.optional(ProjectScheduleTarget),
    enabled: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("delete"),
    id: ProjectScheduleId,
  }),
]);
export type ProjectScheduleAgentChange = typeof ProjectScheduleAgentChange.Type;

/** The marker as the shell carries it: every field except the prompts and event ids. */
export function withoutSchedulePrompts<
  A extends { readonly schedulePrompts?: unknown; readonly statusEvents?: unknown },
>(assistant: A): Omit<A, "schedulePrompts" | "statusEvents"> {
  const { schedulePrompts: _prompts, statusEvents: _events, ...rest } = assistant;
  return rest;
}

export type AssistantThreadRole = "coordinator" | "agent";

interface AssistantProjectLike {
  readonly assistant?: ProjectAssistant | null | undefined;
}

interface AssistantThreadLike {
  readonly id: ThreadId;
  readonly pinnedAt?: string | null | undefined;
}

/** Role of a thread that belongs to `project`, or null for a plain workspace. */
export function assistantThreadRole(
  project: AssistantProjectLike | null | undefined,
  threadId: ThreadId | null | undefined,
): AssistantThreadRole | null {
  const assistant = project?.assistant;
  if (assistant == null || threadId == null) return null;
  return assistant.coordinatorThreadId === threadId ? "coordinator" : "agent";
}

export interface ProjectSource {
  readonly title: string;
  readonly assistant?:
    | Partial<Pick<ProjectAssistant, "scope" | "coordinatorThreadId">>
    | null
    | undefined;
}

/** The cross-Project Assistant's Project, which clients list above every other Project. */
export function isGlobalAssistant(
  project: Pick<ProjectSource, "assistant"> | null | undefined,
): boolean {
  return project?.assistant?.scope === "global";
}

/** Display name of a Project acting as a source, optionally through its coordinator. */
export function projectSourceLabel(project: ProjectSource, role?: "coordinator"): string {
  if (isGlobalAssistant(project)) return "Assistant";
  return role === "coordinator" ? `${project.title} coordinator` : project.title;
}

/** The live Assistant Project among `projects`, if there is one. */
export function findGlobalAssistantProject<P extends AssistantProjectLike>(
  projects: ReadonlyArray<P>,
): P | undefined {
  return projects.find(
    (project) => isGlobalAssistant(project) && project.assistant?.archivedAt == null,
  );
}

export function isArchivedAssistant(project: AssistantProjectLike | null | undefined): boolean {
  return project?.assistant?.archivedAt != null;
}

/** A copy a move left behind: a hidden rollback snapshot, never listed. */
export function isRetiredAssistant(project: AssistantProjectLike | null | undefined): boolean {
  return project?.assistant?.retiredAt != null;
}

/** A pinned agent: a reusable role that survives manual settlement. */
export function isStandingAgent(
  project: AssistantProjectLike | null | undefined,
  thread: AssistantThreadLike,
): boolean {
  const assistant = project?.assistant;
  return (
    assistant != null && assistant.coordinatorThreadId !== thread.id && thread.pinnedAt != null
  );
}

/** Automatic settlement excludes coordinators and standing agents. */
export function isAssistantSettlementExempt(
  project: AssistantProjectLike | null | undefined,
  thread: AssistantThreadLike,
): boolean {
  return (
    assistantThreadRole(project, thread.id) === "coordinator" || isStandingAgent(project, thread)
  );
}

/** Counts toward "N running": live work, including work blocked on the user. */
export function isRunningAgent(thread: {
  readonly hasPendingApprovals: boolean;
  readonly hasPendingUserInput: boolean;
  readonly session: { readonly status: string } | null;
}): boolean {
  return (
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    thread.session?.status === "starting" ||
    thread.session?.status === "running"
  );
}

/** Message id prefix of an agent's result appended into the thread that asked for it. */
export const AGENT_PUSH_MESSAGE_PREFIX = "cp-push:";

export function isAgentPushMessageId(id: string): boolean {
  return id.startsWith(AGENT_PUSH_MESSAGE_PREFIX);
}

/**
 * A message one agent sent another in its Project with `cp_agent_message`:
 * `cp-send:<recipient>:peer:<sender>:<uuid>`. It is not a request, so no
 * result goes back, and it never speaks for the user.
 */
export function isAgentPeerMessageId(id: string): boolean {
  return id.startsWith("cp-send:") && id.includes(":peer:");
}

export type AgentManagerRole = "coordinator" | "standing";

interface AgentManagerProjectLike extends AssistantProjectLike {
  readonly id: ProjectId;
}

interface AgentManagerThreadLike extends AssistantThreadLike {
  readonly projectId: ProjectId;
}

interface ManagedAgentLike extends AgentManagerThreadLike {
  readonly createdByThreadId?: ThreadId | null | undefined;
}

/**
 * Whether `thread` may start and manage agents in `project`: its coordinator,
 * or a standing agent. Null outside the Project and while it is archived.
 */
export function agentManagerRole(
  project: AgentManagerProjectLike,
  thread: AgentManagerThreadLike,
): AgentManagerRole | null {
  const assistant = project.assistant;
  if (assistant == null || assistant.archivedAt != null || thread.projectId !== project.id) {
    return null;
  }
  if (assistant.coordinatorThreadId === thread.id) return "coordinator";
  return isStandingAgent(project, thread) ? "standing" : null;
}

/**
 * The thread speaks as the user's Assistant: the live global Assistant
 * Project's coordinator ("Today") or one of its pinned channels.
 */
export function isAssistantChannel(
  project: AgentManagerProjectLike,
  thread: AgentManagerThreadLike,
): boolean {
  return project.assistant?.scope === "global" && agentManagerRole(project, thread) !== null;
}

/**
 * The coordinator manages every other thread in its Project. A standing
 * agent manages only the one-off agents it created.
 */
export function canManageAgent(
  project: AgentManagerProjectLike,
  manager: AgentManagerThreadLike,
  agent: ManagedAgentLike,
): boolean {
  const role = agentManagerRole(project, manager);
  if (
    role === null ||
    agent.projectId !== project.id ||
    agent.id === manager.id ||
    agent.id === project.assistant?.coordinatorThreadId
  ) {
    return false;
  }
  return (
    role === "coordinator" || (agent.createdByThreadId === manager.id && agent.pinnedAt == null)
  );
}

/**
 * Kebab-case ASCII slug for a Project or agent title, used for folder and role
 * file names. Returns "" when nothing ASCII survives (CJK, emoji); callers
 * pick their own fallback.
 */
export function assistantSlug(title: string): string {
  return title
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
