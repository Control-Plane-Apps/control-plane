// @effect-diagnostics nodeBuiltinImport:off - os.loadavg and fs.statfs have no Effect equivalent.
/**
 * Damped load readings a destination adds to its placement offer. Read fresh
 * on every offer, independent of any UI. Each field fails open to missing.
 *
 * @module offerLoad
 */
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import type { OfferLoad } from "./admission.ts";

/** The 60 second "some" percent from /proc/pressure/io, or undefined. */
export function parseIoSome60(text: string): number | undefined {
  const match = /^some\b.*\bavg60=([\d.]+)/m.exec(text);
  const value = match ? Number(match[1]) : Number.NaN;
  return Number.isFinite(value) ? value : undefined;
}

/** 5 minute load average per core, so a short burst barely moves it. */
export function cpuBusyFrom(loadavg: readonly number[], cores: number): number | undefined {
  const five = loadavg[1];
  return cores > 0 && five !== undefined && Number.isFinite(five) && five >= 0
    ? five / cores
    : undefined;
}

export async function readOfferLoad(
  platform: NodeJS.Platform,
  diskPath: string = NodeOS.homedir(),
): Promise<OfferLoad> {
  const load: OfferLoad = {};
  const cpuBusy =
    platform === "win32" ? undefined : cpuBusyFrom(NodeOS.loadavg(), NodeOS.availableParallelism());
  if (cpuBusy !== undefined) load.cpuBusy = cpuBusy;
  if (platform === "linux") {
    const io = await NodeFSP.readFile("/proc/pressure/io", "utf8").then(
      parseIoSome60,
      () => undefined,
    );
    if (io !== undefined) load.ioSome = io;
  }
  const disk = await NodeFSP.statfs(diskPath).then(
    (stats) => (Number(stats.bavail) * Number(stats.bsize)) / 1024 ** 3,
    () => undefined,
  );
  if (disk !== undefined && Number.isFinite(disk)) load.diskFreeGiB = disk;
  return load;
}
