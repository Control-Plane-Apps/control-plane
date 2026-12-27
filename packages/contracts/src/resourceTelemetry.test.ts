import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  FleetMachineResources,
  FleetResourcesInput,
  FleetResourcesSnapshot,
  HostResourcesSnapshot,
} from "./resourceTelemetry.ts";

const decodeHostResources = Schema.decodeUnknownSync(HostResourcesSnapshot);
const decodeHostResourcesExit = Schema.decodeExit(HostResourcesSnapshot);
const decodeFleetInput = Schema.decodeSync(FleetResourcesInput);
const decodeFleetSnapshot = Schema.decodeSync(FleetResourcesSnapshot);
const isFleetMachine = Schema.is(FleetMachineResources);

describe("HostResourcesSnapshot", () => {
  it("preserves zeroes and unknown agent counters without exposing cgroup paths", () => {
    const agent = {
      threadId: "work",
      cpuMillicores: null,
      peakCpuMillicores: null,
      memoryBytes: 0,
      peakMemoryBytes: 42,
    };
    const snapshot = {
      sampledAt: 1,
      cpuUtilization: null,
      cpuCount: 8,
      availableMemoryBytes: 1,
      totalMemoryBytes: 2,
      limitingFactor: "CPU",
      memoryHeadroomBytes: 0,
      cpuHeadroomMillicores: null,
      agentUsage: [agent],
    };
    expect(
      decodeHostResources({
        ...snapshot,
        agentUsage: [{ ...agent, path: "private" }],
      }),
    ).toEqual(snapshot);
    expect(() =>
      decodeHostResources({ ...snapshot, agentUsage: [{ ...agent, memoryBytes: -1 }] }),
    ).toThrow();
  });
  it("decodes legacy payloads that omit disk, disk I/O, memoryTight, and platform fields", () => {
    const decoded = decodeHostResources({
      sampledAt: 1_700_000_000_000,
      cpuUtilization: 0.42,
      cpuCount: 8,
      availableMemoryBytes: 8_000_000_000,
      totalMemoryBytes: 16_000_000_000,
    });

    expect(decoded.cpuUtilization).toBe(0.42);
    expect(decoded.platform).toBeUndefined();
    expect(decoded.arch).toBeUndefined();
    expect(decoded.diskTotalBytes).toBeUndefined();
    expect(decoded.diskAvailableBytes).toBeUndefined();
    expect(decoded.diskUsedPercent).toBeUndefined();
    expect(decoded.diskMount).toBeUndefined();
    expect(decoded.diskIoBytesPerSecond).toBeUndefined();
    expect(decoded.memoryTight).toBeUndefined();
  });

  it("decodes extended payloads with platform, arch, disk stats, disk I/O, and memoryTight", () => {
    const decoded = decodeHostResources({
      sampledAt: 1_700_000_000_000,
      cpuUtilization: 0.35,
      cpuCount: 16,
      availableMemoryBytes: 24_000_000_000,
      totalMemoryBytes: 64_000_000_000,
      platform: "linux",
      arch: "x64",
      diskTotalBytes: 1_000_000_000_000,
      diskAvailableBytes: 400_000_000_000,
      diskUsedPercent: 60,
      diskMount: "/",
      diskIoBytesPerSecond: 14_680_064,
      memoryTight: true,
    });

    expect(decoded.platform).toBe("linux");
    expect(decoded.arch).toBe("x64");
    expect(decoded.diskTotalBytes).toBe(1_000_000_000_000);
    expect(decoded.diskAvailableBytes).toBe(400_000_000_000);
    expect(decoded.diskUsedPercent).toBe(60);
    expect(decoded.diskMount).toBe("/");
    expect(decoded.diskIoBytesPerSecond).toBe(14_680_064);
    expect(decoded.memoryTight).toBe(true);
  });

  it("allows null disk and disk I/O fields when sampling fails on a host", () => {
    const decoded = decodeHostResources({
      sampledAt: 1_700_000_000_000,
      cpuUtilization: null,
      cpuCount: 4,
      availableMemoryBytes: 2_000_000_000,
      totalMemoryBytes: 8_000_000_000,
      platform: "darwin",
      arch: "arm64",
      diskTotalBytes: null,
      diskAvailableBytes: null,
      diskUsedPercent: null,
      diskMount: null,
      diskIoBytesPerSecond: null,
      memoryTight: false,
    });

    expect(decoded.diskTotalBytes).toBeNull();
    expect(decoded.diskAvailableBytes).toBeNull();
    expect(decoded.diskUsedPercent).toBeNull();
    expect(decoded.diskMount).toBeNull();
    expect(decoded.diskIoBytesPerSecond).toBeNull();
    expect(decoded.memoryTight).toBe(false);
  });

  it("rejects out-of-range diskUsedPercent and negative diskIoBytesPerSecond values", () => {
    const over = decodeHostResourcesExit({
      sampledAt: 1_700_000_000_000,
      cpuUtilization: 0.2,
      cpuCount: 4,
      availableMemoryBytes: 2_000_000_000,
      totalMemoryBytes: 8_000_000_000,
      diskUsedPercent: 101,
    });
    expect(Exit.isFailure(over)).toBe(true);

    const negativeIo = decodeHostResourcesExit({
      sampledAt: 1_700_000_000_000,
      cpuUtilization: 0.2,
      cpuCount: 4,
      availableMemoryBytes: 2_000_000_000,
      totalMemoryBytes: 8_000_000_000,
      diskIoBytesPerSecond: -1,
    });
    expect(Exit.isFailure(negativeIo)).toBe(true);
  });
});

describe("FleetResourcesSnapshot", () => {
  it("decodes FleetResourcesInput with and without fresh", () => {
    expect(decodeFleetInput({})).toEqual({});
    expect(decodeFleetInput({ fresh: true })).toEqual({ fresh: true });
  });

  it("decodes mixed online and offline machines", () => {
    const snapshot = decodeFleetSnapshot({
      sampledAt: 1_700_000_005_000,
      machines: [
        {
          id: "local",
          environmentId: "env-local",
          label: "Mac Mini",
          isLocal: true,
          enabled: true,
          status: "connected",
          statusDetail: null,
          resources: {
            sampledAt: 1_700_000_005_000,
            cpuUtilization: 0.25,
            cpuCount: 10,
            availableMemoryBytes: 12_000_000_000,
            totalMemoryBytes: 32_000_000_000,
            platform: "darwin",
            arch: "arm64",
            diskTotalBytes: 500_000_000_000,
            diskAvailableBytes: 250_000_000_000,
            diskUsedPercent: 50,
            diskMount: "/",
            diskIoBytesPerSecond: 430_080,
            memoryTight: false,
          },
          resourcesStale: false,
          lastSeenAt: "2026-01-01T00:00:00.000Z",
          runningAgents: 2,
          waitingAgents: 0,
        },
        {
          id: "env-office-1",
          environmentId: "env-office-1",
          label: "Office-1",
          isLocal: false,
          enabled: true,
          status: "offline",
          statusDetail: "Could not reach Office-1.",
          resources: null,
          resourcesStale: true,
          lastSeenAt: null,
          runningAgents: 0,
          waitingAgents: 1,
        },
      ],
    });

    expect(snapshot.machines).toHaveLength(2);
    expect(isFleetMachine(snapshot.machines[0])).toBe(true);
    expect(snapshot.machines[1]?.status).toBe("offline");
    expect(snapshot.machines[1]?.resources).toBeNull();
  });
});
