import type { FleetResourcesSnapshot } from "@t3tools/contracts";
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
  nextCapacityExpiry,
  type fleetMachineRows,
} from "@t3tools/shared/fleetResources";

/** When the earliest displayed native reading expires on the viewer's clock. */
export function capacityExpiry(snapshot: FleetResourcesSnapshot | null, now = Date.now()) {
  return nextCapacityExpiry(snapshot, now);
}

export function fleetAttention(snapshot: FleetResourcesSnapshot | null, now = Date.now()) {
  return hasFleetAttention(snapshot, now);
}

export function machineRow(
  machine: ReturnType<typeof fleetMachineRows>[number],
  offline = false,
  failed = false,
  now = Date.now(),
) {
  const { id, label } = machine;
  const live = "status" in machine ? machine : null;
  const unavailable = offline
    ? "Offline"
    : live && live.status !== "connected"
      ? formatMachineStatusLabel(live.status)
      : null;
  const resources =
    unavailable || failed || live?.resourcesStale || nativeCapacityExpired(live?.resources, now)
      ? null
      : live?.resources;
  const waiting = !unavailable && !!live?.waitingAgents;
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
    memoryWarning: isMemoryTight(resources),
    diskWarning: isDiskFreeLow(resources),
    accessibilityLabel,
  };
}
