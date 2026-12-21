import type { FleetMachineResources, FleetResourcesSnapshot } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  fleetMachineRows,
  formatDiskIoRate,
  formatDiskFree,
  DISK_FREE_LOW_BYTES,
  isMachineTight,
  nextCapacityExpiry,
  watchCapacityClock,
  hasFleetAttention,
  formatCpuSummary,
  formatDiskSummary,
  formatMachineStatusLabel,
  formatMemorySummary,
  formatPlatformLabel,
  formatRelativeSeenAt,
  formatResourceBytes,
  formatResourcePercent,
  getCpuUsedPercent,
  getDiskUsedPercent,
  getMemoryUsedPercent,
  sortFleetMachines,
  summarizeFleetResources,
} from "./fleetResources.ts";

const GIB = 1024 ** 3;

function makeMachine(overrides: Partial<FleetMachineResources> = {}): FleetMachineResources {
  return {
    id: "local",
    environmentId: "env-local",
    label: "Mac Mini",
    isLocal: true,
    enabled: true,
    status: "connected",
    statusDetail: null,
    resources: {
      sampledAt: 1_700_000_000_000,
      cpuUtilization: 0.4,
      cpuCount: 8,
      availableMemoryBytes: 16 * GIB,
      totalMemoryBytes: 32 * GIB,
      platform: "darwin",
      arch: "arm64",
      diskTotalBytes: 500 * GIB,
      diskAvailableBytes: 200 * GIB,
      diskUsedPercent: 60,
      diskMount: "/",
    },
    resourcesStale: false,
    lastSeenAt: "2026-01-01T00:00:00.000Z",
    runningAgents: 2,
    waitingAgents: 0,
    ...overrides,
  };
}

describe("fleetResources formatting helpers", () => {
  it("formats bytes cleanly across units and null values", () => {
    expect(formatResourceBytes(null)).toBe("-");
    expect(formatResourceBytes(undefined)).toBe("-");
    expect(formatResourceBytes(-1)).toBe("-");
    expect(formatResourceBytes(512)).toBe("512 B");
    expect(formatResourceBytes(1536)).toBe("1.50 KB");
    expect(formatResourceBytes(32 * GIB)).toBe("32.0 GB");
    expect(formatResourceBytes(512 * GIB)).toBe("512 GB");
    expect(formatResourceBytes(2 * 1024 ** 4)).toBe("2.00 TB");
  });

  it("formats percentages, platform labels, statuses, and summaries", () => {
    const machine = makeMachine();
    expect(formatResourcePercent(null)).toBe("-");
    expect(formatResourcePercent(42.4)).toBe("42%");
    expect(formatResourcePercent(42.4, { decimals: 1 })).toBe("42.4%");
    expect(formatCpuSummary(machine.resources)).toBe("40% · 8 cores");
    expect(formatMemorySummary(machine.resources)).toBe("16.0 GB / 32.0 GB (50%)");
    expect(formatDiskSummary(machine.resources)).toBe("300 GB / 500 GB (60%)");
    expect(formatPlatformLabel("darwin", "arm64")).toBe("macOS arm64");
    expect(formatPlatformLabel("linux", "x64")).toBe("Linux x64");
    expect(formatPlatformLabel("win32", "x64")).toBe("Windows x64");
    expect(formatMachineStatusLabel("needs-relink")).toBe("Needs relink");
    expect(formatMachineStatusLabel("incompatible")).toBe("Needs update");
  });

  it("formats relative last-seen timestamps deterministically", () => {
    const base = Date.parse("2026-01-01T12:00:00.000Z");
    expect(formatRelativeSeenAt(null, base)).toBe("Never");
    expect(formatRelativeSeenAt("2026-01-01T11:59:55.000Z", base)).toBe("Just now");
    expect(formatRelativeSeenAt("2026-01-01T11:59:30.000Z", base)).toBe("30s ago");
    expect(formatRelativeSeenAt("2026-01-01T11:55:00.000Z", base)).toBe("5m ago");
    expect(formatRelativeSeenAt("2026-01-01T09:00:00.000Z", base)).toBe("3h ago");
    expect(formatRelativeSeenAt("2025-12-30T12:00:00.000Z", base)).toBe("2d ago");
  });

  it("computes disk percent from bytes when diskUsedPercent is omitted", () => {
    expect(
      getDiskUsedPercent({
        sampledAt: 1,
        cpuUtilization: null,
        cpuCount: 4,
        availableMemoryBytes: 4 * GIB,
        totalMemoryBytes: 8 * GIB,
        diskTotalBytes: 100 * GIB,
        diskAvailableBytes: 25 * GIB,
      }),
    ).toBe(75);
    expect(getCpuUsedPercent(null)).toBeNull();
    expect(getMemoryUsedPercent(null)).toBeNull();
  });
});

