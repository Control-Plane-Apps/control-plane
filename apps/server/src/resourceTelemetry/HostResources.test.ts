import * as NodeOS from "node:os";
import { NodeServices } from "@effect/platform-node";
import { HostProcessArchitecture, HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/unstable/process";

import type { HostMemory } from "../agentMachines/launchCheck.ts";
import { layerTest, ServerConfig } from "../config.ts";
import * as HostResources from "./HostResources.ts";

const HEALTHY_LINUX_MEMORY: HostMemory = {
  kind: "linux",
  totalBytes: 64 * 1024 ** 3,
  availableBytes: 40 * 1024 ** 3,
  pressure: "normal",
  swapBytesPerSecond: 0,
};

const TIGHT_LINUX_MEMORY: HostMemory = {
  kind: "linux",
  totalBytes: 16 * 1024 ** 3,
  availableBytes: 1 * 1024 ** 3,
  pressure: "warn",
  pressureDetail: "PSI some 12%, full 2%",
  swapBytesPerSecond: 100 * 1024 ** 2,
};

describe("HostResources disk, disk I/O & platform helpers", () => {
  it("reports the binding memory budget once and distinguishes pressure from swap", () => {
    const GiB = 1024 ** 3;
    expect(
      HostResources.linuxCapacitySummary({ ...HEALTHY_LINUX_MEMORY, linuxMarginBytes: 4 * GiB }),
    ).toMatchObject({ limitingFactor: "Host memory", memoryHeadroomBytes: 36 * GiB });
    expect(
      HostResources.linuxCapacitySummary({
        ...HEALTHY_LINUX_MEMORY,
        cgroup: { limitBytes: 10 * GiB, headroomBytes: 2 * GiB },
      }),
    ).toMatchObject({ limitingFactor: "Service memory", memoryHeadroomBytes: 1.5 * GiB });
    expect(HostResources.linuxCapacitySummary(TIGHT_LINUX_MEMORY)).toMatchObject({
      limitingFactor: "Memory pressure",
      memoryHeadroomBytes: 0,
    });
    expect(
      HostResources.linuxCapacitySummary({ ...TIGHT_LINUX_MEMORY, pressure: "normal" }),
    ).toMatchObject({ limitingFactor: "Active swapping", memoryHeadroomBytes: 0 });
  });

  it("computes disk bytes and rounded used percent from statfs", () => {
    const sample = HostResources.computeDiskUsageFromStatfs(
      { blocks: 1_000, bsize: 4096, bavail: 375 },
      "/home",
    );
    expect(sample).toEqual({
      diskTotalBytes: 4_096_000,
      diskAvailableBytes: 1_536_000,
      diskUsedPercent: 62.5,
      diskMount: "/home",
    });
  });

  it("clamps bavail above blocks and returns nulls on invalid statfs values", () => {
    const clamped = HostResources.computeDiskUsageFromStatfs(
      { blocks: 100, bsize: 1024, bavail: 150 },
      "/",
    );
    expect(clamped.diskAvailableBytes).toBe(102_400);
    expect(clamped.diskUsedPercent).toBe(0);

    expect(
      HostResources.computeDiskUsageFromStatfs({ blocks: 0, bsize: 4096, bavail: 0 }, "/"),
    ).toEqual({
      diskTotalBytes: null,
      diskAvailableBytes: null,
      diskUsedPercent: null,
      diskMount: null,
    });
  });

  it("resolves the longest Linux mountpoint from /proc/mounts including escaped spaces", () => {
    const procMounts = [
      "/dev/nvme0n1p2 / ext4 rw,relatime 0 0",
      "/dev/nvme0n1p3 /home ext4 rw,relatime 0 0",
      "/dev/sda1 /mnt/data\\040drive ext4 rw 0 0",
    ].join("\n");

    expect(HostResources.resolveLinuxMountPoint("/home/cpagent/repos", procMounts)).toBe("/home");
    expect(HostResources.resolveLinuxMountPoint("/var/log/syslog", procMounts)).toBe("/");
    expect(HostResources.resolveLinuxMountPoint("/mnt/data drive/work", procMounts)).toBe(
      "/mnt/data drive",
    );
    expect(HostResources.resolveLinuxMountPoint("/home2/user", procMounts)).toBe("/");
  });

  it("parses Linux /proc/diskstats across whole physical block devices without double-counting partitions or virtual devices", () => {
    const procDiskstats = [
      "   1       0 ram0 0 0 100 0 0 0 200 0 0 0 0",
      "   7       0 loop0 10 0 300 0 0 0 400 0 0 0 0",
      " 252       0 zram0 5 0 500 0 5 0 600 0 0 0 0",
      " 253       0 dm-0 20 0 1000 0 20 0 2000 0 0 0 0",
      "   9       0 md0 30 0 1500 0 30 0 2500 0 0 0 0",
      "   8       0 sda 100 0 1000 10 50 0 2000 20 0 30 30",
      "   8       1 sda1 100 0 1000 10 50 0 2000 20 0 30 30",
      " 259       0 nvme0n1 200 0 4000 15 100 0 6000 25 0 40 40",
      " 259       1 nvme0n1p1 180 0 3500 12 90 0 5500 22 0 34 34",
      " 259       2 nvme0n1p2 20 0 500 3 10 0 500 3 0 6 6",
    ].join("\n");

    // Expected whole-disk sectors: sda (1000 + 2000) + nvme0n1 (4000 + 6000) = 13000 sectors * 512 bytes.
    const expectedBytes = 13_000 * 512;

    // With explicit /sys/block allow-list (including virtual names that should still be excluded).
    const sysBlock = new Set(["ram0", "loop0", "zram0", "dm-0", "md0", "sda", "nvme0n1"]);
    expect(HostResources.parseLinuxDiskStats(procDiskstats, sysBlock)).toBe(expectedBytes);

    // Without /sys/block allow-list (fallback partition filtering).
    expect(HostResources.parseLinuxDiskStats(procDiskstats)).toBe(expectedBytes);

    // Empty or virtual-only input returns null.
    expect(HostResources.parseLinuxDiskStats("")).toBeNull();
    expect(
      HostResources.parseLinuxDiskStats("   7       0 loop0 10 0 300 0 0 0 400 0 0 0 0"),
    ).toBeNull();
  });

  it("parses macOS ioreg IOBlockStorageDriver statistics across multiple drivers", () => {
    const ioregOutput = [
      "+-o IOBlockStorageDriver  <class IOBlockStorageDriver, id 0x100000432>",
      '    "Statistics" = {"Operations (Write)"=1234,"Bytes (Write)"=2000000,"Bytes (Read)"=5000000,"Operations (Read)"=5678}',
      "+-o IOBlockStorageDriver  <class IOBlockStorageDriver, id 0x100000599>",
      '    "Statistics" = {"Bytes (Read)" = 1500000, "Bytes (Write)" = 500000}',
    ].join("\n");

    expect(HostResources.parseDarwinDiskIoStats(ioregOutput)).toBe(9_000_000);
    expect(HostResources.parseDarwinDiskIoStats("")).toBeNull();
    expect(HostResources.parseDarwinDiskIoStats("no statistics here")).toBeNull();
  });

  it("computes disk I/O bytes per second from two cumulative readings", () => {
    // 2 MB over 200ms = 10 MB/s.
    expect(HostResources.computeDiskIoBytesPerSecond(1_000_000, 3_000_000, 200)).toBe(10_000_000);
    expect(HostResources.computeDiskIoBytesPerSecond(5_000, 5_000, 200)).toBe(0);
    // Negative delta or invalid window returns null.
    expect(HostResources.computeDiskIoBytesPerSecond(5_000, 4_000, 200)).toBeNull();
    expect(HostResources.computeDiskIoBytesPerSecond(1_000, 2_000, 0)).toBeNull();
    expect(HostResources.computeDiskIoBytesPerSecond(null, 2_000, 200)).toBeNull();
    expect(HostResources.computeDiskIoBytesPerSecond(1_000, null, 200)).toBeNull();
  });
});

describe("HostResources service", () => {
  const testLayer = Layer.mergeAll(
    NodeServices.layer,
    Layer.succeed(HostProcessPlatform, "linux"),
    Layer.succeed(HostProcessArchitecture, "x64"),
    Layer.mock(ChildProcessSpawner.ChildProcessSpawner)({}),
  );

  it.effect(
    "reads real host disk stats, disk I/O, memoryTight, platform, and arch on this machine",
    () =>
      Effect.gen(function* () {
        const hostResources = yield* HostResources.make({ cpuSampleDelay: "10 millis" });
        const snapshot = yield* hostResources.read;

        expect(snapshot.platform).toBe(yield* HostProcessPlatform);
        expect(snapshot.arch).toBe(yield* HostProcessArchitecture);
        expect(snapshot.diskTotalBytes).toBeTypeOf("number");
        expect(snapshot.diskTotalBytes!).toBeGreaterThan(0);
        expect(snapshot.diskAvailableBytes).toBeTypeOf("number");
        expect(snapshot.diskAvailableBytes!).toBeGreaterThanOrEqual(0);
        expect(snapshot.diskAvailableBytes!).toBeLessThanOrEqual(snapshot.diskTotalBytes!);
        expect(snapshot.diskUsedPercent).toBeTypeOf("number");
        expect(snapshot.diskUsedPercent!).toBeGreaterThanOrEqual(0);
        expect(snapshot.diskUsedPercent!).toBeLessThanOrEqual(100);
        expect(snapshot.diskMount).toBeTypeOf("string");
        expect(snapshot.diskMount!.length).toBeGreaterThan(0);
        if (snapshot.platform === "linux" || snapshot.platform === "darwin") {
          expect(snapshot.diskIoBytesPerSecond).toBeTypeOf("number");
          expect(snapshot.diskIoBytesPerSecond!).toBeGreaterThanOrEqual(0);
        } else {
          expect(snapshot.diskIoBytesPerSecond).toBeNull();
        }
        expect(snapshot.memoryTight).toBeTypeOf("boolean");
      }).pipe(Effect.provide(NodeServices.layer), TestClock.withLive),
  );

  it.effect("degrades cleanly to null disk fields when disk path cannot be statfs'd", () =>
    Effect.gen(function* () {
      const hostResources = yield* HostResources.make({
        cpuSampleDelay: "10 millis",
        diskPath: "/path/that/definitely/does/not/exist/t3-machines-view-test",
        readHostMemory: () => Promise.resolve(HEALTHY_LINUX_MEMORY),
      });
      const snapshot = yield* hostResources.read;

      expect(snapshot.cpuCount).toBeGreaterThan(0);
      expect(snapshot.totalMemoryBytes).toBeGreaterThan(0);
      expect(snapshot.diskTotalBytes).toBeNull();
      expect(snapshot.diskAvailableBytes).toBeNull();
      expect(snapshot.diskUsedPercent).toBeNull();
      expect(snapshot.diskMount).toBeNull();
      expect(snapshot.memoryTight).toBe(false);
    }).pipe(Effect.provide(testLayer), TestClock.withLive),
  );

  it.effect("targets worktreesDir first and walks up to nearest existing ancestor", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseTmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-host-res-wt-" });
      const config = yield* Effect.service(ServerConfig).pipe(
        Effect.provide(layerTest(baseTmp, baseTmp)),
      );
      const worktreesParent = path.join(baseTmp, "work-volume");
      yield* fs.makeDirectory(worktreesParent, { recursive: true });
      // worktreesDir itself does not exist yet, so it should walk up to worktreesParent.
      const missingWorktreesDir = path.join(worktreesParent, "nested", "worktrees");

      const observedPaths: Array<string> = [];
      const hostResources = yield* HostResources.make({
        cpuSampleDelay: "0 millis",
        readHostMemory: () => Promise.resolve(HEALTHY_LINUX_MEMORY),
        readDiskIoBytes: () => Effect.succeed(0),
        sampleDisk: (targetPath) =>
          Effect.sync(() => {
            observedPaths.push(targetPath);
            return {
              diskTotalBytes: 500_000_000_000,
              diskAvailableBytes: 250_000_000_000,
              diskUsedPercent: 50,
              diskMount: targetPath,
            };
          }),
      }).pipe(
        Effect.provideService(ServerConfig, { ...config, worktreesDir: missingWorktreesDir }),
      );

      const snapshot = yield* hostResources.read;
      expect(observedPaths).toEqual([worktreesParent]);
      expect(snapshot.diskMount).toBe(worktreesParent);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "computes diskIoBytesPerSecond from two injected readings over the CPU sample window",
    () =>
      Effect.gen(function* () {
        const readings = [10_000_000, 12_000_000];
        let index = 0;
        const hostResources = yield* HostResources.make({
          cpuSampleDelay: "200 millis",
          readHostMemory: () => Promise.resolve(HEALTHY_LINUX_MEMORY),
          readDiskIoBytes: () => Effect.sync(() => readings[index++] ?? null),
          sampleDisk: () =>
            Effect.succeed({
              diskTotalBytes: 500_000_000_000,
              diskAvailableBytes: 250_000_000_000,
              diskUsedPercent: 50,
              diskMount: "/",
            }),
        });

        const fiber = yield* Effect.forkChild(hostResources.read);
        yield* TestClock.adjust("200 millis");
        const snapshot = yield* Fiber.join(fiber);

        // 2,000,000 bytes over 200ms = 10,000,000 bytes/sec.
        expect(snapshot.diskIoBytesPerSecond).toBe(10_000_000);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "sets memoryTight from launchCheck decideLaunch and fails open on error or timeout",
    () =>
      Effect.gen(function* () {
        const tightService = yield* HostResources.make({
          cpuSampleDelay: "0 millis",
          readDiskIoBytes: () => Effect.succeed(null),
          readHostMemory: () => Promise.resolve(TIGHT_LINUX_MEMORY),
          sampleDisk: () =>
            Effect.succeed({
              diskTotalBytes: 500_000_000_000,
              diskAvailableBytes: 250_000_000_000,
              diskUsedPercent: 50,
              diskMount: "/",
            }),
        });
        const tightSnapshot = yield* tightService.read;
        expect(tightSnapshot.memoryTight).toBe(true);

        const healthyService = yield* HostResources.make({
          cpuSampleDelay: "0 millis",
          readDiskIoBytes: () => Effect.succeed(null),
          readHostMemory: () => Promise.resolve(HEALTHY_LINUX_MEMORY),
          sampleDisk: () =>
            Effect.succeed({
              diskTotalBytes: 500_000_000_000,
              diskAvailableBytes: 250_000_000_000,
              diskUsedPercent: 50,
              diskMount: "/",
            }),
        });
        const healthySnapshot = yield* healthyService.read;
        expect(healthySnapshot.memoryTight).toBe(false);

        const errorService = yield* HostResources.make({
          cpuSampleDelay: "0 millis",
          readDiskIoBytes: () => Effect.succeed(null),
          readHostMemory: () => Promise.reject(new Error("unsupported platform")),
          sampleDisk: () =>
            Effect.succeed({
              diskTotalBytes: 500_000_000_000,
              diskAvailableBytes: 250_000_000_000,
              diskUsedPercent: 50,
              diskMount: "/",
            }),
        });
        const errorSnapshot = yield* errorService.read;
        expect(errorSnapshot.memoryTight).toBe(false);

        const timeoutService = yield* HostResources.make({
          cpuSampleDelay: "0 millis",
          readDiskIoBytes: () => Effect.succeed(null),
          readHostMemory: () => new Promise<HostMemory>(() => {}),
          sampleDisk: () =>
            Effect.succeed({
              diskTotalBytes: 500_000_000_000,
              diskAvailableBytes: 250_000_000_000,
              diskUsedPercent: 50,
              diskMount: "/",
            }),
        });
        const timeoutFiber = yield* Effect.forkChild(timeoutService.read);
        yield* TestClock.adjust("1500 millis");
        const timeoutSnapshot = yield* Fiber.join(timeoutFiber);
        expect(timeoutSnapshot.memoryTight).toBe(false);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("caches disk samples across consecutive host samples within the 15s disk TTL", () =>
    Effect.gen(function* () {
      const diskCalls = yield* Ref.make(0);
      const hostResources = yield* HostResources.make({
        cpuSampleDelay: "0 millis",
        arch: "arm64",
        readDiskIoBytes: () => Effect.succeed(null),
        readHostMemory: () => Promise.resolve(HEALTHY_LINUX_MEMORY),
        sampleDisk: () =>
          Ref.updateAndGet(diskCalls, (count) => count + 1).pipe(
            Effect.as({
              diskTotalBytes: 500_000_000_000,
              diskAvailableBytes: 250_000_000_000,
              diskUsedPercent: 50,
              diskMount: "/",
            }),
          ),
      });

      const first = yield* hostResources.read;
      expect(first.diskUsedPercent).toBe(50);
      expect(first.arch).toBe("arm64");
      expect(yield* Ref.get(diskCalls)).toBe(1);

      // Advance past the 3s host cache TTL but stay within the 15s disk cache TTL.
      yield* TestClock.adjust("4 seconds");
      const second = yield* hostResources.read;
      expect(second.diskUsedPercent).toBe(50);
      expect(yield* Ref.get(diskCalls)).toBe(1);

      // Advance past the 15s disk cache TTL so disk is sampled again.
      yield* TestClock.adjust("12 seconds");
      yield* hostResources.read;
      expect(yield* Ref.get(diskCalls)).toBe(2);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("returns null disk I/O cleanly on unsupported platforms", () =>
    Effect.gen(function* () {
      const hostResources = yield* HostResources.make({
        cpuSampleDelay: "0 millis",
        diskPath: NodeOS.homedir(),
        readHostMemory: () => Promise.reject(new Error("no launch check for win32")),
      });
      const snapshot = yield* hostResources.read;
      expect(snapshot.diskIoBytesPerSecond).toBeNull();
      expect(snapshot.memoryTight).toBe(false);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          Layer.succeed(HostProcessPlatform, "win32"),
          Layer.succeed(HostProcessArchitecture, "x64"),
          Layer.mock(ChildProcessSpawner.ChildProcessSpawner)({}),
        ),
      ),
    ),
  );
});
