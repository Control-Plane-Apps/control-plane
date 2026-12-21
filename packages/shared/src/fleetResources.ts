import { LOCAL_AGENT_MACHINE } from "@t3tools/contracts";
import type {
  AgentMachineStatusKind,
  FleetMachineResources,
  FleetResourcesSnapshot,
  HostResourcesSnapshot,
} from "@t3tools/contracts";

export const DISK_FREE_LOW_BYTES = 25 * 1024 ** 3;
type Sample = HostResourcesSnapshot | null | undefined;

export function isMemoryTight(resources: Sample): boolean {
  return resources?.memoryTight === true;
}

export function isDiskFreeLow(resources: Sample): boolean {
  const free = resources?.diskAvailableBytes;
  return free != null && free >= 0 && free < DISK_FREE_LOW_BYTES;
}

function hasNativeCapacity(sample: Sample) {
  return (
    !!sample &&
    (sample.agentUsage !== undefined ||
      sample.limitingFactor !== undefined ||
      sample.memoryHeadroomBytes !== undefined ||
      sample.cpuHeadroomMillicores !== undefined)
  );
}

const nativeLifetimeMs = 5000;

export function nativeCapacityExpired(sample: Sample, now: number) {
  return (
    !!sample &&
    hasNativeCapacity(sample) &&
    (now < sample.sampledAt || now - sample.sampledAt > nativeLifetimeMs)
  );
}

// Closed panels poll once a minute. Expire displayed readings without another request.
// `now` is the viewer's clock, compared with sample timestamps.
export function nextCapacityExpiry(snapshot: FleetResourcesSnapshot | null, now: number) {
  let next: number | null = null;
  for (const { status, resources, resourcesStale } of snapshot?.machines ?? []) {
    if (
      status !== "connected" ||
      resourcesStale ||
      !resources ||
      !hasNativeCapacity(resources) ||
      nativeCapacityExpired(resources, now)
    )
      continue;
    const expiry = resources.sampledAt + nativeLifetimeMs + 1;
    if (next === null || expiry < next) next = expiry;
  }
  return next;
}

/**
 * Reports the viewer's clock now and again each time a displayed reading expires, so clients
 * can render from a clock snapshot instead of reading the clock during render. Returns a cancel.
 */
export function watchCapacityClock(
  snapshot: FleetResourcesSnapshot | null,
  onTick: (now: number) => void,
  clock: () => number = Date.now,
  schedule: (run: () => void, delayMs: number) => () => void = (run, delayMs) => {
    const timer = setTimeout(run, delayMs);
    return () => clearTimeout(timer);
  },
) {
  let cancel: (() => void) | undefined;
  const tick = () => {
    const now = clock();
    onTick(now);
    const expiry = nextCapacityExpiry(snapshot, now);
    // At least 1 ms, so a timer that fires early reschedules instead of spinning.
    cancel = expiry === null ? undefined : schedule(tick, Math.max(1, expiry - now));
  };
  tick();
  return () => cancel?.();
}

export function isMachineTight(machine: FleetMachineResources, now: number): boolean {
  return (
    machine.status === "connected" &&
    !machine.resourcesStale &&
    !nativeCapacityExpired(machine.resources, now) &&
    (isMemoryTight(machine.resources) || isDiskFreeLow(machine.resources))
  );
}

export function hasFleetAttention(
  snapshot: FleetResourcesSnapshot | null | undefined,
  now: number,
): boolean {
  return (
    snapshot?.machines.some(
      (machine) =>
        machine.status === "connected" &&
        (machine.waitingAgents > 0 || isMachineTight(machine, now)),
    ) ?? false
  );
}

export function formatDiskIoRate(bytes: number | null | undefined): string {
  const rate = formatResourceBytes(bytes);
  return rate === "-" ? rate : rate.replace(/^[\d.]+/, (value) => String(Number(value))) + "/s";
}

export function formatDiskFree(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return "-";
  return Math.round(bytes / 1024 ** 3) + " GB";
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, Math.round(value * 10) / 10));
}

export function getCpuUsedPercent(
  resources: HostResourcesSnapshot | null | undefined,
): number | null {
  if (
    !resources ||
    resources.cpuUtilization === null ||
    !Number.isFinite(resources.cpuUtilization)
  ) {
    return null;
  }
  return clampPercent(resources.cpuUtilization * 100);
}

