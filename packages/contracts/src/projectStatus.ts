import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { AgentPhase, REMOTE_AGENT_OUTAGE_GRACE_MS } from "./agentPhase.ts";
import { TaskId } from "./taskId.ts";
import { OrchestrationRemoteUserMessageSource } from "./remoteUserSource.ts";

import {
  EnvironmentId,
  IsoDateTime,
  MessageId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

// Fork-owned. A Project's Status board: one record per workstream, written by
// the coordinator through `cp_status_set`. Imports only baseSchemas so
// assistants.ts can embed it without a cycle.

export const PROJECT_STATUS_TITLE_MAX = 60;
/** Longest stored text for older records and expanded-only fields. */
export const PROJECT_STATUS_LINE_MAX = 240;
/**
 * Hard limits on new writes for what the collapsed row shows. Older records
 * written before these limits keep their longer text; the panel truncates it
 * visually on the collapsed row and shows it in full when expanded.
 */
export const PROJECT_STATUS_SUMMARY_MAX = 60;
export const PROJECT_STATUS_QUESTION_MAX = 80;
/** The recommended answer as a button label. */
export const PROJECT_STATUS_ANSWER_MAX = 24;
/** Expanded-only detail. */
export const PROJECT_STATUS_DETAIL_MAX = 600;
/** Expanded-only, one or two sentences on why the recommendation. */
export const PROJECT_STATUS_WHY_MAX = 240;
export const PROJECT_STATUS_AGENTS_MAX = 8;
/** A record the coordinator has not touched for this long reads as stale. */
export const PROJECT_STATUS_STALE_MS = 3 * 24 * 60 * 60 * 1000;

export function statusStaleAt(since: string): number {
  return Date.parse(since) + PROJECT_STATUS_STALE_MS;
}

export function isStatusStale(updatedAt: string, nowMs: number): boolean {
  return nowMs >= statusStaleAt(updatedAt);
}

/**
 * Default minutes a working row may go without a running agent (or, with no
 * agents linked, without an update) before it reads as Stalled. The server
 * setting `statusStallMinutes` overrides it; 0 turns stall detection off.
 */
export const PROJECT_STATUS_STALL_MINUTES_DEFAULT = 15;

/** Reminder messages: `cp-status:<projectId>:<statusId>:<openedAtMs>`. */
export const STATUS_MESSAGE_PREFIX = "cp-status:";

export const ProjectStatusId = Schema.String.check(Schema.isPattern(/^[a-z0-9-]{1,40}$/));
export type ProjectStatusId = typeof ProjectStatusId.Type;

export const ProjectStatusState = Schema.Literals(["needs-you", "working", "done", "queued"]);
export type ProjectStatusState = typeof ProjectStatusState.Type;

export const ProjectStatusKind = Schema.Literals([
  "decide",
  "your-move",
  "in-progress",
  "waiting",
  "queued",
  "done",
]);
export type ProjectStatusKind = typeof ProjectStatusKind.Type;

const kindFields = {
  kind: Schema.optional(ProjectStatusKind),
  action: Schema.optional(TrimmedNonEmptyString),
  url: Schema.optional(TrimmedNonEmptyString),
  signal: Schema.optional(Schema.Literals(["hold", "risk"])),
  waitingOn: Schema.optional(TrimmedNonEmptyString),
};

/**
 * How a passed deadline was handled. `reminded` (the default) tells the
 * coordinator and keeps waiting on the user. `accepted` sent the
 * recommendation as the answer, which only the user's own opt-in for that
 * exact version allows.
 */
export const ProjectStatusDeadlineOutcome = Schema.Literals(["reminded", "accepted"]);
export type ProjectStatusDeadlineOutcome = typeof ProjectStatusDeadlineOutcome.Type;

export const ProjectStatusRank = Schema.Literals(["deploy", "irreversible", "normal"]);
export const ProjectStatusOutcome = Schema.Struct({
  label: TrimmedNonEmptyString,
  complete: Schema.Boolean,
});
export const ProjectStatusUpdate = Schema.Struct({
  text: TrimmedNonEmptyString,
  at: IsoDateTime,
  actor: Schema.Literals(["coordinator", "assistant", "status-model"]),
});
export type ProjectStatusUpdate = typeof ProjectStatusUpdate.Type;

/**
 * A question for the user on the workstream it blocks. `openedAt` names this
 * version: any change to the question, recommendation, answer label or
 * deadline restamps it, which drops the user's opt-in and owes a fresh
 * deadline handling.
 */
export const StatusResponse = Schema.Struct({
  openedAt: IsoDateTime,
  response: TrimmedNonEmptyString.check(Schema.isMaxLength(20_000)),
});

export const ProjectStatusDecision = Schema.Struct({
  rank: Schema.optionalKey(ProjectStatusRank),
  response: Schema.optionalKey(TrimmedNonEmptyString),
  question: TrimmedNonEmptyString,
  /** The full recommended action; what "go with the recommendation" sends. */
  recommendation: TrimmedNonEmptyString,
  /**
   * The recommendation as a short button label, such as "Amend first". Absent
   * on records written before labels existed; the panel then shows a generic
   * label and the full recommendation in the expanded detail.
   */
  answer: Schema.optional(TrimmedNonEmptyString),
  secondAnswer: Schema.optional(TrimmedNonEmptyString),
  /** One or two sentences on why, shown when the row is expanded. */
  why: Schema.optional(TrimmedNonEmptyString),
  blocking: Schema.optional(Schema.Boolean),
  deadline: Schema.optional(IsoDateTime),
  openedAt: IsoDateTime,
  /**
   * The user's opt-in to go with the recommendation if the deadline passes
   * without a reply. Only the user's `project.status.automate` sets it, and it
   * counts only while its `openedAt` matches the decision's.
   */
  autoAccept: Schema.optional(Schema.Struct({ openedAt: IsoDateTime, enabledAt: IsoDateTime })),
  /** The user replied to this workstream; its deadline no longer fires. */
  answeredAt: Schema.optional(IsoDateTime),
  /** Bind delivery evidence to the exact answer, never an unrelated later turn. */
  answerMessageId: Schema.optionalKey(MessageId),
  heldAt: Schema.optionalKey(IsoDateTime),
  confirmedAt: Schema.optionalKey(IsoDateTime),
  /** The verified Assistant machine that forwarded this user answer. */
  answerSource: Schema.optional(OrchestrationRemoteUserMessageSource),
  /**
   * How the user answered: with the recommended answer's button (or the
   * same message from a notification), or a reply of their own. Absent on
   * answers recorded before this existed.
   */
  answeredWith: Schema.optional(Schema.Literals(["recommendation", "reply"])),
  /** Set once the deadline passed and was handled; at most once per version. */
  deadlineHandled: Schema.optional(
    Schema.Struct({ at: IsoDateTime, outcome: ProjectStatusDeadlineOutcome }),
  ),
});
export type ProjectStatusDecision = typeof ProjectStatusDecision.Type;

export const StatusRemoteAgent = Schema.Struct({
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
  /** The thread that placed this agent, so clients can nest it under its manager. */
  createdByThreadId: Schema.optionalKey(ThreadId),
});
export type StatusRemoteAgent = typeof StatusRemoteAgent.Type;

export function statusRemoteAgentOfflineAt(agent: StatusRemoteAgent): number | null {
  if (agent.state !== "open" && agent.state !== "pending") return null;
  const since =
    agent.unreachableSince ??
    (agent.phase === "stale" && !agent.verificationRequired
      ? (agent.lastActivityAt ?? agent.createdAt)
      : null);
  return since === null ? null : Date.parse(since) + REMOTE_AGENT_OUTAGE_GRACE_MS;
}

export function statusRemoteAgentLabel(
  agent: StatusRemoteAgent,
  nowMs = DateTime.toEpochMillis(DateTime.nowUnsafe()),
): string {
  const offlineAt = statusRemoteAgentOfflineAt(agent);
  const state =
    offlineAt !== null && nowMs >= offlineAt
      ? "machine unreachable"
      : agent.verificationRequired
        ? "needs verification"
        : agent.state === "open"
          ? agent.phase.replaceAll("_", " ")
          : agent.state;
  return `${agent.title} · ${state} · ${agent.machineLabel}`;
}

/** Why finished work left the board: it shipped, or there was nothing to deploy. */
export const ProjectStatusClosedAs = Schema.Literals(["shipped", "closed"]);
export type ProjectStatusClosedAs = typeof ProjectStatusClosedAs.Type;

/** `release` is the app recording a release it confirmed. */
export const ProjectStatusClosed = Schema.Struct({
  at: IsoDateTime,
  as: ProjectStatusClosedAs,
  by: Schema.Literals(["coordinator", "release"]),
});
export type ProjectStatusClosed = typeof ProjectStatusClosed.Type;

export const ProjectStatus = Schema.Struct({
  ...kindFields,
  nextDeploy: Schema.optionalKey(Schema.Boolean),
  deployVersion: Schema.optionalKey(TrimmedNonEmptyString),
  /** The coordinator chose `deployVersion`, so late work never moves it. */
  deployVersionExplicit: Schema.optionalKey(Schema.Boolean),
  /** The target the app removed when it moved this line out of Next deploy. Moving it back restores it. */
  removedDeploy: Schema.optionalKey(
    Schema.Struct({
      version: TrimmedNonEmptyString,
      explicit: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  outcomes: Schema.optionalKey(Schema.Array(ProjectStatusOutcome)),
  questions: Schema.optionalKey(Schema.Array(ProjectStatusDecision)),
  scheduleId: Schema.optional(TrimmedNonEmptyString),
  kindSince: Schema.optional(IsoDateTime),
  id: ProjectStatusId,
  title: TrimmedNonEmptyString,
  /** `needs-you` whenever `decision` is present. */
  state: ProjectStatusState,
  /** Where it stands. */
  summary: TrimmedNonEmptyString,
  /** Optional second line: what is still moving, or what is not. */
  detail: Schema.optional(TrimmedNonEmptyString),
  /** Agent threads on this workstream; the UI shows their live state. */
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
  /**
   * Hides this finished workstream: the user checked it off, or it was
   * closed. Any coordinator write that moves the record off `done` clears it.
   */
  dismissedAt: Schema.optional(IsoDateTime),
  /** Always set with `dismissedAt`, the only one of the two older clients read. */
  closed: Schema.optionalKey(ProjectStatusClosed),
});
export type ProjectStatus = typeof ProjectStatus.Type;

type KindRow = Pick<ProjectStatus, "state" | "kind" | "decision">;
export function statusKindOf(row: KindRow): ProjectStatusKind {
  if (row.kind !== undefined) return row.kind;
  if (row.state === "needs-you")
    return row.decision?.question && row.decision.recommendation ? "decide" : "your-move";
  return row.state === "working" ? "in-progress" : row.state;
}

/** Presentation only. A user action does not change the underlying stall state. */
export function showsYourMoveAsStuck(row: KindRow): boolean {
  return statusKindOf(row) === "your-move";
}

/** Keep internal delivery details out of prose, including older history and fallbacks. */
export function isStatusProgress(text: string): boolean {
  return (
    !!text.trim() &&
    !/^(?:waiting for )?(?:blocker resolution|investigation|work is blocked|blocked|on hold)[.!]?$/i.test(
      text.trim(),
    ) &&
    !/(?:#\d+|\b(?:PR|pull request)\s*#?\d+|\b(?:assignment|assignmentId|thread ID|commit ID|phase ID|request ID|status-model|cp_status_set|OrchestrationEngine)\b)/i.test(
      text,
    ) &&
    !/\b(?:cp-agent-message|cp-remote-send|scope(?:Version)?|phaseId|requestId|threadId|assignmentId|receipts?|handoffs?|worktrees?|refspec|memcap|sha(?:256)?|cgroup|mcp|rpc|payload|revisions?|verified phase|explicit acceptance|result awaiting verification)\b|\b[\da-f]{7,}\b|\bv?\d+\.\d+\.\d+\b|\b\d+\s*(?:\/|of)\s*\d+\b|\b\d+\s+(?:tests?|checks?|files?|passed|failed|workers?)\b|\b(?:phase|request|thread|assignment|agent)\s*(?:id|#|:|=)\s*\S+/i.test(
      text,
    ) &&
    !/^(?:the team reported progress|work is (?:underway|in progress|blocked)|making progress|still working|no (?:new |confirmed )?progress|update pending|working on it|the team reported test results|a problem is holding up work)\b/i.test(
      text.trim(),
    )
  );
}
/** A question's reason stays unless it holds an internal record. Versions, counts and everyday
 * words such as "scope" or "receipts" are plain language here. */
export function isStatusReason(text: string): boolean {
  return (
    !!text.trim() &&
    !/#\d{2,}|\b(?:PR|pull request)\s*#?\d+|\bcp[-_][a-z]+[-_][\w-]+|\b(?:scopeVersion|phaseId|requestId|threadId|assignmentId|commandId|messageId)\b|\bscope\s+v\d+|\breceipts?\s*(?:[:=]|(?:id|revision)\b)|\b(?:phase|request|thread|assignment|agent|commit)\s+id\b/i.test(
      text,
    ) &&
    // A commit or thread ID mixes digits and letters. A plain number or word does not.
    !/\b(?=[a-f]*\d)(?=\d*[a-f])[\da-f]{7,}\b/i.test(text)
  );
}
export function statusDecisionContext(detail: string | undefined, why: string | undefined) {
  return [detail, why].filter((text): text is string => !!text && isStatusReason(text)).join(" ");
}

export function isExternalStatusWait(text: string) {
  // Match the whole wait. A rejection, a fix or an internal review task still belongs on Status.
  const target = text
    .trim()
    .replace(/\s+/g, " ")
    .replace(/^(?:(?:is |are )?(?:awaiting|waiting (?:for|on)|pending) )?(?:the )?/i, "")
    .replace(/[.!]$/, "");
  return (
    /^(?:apple|next release|next deploy)$/i.test(target) ||
    /^(?:apple(?:['’]s)?(?: app(?: store)?)?|app(?: store)?|external|google play|play store) (?:review|approval)$/i.test(
      target,
    ) ||
    /^apple to (?:approve|review) (?:the )?(?:app|build|submission|update)$/i.test(target)
  );
}

export function statusDisplayUpdates(
  row: ProjectStatus,
  history: readonly ProjectStatusUpdate[] = [],
) {
  const visible = history.filter((u) => isStatusProgress(u.text));
  if (
    row.kind === "your-move" &&
    row.detail &&
    row.detail !== row.action &&
    isStatusProgress(row.detail)
  ) {
    return [
      { text: row.detail, at: row.updatedAt },
      ...visible.filter((u) => u.text !== row.detail),
    ];
  }
  if (visible.length) return visible;
  const text = [
    row.detail,
    row.summary,
    row.waitingOn && "Waiting for " + row.waitingOn + ".",
  ].find((value) => value && isStatusProgress(value));
  return text ? [{ text, at: row.updatedAt }] : [];
}

export const statusMarkOrder = {
  stuck: 0,
  question: 1,
  working: 2,
  queued: 3,
  done: 4,
};
export function statusMark(row: ProjectStatus, hasQuestions: boolean) {
  if (hasQuestions) return "question";
  // Legacy question batches lack a kind. A held or answered batch is not a user action.
  if (!row.kind && row.state === "needs-you" && row.questions?.length) return "working";
  const kind = statusKindOf(row);
  if (kind === "done" || kind === "queued") return kind;
  return showsYourMoveAsStuck(row) ? "stuck" : "working";
}

export function statusStateForKind(kind: ProjectStatusKind): ProjectStatusState {
  if (kind === "decide" || kind === "your-move") return "needs-you";
  if (kind === "in-progress") return "working";
  return kind === "waiting" ? "queued" : kind;
}

export function statusKindSince(row: ProjectStatus): string {
  const kind = statusKindOf(row);
  if (kind === "decide") return row.decision?.openedAt ?? row.kindSince ?? row.updatedAt;
  if (kind === "done") return row.doneAt ?? row.kindSince ?? row.updatedAt;
  return row.kindSince ?? row.updatedAt;
}

/** Read-time fallback also used by migration and event replay. Preserve every original field. */
export function withStatusKind(row: ProjectStatus): ProjectStatus {
  if (row.kind !== undefined && row.kindSince !== undefined) return row;
  const kind = statusKindOf(row);
  return {
    ...row,
    kind,
    kindSince: statusKindSince(row),
    ...(kind === "your-move" && row.action === undefined ? { action: row.summary } : {}),
  };
}

/**
 * One coordinator write to one record. Omitted fields keep their stored
 * value; `clearDecision` drops the question once the user has answered.
 */
export const ProjectStatusChange = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("upsert"),
    statusKind: Schema.optional(ProjectStatusKind),
    update: Schema.optionalKey(TrimmedNonEmptyString),
    nextDeploy: Schema.optionalKey(Schema.Boolean),
    deployVersion: Schema.optionalKey(TrimmedNonEmptyString),
    outcomes: Schema.optionalKey(Schema.Array(ProjectStatusOutcome)),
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
    rank: Schema.optionalKey(ProjectStatusRank),
    scheduleId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    action: Schema.optional(TrimmedNonEmptyString),
    url: Schema.optional(Schema.String),
    signal: Schema.optional(Schema.Literals(["hold", "risk", "clear"])),
    waitingOn: Schema.optional(TrimmedNonEmptyString),
    id: ProjectStatusId,
    title: Schema.optional(TrimmedNonEmptyString),
    state: Schema.optional(ProjectStatusState),
    summary: Schema.optional(TrimmedNonEmptyString),
    /** Empty string removes the second line. */
    detail: Schema.optional(Schema.String),
    agents: Schema.optional(Schema.Array(ThreadId)),
    question: Schema.optional(TrimmedNonEmptyString),
    recommendation: Schema.optional(TrimmedNonEmptyString),
    answer: Schema.optional(TrimmedNonEmptyString),
    secondAnswer: Schema.optional(Schema.String),
    confirmAnswer: Schema.optionalKey(
      Schema.Struct({ messageId: MessageId, openedAt: IsoDateTime }),
    ),
    /** Empty string removes it. */
    why: Schema.optional(Schema.String),
    blocking: Schema.optional(Schema.Boolean),
    deadline: Schema.optional(Schema.NullOr(IsoDateTime)),
    pinned: Schema.optional(Schema.Boolean),
    clearDecision: Schema.optional(Schema.Boolean),
    /** Takes a done row off the board, or puts it back. */
    close: Schema.optionalKey(Schema.Literals(["shipped", "closed", "reopen"])),
  }),
  Schema.Struct({ kind: Schema.Literal("remove"), id: ProjectStatusId }),
]);
export type ProjectStatusChange = typeof ProjectStatusChange.Type;

/** One write by the app itself, for `project.status.track`. */
export const ProjectStatusTrack = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("fact"), text: TrimmedNonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("link"), agents: Schema.Array(ThreadId) }),
  Schema.Struct({
    kind: Schema.Literal("add"),
    title: TrimmedNonEmptyString,
    summary: TrimmedNonEmptyString,
    nextDeploy: Schema.Boolean,
    agents: Schema.Array(ThreadId),
    reason: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    kind: Schema.Literal("move"),
    nextDeploy: Schema.Boolean,
    reason: TrimmedNonEmptyString,
  }),
]);
export type ProjectStatusTrack = typeof ProjectStatusTrack.Type;

