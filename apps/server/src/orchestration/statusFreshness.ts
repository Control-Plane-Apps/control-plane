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
  isStatusAutoHidden,
  isStatusDoneForDay,
  PROJECT_STATUS_STALE_MS,
} from "@t3tools/contracts";

/** Rows still moving (not done, not checked off) that list `agentId`. */
export function openStatusesForAgent(
  statuses: ReadonlyArray<ProjectStatus> | null | undefined,
  agentId: string,
): ReadonlyArray<ProjectStatus> {
  return (statuses ?? []).filter(
    (status) =>
      status.state !== "done" &&
      status.dismissedAt === undefined &&
      (status.agents ?? []).some((id) => id === agentId),
  );
}

export type AgentLifecycleEvent = "stopped" | "settled" | "finished" | "failed";

const EVENT_TEXT: Record<AgentLifecycleEvent, string> = {
  stopped: "This agent was stopped",
  settled: "This agent is settled",
  finished: "This agent finished",
  failed: "This agent's turn failed",
};

/**
 * The prompt to update the rows that list an agent, or undefined when none
 * does. Names each row by title and id so the coordinator can write it.
 */
export function agentStatusReminder(
  statuses: ReadonlyArray<ProjectStatus> | null | undefined,
  agentId: string,
  event: AgentLifecycleEvent,
): string | undefined {
  const rows = openStatusesForAgent(statuses, agentId);
  if (rows.length === 0) return undefined;
  const named = rows
    .map((status) => `"${status.title}" [status:${status.id}] (${status.state})`)
    .join(", ");
  const plural = rows.length > 1;
  return `${EVENT_TEXT[event]}, and ${plural ? "these Status workstreams list" : "Status workstream"} ${named} ${plural ? "it" : "lists it"}. Update ${plural ? "them" : "it"} with cp_status_set now: done, queued or needs-you, or link the agent that takes over. A working row with no agent running shows the user as Stalled.`;
}

export const STATUS_BOARD_SOFT_CAP = 15;

export function statusDecisionNudgeAt(status: ProjectStatus): number | null {
  if (
    status.state !== "needs-you" ||
    !status.decision ||
    status.decision.answeredAt ||
    status.dismissedAt
  )
    return null;
  return Date.parse(status.decision.openedAt) + PROJECT_STATUS_STALE_MS;
}

/** Each reason is actionable. A missing or unreadable agent is not evidence of completion. */
export function statusStaleReason(
  status: ProjectStatus,
  agents: ReadonlyArray<StatusAgentShell | null>,
  nowMs: number,
  overCap: boolean,
): string | undefined {
  if (status.dismissedAt !== undefined || isStatusAutoHidden(status, nowMs)) return undefined;
  const reasons: string[] = [];
  const decisionDue = statusDecisionNudgeAt(status);
  if (decisionDue !== null && nowMs >= decisionDue) reasons.push("Decision open for 3+ days");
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
  if (isStatusDoneForDay(status, nowMs)) reasons.push("Done and still visible after 24h");
  if (nowMs - Date.parse(status.updatedAt) >= PROJECT_STATUS_STALE_MS)
    reasons.push("No update for 3+ days");
  if (overCap) reasons.push("Visible board exceeds 15 rows");
  return reasons.length ? reasons.join(". ") : undefined;
}
