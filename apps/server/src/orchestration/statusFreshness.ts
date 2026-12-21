/**
 * Lifecycle prompts that keep the Status board honest. Fork-owned and pure.
 * When an agent linked to a workstream stops, settles, finishes or fails, the
 * coordinator is told which rows still claim it is moving, in the tool result
 * or alongside the agent's delivered result.
 *
 * @module statusFreshness
 */
import {
  type ProjectStatus,
  type StatusAgentShell,
  isStatusAgentLive,
  isStatusBoardVisible,
  statusKindOf,
  statusKindSince,
  statusStaleAt,
  isStatusStale,
} from "@t3tools/contracts";

/** Rows still moving (not done, not checked off) that list `agentId`. */
export function openStatusesForAgent(
  statuses: ReadonlyArray<ProjectStatus> | null | undefined,
  agentId: string,
): ReadonlyArray<ProjectStatus> {
  return (statuses ?? []).filter(
    (status) => isStatusBoardVisible(status) && (status.agents ?? []).some((id) => id === agentId),
  );
}

export type AgentLifecycleEvent = "stopped" | "settled" | "finished" | "failed";

const EVENT_TEXT: Record<AgentLifecycleEvent, string> = {
  stopped: "This agent was stopped",
  settled: "This agent is settled",
  finished: "This agent finished",
  failed: "This agent's turn failed",
};

const review =
  "Use cp_status_list to verify the current assignment, request and unchanged row revision before any cp_status_set. If uncertain, leave Status unchanged. Escalate unresolved failures and approvals separately.";
export function delayedStatusReminder(event: AgentLifecycleEvent) {
  return EVENT_TEXT[event] + ". " + review;
}

/**
 * The prompt to update the rows that list an agent, or undefined when none
 * does. Delayed evidence must not name a potentially reassigned row.
 */
export function agentStatusReminder(
  statuses: ReadonlyArray<ProjectStatus> | null | undefined,
  agentId: string,
  event: AgentLifecycleEvent,
  delayed = false,
): string | undefined {
  const rows = openStatusesForAgent(statuses, agentId);
  if (rows.length === 0) return undefined;
  if (delayed) return delayedStatusReminder(event);
  const named = rows
    .map((status) => `"${status.title}" [status:${status.id}] (${status.state})`)
    .join(", ");
  const plural = rows.length > 1;
  return `${EVENT_TEXT[event]}, and ${plural ? "these Status workstreams list" : "Status workstream"} ${named} ${plural ? "it" : "lists it"}. ${review}`;
}

export const STATUS_BOARD_SOFT_CAP = 15;

export function statusDecisionNudgeAt(status: ProjectStatus): number | null {
  const kind = statusKindOf(status);
  if (
    !isStatusBoardVisible(status) ||
    (kind !== "your-move" && (kind !== "decide" || !status.decision || status.decision.answeredAt))
  )
    return null;
  return statusStaleAt(statusKindSince(status));
}

/** Each reason is actionable. A missing or unreadable agent is not evidence of completion. */
export function statusStaleReason(
  status: ProjectStatus,
  agents: ReadonlyArray<StatusAgentShell | null>,
  nowMs: number,
  overCap: boolean,
): string | undefined {
  if (!isStatusBoardVisible(status)) return undefined;
  const reasons: string[] = [];
  const decisionDue = statusDecisionNudgeAt(status);
  if (decisionDue !== null && nowMs >= decisionDue)
    reasons.push(
      statusKindOf(status) === "decide"
        ? "Decision open for 3+ days"
        : "User action open for 3+ days",
    );
  if (
    status.state !== "done" &&
    agents.length > 0 &&
    agents.every(
      (agent) =>
        agent !== null &&
        !isStatusAgentLive(agent) &&
        (agent.settledAt !== null || agent.latestTurn?.state === "completed"),
    )
  )
    reasons.push("All linked agents settled or completed");
  if (isStatusStale(status.updatedAt, nowMs)) reasons.push("No update for 3+ days");
  if (overCap) reasons.push("Visible board exceeds 15 rows");
  return reasons.length ? reasons.join(". ") : undefined;
}
