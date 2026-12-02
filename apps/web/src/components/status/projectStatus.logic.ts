import { resolveSidebarThreadStatus } from "@t3tools/client-runtime/state/thread-status";
import {
  isStatusDecisionButtonBody,
  isAutoAcceptArmed,
  parseStatusReply,
  recommendedAnswerLabel,
  sortProjectStatuses,
  statusKindOf,
  type ProjectStatusKind,
  statusStallOf,
  remoteStatusAgentShell,
  statusRemoteAgentLabel,
  statusRemoteAgentOfflineAt,
  type StatusRemoteAgent,
  visibleProjectStatuses,
  type StatusAgentShell,
  type StatusStall,
  type OrchestrationThreadShell,
  type ProjectStatus,
  type ProjectStatusDecision,
} from "@t3tools/contracts";

import { formatElapsedDurationLabel } from "../../timestampFormat";

// Pure presentation for the coordinator's Status panel.

export type StatusGroup = ProjectStatusKind;

export const STATUS_GROUP_LABEL: Record<StatusGroup, string> = {
  decide: "Decide",
  "your-move": "Your move",
  waiting: "Waiting on others",
  "in-progress": "In progress",
  queued: "Queued",
  done: "Done",
};

const STATUS_GROUP_ORDER: ReadonlyArray<StatusGroup> = [
  "decide",
  "your-move",
  "in-progress",
  "waiting",
  "queued",
];

/**
 * Where a row reads truthfully: a question the user already answered waits on
 * the coordinator, so it sits with the work in progress until it is cleared.
 */
export function statusGroupOf(
  status: Pick<ProjectStatus, "state" | "kind" | "decision">,
): StatusGroup {
  const kind = statusKindOf(status);
  return kind === "decide" && status.decision?.answeredAt !== undefined ? "in-progress" : kind;
}

/**
 * Non-empty groups in panel order, each keeping the coordinator's order.
 * Stalled rows lead their In progress group. Every surface groups by the same kind.
 */
export function groupProjectStatuses<
  T extends Pick<ProjectStatus, "id" | "state" | "kind" | "decision" | "dismissedAt">,
>(
  statuses: ReadonlyArray<T>,
  stalledIds: ReadonlySet<string> = new Set(),
): ReadonlyArray<{ readonly group: StatusGroup; readonly statuses: ReadonlyArray<T> }> {
  const sorted = sortProjectStatuses(visibleProjectStatuses(statuses));
  return STATUS_GROUP_ORDER.flatMap((group) => {
    const members = sorted.filter((status) => statusGroupOf(status) === group);
    const ordered =
      group === "in-progress"
        ? [
            ...members.filter((status) => stalledIds.has(status.id)),
            ...members.filter((status) => !stalledIds.has(status.id)),
          ]
        : members;
    return ordered.length === 0 ? [] : [{ group, statuses: ordered }];
  });
}

/**
 * A row's stall, from its linked agents' live shells (absent ones count as
 * gone). Null when it is not stalled or stall detection is off.
 */
export function statusStallFor(
  status: Pick<ProjectStatus, "state" | "updatedAt" | "agents" | "dismissedAt" | "remoteAgents">,
  shellsById: ReadonlyMap<string, StatusAgentShell>,
  nowMs: number,
  stallMinutes: number,
): StatusStall | null {
  return statusStallOf(
    status,
    (status.agents ?? []).map((id) => {
      const remote = status.remoteAgents?.find((agent) => agent.threadId === id);
      return remote ? remoteStatusAgentShell(remote, nowMs) : (shellsById.get(id) ?? null);
    }),
    nowMs,
    stallMinutes,
  );
}

/**
 * The primary button for an unanswered question: an action ("Answer: Pilot
 * with 5"), never a done state, so it cannot read as already answered.
 */
export function recommendationButtonLabel(decision: Pick<ProjectStatusDecision, "answer">): string {
  return recommendedAnswerLabel(decision);
}