export function isStatusMessageId(id: string): boolean {
  return id.startsWith(STATUS_MESSAGE_PREFIX);
}

/** One durable held message per clarification, independent of the decision version. */
export function statusQuestionMessageId(
  projectId: string,
  statusId: string,
  questionId: string,
): string {
  return `${STATUS_MESSAGE_PREFIX}${projectId}:${statusId}:question:${questionId}`;
}

export function statusLineMessageId(projectId: string, statusId: string, id: string) {
  return `${STATUS_MESSAGE_PREFIX}${projectId}:${statusId}:line:${id}`;
}

export function statusReminderMessageId(
  projectId: string,
  statusId: string,
  openedAt: string,
): string {
  return `${STATUS_MESSAGE_PREFIX}${projectId}:${statusId}:${Date.parse(openedAt)}`;
}

/** Whether the user's opt-in applies to the decision as it stands now. */
export function isAutoAcceptArmed(decision: ProjectStatusDecision | undefined): boolean {
  return (
    decision?.deadline !== undefined &&
    decision.autoAccept?.openedAt === decision.openedAt &&
    decision.heldAt === undefined &&
    decision.answeredAt === undefined &&
    decision.deadlineHandled === undefined
  );
}

/** Records waiting on the user, first. Stable otherwise. */
export function sortProjectStatuses<T extends { readonly state: ProjectStatusState }>(
  statuses: ReadonlyArray<T>,
): T[] {
  const rank = (state: ProjectStatusState) =>
    state === "needs-you" ? 0 : state === "working" ? 1 : state === "queued" ? 2 : 3;
  return statuses
    .map((status, index) => ({ status, index }))
    .sort((a, b) => rank(a.status.state) - rank(b.status.state) || a.index - b.index)
    .map(({ status }) => status);
}

