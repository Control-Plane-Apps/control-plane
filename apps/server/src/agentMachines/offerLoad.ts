// @effect-diagnostics nodeBuiltinImport:off - os.loadavg and fs.statfs have no Effect equivalent.
/**
 * Smoothed load readings a destination adds to its placement offer. Read fresh
 * on every offer from the same sources as the Machines view (the Linux
 * sampler's /proc/stat CPU and I/O wait, MemAvailable and cgroup headroom via
 * the launch check, statfs), independent of any UI. Each field fails open to
 * missing. No system-wide memory PSI, no agent counts or estimates.
 *
 * @module offerLoad
 */
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import type { OfferLoad } from "./admission.ts";
import { decideLaunch, readHostMemory, type HostMemory } from "./launchCheck.ts";

/** Smoothing time constant: a reading this old carries about a third of its weight. */
export const SMOOTHING_MS = 60_000;
/** A smoothed value this old is dropped; the fresh reading replaces it. */
export const STALE_MS = 5 * 60_000;

export type Smoothed = { readonly at: number; readonly value: number };

/**
 * Time-weighted moving average. A first, stale or out-of-order previous
 * value yields the fresh reading unchanged.
 */
export function smooth(previous: Smoothed | undefined, value: number, at: number): Smoothed {
  const dt = previous ? at - previous.at : Number.NaN;
  if (!previous || !(dt >= 0) || dt > STALE_MS) return { at, value };
  const weight = 1 - Math.exp(-dt / SMOOTHING_MS);
  return { at, value: previous.value + (value - previous.value) * weight };
}

const unit = (value: number | null | undefined) =>
  value !== null && value !== undefined && Number.isFinite(value) && value >= 0 && value <= 1
    ? value
    : undefined;

/** 5 minute load average per core, so a short burst barely moves it. */
export function cpuBusyFrom(loadavg: readonly number[], cores: number): number | undefined {
  const five = loadavg[1];
  return cores > 0 && five !== undefined && Number.isFinite(five) && five >= 0
    ? five / cores
    : undefined;
}

/** Instant Linux readings from one launch check sample; invalid fields are omitted. */
export function linuxReadings(memory: HostMemory): {
  at?: number;
  cpu?: number;
  io?: number;
  headroomGiB?: number;
} {
  const sample = memory.linuxSample;
  const decision = decideLaunch(memory, "this machine");
  const spare = decision.ok ? decision.spareBytes : 0;
  const headroomGiB =
    spare !== undefined && Number.isFinite(spare) ? Math.max(spare, 0) / 1024 ** 3 : undefined;
  if (!sample || !Number.isFinite(sample.sampledAt))
    return headroomGiB === undefined ? {} : { headroomGiB };
  // An interval too short or reset gives no trustworthy CPU or I/O share.
  const counters = !sample.incompleteInterval;
  const cpu = counters ? unit(sample.cpuUtilization) : undefined;
  const io = counters ? unit(sample.ioWaitUtilization) : undefined;
  return {
    at: sample.sampledAt,
    ...(cpu === undefined ? {} : { cpu }),
    ...(io === undefined ? {} : { io }),
    ...(headroomGiB === undefined ? {} : { headroomGiB }),
  };
}

export interface OfferLoadSources {
  readonly readMemory?: (platform: NodeJS.Platform) => Promise<HostMemory>;
  readonly loadavg?: () => readonly number[];
  readonly cores?: () => number;
  readonly diskFreeGiB?: (path: string) => Promise<number | undefined>;
  readonly now?: () => number;
}

const statfsFreeGiB = (path: string) =>
  NodeFSP.statfs(path).then(
    (stats) => (Number(stats.bavail) * Number(stats.bsize)) / 1024 ** 3,
    () => undefined,
  );

/** One reader per process keeps the smoothing state between offers. */
export function makeOfferLoadReader(sources: OfferLoadSources = {}) {
  const readMemory = sources.readMemory ?? readHostMemory;
  const now = sources.now ?? Date.now;
  let cpu: Smoothed | undefined;
  let io: Smoothed | undefined;
  let headroom: Smoothed | undefined;

  return async (
    platform: NodeJS.Platform,
    diskPath: string = NodeOS.homedir(),
  ): Promise<OfferLoad> => {
    const load: OfferLoad = {};
    if (platform === "linux") {
      const memory = await readMemory(platform).catch(() => undefined);
      const reading = memory ? linuxReadings(memory) : {};
      const at = reading.at ?? now();
      // A missing reading sends nothing rather than an old smoothed value.
      if (reading.cpu !== undefined) load.cpuBusy = (cpu = smooth(cpu, reading.cpu, at)).value;
      if (reading.io !== undefined) load.ioSome = 100 * (io = smooth(io, reading.io, at)).value;
      if (reading.headroomGiB !== undefined)
        load.headroomGiB = (headroom = smooth(headroom, reading.headroomGiB, at)).value;
    } else if (platform === "darwin") {
      // Mac keeps its existing reading: the kernel's own 5 minute average.
      const busy = cpuBusyFrom(
        (sources.loadavg ?? NodeOS.loadavg)(),
        (sources.cores ?? NodeOS.availableParallelism)(),
      );
      if (busy !== undefined) load.cpuBusy = busy;
    }
    const disk = await (sources.diskFreeGiB ?? statfsFreeGiB)(diskPath);
    if (disk !== undefined && Number.isFinite(disk) && disk >= 0) load.diskFreeGiB = disk;
    return load;
  };
}

export const readOfferLoad = makeOfferLoadReader();