// The sample timestamp used by makeMachine, so native readings are never expired.
const NOW = 1_700_000_000_000;

describe("fleetResources pressure, health, summary, and sorting", () => {
  it("uses launch pressure and free space, ignoring utilization and stale samples", () => {
    const resources = {
      ...makeMachine().resources!,
      cpuUtilization: 1,
      diskUsedPercent: 99,
      availableMemoryBytes: 0,
      diskAvailableBytes: DISK_FREE_LOW_BYTES,
    };
    const busy = makeMachine({ resources });
    const low = makeMachine({
      resources: { ...resources, diskAvailableBytes: DISK_FREE_LOW_BYTES - 1 },
    });
    expect(isMachineTight(busy, NOW)).toBe(false);
    expect(isMachineTight(low, NOW)).toBe(true);
    expect(isMachineTight({ ...low, resourcesStale: true }, NOW)).toBe(false);
    expect(
      isMachineTight(makeMachine({ resources: { ...resources, memoryTight: true } }), NOW),
    ).toBe(true);
    expect(hasFleetAttention({ sampledAt: 0, machines: [busy] }, NOW)).toBe(false);
    expect(hasFleetAttention({ sampledAt: 0, machines: [low] }, NOW)).toBe(true);
    expect(
      hasFleetAttention({ sampledAt: 0, machines: [makeMachine({ waitingAgents: 1 })] }, NOW),
    ).toBe(true);
    expect(
      hasFleetAttention({ sampledAt: 0, machines: [{ ...low, status: "offline" }] }, NOW),
    ).toBe(false);
    expect(formatDiskIoRate(14 * 1024 ** 2)).toBe("14 MB/s");
    expect(formatDiskIoRate(null)).toBe("-");
    expect(formatDiskIoRate(1024)).toBe("1 KB/s");
    expect(formatDiskFree(16 * GIB)).toBe("16 GB");
  });

  it("summarizes fleet capacity across connected machines without double-counting offline fallbacks", () => {
    const snapshot: FleetResourcesSnapshot = {
      sampledAt: 1_700_000_000_000,
      machines: [
        makeMachine({
          id: "local",
          label: "Mac Mini",
          runningAgents: 2,
          waitingAgents: 0,
        }),
        makeMachine({
          id: "env-office-1",
          environmentId: "env-office-1",
          label: "Office-1",
          isLocal: false,
          runningAgents: 3,
          waitingAgents: 1,
          resources: {
            sampledAt: 1_700_000_000_000,
            cpuUtilization: 0.8,
            cpuCount: 16,
            availableMemoryBytes: 8 * GIB,
            totalMemoryBytes: 64 * GIB,
            platform: "linux",
            arch: "x64",
            diskTotalBytes: 1_000 * GIB,
            diskAvailableBytes: 500 * GIB,
            diskUsedPercent: 50,
            diskMount: "/",
          },
        }),
        makeMachine({
          id: "env-offline",
          environmentId: "env-offline",
          label: "Dormant-Box",
          isLocal: false,
          status: "offline",
          resourcesStale: true,
          runningAgents: 0,
          waitingAgents: 2,
        }),
      ],
    };

    const summary = summarizeFleetResources(snapshot);
    expect(summary.totalMachines).toBe(3);
    expect(summary.connectedMachines).toBe(2);
    expect(summary.offlineMachines).toBe(1);
    expect(summary.attentionMachines).toBe(0);
    expect(summary.totalRunningAgents).toBe(5);
    expect(summary.totalWaitingAgents).toBe(3);
    expect(summary.totalCpuCores).toBe(24);
    // Core-weighted average: (40*8 + 80*16) / 24 = 1600 / 24 = 66.7%
    expect(summary.averageCpuUsagePercent).toBe(66.7);
    expect(summary.totalMemoryBytes).toBe(96 * GIB);
    expect(summary.usedMemoryBytes).toBe(72 * GIB);
    expect(summary.memoryUsedPercent).toBe(75);
    expect(summary.totalDiskBytes).toBe(1_500 * GIB);
    expect(summary.usedDiskBytes).toBe(800 * GIB);

    expect(summary.anyStale).toBe(true);
  });

  it("shows known names before the first sample and keeps the previous readings during refresh", () => {
    const rows = fleetMachineRows(null, "Home", { b: { label: "Zeta" }, a: { label: "Alpha" } });
    expect(rows.map((row) => row.label)).toEqual(["Home", "Alpha", "Zeta"]);
    expect(rows.every((row) => !("resources" in row))).toBe(true);
    const machine = makeMachine();
    expect(fleetMachineRows({ sampledAt: 1, machines: [machine] }, "Home", {})).toEqual([machine]);
  });

  it("sorts machines with local first, then label and id regardless of status", () => {
    const sorted = sortFleetMachines([
      makeMachine({ id: "off-b", label: "Alpha", isLocal: false, status: "offline" }),
      makeMachine({ id: "conn-b", label: "Office-2", isLocal: false, status: "connected" }),
      makeMachine({ id: "attn-a", label: "Beta", isLocal: false, status: "needs-relink" }),
      makeMachine({ id: "local", label: "Local", isLocal: true, status: "connected" }),
      makeMachine({ id: "conn-a", label: "Alpha", isLocal: false, status: "connected" }),
    ]);

    expect(sorted.map((m) => m.id)).toEqual(["local", "conn-a", "off-b", "attn-a", "conn-b"]);
  });
});