type StatusVisibility = Pick<ProjectStatus, "state" | "kind" | "dismissedAt" | "scheduleId">;
export function isStatusBoardVisible(status: StatusVisibility): boolean {
  return (
    status.state !== "done" &&
    status.kind !== "done" &&
    status.dismissedAt === undefined &&
    status.scheduleId === undefined
  );
}

export function visibleProjectStatuses<T extends StatusVisibility>(
  statuses: ReadonlyArray<T>,
): T[] {
  return statuses.filter(isStatusBoardVisible);
}

/**
 * Whether a workstream waits on the user: in `needs-you`, its question not yet
 * answered (an answered one waits on the coordinator), and not checked off.
 * Every "Needs you" surface (Status board, counts, badges, the Assistant's
 * list and overview tool) uses this one rule.
 */
export function isStatusNeedingUser(status: {
  readonly state: ProjectStatusState;
  readonly decision?: { readonly answeredAt?: string | undefined } | undefined;
  readonly dismissedAt?: string | undefined;
  readonly scheduleId?: string | undefined;
  readonly kind?: ProjectStatusKind | undefined;
}): boolean {
  return (
    isStatusBoardVisible(status) &&
    status.state === "needs-you" &&
    status.decision?.answeredAt === undefined
  );
}

/** Workstreams waiting on the user. A question they already answered waits on the coordinator. */
export function countStatusesNeedingUser(
  statuses: ReadonlyArray<Parameters<typeof isStatusNeedingUser>[0]> | null | undefined,
): number {
  return (statuses ?? []).filter(isStatusNeedingUser).length;
}

