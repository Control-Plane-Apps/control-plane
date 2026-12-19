import { NodeServices } from "@effect/platform-node";
import { HostProcessArchitecture, HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/unstable/process";

import * as HostResources from "./HostResources.ts";

describe("HostResources disk & platform helpers", () => {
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
});

describe("HostResources service", () => {
  const testLayer = Layer.mergeAll(
    NodeServices.layer,
    Layer.succeed(HostProcessPlatform, "linux"),
    Layer.succeed(HostProcessArchitecture, "x64"),
    Layer.mock(ChildProcessSpawner.ChildProcessSpawner)({}),
  );

  it.effect("reads real host disk stats, platform, and arch on this machine", () =>
    Effect.gen(function* () {
      const hostResources = yield* HostResources.make({ cpuSampleDelay: "10 millis" });
      const snapshot = yield* hostResources.read;

      expect(snapshot.platform).toBe("linux");
      expect(snapshot.arch).toBe("x64");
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
    }).pipe(Effect.provide(testLayer), TestClock.withLive),
  );

  it.effect("degrades cleanly to null disk fields when disk path cannot be statfs'd", () =>
    Effect.gen(function* () {
      const hostResources = yield* HostResources.make({
        cpuSampleDelay: "10 millis",
        diskPath: "/path/that/definitely/does/not/exist/t3-machines-view-test",
      });
      const snapshot = yield* hostResources.read;

      expect(snapshot.cpuCount).toBeGreaterThan(0);
      expect(snapshot.totalMemoryBytes).toBeGreaterThan(0);
      expect(snapshot.diskTotalBytes).toBeNull();
      expect(snapshot.diskAvailableBytes).toBeNull();
      expect(snapshot.diskUsedPercent).toBeNull();
      expect(snapshot.diskMount).toBeNull();
    }).pipe(Effect.provide(testLayer), TestClock.withLive),
  );

  it.effect("caches disk samples across consecutive host samples within the 15s disk TTL", () =>
    Effect.gen(function* () {
      const diskCalls = yield* Ref.make(0);
      const hostResources = yield* HostResources.make({
        cpuSampleDelay: "0 millis",
        arch: "arm64",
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

      // Advance past the 5s host cache TTL but stay within the 15s disk cache TTL.
      yield* TestClock.adjust("6 seconds");
      const second = yield* hostResources.read;
      expect(second.diskUsedPercent).toBe(50);
      expect(yield* Ref.get(diskCalls)).toBe(1);

      // Advance past the 15s disk cache TTL so disk is sampled again.
      yield* TestClock.adjust("10 seconds");
      yield* hostResources.read;
      expect(yield* Ref.get(diskCalls)).toBe(2);
    }).pipe(Effect.provide(testLayer)),
  );
});