export function getMemoryUsedBytes(
  resources: HostResourcesSnapshot | null | undefined,
): number | null {
  if (
    !resources ||
    !Number.isFinite(resources.totalMemoryBytes) ||
    resources.totalMemoryBytes <= 0
  ) {
    return null;
  }
  const available = Math.min(
    resources.totalMemoryBytes,
    Math.max(0, resources.availableMemoryBytes),
  );
  return Math.max(0, resources.totalMemoryBytes - available);
}

export function getMemoryUsedPercent(
  resources: HostResourcesSnapshot | null | undefined,
): number | null {
  if (
    !resources ||
    !Number.isFinite(resources.totalMemoryBytes) ||
    resources.totalMemoryBytes <= 0
  ) {
    return null;
  }
  const used = getMemoryUsedBytes(resources);
  if (used === null) return null;
  return clampPercent((used / resources.totalMemoryBytes) * 100);
}

export function getDiskUsedBytes(
  resources: HostResourcesSnapshot | null | undefined,
): number | null {
  if (
    !resources ||
    resources.diskTotalBytes == null ||
    resources.diskAvailableBytes == null ||
    !Number.isFinite(resources.diskTotalBytes) ||
    resources.diskTotalBytes <= 0
  ) {
    return null;
  }
  const available = Math.min(resources.diskTotalBytes, Math.max(0, resources.diskAvailableBytes));
  return Math.max(0, resources.diskTotalBytes - available);
}

export function getDiskUsedPercent(
  resources: HostResourcesSnapshot | null | undefined,
): number | null {
  if (!resources) return null;
  if (resources.diskUsedPercent != null && Number.isFinite(resources.diskUsedPercent)) {
    return clampPercent(resources.diskUsedPercent);
  }
  if (
    resources.diskTotalBytes == null ||
    resources.diskAvailableBytes == null ||
    !Number.isFinite(resources.diskTotalBytes) ||
    resources.diskTotalBytes <= 0
  ) {
    return null;
  }
  const used = getDiskUsedBytes(resources);
  if (used === null) return null;
  return clampPercent((used / resources.diskTotalBytes) * 100);
}