/**
 * What the Status header's refresh icon sends the coordinator. A plain message,
 * not a `Re:` reply: it concerns the whole board, not one workstream.
 */
export const STATUS_REFRESH_PROMPT =
  "Refresh the Status board now. For each workstream, check its agents (cp_agent_list, cp_agent_read), update every row so it is true right now, and mark finished rows done with cp_status_set. Include the row kind on every write.";

/** How long the refresh icon waits for the board to change before it gives up and re-enables. */
export const STATUS_REFRESH_TIMEOUT_MS = 120_000;

/**
 * A fingerprint of the board's rows and when each last changed. The refresh
 * icon compares it before and after asking: any row updated, added, removed or
 * checked off means the coordinator answered.
 */
export function statusBoardSignature(
  statuses:
    | ReadonlyArray<{
        readonly id: string;
        readonly updatedAt: string;
        readonly dismissedAt?: string | undefined;
      }>
    | null
    | undefined,
): string {
  return (statuses ?? [])
    .map((status) => `${status.id}@${status.updatedAt}@${status.dismissedAt ?? ""}`)
    .sort()
    .join("|");
}

/**
 * Why the refresh icon is disabled, or null when the coordinator can be asked.
 * `phase` is the coordinator's server connection phase; null means unknown
 * (treated as reachable).
 */
