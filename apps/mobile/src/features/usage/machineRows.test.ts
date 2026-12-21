import type { FleetMachineResources } from "@t3tools/contracts";
import {
  fleetMachineRows,
  hasFleetAttention,
  DISK_FREE_LOW_BYTES,
} from "@t3tools/shared/fleetResources";
import { describe, it, expect } from "vite-plus/test";
import { machineRow } from "./machineRows";

const resources = {
  sampledAt: 1,
  cpuUtilization: 1,
  cpuCount: 8,
  totalMemoryBytes: 100,
  availableMemoryBytes: 6,
  platform: "darwin",
  arch: "arm64",
  diskAvailableBytes: DISK_FREE_LOW_BYTES,
};
const local: FleetMachineResources = {
  id: "local",
  label: "Studio",
  isLocal: true,
  status: "connected",
  enabled: true,
  resources,
  resourcesStale: false,
  runningAgents: 1,
  waitingAgents: 0,
  lastSeenAt: null,
};
describe("iPhone fleet rows", () => {
  it("keeps the connected host first and the same names while filling in readings", () => {
    const rows = fleetMachineRows(null, "Studio", { b: { label: "Beta" }, a: { label: "Alpha" } });
    expect(rows.map((r) => r.label)).toEqual(["Studio", "Alpha", "Beta"]);
    expect(machineRow(rows[0]!, false, false, 1).accessibilityLabel).toBe("Studio, Loading");
    expect(fleetMachineRows({ sampledAt: 1, machines: [local] }, "", {})).toEqual([local]);
    expect(machineRow(local, false, false, 1).accessibilityLabel).toBe(
      "Studio, CPU 100%, memory 94%, 25 GB free, 1 agent",
    );
    expect(hasFleetAttention({ sampledAt: 1, machines: [local] }, 1)).toBe(false);
  });
  it("distinguishes launch refusal, disk shortage and waiting from high utilization", () => {
    const tight = { ...local, resources: { ...resources, memoryTight: true } };
    const low = {
      ...local,
      resources: { ...resources, diskAvailableBytes: DISK_FREE_LOW_BYTES - 1 },
    };
    const waiting = { ...local, waitingAgents: 2 };
    for (const machine of [tight, low, waiting])
      expect(hasFleetAttention({ sampledAt: 1, machines: [machine] }, 1)).toBe(true);
    expect(machineRow(tight, false, false, 1)).toMatchObject({
      memoryWarning: true,
      diskWarning: false,
    });
    expect(machineRow(low, false, false, 1)).toMatchObject({
      memoryWarning: false,
      diskWarning: true,
    });
    expect(machineRow(waiting, false, false, 1).detail).toBe("2 waiting");
    expect(machineRow(waiting, false, false, 1).accessibilityLabel).toContain("2 agents waiting");
  });
  it("hides stale numbers for timed out, incompatible and unlinked peers", () => {
    for (const [status, label] of [
      ["offline", "Offline"],
      ["needs-relink", "Needs relink"],
      ["incompatible", "Needs update"],
    ] as const) {
      expect(machineRow({ ...local, status, resourcesStale: true }, false, false, 1)).toMatchObject(
        {
          accessibilityLabel: "Studio, " + label,
          cpu: null,
          memory: null,
          disk: "-",
        },
      );
    }
  });
  it("keeps missing readings distinct from zero on older peers", () => {
    const { diskAvailableBytes: _, ...old } = resources;
    expect(
      machineRow(
        { ...local, resources: { ...old, cpuUtilization: null }, runningAgents: null },
        false,
        false,
        1,
      ),
    ).toMatchObject({ cpu: null, memory: 94, disk: "-", detail: "-" });
  });
});

it("announces measured Linux capacity and missing per-agent counters", () => {
  const row = machineRow(
    {
      ...local,
      resources: {
        ...resources,
        platform: "linux",
        sampledAt: 1000,
        limitingFactor: "CPU",
        cpuHeadroomMillicores: 0,
      },
    },
    false,
    false,
    1000,
  );
  expect(row.accessibilityLabel).toContain("Headroom · 0 cores · unknown");
  expect(row.accessibilityLabel).toContain("Agent usage and peaks unknown");
});

it("does not announce cached capacity as current after a failed poll", () => {
  const row = machineRow(
    { ...local, resources: { ...resources, sampledAt: 1000, limitingFactor: "CPU" } },
    false,
    true,
    1000,
  );
  expect(row.cpu).toBeNull();
  expect(row.accessibilityLabel).toContain("Stale sample");
  expect(row.accessibilityLabel).not.toContain("Limit · CPU");
});

it("expires native resource warnings without expiring the waiting count", () => {
  const machine = {
    ...local,
    waitingAgents: 1,
    resources: {
      ...resources,
      platform: "linux",
      sampledAt: 1000,
      memoryHeadroomBytes: 0,
      memoryTight: true,
      diskAvailableBytes: 1,
    },
  };
  expect(machineRow(machine, false, false, 6000)).toMatchObject({
    memoryWarning: true,
    diskWarning: true,
  });
  expect(machineRow(machine, false, false, 6001)).toMatchObject({
    memoryWarning: false,
    diskWarning: false,
    waiting: true,
  });
});