/** "now", "12m", "3h", "2d": the collapsed row's freshness. */
export function formatStatusAgeShort(updatedAt: string, nowMs: number): string {
  const at = Date.parse(updatedAt);
  if (!Number.isFinite(at)) return "";
  const minutes = Math.floor((nowMs - at) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/**
 * The full recommendation belongs in the expanded row only when the button
 * does not already say it: no short answer, or one that differs from it.
 */
export function showsFullRecommendation(
  decision: Pick<ProjectStatusDecision, "answer" | "recommendation">,
): boolean {
  return decision.answer === undefined || decision.answer.trim() !== decision.recommendation.trim();
}

/** "just now", "12m ago", "3h ago", "2d ago". */
export function formatStatusAge(updatedAt: string, nowMs: number): string {
  const label = formatElapsedDurationLabel(updatedAt, nowMs);
  if (label === "" || label === "just now" || label.endsWith("s")) return "just now";
  return `${label} ago`;
}

export { isStatusStale } from "@t3tools/contracts";

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/**
 * A deadline as a reply-by hint, in local time: "3:00 PM" today, "tomorrow",
 * a weekday ("Thu") within the week, else a short date ("Nov 20").
 */
export function formatDeadlineShort(deadline: string, nowMs: number, locale?: string): string {
  const date = new Date(deadline);
  if (Number.isNaN(date.getTime())) return "";
  const dayDiff = Math.round((startOfDay(date) - startOfDay(new Date(nowMs))) / 86_400_000);
  if (dayDiff === 0) {
    return new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(date);
  }
  if (dayDiff === 1) return "tomorrow";
  if (dayDiff > 1 && dayDiff < 7) {
    return new Intl.DateTimeFormat(locale, { weekday: "short" }).format(date);
  }
  return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(date);
}

function isDeadlineOverdue(deadline: string | undefined, nowMs: number): boolean {
  if (deadline === undefined) return false;
  const at = Date.parse(deadline);
  return Number.isFinite(at) && at <= nowMs;
}

export type DecisionDeadlineTone = "pending" | "overdue" | "handled";

/**
 * What a decision's deadline will do, for the expanded row's meta line, or
 * null when it has none or the user already replied. Silence only ever
 * reminds, unless the user opted in for this exact version of the decision.
 */
export function describeDecisionDeadline(
  decision: ProjectStatusDecision,
  nowMs: number,
  locale?: string,
): { readonly text: string; readonly tone: DecisionDeadlineTone } | null {
  const { deadline } = decision;
  if (deadline === undefined || decision.answeredAt !== undefined) return null;
  if (decision.deadlineHandled?.outcome === "accepted") {
    return { text: "recommendation sent at the deadline", tone: "handled" };
  }
  // Armed and past due: the server's sweep is about to send it.
  if (
    decision.deadlineHandled === undefined &&
    isDeadlineOverdue(deadline, nowMs) &&
    isAutoAcceptArmed(decision)
  ) {
    return { text: "sending the recommendation now", tone: "handled" };
  }
  if (decision.deadlineHandled?.outcome === "reminded" || isDeadlineOverdue(deadline, nowMs)) {
    return { text: "deadline passed, still waiting on you", tone: "overdue" };
  }
  const when = formatDeadlineShort(deadline, nowMs, locale);
  return {
    text: isAutoAcceptArmed(decision)
      ? `goes ahead ${when} if no reply`
      : `reminds you ${when} if no reply`,
    tone: "pending",
  };
}

/** Whether the user can still opt in (or out) of going with the recommendation at the deadline. */
export function canToggleAutoAccept(
  decision: Pick<ProjectStatusDecision, "deadline" | "answeredAt" | "deadlineHandled">,
  nowMs: number,
): boolean {
  return (
    decision.deadline !== undefined &&
    decision.answeredAt === undefined &&
    decision.deadlineHandled === undefined &&
    !isDeadlineOverdue(decision.deadline, nowMs)
  );
}

export type LiveAgentTone = "working" | "attention" | "idle";

export function describeRemoteAgent(
  agent: StatusRemoteAgent,
  connectionPhase: string | undefined,
  hasShell: boolean,
  nowMs: number,
) {
  const fullLabel = statusRemoteAgentLabel(agent, nowMs);
  const active = agent.state === "open" || agent.state === "pending";
  const offlineAt = statusRemoteAgentOfflineAt(agent);
  const offline = offlineAt !== null && nowMs >= offlineAt;
  let attentionState: string | undefined;
  if (offline) attentionState = "Offline";
  else if (agent.state === "lost") attentionState = "failed";
  else if (agent.state === "open") {
    switch (agent.phase) {
      case "waiting_for_input":
        attentionState = "needs input";
        break;
      case "waiting_for_approval":
        attentionState = "needs approval";
        break;
      case "failed":
        attentionState = "failed";
        break;
    }
  }
  const working =
    agent.state === "pending" ||
    (active && (agent.phase === "starting" || agent.phase === "running"));
  const tone: LiveAgentTone = attentionState ? "attention" : working ? "working" : "idle";
  const disabledReason =
    connectionPhase === undefined
      ? `Add ${agent.machineLabel} under Settings, Connections to open this thread`
      : connectionPhase !== "connected"
        ? `Reconnect to ${agent.machineLabel} to open this thread`
        : !hasShell
          ? `Thread unavailable on ${agent.machineLabel}`
          : null;
  return {
    label: attentionState ? `${agent.title} · ${attentionState}` : agent.title,
    tone,
    canOpen: disabledReason === null,
    description: disabledReason ? `${fullLabel}. ${disabledReason}` : fullLabel,
  };
}

type LiveAgentShell = Pick<
  OrchestrationThreadShell,
  | "id"
  | "title"
  | "archivedAt"
  | "settledAt"
  | "latestTurn"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "session"
  | "backgroundLiveness"
>;

/**
 * What an agent the coordinator tied to a workstream is doing right now, from
 * the app's own thread state. Null when the thread is gone or archived.
 */
export function describeLiveAgent(shell: LiveAgentShell | null, nowMs: number) {
  if (shell === null || shell.archivedAt !== null) return null;
  const title = shell.title.trim();
  if (!title || title === shell.id) return null;
  const status = resolveSidebarThreadStatus(shell);
  const present = (tone: LiveAgentTone, state: string) => ({
    label: tone === "attention" ? `${shell.title} · ${state}` : shell.title,
    tone,
    description: `${shell.title} · ${state}`,
  });
  switch (status) {
    case "working": {
      const since = shell.latestTurn?.startedAt ?? shell.latestTurn?.requestedAt ?? null;
      const elapsed = since === null ? "" : formatElapsedDurationLabel(since, nowMs);
      const running = elapsed === "" || elapsed === "just now" ? "working" : `working ${elapsed}`;
      return present("working", running);
    }
    case "monitoring":
      return present("working", "monitoring");
    case "approval":
      return present("attention", "needs approval");
    case "input":
      return present("attention", "needs input");
    case "failed":
      return present("attention", "failed");
    case "ready":
      return present("idle", shell.settledAt !== null ? "settled" : "idle");
  }
}

export const ASK_FOR_UPDATE_PROMPT = "Any update?";

// Shared with the server, which sends the same answer from an iPhone notification.
export { recommendationReplyText } from "@t3tools/contracts";

/** `<statusId>@<revision>`: one version of one workstream's question. */
export function recommendationKey(
  status: Pick<ProjectStatus, "id">,
  decision: Pick<ProjectStatusDecision, "openedAt">,
): string {
  return `${status.id}@${Date.parse(decision.openedAt)}`;
}

/** Keys of versioned button replies to the current decisions among a thread's user messages. */
export function sentRecommendationKeys(
  messages: ReadonlyArray<{ readonly role: string; readonly text: string }>,
  statuses: ReadonlyArray<Pick<ProjectStatus, "id" | "decision">>,
): ReadonlySet<string> {
  const decisions = new Map(statuses.map((status) => [status.id, status.decision]));
  const keys = new Set<string>();
  for (const message of messages) {
    if (message.role !== "user") continue;
    const reply = parseStatusReply(message.text);
    if (reply?.statusId === undefined) continue;
    const decision = decisions.get(reply.statusId);
    if (
      decision &&
      reply.revision === Date.parse(decision.openedAt) &&
      isStatusDecisionButtonBody(reply.body, decision)
    ) {
      keys.add(`${reply.statusId}@${reply.revision}`);
    }
  }
  return keys;
}

/** Identity of one version of a decision, for toggles in flight. */
export function decisionKey(
  status: Pick<ProjectStatus, "id">,
  decision: Pick<ProjectStatusDecision, "openedAt">,
): string {
  return `${status.id}@${decision.openedAt}`;
}

/**
 * Whether this decision's "Go with recommendation" is waiting in the composer
 * queue. Matched by workstream id and question version, so a removed,
 * restored or failed message frees the button again.
 */
export function isRecommendationQueued(
  queue: ReadonlyArray<{ readonly prompt: string }>,
  status: Pick<ProjectStatus, "id" | "decision">,
): boolean {
  const decision = status.decision;
  if (decision === undefined || decision.answeredAt !== undefined) return false;
  return queue.some(({ prompt }) => {
    const reply = parseStatusReply(prompt);
    return (
      reply?.statusId === status.id &&
      reply.revision === Date.parse(decision.openedAt) &&
      isStatusDecisionButtonBody(reply.body, decision)
    );
  });
}

/**
 * Whether "Go with recommendation" is on its way for the decision as it
 * stands: queued, or already in the thread while the server has not marked
 * the decision answered yet.
 */
export function isRecommendationPending(input: {
  readonly status: Pick<ProjectStatus, "id" | "decision">;
  readonly queue: ReadonlyArray<{ readonly prompt: string }>;
  readonly sentKeys: ReadonlySet<string>;
}): boolean {
  const decision = input.status.decision;
  if (decision === undefined || decision.answeredAt !== undefined) return false;
  return (
    isRecommendationQueued(input.queue, input.status) ||
    input.sentKeys.has(recommendationKey(input.status, decision))
  );
}

/**
 * Where a row offers Reply. Every row can be replied to: beside its open
 * question (`question`), beside the answered question it waits on
 * (`answered`), or as a compact button in its header (`header`) when no
 * question shows.
 */
export type StatusReplyPlacement = "question" | "answered" | "header";

export function statusReplyPlacement(
  status: Pick<ProjectStatus, "state" | "kind" | "decision">,
  group: StatusGroup = statusGroupOf(status),
): StatusReplyPlacement {
  const decision = status.decision;
  if (decision?.answeredAt !== undefined) return "answered";
  if (decision !== undefined && group === "decide") return "question";
  return "header";
}

/**
 * The row a header Reply tags: the workstream alone, never a question
 * version, so it can only name the workstream and never answer a decision.
 */
export function headerReplyTarget<T extends { readonly decision?: unknown }>(
  status: T,
): Omit<T, "decision"> {
  const { decision: _hidden, ...rest } = status;
  return rest;
}