export function statusRefreshBlockReason(phase: string | null): string | null {
  if (phase === null || phase === "connected") return null;
  return phase === "connecting" || phase === "reconnecting"
    ? "Reconnecting to the coordinator's machine"
    : "The coordinator's machine is offline";
}

/** Which workstream, and which version of its question, a reply answers. */
export interface StatusReplyRef {
  readonly statusId: string;
  /** The decision's `openedAt` the user saw; absent for a row without a question. */
  readonly openedAt?: string | undefined;
}

/**
 * A reply to a workstream as the coordinator reads it: a readable `Re: <title>`
 * header carrying the stable workstream id and question version, then the text.
 * `Re: Payouts [status:payouts@1793188800000]`.
 */
export function statusReplyText(title: string, body: string, ref?: StatusReplyRef): string {
  const tag =
    ref === undefined
      ? ""
      : ` [status:${ref.statusId}${ref.openedAt === undefined ? "" : `@${Date.parse(ref.openedAt)}`}]`;
  return `Re: ${title.replace(/[\r\n]+/g, " ")}${tag}\n\n${body}`;
}

/** Action cards name the item being discussed. Other workstreams can name a linked conversation. */
export function statusReplyDisplayTitle(
  statusTitle: string,
  status:
    | Pick<ProjectStatus, "agents" | "remoteAgents" | "state" | "kind" | "decision">
    | undefined,
  threadTitle: (id: ThreadId) => string | null,
): string {
  if (status) {
    const kind = statusKindOf(status);
    if (kind === "decide" || kind === "your-move") return statusTitle;
  }
  const agents = status?.agents;
  const only = agents?.length === 1 ? agents[0] : undefined;
  return (
    (only &&
      (status?.remoteAgents?.find((agent) => agent.threadId === only)?.title ??
        threadTitle(only))) ||
    statusTitle
  );
}

