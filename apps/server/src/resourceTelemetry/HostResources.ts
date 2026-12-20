// @effect-diagnostics nodeBuiltinImport:off - Node fs.statfs has no Effect FileSystem equivalent.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { HostResourcesSnapshot } from "@t3tools/contracts";
import { HostProcessArchitecture, HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

import {
  SWAP_BYTES_PER_SECOND,
  cgroupMarginBytes,
  decideLaunch,
  hostMargin,
  readHostMemory as defaultReadHostMemory,
  type HostMemory,
} from "../agentMachines/launchCheck.ts";
import { ServerConfig } from "../config.ts";

export class HostResources extends Context.Service<
  HostResources,
  { readonly read: Effect.Effect<HostResourcesSnapshot> }
>()("t3/resourceTelemetry/HostResources") {}

export interface DiskUsageSample {
  readonly diskTotalBytes: number | null;
  readonly diskAvailableBytes: number | null;
  readonly diskUsedPercent: number | null;
  readonly diskMount: string | null;
}

export interface MakeHostResourcesOptions {
  readonly diskPath?: string;
  readonly arch?: string;
  readonly cpuSampleDelay?: Duration.Input;
  readonly sampleDisk?: (targetPath: string) => Effect.Effect<DiskUsageSample>;
  readonly readDiskIoBytes?: () => Effect.Effect<number | null>;
  readonly readHostMemory?: (platform: NodeJS.Platform) => Promise<HostMemory>;
}

export const HOST_RESOURCES_CACHE_TTL = "3 seconds" as const;

const UNAVAILABLE_DISK: DiskUsageSample = {
  diskTotalBytes: null,
  diskAvailableBytes: null,
  diskUsedPercent: null,
  diskMount: null,
};

const LINUX_DISK_SECTOR_BYTES = 512;
const VIRTUAL_LINUX_BLOCK_DEVICE_RE =
  /^(?:loop\d+|ram\d+|zram\d+|dm-\d+|md\d+|sr\d+|fd\d+|nbd\d+)$/;
const LINUX_PARTITION_DEVICE_RE = /^(?:nvme\d+n\d+p\d+|mmcblk\d+p\d+|(?:sd|hd|vd|xvd)[a-z]+\d+)$/;
const DARWIN_DISK_IO_BYTES_RE = /"Bytes \((?:Read|Write)\)"\s*=\s*(\d+)/g;

function readCpu() {
  const cpus = NodeOS.cpus();
  const cpu = cpus.reduce(
    (sum, { times }) => ({
      idle: sum.idle + times.idle,
      total: sum.total + times.user + times.nice + times.sys + times.idle + times.irq,
    }),
    { idle: 0, total: 0 },
  );
  return { ...cpu, count: cpus.length };
}

function darwinAvailableMemory(output: string): number | null {
  const pageSize = /page size of (\d+) bytes/.exec(output)?.[1];
  const free = /^Pages free:\s+(\d+)\./m.exec(output)?.[1];
  const inactive = /^Pages inactive:\s+(\d+)\./m.exec(output)?.[1];
  const speculative = /^Pages speculative:\s+(\d+)\./m.exec(output)?.[1];
  if (!pageSize || !free || !inactive || !speculative) return null;
  // vm_stat subtracts speculative pages from its printed "Pages free" count.
  // Adding them here counts each reclaimable page once; purgeable pages overlap.
  const available = (Number(free) + Number(inactive) + Number(speculative)) * Number(pageSize);
  return Number.isSafeInteger(available) && Number(pageSize) > 0 ? available : null;
}

/** True for virtual or stacked Linux block devices that should not be counted as physical disks. */
export function isVirtualLinuxBlockDevice(name: string): boolean {
  return VIRTUAL_LINUX_BLOCK_DEVICE_RE.test(name);
}

/**
 * Sum cumulative read + write bytes from Linux `/proc/diskstats` across whole block devices only.
 * When `wholeBlockDevices` (from `/sys/block`) is supplied, only devices in that set are counted
 * so partitions are never double-counted against parent disks.
 */
export function parseLinuxDiskStats(
  procDiskstats: string,
  wholeBlockDevices?: ReadonlySet<string>,
): number | null {
  let totalBytes = 0;
  let matched = 0;
  const useAllowList = wholeBlockDevices !== undefined && wholeBlockDevices.size > 0;

  for (const line of procDiskstats.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const fields = trimmed.split(/\s+/);
    if (fields.length < 10) continue;
    const deviceName = fields[2];
    if (!deviceName || isVirtualLinuxBlockDevice(deviceName)) continue;
    if (useAllowList) {
      if (!wholeBlockDevices.has(deviceName)) continue;
    } else if (LINUX_PARTITION_DEVICE_RE.test(deviceName)) {
      continue;
    }
    const sectorsRead = Number(fields[5]);
    const sectorsWritten = Number(fields[9]);
    if (
      !Number.isFinite(sectorsRead) ||
      sectorsRead < 0 ||
      !Number.isFinite(sectorsWritten) ||
      sectorsWritten < 0
    ) {
      continue;
    }
    totalBytes += (sectorsRead + sectorsWritten) * LINUX_DISK_SECTOR_BYTES;
    matched += 1;
  }

  if (matched === 0 || !Number.isSafeInteger(totalBytes) || totalBytes < 0) {
    return null;
  }
  return totalBytes;
}

/**
 * Sum cumulative `"Bytes (Read)"` and `"Bytes (Write)"` counters from
 * `ioreg -r -c IOBlockStorageDriver -k Statistics` across all block storage drivers on macOS.
 */
export function parseDarwinDiskIoStats(ioregOutput: string): number | null {
  let totalBytes = 0;
  let matched = 0;
  for (const match of ioregOutput.matchAll(DARWIN_DISK_IO_BYTES_RE)) {
    const raw = match[1];
    if (!raw) continue;
    const bytes = Number(raw);
    if (!Number.isFinite(bytes) || bytes < 0) continue;
    totalBytes += bytes;
    matched += 1;
  }
  if (matched === 0 || !Number.isSafeInteger(totalBytes) || totalBytes < 0) {
    return null;
  }
  return totalBytes;
}

/** Convert two cumulative disk I/O byte readings and elapsed milliseconds into bytes/second. */
export function computeDiskIoBytesPerSecond(
  beforeBytes: number | null,
  afterBytes: number | null,
  elapsedMs: number,
): number | null {
  if (
    beforeBytes === null ||
    afterBytes === null ||
    !Number.isFinite(beforeBytes) ||
    !Number.isFinite(afterBytes) ||
    !Number.isFinite(elapsedMs) ||
    elapsedMs <= 0
  ) {
    return null;
  }
  const deltaBytes = afterBytes - beforeBytes;
  if (!Number.isFinite(deltaBytes) || deltaBytes < 0) {
    return null;
  }
  const bytesPerSecond = Math.round((deltaBytes * 1_000) / elapsedMs);
  return Number.isSafeInteger(bytesPerSecond) && bytesPerSecond >= 0 ? bytesPerSecond : null;
}

/** Decode octal escape sequences used in Linux `/proc/mounts` (e.g. `\040` for space). */
function unescapeProcMountPath(raw: string): string {
  return raw.replace(/\\([0-7]{3})/g, (_match, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );
}

/** Find the longest Linux mountpoint prefix in `/proc/mounts` covering `targetPath`. */
export function resolveLinuxMountPoint(targetPath: string, procMounts: string): string | null {
  const normalized = NodePath.posix.normalize(targetPath);
  if (!normalized.startsWith("/")) return null;
  let bestMount: string | null = null;
  for (const line of procMounts.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const fields = trimmed.split(/\s+/);
    const rawMount = fields[1];
    if (!rawMount) continue;
    const mount = NodePath.posix.normalize(unescapeProcMountPath(rawMount));
    if (!mount.startsWith("/")) continue;
    const matches =
      mount === "/"
        ? true
        : normalized === mount ||
          normalized.startsWith(`${mount.endsWith("/") ? mount : `${mount}/`}`);
    if (matches && (bestMount === null || mount.length > bestMount.length)) {
      bestMount = mount;
    }
  }
  return bestMount;
}

/** Convert a Node `statfs` result into normalized disk usage fields. */
export function computeDiskUsageFromStatfs(
  stats: {
    readonly blocks: number;
    readonly bsize: number;
    readonly bavail: number;
  },
  diskMount: string | null,
): DiskUsageSample {
  const blockSize = Number(stats.bsize);
  const totalBlocks = Number(stats.blocks);
  const availBlocks = Number(stats.bavail);
  if (
    !Number.isFinite(blockSize) ||
    blockSize <= 0 ||
    !Number.isFinite(totalBlocks) ||
    totalBlocks <= 0 ||
    !Number.isFinite(availBlocks) ||
    availBlocks < 0
  ) {
    return UNAVAILABLE_DISK;
  }
  const diskTotalBytes = Math.round(totalBlocks * blockSize);
  if (!Number.isSafeInteger(diskTotalBytes) || diskTotalBytes <= 0) {
    return UNAVAILABLE_DISK;
  }
  const diskAvailableBytes = Math.min(
    diskTotalBytes,
    Math.max(0, Math.round(availBlocks * blockSize)),
  );
  const usedBytes = Math.max(0, diskTotalBytes - diskAvailableBytes);
  const diskUsedPercent = Math.min(
    100,
    Math.max(0, Math.round((usedBytes / diskTotalBytes) * 1000) / 10),
  );
  return {
    diskTotalBytes,
    diskAvailableBytes,
    diskUsedPercent,
    diskMount,
  };
}

/**
 * Walk up from `rawPath` to the nearest existing ancestor directory so free-disk checks
 * still target the right volume when `worktreesDir` has not been created yet.
 */
function findNearestExistingAncestor(
  fs: FileSystem.FileSystem,
  rawPath: string,
): Effect.Effect<string | null> {
  return Effect.gen(function* () {
    const trimmed = rawPath.trim();
    if (trimmed.length === 0) return null;
    let current = NodePath.resolve(trimmed);
    for (let depth = 0; depth < 64; depth += 1) {
      const exists = yield* fs.exists(current).pipe(Effect.orElseSucceed(() => false));
      if (exists) return current;
      const parent = NodePath.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
    return null;
  });
}

function defaultDiskTargetPath(
  fs: FileSystem.FileSystem,
  serverConfig: Option.Option<{ readonly worktreesDir: string; readonly stateDir: string }>,
): Effect.Effect<string> {
  return Effect.gen(function* () {
    const candidates: Array<string> = [];
    if (Option.isSome(serverConfig)) {
      if (serverConfig.value.worktreesDir.trim().length > 0) {
        candidates.push(serverConfig.value.worktreesDir);
      }
      if (serverConfig.value.stateDir.trim().length > 0) {
        candidates.push(serverConfig.value.stateDir);
      }
    }
    try {
      const home = NodeOS.homedir();
      if (home.trim().length > 0) candidates.push(home);
    } catch {
      // Fall back to filesystem root when homedir is unavailable.
    }

    for (const candidate of candidates) {
      const existing = yield* findNearestExistingAncestor(fs, candidate);
      if (existing !== null) return existing;
    }
    return "/";
  });
}

export function linuxCapacitySummary(memory: HostMemory) {
  const decision = decideLaunch(memory, "this machine");
  const host = memory.availableBytes - hostMargin(memory);
  const service = memory.cgroup
    ? memory.cgroup.headroomBytes - cgroupMarginBytes(memory.cgroup.limitBytes)
    : Infinity;
  const sample = memory.linuxSample;
  let limitingFactor = service < host ? "Service memory" : "Host memory";
  if (memory.pressure !== "normal") limitingFactor = "Memory pressure";
  else if (memory.swapBytesPerSecond >= SWAP_BYTES_PER_SECOND) limitingFactor = "Active swapping";
  else if (decision.ok && sample?.incompleteMemory) limitingFactor = "Cgroup data incomplete";
  else if (decision.ok && sample?.cpuHeadroomMillicores === 0) limitingFactor = "CPU";
  else if (decision.ok && (sample?.ioWaitUtilization ?? 0) >= 0.2) limitingFactor = "I/O wait";
  return {
    limitingFactor,
    cpuHeadroomMillicores: sample?.cpuHeadroomMillicores ?? null,
    memoryHeadroomBytes: decision.ok
      ? sample?.incompleteMemory
        ? null
        : (decision.spareBytes ?? null)
      : 0,
    ...(sample?.agents.length ? { agentUsage: sample.agents } : {}),
  };
}

export const make = Effect.fn("makeHostResources")(function* (options?: MakeHostResourcesOptions) {
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcessPlatform;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serverConfig = yield* Effect.serviceOption(ServerConfig);
  const arch = options?.arch ?? (yield* HostProcessArchitecture);

  const readDiskDefault = Effect.fn("HostResources.readDisk")(function* (targetPath: string) {
    const resolvedTarget = NodePath.resolve(targetPath);
    const stats = yield* Effect.tryPromise(() => NodeFSP.statfs(resolvedTarget)).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (stats === null) return UNAVAILABLE_DISK;

    let diskMount: string | null = NodePath.parse(resolvedTarget).root || resolvedTarget;
    if (platform === "linux") {
      const procMounts = yield* fs
        .readFileString("/proc/mounts")
        .pipe(Effect.orElseSucceed(() => ""));
      diskMount = resolveLinuxMountPoint(resolvedTarget, procMounts) ?? diskMount;
    }
    return computeDiskUsageFromStatfs(stats, diskMount);
  });

  const sampleDisk = options?.sampleDisk ?? readDiskDefault;

  const readDiskIoBytesDefault = (): Effect.Effect<number | null> => {
    if (platform === "linux") {
      return Effect.gen(function* () {
        const [sysBlockEntries, procDiskstats] = yield* Effect.all(
          [
            fs
              .readDirectory("/sys/block")
              .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>)),
            fs.readFileString("/proc/diskstats").pipe(Effect.orElseSucceed(() => "")),
          ],
          { concurrency: "unbounded" },
        );
        if (procDiskstats.length === 0) return null;
        const wholeDevices = new Set(
          sysBlockEntries.filter((name) => !isVirtualLinuxBlockDevice(name)),
        );
        return wholeDevices.size > 0 ? parseLinuxDiskStats(procDiskstats, wholeDevices) : null;
      });
    }
    if (platform === "darwin") {
      return spawner
        .string(
          ChildProcess.make(
            "/usr/sbin/ioreg",
            ["-r", "-c", "IOBlockStorageDriver", "-k", "Statistics"],
            { stdin: "ignore", stderr: "ignore" },
          ),
        )
        .pipe(
          Effect.timeout("1 second"),
          Effect.map(parseDarwinDiskIoStats),
          Effect.orElseSucceed(() => null),
        );
    }
    return Effect.succeed(null);
  };

  const readDiskIoBytes = options?.readDiskIoBytes ?? readDiskIoBytesDefault;
  const readHostMemory = options?.readHostMemory ?? defaultReadHostMemory;

  const readMemory = () =>
    Effect.tryPromise(() => readHostMemory(platform)).pipe(
      Effect.timeout("1500 millis"),
      Effect.catch((cause) =>
        Effect.logWarning("Host memory sample unavailable", { cause }).pipe(Effect.as(undefined)),
      ),
    );

  // Disk space changes more slowly than CPU and memory.
  const diskCache = yield* Cache.make({
    capacity: 1,
    lookup: (_key: "disk") =>
      Effect.gen(function* () {
        const targetPath = options?.diskPath ?? (yield* defaultDiskTargetPath(fs, serverConfig));
        return yield* sampleDisk(targetPath);
      }),
    timeToLive: "15 seconds",
  });

  const sample = Effect.fn("HostResources.sample")(function* () {
    const beforeDiskIo = yield* readDiskIoBytes();
    const previousCpu = readCpu();
    const ioStartNanos = yield* Clock.currentTimeNanos;

    // CPU and disk I/O share the same 200ms window; run launchCheck memory tightness in parallel
    // so warm calls stay ~200ms and cold swap reads add minimal wall time.
    const [memory] = yield* Effect.all(
      [readMemory(), Effect.sleep(options?.cpuSampleDelay ?? "200 millis")],
      { concurrency: "unbounded" },
    );

    const afterDiskIo = yield* readDiskIoBytes();
    const cpu = readCpu();
    const ioEndNanos = yield* Clock.currentTimeNanos;
    const elapsedMs = Number(ioEndNanos - ioStartNanos) / 1_000_000;
    const diskIoBytesPerSecond = computeDiskIoBytesPerSecond(beforeDiskIo, afterDiskIo, elapsedMs);

    const totalDelta = cpu.total - previousCpu.total;
    const idleDelta = cpu.idle - previousCpu.idle;
    const cpuUtilization =
      previousCpu.count === cpu.count && totalDelta > 0 && idleDelta >= 0
        ? Math.min(1, Math.max(0, 1 - idleDelta / totalDelta))
        : null;
    const linux = memory?.kind === "linux" ? memory.linuxSample : undefined;
    const totalMemoryBytes = linux?.totalMemoryBytes ?? NodeOS.totalmem();
    // On Windows libuv returns GlobalMemoryStatusEx.ullAvailPhys, including standby memory.
    let availableMemoryBytes = NodeOS.freemem();
    if (platform === "linux") {
      availableMemoryBytes = memory?.availableBytes ?? availableMemoryBytes;
    } else if (platform === "darwin") {
      const output = yield* spawner
        .string(ChildProcess.make("/usr/bin/vm_stat", [], { stdin: "ignore", stderr: "ignore" }))
        .pipe(
          Effect.timeout("1 second"),
          Effect.orElseSucceed(() => ""),
        );
      availableMemoryBytes = darwinAvailableMemory(output) ?? availableMemoryBytes;
    }
    const disk = yield* Cache.get(diskCache, "disk");
    return {
      sampledAt: linux?.sampledAt ?? DateTime.toEpochMillis(yield* DateTime.now),
      cpuUtilization: linux?.cpuUtilization ?? cpuUtilization,
      cpuCount: linux?.cpuCount || cpu.count,
      ...(memory?.kind === "linux" ? linuxCapacitySummary(memory) : {}),
      availableMemoryBytes: Math.min(totalMemoryBytes, Math.max(0, availableMemoryBytes)),
      totalMemoryBytes,
      platform,
      arch,
      diskTotalBytes: disk.diskTotalBytes,
      diskAvailableBytes: disk.diskAvailableBytes,
      diskUsedPercent: disk.diskUsedPercent,
      diskMount: disk.diskMount,
      diskIoBytesPerSecond,
      memoryTight: memory ? !decideLaunch(memory, "this machine").ok : false,
    };
  });

  // One server-lifetime cache deduplicates simultaneous requests from all sockets.
  const cache = yield* Cache.make({
    capacity: 1,
    lookup: (_key: "host") => sample(),
    timeToLive: platform === "linux" ? "500 millis" : HOST_RESOURCES_CACHE_TTL,
  });
  return HostResources.of({ read: Cache.get(cache, "host") });
});

export const layer = Layer.effect(HostResources, make());
