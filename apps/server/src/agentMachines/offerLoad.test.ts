import { describe, expect, it } from "@effect/vitest";

import type { HostMemory } from "./launchCheck.ts";
import { STALE_MS, cpuBusyFrom, makeOfferLoadReader, smooth } from "./offerLoad.ts";

const GiB = 1024 ** 3;

const linux = (
  at: number,
  reading: { cpu?: number | null; io?: number | null; available?: number; incomplete?: boolean },
) =>
  ({
    kind: "linux",
    totalBytes: 64 * GiB,
    availableBytes: reading.available ?? 40 * GiB,
    linuxMarginBytes: 8 * GiB,
    pressure: "normal",
    swapBytesPerSecond: 0,
    linuxSample: {
      sampledAt: at,
      incompleteInterval: reading.incomplete ?? false,
      cpuUtilization: reading.cpu ?? null,
      ioWaitUtilization: reading.io ?? null,
    },
  }) as unknown as HostMemory;

const reader = (readings: HostMemory[]) => {
  let index = 0;
  return makeOfferLoadReader({
    readMemory: () => {
      const next = readings[index++];
      return next ? Promise.resolve(next) : Promise.reject(new Error("unavailable"));
    },
    diskFreeGiB: () => Promise.resolve(500),
  });
};

describe("offer load readings", () => {
  it("smooths over time and drops a stale or out-of-order value", () => {
    const first = smooth(undefined, 1, 0);
    expect(first.value).toBe(1);
    expect(smooth(first, 0, 1_000).value).toBeGreaterThan(0.9);
    expect(smooth(first, 0, 600_000).value).toBe(0);
    expect(smooth(first, 0, STALE_MS + 1).value).toBe(0);
    expect(smooth(first, 0, -1).value).toBe(0);
  });

  it("reads Linux CPU, I/O wait and spare memory from the launch check sample", async () => {
    const read = reader([linux(1_000, { cpu: 0.25, io: 0.1, available: 40 * GiB })]);
    expect(await read("linux", "/")).toEqual({
      cpuBusy: 0.25,
      ioSome: 10,
      headroomGiB: 32,
      diskFreeGiB: 500,
    });
  });

  it("a brief spike moves the smoothed reading little, a sustained change follows", async () => {
    const read = reader([
      linux(0, { cpu: 0.1, io: 0, available: 40 * GiB }),
      linux(2_000, { cpu: 1, io: 0.9, available: 12 * GiB }),
      linux(600_000, { cpu: 1, io: 0.9, available: 12 * GiB }),
    ]);
    await read("linux", "/");
    const spike = await read("linux", "/");
    expect(spike.cpuBusy).toBeLessThan(0.2);
    expect(spike.ioSome).toBeLessThan(10);
    expect(spike.headroomGiB).toBeGreaterThan(30);
    const sustained = await read("linux", "/");
    expect(sustained.cpuBusy).toBeCloseTo(1, 3);
    expect(sustained.headroomGiB).toBeCloseTo(4, 3);
  });

  it("missing, incomplete or invalid readings are omitted, never replaced by old values", async () => {
    const read = reader([
      linux(0, { cpu: 0.5, io: 0.5 }),
      linux(1_000, { cpu: 0.5, io: 0.5, incomplete: true }),
      linux(2_000, { cpu: Number.NaN, io: 2 }),
    ]);
    await read("linux", "/");
    const incomplete = await read("linux", "/");
    expect(incomplete).not.toHaveProperty("cpuBusy");
    expect(incomplete).not.toHaveProperty("ioSome");
    expect(await read("linux", "/")).toEqual({ headroomGiB: 32, diskFreeGiB: 500 });
    expect(await read("linux", "/")).toEqual({ diskFreeGiB: 500 });
  });

  it("refuses memory headroom under pressure or swapping", async () => {
    const pressured = { ...linux(0, {}), pressure: "warn" } as unknown as HostMemory;
    expect(await reader([pressured])("linux", "/")).toMatchObject({ headroomGiB: 0 });
  });

  it("keeps the Mac 5 minute load per core and sends nothing for Windows CPU", async () => {
    const sources = {
      loadavg: () => [28, 7, 1],
      cores: () => 28,
      diskFreeGiB: () => Promise.resolve(undefined),
    };
    expect(await makeOfferLoadReader(sources)("darwin", "/")).toEqual({ cpuBusy: 0.25 });
    expect(await makeOfferLoadReader(sources)("win32", "/")).toEqual({});
    expect(cpuBusyFrom([1, Number.NaN, 1], 4)).toBeUndefined();
    expect(cpuBusyFrom([1, 1, 1], 0)).toBeUndefined();
  });
});