export function composerReplyLabel(title: string, who: string): string {
  const suffix = /\(([^()]+)\)\s*$/.exec(title)?.[1];
  // Status titles can already credit the person who owns the workstream.
  const creditedOwner =
    who === "Coordinator" &&
    suffix !== undefined &&
    /^(?:@[\w.-]+|\p{Lu}[\p{Ll}’'-]+(?: \p{Lu}[\p{Ll}’'-]+)*)$/u.test(suffix);
  return !who || suffix === who || creditedOwner ? title : `${title} (${who})`;
}

export interface ParsedStatusReply {
  readonly title: string;
  readonly body: string;
  readonly statusId?: string;
  /** `Date.parse` of the decision's `openedAt` the user replied to. */
  readonly revision?: number;
}

/**
 * Splits a composer `Re:` header off a coordinator message. Tolerates the
 * `Ultrathink:` line a Claude effort setting puts in front of the text, and a
 * header without the id (typed by hand, or from an older client).
 */
export function parseStatusReply(text: string): ParsedStatusReply | null {
  const match =
    /^(?:Ultrathink:[ \t]*\n)?Re: ([^\n]+?)(?: \[status:([a-z0-9-]{1,40})(?:@(\d{1,16}))?\])?\n\n/.exec(
      text,
    );
  if (!match || (!match[2] && match[1]!.length > 80)) return null;
  return {
    title: match[1]!.trim(),
    body: text.slice(match[0].length),
    ...(match[2] !== undefined ? { statusId: match[2] } : {}),
    ...(match[3] !== undefined ? { revision: Number(match[3]) } : {}),
  };
}

