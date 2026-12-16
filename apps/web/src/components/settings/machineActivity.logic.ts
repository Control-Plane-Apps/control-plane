import type { AgentMachineStatus } from "@t3tools/contracts";

const MACHINE_ACTIVITY_MAX_AGE_MS = 60_000;

export function isFreshMachineSample(sampledAt: number, nowMs: number) {
  const age = nowMs - sampledAt;
  return age >= 0 && age <= MACHINE_ACTIVITY_MAX_AGE_MS;
}

// Dispatch may be disabled while work is still running. Age the snapshot, not the poll.
export function machineActivityState(
  status: AgentMachineStatus | undefined,
  nowMs: number,
): "fresh" | "stale" | "unavailable" {
  if (status?.status !== "connected" || !status.activity) return "unavailable";

  const at = Date.parse(status.activity.reportedAt);
  if (!Number.isFinite(at)) return "unavailable";
  return isFreshMachineSample(at, nowMs) ? "fresh" : "stale";
}

export function canLinkActivityThread(
  machineId: string,
  peerProjectId: string | undefined,
  threadId: string,
  shell: {
    readonly environmentId: string;
    readonly projectId: string;
    readonly id: string;
    readonly archivedAt: string | null;
    readonly remoteAgent?: unknown;
  } | null,
) {
  return (
    !!peerProjectId &&
    shell?.environmentId === machineId &&
    shell.projectId === peerProjectId &&
    shell.id === threadId &&
    shell.archivedAt === null &&
    shell.remoteAgent == null
  );
}
