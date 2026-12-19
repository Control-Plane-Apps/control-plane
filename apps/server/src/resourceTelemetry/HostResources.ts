// @effect-diagnostics nodeBuiltinImport:off - Node fs.statfs has no Effect FileSystem equivalent.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { HostResourcesSnapshot } from "@t3tools/contracts";
import { HostProcessArchitecture, HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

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
}

const UNAVAILABLE_DISK: DiskUsageSample = {
  diskTotalBytes: null,
  diskAvailableBytes: null,
  diskUsedPercent: null,
  diskMount: null,
};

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

function defaultDiskTargetPath(serverConfig: Option.Option<{ readonly stateDir: string }>): string {
  if (Option.isSome(serverConfig) && serverConfig.value.stateDir.trim().length > 0) {
    return serverConfig.value.stateDir;
  }
  try {
    const home = NodeOS.homedir();
    if (home.trim().length > 0) return home;
  } catch {
    // Fall back to filesystem root when homedir is unavailable.
  }
  return "/";
}

export const make = Effect.fn("makeHostResources")(function* (options?: MakeHostResourcesOptions) {
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcessPlatform;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serverConfig = yield* Effect.serviceOption(ServerConfig);
  const arch = options?.arch ?? (yield* HostProcessArchitecture);
  const diskTargetPath = options?.diskPath ?? defaultDiskTargetPath(serverConfig);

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

  // Disk space changes slowly relative to CPU; cache longer than the 5s CPU/memory cache.
  const diskCache = yield* Cache.make({
    capacity: 1,
    lookup: (_key: "disk") => sampleDisk(diskTargetPath),
    timeToLive: "15 seconds",
  });

  const sample = Effect.fn("HostResources.sample")(function* () {
    const previousCpu = readCpu();
    // CPU counters need two readings; idle servers do no polling or process scans.
    yield* Effect.sleep(options?.cpuSampleDelay ?? "200 millis");
    const cpu = readCpu();
    const totalDelta = cpu.total - previousCpu.total;
    const idleDelta = cpu.idle - previousCpu.idle;
    const cpuUtilization =
      previousCpu.count === cpu.count && totalDelta > 0 && idleDelta >= 0
        ? Math.min(1, Math.max(0, 1 - idleDelta / totalDelta))
        : null;
    const totalMemoryBytes = NodeOS.totalmem();
    // On Windows libuv returns GlobalMemoryStatusEx.ullAvailPhys, including standby memory.
    let availableMemoryBytes = NodeOS.freemem();
    if (platform === "linux") {
      const meminfo = yield* fs
        .readFileString("/proc/meminfo")
        .pipe(Effect.orElseSucceed(() => ""));
      const available = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo)?.[1];
      if (available) availableMemoryBytes = Number(available) * 1024;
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
      sampledAt: DateTime.toEpochMillis(yield* DateTime.now),
      cpuUtilization,
      cpuCount: cpu.count,
      availableMemoryBytes: Math.min(totalMemoryBytes, Math.max(0, availableMemoryBytes)),
      totalMemoryBytes,
      platform,
      arch,
      diskTotalBytes: disk.diskTotalBytes,
      diskAvailableBytes: disk.diskAvailableBytes,
      diskUsedPercent: disk.diskUsedPercent,
      diskMount: disk.diskMount,
    };
  });

  // One server-lifetime cache deduplicates simultaneous requests from all sockets.
  const cache = yield* Cache.make({
    capacity: 1,
    lookup: (_key: "host") => sample(),
    timeToLive: "5 seconds",
  });
  return HostResources.of({ read: Cache.get(cache, "host") });
});

export const layer = Layer.effect(HostResources, make());
