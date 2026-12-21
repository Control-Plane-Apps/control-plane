import type { FleetResourcesSnapshot } from "@t3tools/contracts";
import {
  fleetMachineRows,
  machineCapacityLines,
  nativeCapacityExpired,
  formatDiskFree,
  formatDiskIoRate,
  formatMachineStatusLabel,
  formatResourcePercent,
  getCpuUsedPercent,
  getMemoryUsedPercent,
  hasFleetAttention,
  isDiskFreeLow,
  isMemoryTight,
  nextCapacityExpiry,
} from "@t3tools/shared/fleetResources";

/** When the earliest displayed native reading expires on the viewer's clock. */
export function capacityExpiry(snapshot: FleetResourcesSnapshot | null, now = Date.now()) {
  return nextCapacityExpiry(snapshot, now);
}

export function machinesView(
  snapshot: FleetResourcesSnapshot | null,
  label: string,
  linked: Readonly<Record<string, { readonly label: string }>>,
  desktopLabel: string | null,
  failed = false,
  now = Date.now(),
) {
  const rows = fleetMachineRows(snapshot, label, linked).map((machine) => {
    const name = machine.isLocal && desktopLabel ? desktopLabel : machine.label;
    const data = "status" in machine ? machine : null;
    const unavailable =
      data && data.status !== "connected" ? formatMachineStatusLabel(data.status) : null;
    const sample = unavailable ? null : data?.resources;
    const stale = failed || !!data?.resourcesStale || nativeCapacityExpired(sample, now);
    const waiting = unavailable || failed ? 0 : (data?.waitingAgents ?? 0);
    const running = data?.runningAgents;
    const count = running == null ? "-" : running + " " + (running === 1 ? "agent" : "agents");
    const subtitle = unavailable ?? (waiting ? waiting + " waiting" : count);
    const cpu = getCpuUsedPercent(sample);
    const memory = getMemoryUsedPercent(sample);
    const io = formatDiskIoRate(sample?.diskIoBytesPerSecond);
    const free = formatDiskFree(sample?.diskAvailableBytes);
    const capacity = data ? machineCapacityLines(data, now, failed) : [];
    const identity = name === machine.label ? name : name + " (" + machine.label + ")";
    const description =
      unavailable ??
      (!data
        ? failed
          ? "Unavailable"
          : "Loading"
        : [
            "CPU " + formatResourcePercent(cpu),
            "memory " + formatResourcePercent(memory),
            "disk " + io,
            free + " free",
            waiting ? waiting + (waiting === 1 ? " agent waiting" : " agents waiting") : count,
            ...(stale ? ["Last known values"] : []),
          ].join(", "));
    return {
      id: machine.id,
      name,
      subtitle,
      waiting,
      unavailable,
      stale,
      cpu,
      memory,
      io,
      free,
      memoryTight: !stale && isMemoryTight(sample),
      diskLow: !stale && isDiskFreeLow(sample),
      capacity,
      ariaLabel: [identity, description, ...capacity].join(", "),
    };
  });
  return { rows, attention: !failed && hasFleetAttention(snapshot, now) };
}