export const STATUS_RECOMMENDATION_BODY_PREFIX = "Go with your recommendation:";

export function statusDecisionButtonReplyText(
  status: { readonly id: string; readonly title: string },
  decision: { readonly openedAt: string },
  label: string,
): string {
  return statusReplyText(status.title, label, { statusId: status.id, openedAt: decision.openedAt });
}

export function recommendedAnswerLabel(decision: { readonly answer?: string | undefined }): string {
  return decision.answer ?? "Go with recommendation";
}

export function recommendationReplyText(
  status: { readonly id: string; readonly title: string },
  decision: Pick<ProjectStatusDecision, "answer" | "openedAt">,
): string {
  return statusDecisionButtonReplyText(status, decision, recommendedAnswerLabel(decision));
}

/** New buttons send their visible label. Older clients included the full recommendation. */
export function isStatusRecommendationBody(
  body: string,
  decision: Pick<ProjectStatusDecision, "recommendation" | "answer">,
): boolean {
  return (
    body === recommendedAnswerLabel(decision) ||
    body === `${STATUS_RECOMMENDATION_BODY_PREFIX} ${decision.recommendation}`
  );
}

export function isStatusDecisionButtonBody(
  body: string,
  decision: Pick<ProjectStatusDecision, "recommendation" | "answer">,
): boolean {
  return (
    body === "Decline" ||
    body === "Decline this recommendation." ||
    isStatusRecommendationBody(body, decision)
  );
}

/**
 * What the row says once the user answered, or null while it is unanswered.
 * Only a real answer (the user tapped the recommendation or replied) shows one.
 */
export function answeredLabel(decision: {
  readonly answer?: string | undefined;
  readonly answeredAt?: string | undefined;
  readonly answeredWith?: "recommendation" | "reply" | undefined;
}): string | null {
  if (decision.answeredAt === undefined) return null;
  if (decision.answeredWith === "recommendation") {
    return decision.answer === undefined
      ? "You answered: went with the recommendation"
      : `You answered: ${decision.answer}`;
  }
  return "You replied";
}

// --- Stalled rows -----------------------------------------------------------

/**
 * The thread state stall detection reads, shared by server and clients. A
 * structural subset of `OrchestrationThreadShell` so this module keeps
 * importing only baseSchemas.
 */
export interface StatusAgentShell {
  readonly unreachable?: boolean;
  readonly archivedAt: string | null;
  readonly settledAt: string | null;
  readonly hasPendingApprovals: boolean;
  readonly hasPendingUserInput: boolean;
  readonly backgroundLiveness?: "working" | "monitoring" | null | undefined;
  readonly session: { readonly status: string; readonly updatedAt: string } | null;
  readonly latestTurn: {
    readonly state?: string | undefined;
    readonly requestedAt: string;
    readonly startedAt: string | null;
    readonly completedAt: string | null;
  } | null;
}

/**
 * Whether an agent counts as on it: a turn starting or running, background
 * work still alive, or blocked on the user's approval or input (that surfaces
 * on its own). Idle, completed, failed, stopped, settled and archived agents
 * do not.
 */
export function isStatusAgentLive(shell: StatusAgentShell | null): boolean {
  if (shell === null || shell.archivedAt !== null) return false;
  if (shell.hasPendingApprovals || shell.hasPendingUserInput) return true;
  const session = shell.session?.status;
  if (session === "running" || session === "starting") return true;
  if (session === "error") return false;
  return shell.backgroundLiveness === "working" || shell.backgroundLiveness === "monitoring";
}

