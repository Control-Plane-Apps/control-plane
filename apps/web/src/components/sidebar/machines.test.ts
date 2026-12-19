import type { FleetMachineResources } from "@t3tools/contracts";
import { describe, it, expect } from "vite-plus/test";
import { machinesView } from "./machines";

const gib = 1024 ** 3;
const sample = {
  sampledAt: 1,
  cpuUtilization: 1,
  cpuCount: 4,
  availableMemoryBytes: 1,
  totalMemoryBytes: 100,
  platform: "linux",
  arch: "x64",
  diskAvailableBytes: 25 * gib,
};
const host: FleetMachineResources = {
  id: "local",
  label: "Workstation",
  isLocal: true,
  status: "connected",
  enabled: true,
  runningAgents: 1,
  waitingAgents: 0,
  lastSeenAt: null,
  resourcesStale: false,
  resources: sample,
};
function view(...machines: FleetMachineResources[]) {
  return machinesView({ sampledAt: 1, machines }, "Workstation", {}, null);
}
describe("Machines popover", () => {
  it("shows known names before loading, and keeps local first regardless of utilization", () => {
    const loading = machinesView(
      null,
      "Workstation",
      { a: { label: "Alpha" }, b: { label: "Beta" } },
      "This Mac",
    );
    expect(loading.rows.map((r) => r.name)).toEqual(["This Mac", "Alpha", "Beta"]);
    expect(loading.rows[0]?.cpu).toBeNull();
    const peer = { ...host, isLocal: false, id: "a", label: "Alpha" };
    expect(
      view(peer, host, { ...peer, id: "b", label: "Beta", waitingAgents: 1 }).rows.map(
        (r) => r.name,
      ),
    ).toEqual(["Workstation", "Alpha", "Beta"]);
  });
  it("uses real names in a browser and preserves identity for a desktop with no peers", () => {
    expect(view(host).rows.map((r) => r.name)).toEqual(["Workstation"]);
    expect(
      machinesView({ sampledAt: 1, machines: [host] }, "", {}, "This PC").rows[0]?.ariaLabel,
    ).toBe("This PC (Workstation), CPU 100%, memory 99%, disk -, 25 GB free, 1 agent");
    expect(view(host).attention).toBe(false);
  });
  it("warns independently for refusal, disk shortage and waiting", () => {
    const memory = view({ ...host, resources: { ...sample, memoryTight: true } });
    expect(memory.attention).toBe(true);
    expect(memory.rows[0]?.memoryTight).toBe(true);
    const disk = view({ ...host, resources: { ...sample, diskAvailableBytes: 24 * gib } });
    expect(disk.attention).toBe(true);
    expect(disk.rows[0]?.diskLow).toBe(true);
    const waiting = view({ ...host, waitingAgents: 2 });
    expect(waiting.attention).toBe(true);
    expect(waiting.rows[0]?.subtitle).toBe("2 waiting");
    expect(waiting.rows[0]?.ariaLabel).toContain("2 agents waiting");
  });
  it.each([
    ["offline", "Offline"],
    ["needs-relink", "Needs relink"],
    ["incompatible", "Needs update"],
  ] as const)("hides cached values when %s", (status, subtitle) => {
    const offline = view({ ...host, status, waitingAgents: 1, resourcesStale: true });
    expect(offline.rows[0]?.ariaLabel).toBe("Workstation, " + subtitle);
    expect(offline.attention).toBe(false);
  });
  it("keeps other readings when a peer times out or lacks disk data", () => {
    const legacy = { ...host, resources: { ...sample, diskAvailableBytes: null } };
    const result = view(legacy, {
      ...host,
      id: "peer",
      isLocal: false,
      status: "offline",
      resources: null,
    });
    expect(result.rows[0]).toMatchObject({ cpu: 100, memory: 99, io: "-", free: "-" });
    expect(result.rows[1]?.subtitle).toBe("Offline");
  });
  it("retains stale values without stale pressure warnings", () => {
    const result = view({
      ...host,
      resourcesStale: true,
      resources: { ...sample, memoryTight: true },
    });
    expect(result.rows[0]).toMatchObject({ memory: 99, memoryTight: false, stale: true });
    expect(result.attention).toBe(false);
  });
});