it("schedules only the next connected native expiration between polls", () => {
  const host = makeMachine();
  const native = (sampledAt: number) =>
    makeMachine({
      resources: { ...host.resources!, platform: "linux", sampledAt, memoryHeadroomBytes: 1 },
    });
  const snapshot = {
    sampledAt: 1000,
    machines: [host, native(1000), native(500), { ...native(100), resourcesStale: true }],
  };
  expect(nextCapacityExpiry(snapshot, 1000)).toBe(5501);
  expect(nextCapacityExpiry(snapshot, 5501)).toBe(6001);
  expect(nextCapacityExpiry(snapshot, 6001)).toBeNull();
});

it("hands out a clock snapshot that advances only at each displayed expiry", () => {
  const host = makeMachine();
  const native = (sampledAt: number) =>
    makeMachine({
      resources: {
        ...host.resources!,
        platform: "linux",
        sampledAt,
        memoryHeadroomBytes: 0,
        memoryTight: true,
      },
    });
  const snapshot = { sampledAt: 1000, machines: [native(1000), native(500)] };
  let clock = 1000;
  const ticks: number[] = [];
  let pending: { run: () => void; delayMs: number } | null = null;
  const watch = () =>
    watchCapacityClock(
      snapshot,
      (now) => ticks.push(now),
      () => clock,
      (run, delayMs) => {
        pending = { run, delayMs };
        return () => (pending = null);
      },
    );
  watch();
  const fire = (lateMs = 0) => {
    const next = pending!;
    pending = null;
    clock += next.delayMs + lateMs;
    next.run();
  };
  expect(ticks).toEqual([1000]);
  expect(hasFleetAttention(snapshot, ticks.at(-1)!)).toBe(true);
  fire();
  expect(ticks).toEqual([1000, 5501]);
  expect(hasFleetAttention(snapshot, ticks.at(-1)!)).toBe(true);
  // A late timer still lands past the last expiry and then stops scheduling.
  fire(30);
  expect(ticks).toEqual([1000, 5501, 6031]);
  expect(hasFleetAttention(snapshot, ticks.at(-1)!)).toBe(false);
  expect(pending).toBeNull();

  // Unmounting or a new snapshot cancels the pending expiry.
  clock = 1000;
  const cancel = watch();
  expect(pending).not.toBeNull();
  cancel();
  expect(pending).toBeNull();
});
