import type { FleetResourcesSnapshot } from "@cp/contracts";
import {
  formatDiskFree,
  machineCapacityLines,
  nativeCapacityExpired,
  formatMachineStatusLabel,
  formatResourcePercent,
  getCpuUsedPercent,
  getMemoryUsedPercent,
  isMemoryTight,
  isDiskFreeLow,
  hasFleetAttention,
  type fleetMachineRows,
} from "@cp/shared/fleetResources";

export interface PreviousFleet {
  readonly environmentId: string;
  readonly snapshot: FleetResourcesSnapshot;
}

// The open and closed views use separate query atoms. Keep the last reading across
// that switch and reconnects, but never borrow another environment's machines.
export function fleetDisplay(
  environmentId: string | undefined,
  current: FleetResourcesSnapshot | null,
  failed: boolean,
  previous: PreviousFleet | null,
) {
  const cached = previous?.environmentId === environmentId ? previous?.snapshot : null;
  const snapshot =
    cached && (!current || (failed && cached.sampledAt > current.sampledAt)) ? cached : current;
  const notice =
    snapshot && (failed || !current)
      ? "Machine readings are out of date."
      : failed
        ? "Couldn’t load the machine list."
        : null;
  return { snapshot, notice };
}

export function fleetAttention(snapshot: FleetResourcesSnapshot | null, now: number) {
  return hasFleetAttention(snapshot, now);
}

export function machineRow(
  machine: ReturnType<typeof fleetMachineRows>[number],
  failed: boolean,
  now: number,
) {
  const { id, label } = machine;
  const live = "status" in machine ? machine : null;
  const unavailable =
    live && live.status !== "connected" ? formatMachineStatusLabel(live.status) : null;
  const stale = failed || live?.resourcesStale || nativeCapacityExpired(live?.resources, now);
  const resources = unavailable || (stale && !failed) ? null : live?.resources;
  const waiting = !failed && !unavailable && !!live?.waitingAgents;
  const count = live?.runningAgents;
  const detail =
    unavailable ??
    (waiting
      ? `${live?.waitingAgents} waiting`
      : count == null
        ? "-"
        : `${count} agent${count === 1 ? "" : "s"}`);
  const cpu = getCpuUsedPercent(resources);
  const memory = getMemoryUsedPercent(resources);
  const disk = formatDiskFree(resources?.diskAvailableBytes);
  const agentLabel = waiting
    ? `${live?.waitingAgents} agent${live?.waitingAgents === 1 ? "" : "s"} waiting`
    : detail === "-"
      ? "Agent count unavailable"
      : detail;
  const capacity = live && !unavailable ? machineCapacityLines(live, now, failed) : [];
  const accessibilityLabel = [
    label,
    ...(stale && live && !unavailable ? ["Out of date"] : []),
    ...(unavailable
      ? [unavailable]
      : !live
        ? ["Loading"]
        : [
            `CPU ${cpu === null ? "unavailable" : formatResourcePercent(cpu)}`,
            `memory ${memory === null ? "unavailable" : formatResourcePercent(memory)}`,
            disk === "-" ? "Disk free unavailable" : `${disk} free`,
            agentLabel,
            ...capacity,
          ]),
  ].join(", ");
  return {
    id,
    label,
    detail,
    capacity,
    unavailable,
    waiting,
    cpu,
    memory,
    disk,
    memoryWarning: !stale && isMemoryTight(resources),
    diskWarning: !stale && isDiskFreeLow(resources),
    accessibilityLabel,
  };
}
