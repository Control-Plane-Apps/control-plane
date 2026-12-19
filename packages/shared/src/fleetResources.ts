import type {
  AgentMachineStatusKind,
  FleetMachineResources,
  FleetResourcesSnapshot,
  HostResourcesSnapshot,
} from "@t3tools/contracts";

export type ResourceMetricKind = "cpu" | "memory" | "disk";
export type ResourcePressureLevel = "normal" | "elevated" | "critical" | "unknown";
export type FleetMachineHealth =
  | "healthy"
  | "elevated"
  | "critical"
  | "offline"
  | "needs-attention";

export const RESOURCE_PRESSURE_THRESHOLDS: Readonly<
  Record<ResourceMetricKind, { readonly elevated: number; readonly critical: number }>
> = {
  cpu: { elevated: 70, critical: 90 },
  memory: { elevated: 75, critical: 90 },
  disk: { elevated: 80, critical: 92 },
};

const PRESSURE_RANK: Readonly<Record<ResourcePressureLevel, number>> = {
  unknown: 0,
  normal: 1,
  elevated: 2,
  critical: 3,
};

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

export function classifyMetricPressure(
  percent: number | null | undefined,
  metric: ResourceMetricKind,
): ResourcePressureLevel {
  if (percent == null || !Number.isFinite(percent)) return "unknown";
  const threshold = RESOURCE_PRESSURE_THRESHOLDS[metric];
  if (percent >= threshold.critical) return "critical";
  if (percent >= threshold.elevated) return "elevated";
  return "normal";
}

export function maxPressureLevel(
  ...levels: ReadonlyArray<ResourcePressureLevel>
): ResourcePressureLevel {
  let highest: ResourcePressureLevel = "unknown";
  for (const level of levels) {
    if (PRESSURE_RANK[level] > PRESSURE_RANK[highest]) {
      highest = level;
    }
  }
  return highest;
}

export function classifyMachineHealth(machine: FleetMachineResources): FleetMachineHealth {
  if (machine.status === "offline") return "offline";
  if (
    machine.status === "needs-relink" ||
    machine.status === "incompatible" ||
    machine.status === "wrong-environment"
  ) {
    return "needs-attention";
  }

  const pressure = maxPressureLevel(
    classifyMetricPressure(getCpuUsedPercent(machine.resources), "cpu"),
    classifyMetricPressure(getMemoryUsedPercent(machine.resources), "memory"),
    classifyMetricPressure(getDiskUsedPercent(machine.resources), "disk"),
  );
  if (pressure === "critical") return "critical";
  if (pressure === "elevated" || machine.waitingAgents > 0) return "elevated";
  return "healthy";
}

/**
 * Format a byte count using 1024-based units (`B`, `KB`, `MB`, `GB`, `TB`),
 * matching the existing resource diagnostics views across web, desktop, and mobile.
 */
export function formatResourceBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return "—";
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
  if (percent == null || !Number.isFinite(percent)) return "—";
  const clamped = Math.min(100, Math.max(0, percent));
  const decimals = options?.decimals ?? 0;
  return `${decimals > 0 ? clamped.toFixed(decimals) : Math.round(clamped)}%`;
}

export function formatCpuSummary(resources: HostResourcesSnapshot | null | undefined): string {
  if (!resources) return "—";
  const cpuPercent = getCpuUsedPercent(resources);
  const cores =
    resources.cpuCount > 0
      ? `${resources.cpuCount} ${resources.cpuCount === 1 ? "core" : "cores"}`
      : null;
  if (cpuPercent !== null && cores) return `${formatResourcePercent(cpuPercent)} · ${cores}`;
  if (cpuPercent !== null) return formatResourcePercent(cpuPercent);
  return cores ?? "—";
}

export function formatMemorySummary(resources: HostResourcesSnapshot | null | undefined): string {
  const used = getMemoryUsedBytes(resources);
  const percent = getMemoryUsedPercent(resources);
  if (!resources || used === null || percent === null) return "—";
  return `${formatResourceBytes(used)} / ${formatResourceBytes(resources.totalMemoryBytes)} (${formatResourcePercent(percent)})`;
}

export function formatDiskSummary(resources: HostResourcesSnapshot | null | undefined): string {
  const used = getDiskUsedBytes(resources);
  const percent = getDiskUsedPercent(resources);
  if (!resources || resources.diskTotalBytes == null || used === null || percent === null) {
    return "—";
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
      return "Update required";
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
  readonly highestPressure: ResourcePressureLevel;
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
  let highestPressure: ResourcePressureLevel = "unknown";
  let anyStale = false;

  for (const machine of machines) {
    totalRunningAgents += machine.runningAgents;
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
    if (machine.status !== "connected" || machine.resources === null) continue;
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

    highestPressure = maxPressureLevel(
      highestPressure,
      classifyMetricPressure(cpuPercent, "cpu"),
      classifyMetricPressure(getMemoryUsedPercent(res), "memory"),
      classifyMetricPressure(getDiskUsedPercent(res), "disk"),
    );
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
    highestPressure,
    anyStale,
  };
}

function machineSortRank(machine: FleetMachineResources): number {
  if (machine.isLocal) return 0;
  if (machine.status === "connected") return 1;
  if (machine.status === "offline") return 3;
  return 2;
}

/** Deterministic UI ordering: local first, then connected, attention, offline; alpha by label. */
export function sortFleetMachines(
  machines: ReadonlyArray<FleetMachineResources>,
): ReadonlyArray<FleetMachineResources> {
  return [...machines].sort((a, b) => {
    const rankDelta = machineSortRank(a) - machineSortRank(b);
    if (rankDelta !== 0) return rankDelta;
    return a.label.localeCompare(b.label, undefined, { sensitivity: "base" });
  });
}
