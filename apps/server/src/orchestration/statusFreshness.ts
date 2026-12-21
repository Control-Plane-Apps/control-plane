import {
  type ProjectStatus,
  type StatusAgentShell,
  isStatusAgentLive,
  isStatusBoardVisible,
  statusKindOf,
  statusKindSince,
  statusStaleAt,
  isStatusStale,
} from "@cp/contracts";

/** Rows still moving (not done, not checked off) that list `agentId`. */
export function openStatusesForAgent(
  statuses: ReadonlyArray<ProjectStatus> | null | undefined,
  agentId: string,
): ReadonlyArray<ProjectStatus> {
  return (statuses ?? []).filter(
    (status) => isStatusBoardVisible(status) && (status.agents ?? []).some((id) => id === agentId),
  );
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
