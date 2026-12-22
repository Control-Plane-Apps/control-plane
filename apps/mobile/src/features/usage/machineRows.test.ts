import type { FleetMachineResources } from "@cp/contracts";
import {
  fleetMachineRows,
  hasFleetAttention,
  DISK_FREE_LOW_BYTES,
} from "@cp/shared/fleetResources";
import { describe, it, expect } from "vite-plus/test";
import { fleetDisplay, machineRow } from "./machineRows";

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
    expect(machineRow(rows[0]!, false, 1).accessibilityLabel).toBe("Studio, Loading");
    expect(fleetMachineRows({ sampledAt: 1, machines: [local] }, "", {})).toEqual([local]);
    expect(machineRow(local, false, 1).accessibilityLabel).toBe(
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
    expect(machineRow(tight, false, 1)).toMatchObject({
      memoryWarning: true,
      diskWarning: false,
    });
    expect(machineRow(low, false, 1)).toMatchObject({
      memoryWarning: false,
      diskWarning: true,
    });
    expect(machineRow(waiting, false, 1).detail).toBe("2 waiting");
    expect(machineRow(waiting, false, 1).accessibilityLabel).toContain("2 agents waiting");
  });
  it("hides stale numbers for timed out, incompatible and unlinked peers", () => {
    for (const [status, label] of [
      ["offline", "Offline"],
      ["needs-relink", "Needs relink"],
      ["incompatible", "Needs update"],
    ] as const) {
      expect(machineRow({ ...local, status, resourcesStale: true }, false, 1)).toMatchObject({
        accessibilityLabel: "Studio, " + label,
        cpu: null,
        memory: null,
        disk: "-",
      });
    }
  });
  it("keeps missing readings distinct from zero on older peers", () => {
    const { diskAvailableBytes: _, ...old } = resources;
    expect(
      machineRow(
        { ...local, resources: { ...old, cpuUtilization: null }, runningAgents: null },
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
    1000,
  );
  expect(row.accessibilityLabel).toContain("Headroom · 0 cores · unknown");
  expect(row.accessibilityLabel).toContain("Agent usage and peaks unknown");
});

it("does not announce cached capacity as current after a failed poll", () => {
  const row = machineRow(
    { ...local, resources: { ...resources, sampledAt: 1000, limitingFactor: "CPU" } },
    true,
    1000,
  );
  expect(row).toMatchObject({ cpu: 100, memory: 94, disk: "25 GB" });
  expect(row.accessibilityLabel).toContain("Out of date");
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
  expect(machineRow(machine, false, 6000)).toMatchObject({
    memoryWarning: true,
    diskWarning: true,
  });
  expect(machineRow(machine, false, 6001)).toMatchObject({
    memoryWarning: false,
    diskWarning: false,
    waiting: true,
  });
});

it("separates initial failure, reconnect, a different environment and recovery", () => {
  const snapshot = { sampledAt: 1, machines: [local] };
  const previous = { environmentId: "studio", snapshot };
  expect(fleetDisplay("studio", null, true, null)).toEqual({
    snapshot: null,
    notice: "Couldn’t load the machine list.",
  });
  for (const current of [null, snapshot, { ...snapshot, sampledAt: 0, machines: [] }]) {
    expect(fleetDisplay("studio", current, true, previous)).toEqual({
      snapshot,
      notice: "Machine readings are out of date.",
    });
  }
  expect(fleetDisplay("studio", null, false, previous).notice).toContain("out of date");
  expect(fleetDisplay("office", null, true, previous).snapshot).toBeNull();
  expect(fleetDisplay("office", null, false, previous)).toEqual({ snapshot: null, notice: null });
  const recovered = { ...snapshot, sampledAt: 2, machines: [] };
  expect(fleetDisplay("studio", recovered, false, previous)).toEqual({
    snapshot: recovered,
    notice: null,
  });
});