/** Allow one minute for a transient disconnect, then use the configured stall clock. */
export function remoteStatusAgentShell(agent: StatusRemoteAgent, nowMs: number): StatusAgentShell {
  const open = agent.state === "open" || agent.state === "pending";
  const offlineAt = statusRemoteAgentOfflineAt(agent);
  const unreachable = offlineAt !== null;
  const at = agent.endedAt ?? agent.unreachableSince ?? agent.lastActivityAt ?? agent.createdAt;
  const inGrace = offlineAt !== null && nowMs < offlineAt;
  const live =
    open && (unreachable ? inGrace : agent.phase === "running" || agent.phase === "starting");
  return {
    unreachable,
    archivedAt: agent.state === "lost" ? at : null,
    settledAt: agent.state === "settled" ? at : null,
    hasPendingApprovals: open && !unreachable && agent.phase === "waiting_for_approval",
    hasPendingUserInput: open && !unreachable && agent.phase === "waiting_for_input",
    session: { status: live ? "running" : "idle", updatedAt: at },
    latestTurn:
      agent.phase === "completed" && !unreachable
        ? { state: "completed", requestedAt: at, startedAt: null, completedAt: at }
        : null,
  };
}

function latestMs(values: ReadonlyArray<string | null | undefined>): number | null {
  let latest: number | null = null;
  for (const value of values) {
    if (value == null) continue;
    const at = Date.parse(value);
    if (Number.isFinite(at) && (latest === null || at > latest)) latest = at;
  }
  return latest;
}

/** When an agent last did anything this module can see, or null. */
export function statusAgentLastActiveMs(shell: StatusAgentShell | null): number | null {
  if (shell === null) return null;
  return latestMs([
    shell.latestTurn?.completedAt,
    shell.latestTurn?.startedAt,
    shell.latestTurn?.requestedAt,
    shell.session?.updatedAt,
    shell.settledAt,
    shell.archivedAt,
  ]);
}

/** "20m", "2h", "3d": a whole-unit duration, rounded down. */
export function formatStallDuration(ms: number): string {
  const minutes = Math.max(1, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export type StatusStallKind = "agents-stopped" | "no-agents";

export interface StatusStall {
  readonly kind: StatusStallKind;
  /** When the clock started: the last agent activity or row update, whichever is later. */
  readonly sinceMs: number;
  /** "No agent running for 2h", "No update for 45m". */
  readonly reason: string;
}

/** The setting as minutes: a missing or invalid value falls back to the default. */
export function statusStallMinutesOf(setting: number | null | undefined): number {
  return typeof setting === "number" && Number.isFinite(setting) && setting >= 0
    ? setting
    : PROJECT_STATUS_STALL_MINUTES_DEFAULT;
}

/**
 * Whether a row claims work nobody is doing. A `working` row (or a `queued`
 * one with agents linked) is stalled once none of its agents has been live
 * for `stallMinutes`, counted from the later of their last activity and the
 * row's own last update. A `working` row with no agents linked counts from its
 * last update. A queued row with no agents is simply waiting, never stalled.
 * `agents` holds the linked threads' shells, null for any that is gone.
 */
export function statusStallOf(
  status: {
    readonly state: ProjectStatusState;
    readonly kind?: ProjectStatusKind | undefined;
    readonly scheduleId?: string | undefined;
    readonly updatedAt: string;
    readonly agents?: ReadonlyArray<string> | undefined;
    readonly dismissedAt?: string | undefined;
  },
  agents: ReadonlyArray<StatusAgentShell | null>,
  nowMs: number,
  stallMinutes: number,
): StatusStall | null {
  if (stallMinutes <= 0 || !isStatusBoardVisible(status) || status.kind === "waiting") return null;
  const linked = (status.agents?.length ?? 0) > 0;
  if (status.state !== "working" && !(status.state === "queued" && linked)) return null;
  const updatedMs = Date.parse(status.updatedAt);
  if (!Number.isFinite(updatedMs)) return null;
  if (linked && agents.some(isStatusAgentLive)) return null;
  const sinceMs = linked
    ? Math.max(updatedMs, ...agents.map((agent) => statusAgentLastActiveMs(agent) ?? 0))
    : updatedMs;
  const idleMs = nowMs - sinceMs;
  if (idleMs < stallMinutes * 60_000) return null;
  const duration = formatStallDuration(idleMs);
  return linked
    ? {
        kind: "agents-stopped",
        sinceMs,
        reason: agents.some((agent) => agent?.unreachable)
          ? `Cannot confirm agent activity for ${duration}`
          : `No agent running for ${duration}`,
      }
    : { kind: "no-agents", sinceMs, reason: `No update for ${duration}` };
}

/** One nudge per stall: `cp-status:<projectId>:<statusId>:stalled:<sinceMs>`. */
export function statusStallMessageId(projectId: string, statusId: string, sinceMs: number): string {
  return `${STATUS_MESSAGE_PREFIX}${projectId}:${statusId}:stalled:${sinceMs}`;
}
