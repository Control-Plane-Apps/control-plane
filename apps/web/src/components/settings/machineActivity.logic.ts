import type { AgentMachineStatus } from "@t3tools/contracts";

const MACHINE_ACTIVITY_MAX_AGE_MS = 60_000;

// Dispatch may be disabled while work is still running. Age the snapshot, not the poll.
export function machineActivityState(
  status: AgentMachineStatus | undefined,
  nowMs: number,
): "fresh" | "stale" | "unavailable" {
  if (status?.status !== "connected" || !status.activity) return "unavailable";

  const ageMs = nowMs - Date.parse(status.activity.reportedAt);
  if (!Number.isFinite(ageMs)) return "unavailable";
  return ageMs >= 0 && ageMs <= MACHINE_ACTIVITY_MAX_AGE_MS ? "fresh" : "stale";
}