export function formatResourceBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return "-";
  if (bytes < 1_024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"] as const;
  let value = bytes;
  let unitIndex = -1;
  do {
    value /= 1_024;
    unitIndex += 1;
  } while (value >= 1_024 && unitIndex < units.length - 1);
  const decimals = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(decimals)} ${units[unitIndex]}`;
}

export function formatResourcePercent(
  percent: number | null | undefined,
  options?: { readonly decimals?: number },
): string {
  if (percent == null || !Number.isFinite(percent)) return "-";
  const clamped = Math.min(100, Math.max(0, percent));
  const decimals = options?.decimals ?? 0;
  return `${decimals > 0 ? clamped.toFixed(decimals) : Math.round(clamped)}%`;
}

export function formatCpuSummary(resources: HostResourcesSnapshot | null | undefined): string {
  if (!resources) return "-";
  const cpuPercent = getCpuUsedPercent(resources);
  const cores =
    resources.cpuCount > 0
      ? `${resources.cpuCount} ${resources.cpuCount === 1 ? "core" : "cores"}`
      : null;
  if (cpuPercent !== null && cores) return `${formatResourcePercent(cpuPercent)} · ${cores}`;
  if (cpuPercent !== null) return formatResourcePercent(cpuPercent);
  return cores ?? "-";
}

export function formatMemorySummary(resources: HostResourcesSnapshot | null | undefined): string {
  const used = getMemoryUsedBytes(resources);
  const percent = getMemoryUsedPercent(resources);
  if (!resources || used === null || percent === null) return "-";
  return `${formatResourceBytes(used)} / ${formatResourceBytes(resources.totalMemoryBytes)} (${formatResourcePercent(percent)})`;
}

export function formatDiskSummary(resources: HostResourcesSnapshot | null | undefined): string {
  const used = getDiskUsedBytes(resources);
  const percent = getDiskUsedPercent(resources);
  if (!resources || resources.diskTotalBytes == null || used === null || percent === null) {
    return "-";
  }
  return `${formatResourceBytes(used)} / ${formatResourceBytes(resources.diskTotalBytes)} (${formatResourcePercent(percent)})`;
}

export function formatPlatformLabel(
  platform: string | null | undefined,
  arch?: string | null,
): string {
  const normalized = platform?.trim().toLowerCase() ?? "";
  let osLabel: string;
  switch (normalized) {
    case "darwin":
      osLabel = "macOS";
      break;
    case "linux":
      osLabel = "Linux";
      break;
    case "win32":
      osLabel = "Windows";
      break;
    default:
      osLabel = platform?.trim() ?? "";
      break;
  }
  const archLabel = arch?.trim() ?? "";
  if (osLabel && archLabel) return `${osLabel} ${archLabel}`;
  return osLabel || archLabel;
}

export function formatMachineStatusLabel(status: AgentMachineStatusKind): string {
  switch (status) {
    case "connected":
      return "Connected";
    case "offline":
      return "Offline";
    case "needs-relink":
      return "Needs relink";
    case "incompatible":
      return "Needs update";
    case "wrong-environment":
      return "Wrong machine";
  }
}

export function formatRelativeSeenAt(
  iso: string | null | undefined,
  // @effect-diagnostics-next-line globalDate:off
  nowMs: number = Date.now(),
): string {
  if (!iso) return "Never";
  const timestamp = Date.parse(iso);
  if (!Number.isFinite(timestamp)) return "Never";
  const elapsedSeconds = Math.max(0, Math.floor((nowMs - timestamp) / 1_000));
  if (elapsedSeconds < 10) return "Just now";
  if (elapsedSeconds < 60) return `${elapsedSeconds}s ago`;
  const minutes = Math.floor(elapsedSeconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export interface FleetResourcesSummary {
  readonly totalMachines: number;
  readonly connectedMachines: number;
  readonly offlineMachines: number;
  readonly attentionMachines: number;
  readonly totalRunningAgents: number;
  readonly totalWaitingAgents: number;
  readonly totalCpuCores: number;
  readonly averageCpuUsagePercent: number | null;
  readonly totalMemoryBytes: number;
  readonly usedMemoryBytes: number;
  readonly availableMemoryBytes: number;
  readonly memoryUsedPercent: number | null;
  readonly totalDiskBytes: number | null;
  readonly usedDiskBytes: number | null;
  readonly availableDiskBytes: number | null;
  readonly diskUsedPercent: number | null;
  readonly anyStale: boolean;
}

export function summarizeFleetResources(
  snapshot: FleetResourcesSnapshot | null | undefined,
): FleetResourcesSummary {
  const machines = snapshot?.machines ?? [];
  let connectedMachines = 0;
  let offlineMachines = 0;
  let attentionMachines = 0;
  let totalRunningAgents = 0;
  let totalWaitingAgents = 0;
  let totalCpuCores = 0;
  let weightedCpuSum = 0;
  let weightedCpuCores = 0;
  let totalMemoryBytes = 0;
  let usedMemoryBytes = 0;
  let availableMemoryBytes = 0;
  let totalDiskBytes = 0;
  let usedDiskBytes = 0;
  let availableDiskBytes = 0;
  let hasDiskSample = false;
  let anyStale = false;

  for (const machine of machines) {
    totalRunningAgents += machine.runningAgents ?? 0;
    totalWaitingAgents += machine.waitingAgents;
    if (machine.resourcesStale) anyStale = true;

    if (machine.status === "connected") {
      connectedMachines += 1;
    } else if (machine.status === "offline") {
      offlineMachines += 1;
    } else {
      attentionMachines += 1;
    }

    // Aggregate capacity totals across live connected machines so offline fallback
    // caches do not distort active fleet capacity.
    if (machine.status !== "connected" || machine.resourcesStale || machine.resources === null)
      continue;
    const res = machine.resources;
    totalCpuCores += res.cpuCount;
    const cpuPercent = getCpuUsedPercent(res);
    if (cpuPercent !== null) {
      const weight = res.cpuCount > 0 ? res.cpuCount : 1;
      weightedCpuSum += cpuPercent * weight;
      weightedCpuCores += weight;
    }

    const memUsed = getMemoryUsedBytes(res);
    if (memUsed !== null) {
      totalMemoryBytes += res.totalMemoryBytes;
      usedMemoryBytes += memUsed;
      availableMemoryBytes += Math.max(0, res.totalMemoryBytes - memUsed);
    }

    const diskUsed = getDiskUsedBytes(res);
    if (res.diskTotalBytes != null && diskUsed !== null) {
      hasDiskSample = true;
      totalDiskBytes += res.diskTotalBytes;
      usedDiskBytes += diskUsed;
      availableDiskBytes += Math.max(0, res.diskTotalBytes - diskUsed);
    }
  }

  return {
    totalMachines: machines.length,
    connectedMachines,
    offlineMachines,
    attentionMachines,
    totalRunningAgents,
    totalWaitingAgents,
    totalCpuCores,
    averageCpuUsagePercent:
      weightedCpuCores > 0 ? clampPercent(weightedCpuSum / weightedCpuCores) : null,
    totalMemoryBytes,
    usedMemoryBytes,
    availableMemoryBytes,
    memoryUsedPercent:
      totalMemoryBytes > 0 ? clampPercent((usedMemoryBytes / totalMemoryBytes) * 100) : null,
    totalDiskBytes: hasDiskSample ? totalDiskBytes : null,
    usedDiskBytes: hasDiskSample ? usedDiskBytes : null,
    availableDiskBytes: hasDiskSample ? availableDiskBytes : null,
    diskUsedPercent:
      hasDiskSample && totalDiskBytes > 0
        ? clampPercent((usedDiskBytes / totalDiskBytes) * 100)
        : null,
    anyStale,
  };
}

type MachineName = Pick<FleetMachineResources, "id" | "label" | "isLocal">;

/** Settings and the environment descriptor are available before the first fleet poll. */
export function fleetMachineRows(
  snapshot: FleetResourcesSnapshot | null,
  localLabel: string,
  linked: Readonly<Record<string, { readonly label: string }>>,
): ReadonlyArray<MachineName | FleetMachineResources> {
  if (snapshot) return sortFleetMachines(snapshot.machines);
  return sortFleetMachines([
    { id: LOCAL_AGENT_MACHINE, label: localLabel, isLocal: true },
    ...Object.entries(linked).map(([id, { label }]) => ({ id, label, isLocal: false })),
  ]);
}

export function sortFleetMachines<T extends MachineName>(
  machines: ReadonlyArray<T>,
): ReadonlyArray<T> {
  return [...machines].sort((a, b) => {
    return (
      Number(b.isLocal) - Number(a.isLocal) ||
      a.label.localeCompare(b.label, undefined, { sensitivity: "base" }) ||
      a.id.localeCompare(b.id)
    );
  });
}

function cores(value: number | null | undefined) {
  return value == null ? "unknown" : `${value / 1000} ${value === 1000 ? "core" : "cores"}`;
}

function memory(value: number | null | undefined) {
  if (value == null) return "unknown";
  if (value === 0) return "0 MiB";
  if (value < 2 ** 20) return "<1 MiB";
  return value < 2 ** 30
    ? `${Math.round(value / 2 ** 20)} MiB`
    : `${(value / 2 ** 30).toFixed(1)} GiB`;
}

/** Presentation only. Stale readings never describe current launch capacity. */
export function machineCapacityLines(machine: FleetMachineResources, now: number, failed = false) {
  if (machine.status !== "connected") return [];
  const sample = machine.resources;
  if (!sample) return ["Capacity unknown"];
  const age = now - sample.sampledAt;
  const native = hasNativeCapacity(sample);
  if (failed || machine.resourcesStale || nativeCapacityExpired(sample, now)) {
    return ["Stale sample · Headroom and agent usage unknown"];
  }
  if (!native && sample.platform !== "linux") return [];
  if (!native) return ["Headroom, limit and agent usage unknown"];
  const lines = [
    `Headroom · ${cores(sample.cpuHeadroomMillicores)} · ${memory(sample.memoryHeadroomBytes)}`,
    `Limit · ${sample.limitingFactor ?? "unknown"} · Updated ${Math.floor(age / 1000)}s ago`,
  ];
  for (const agent of sample.agentUsage ?? []) {
    const label = agent.title ?? agent.threadId;
    const usage =
      agent.cpuMillicores === null &&
      agent.memoryBytes === null &&
      agent.peakCpuMillicores === null &&
      agent.peakMemoryBytes === null
        ? "CPU, memory and peaks unknown"
        : `CPU ${cores(agent.cpuMillicores)} (peak ${cores(agent.peakCpuMillicores)}) · Memory ${memory(agent.memoryBytes)} (peak ${memory(agent.peakMemoryBytes)})`;
    lines.push(`${label} · ${usage}`);
  }
  if (!sample.agentUsage?.length && machine.runningAgents !== 0)
    lines.push("Agent usage and peaks unknown");
  return lines;
}
