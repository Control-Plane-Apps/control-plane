import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { TestClock } from "effect/testing";

import {
  capacityWake,
  cgroupHeadroom,
  cushionBytes,
  decideLaunch,
  executionFor,
  type HostMemory,
  isCapacityShortage,
  isMacMini,
  launchCheck,
  macPressure,
  parseMeminfo,
  parsePsi,
  parseVmStat,
  parseVmstatSwap,
  psiPressure,
  readLinux,
} from "./launchCheck.ts";

const GiB = 1024 ** 3;
const office: HostMemory = {
  kind: "linux",
  totalBytes: 64 * GiB,
  availableBytes: 20 * GiB,
  pressure: "normal",
  swapBytesPerSecond: 0,
};

describe("decideLaunch", () => {
  it("launches with the spare memory beyond the cushion", () => {
    assert.deepStrictEqual(decideLaunch(office, "Office-1"), {
      ok: true,
      kind: "linux",
      spareBytes: 12 * GiB,
    });
  });

  it("refuses below the cushion with the numbers", () => {
    const decision = decideLaunch({ ...office, availableBytes: 6.1 * GiB }, "Office-1");
    assert.deepStrictEqual(decision, {
      ok: false,
      kind: "linux",
      reason: "Not enough memory on Office-1: 6.1 GB available, 8 GB cushion",
    });
  });

  it("compares the estimate with available memory minus the cushion", () => {
    assert.isTrue(decideLaunch(office, "Office-1", 11 * GiB).ok);
    assert.deepStrictEqual(decideLaunch(office, "Office-1", 12 * GiB), {
      ok: false,
      kind: "linux",
      reason: "Not enough memory on Office-1: 20 GB available, 8 GB cushion, 12 GB estimate",
    });
  });

  it("refuses under pressure or while swapping, before looking at free memory", () => {
    assert.deepStrictEqual(
      decideLaunch(
        { ...office, pressure: "critical", pressureDetail: "PSI some 60%, full 12%" },
        "Office-2",
      ),
      {
        ok: false,
        kind: "linux",
        reason: "Memory pressure on Office-2 is critical (PSI some 60%, full 12%)",
      },
    );
    assert.deepStrictEqual(decideLaunch({ ...office, pressure: "warn" }, "MacBook"), {
      ok: false,
      kind: "linux",
      reason: "Memory pressure on MacBook is warn",
    });
    assert.deepStrictEqual(
      decideLaunch({ ...office, swapBytesPerSecond: 12 * 1024 ** 2 }, "Office-2"),
      { ok: false, kind: "linux", reason: "Office-2 is swapping (12.0 MB/s)" },
    );
    assert.isTrue(decideLaunch({ ...office, swapBytesPerSecond: 1024 ** 2 }, "Office-2").ok);
  });

  it("uses the cushion for each machine kind, capped at a quarter of RAM", () => {
    assert.strictEqual(cushionBytes("mac", 32 * GiB), 4 * GiB);
    assert.strictEqual(cushionBytes("mac-mini", 16 * GiB), 4 * GiB);
    assert.strictEqual(cushionBytes("mac-mini", 32 * GiB), 6 * GiB);
    assert.strictEqual(cushionBytes("linux", 64 * GiB), 8 * GiB);
  });

  it("every refusal it makes is a retryable shortage", () => {
    for (const memory of [
      { ...office, availableBytes: GiB },
      { ...office, pressure: "warn" as const },
      { ...office, swapBytesPerSecond: 100 * 1024 ** 2 },
    ]) {
      const decision = decideLaunch(memory, "Office-1");
      assert.isFalse(decision.ok);
      if (decision.ok) continue;
      assert.isTrue(isCapacityShortage(decision.reason));
      assert.isTrue(capacityWake(decision.reason));
    }
    assert.isTrue(isCapacityShortage("insufficient memory after pending demand"));
    assert.isTrue(capacityWake("stale capacity decision"));
    assert.isFalse(isCapacityShortage("stale capacity decision"));
    assert.isUndefined(capacityWake("Linked identity changed or held"));
  });
});

describe("roles", () => {
  it("keeps workers and managers off a Mac mini", () => {
    assert.isTrue(isMacMini("Macmini9,1"));
    assert.isTrue(isMacMini("Mac14,3\n"));
    assert.isFalse(isMacMini("Mac16,1"));
    assert.deepStrictEqual(executionFor("mac-mini"), {
      worker: false,
      manager: false,
      standing: true,
    });
    assert.deepStrictEqual(executionFor("linux"), { worker: true, manager: true, standing: true });
  });
});

describe("readers", () => {
  it("parses Linux meminfo, PSI and swap counters", () => {
    assert.deepStrictEqual(
      parseMeminfo("MemTotal:       32795436 kB\nMemFree:  100 kB\nMemAvailable:   25976348 kB\n"),
      { totalBytes: 32795436 * 1024, availableBytes: 25976348 * 1024 },
    );
    assert.throws(() => parseMeminfo("MemTotal: 1 kB\n"));
    const psi = parsePsi(
      "some avg10=38.17 avg60=74.55 avg300=86.81 total=1\nfull avg10=5.00 avg60=73.54 avg300=85.96 total=1\n",
    );
    assert.deepStrictEqual(psi, { some: 38.17, full: 5 });
    assert.strictEqual(psiPressure(psi), "normal");
    assert.strictEqual(psiPressure({ some: 41, full: 0 }), "warn");
    assert.strictEqual(psiPressure({ some: 41, full: 10.5 }), "critical");
    assert.strictEqual(parseVmstatSwap("nr_free_pages 1\npswpin 7\npswpout 3\n"), 10);
  });

  it("caps available memory by the tightest cgroup limit on the path", async () => {
    const files: Record<string, string> = {
      "/proc/self/cgroup": "0::/system.slice/agent.service\n",
      "/sys/fs/cgroup/system.slice/agent.service/memory.max": String(4 * GiB),
      "/sys/fs/cgroup/system.slice/agent.service/memory.current": String(3 * GiB),
      "/sys/fs/cgroup/system.slice/memory.max": "max\n",
    };
    const read = (path: string) =>
      path in files ? Promise.resolve(files[path]!) : Promise.reject(new Error(path));
    assert.strictEqual(await cgroupHeadroom(read), GiB);
    assert.isUndefined(await cgroupHeadroom(() => Promise.resolve("0::/\n")));
  });

  it.effect(
    "admits a roomy Linux host while Windows memory is low and its sample keeps changing",
    () =>
      Effect.gen(function* () {
        // Office-1 on December 18: 47 GB MemAvailable in WSL, quiet PSI, Windows
        // reporting a few GB free and a different figure on every read.
        const service = "/system.slice/control-plane-agent.service";
        let windowsFree = 3 * GiB;
        const windowsSample = "/mnt/c/ProgramData/control-plane/capacity.json";
        const files: Record<string, () => string> = {
          "/proc/meminfo": () => "MemTotal:       65536000 kB\nMemAvailable:   49283072 kB\n",
          "/proc/pressure/memory": () =>
            "some avg10=0.40 avg60=0.20 avg300=0.10 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n",
          "/proc/vmstat": () => "pswpin 120\npswpout 80\n",
          "/proc/self/cgroup": () => `0::${service}\n`,
          [`/sys/fs/cgroup${service}/memory.max`]: () => String(55 * GiB),
          [`/sys/fs/cgroup${service}/memory.current`]: () => String(6 * GiB),
          "/sys/fs/cgroup/system.slice/memory.max": () => "max\n",
          [windowsSample]: () => `{"windowsFreeBytes":${(windowsFree -= GiB / 2)}}`,
        };
        const reads: string[] = [];
        const read = (path: string) => {
          reads.push(path);
          const file = files[path];
          return file ? Promise.resolve(file()) : Promise.reject(new Error(path));
        };
        const env = { T3CODE_AGENT_CAPACITY_CONTROLLER: windowsSample };
        const check = launchCheck({
          label: "Office-1",
          env,
          estimateBytes: GiB / 2,
          read: () => readLinux(read, 1),
        });

        for (const _ of [1, 2, 3]) {
          assert.deepStrictEqual(yield* check, {
            ok: true,
            kind: "linux",
            spareBytes: 49283072 * 1024 - 8 * GiB,
          });
          windowsFree = Math.max(0, windowsFree - GiB);
        }
        assert.notInclude(reads, windowsSample);
        for (const path of reads)
          assert.match(
            path,
            /^\/proc\/(meminfo|pressure\/memory|vmstat|self\/cgroup)$|^\/sys\/fs\/cgroup\//,
          );
      }),
  );

  it("parses macOS vm_stat and pressure levels", () => {
    const text = [
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
      "Pages free:                               1000.",
      "Pages active:                             9999.",
      "Pages inactive:                           2000.",
      "Pages speculative:                         500.",
      "Pages purgeable:                           100.",
      "Swapins:                                    40.",
      "Swapouts:                                   60.",
    ].join("\n");
    assert.deepStrictEqual(parseVmStat(text), {
      availableBytes: 3600 * 16384,
      swapBytes: 100 * 16384,
    });
    assert.strictEqual(macPressure(1), "normal");
    assert.strictEqual(macPressure(2), "warn");
    assert.strictEqual(macPressure(4), "critical");
  });
});

describe("launchCheck", () => {
  const input = { label: "Office-1", env: {} };

  it.effect("decides from the reading", () =>
    Effect.gen(function* () {
      const decision = yield* launchCheck({
        ...input,
        read: () => Promise.resolve({ ...office, pressure: "critical" as const }),
      });
      assert.deepStrictEqual(decision, {
        ok: false,
        kind: "linux",
        reason: "Memory pressure on Office-1 is critical",
      });
    }),
  );

  it.effect("is skipped entirely when turned off", () =>
    Effect.gen(function* () {
      let reads = 0;
      const decision = yield* launchCheck({
        ...input,
        env: { T3CODE_AGENT_LAUNCH_CHECK: "Off" },
        read: () => {
          reads++;
          return Promise.resolve({ ...office, availableBytes: 0 });
        },
      });
      assert.deepStrictEqual(decision, { ok: true });
      assert.strictEqual(reads, 0);
    }),
  );

  it.effect("fails open when the reading fails", () =>
    Effect.gen(function* () {
      const decision = yield* launchCheck({
        ...input,
        read: () => Promise.reject(new Error("no /proc")),
      });
      assert.deepStrictEqual(decision, { ok: true });
    }),
  );

  it.effect("fails open after two seconds", () =>
    Effect.gen(function* () {
      const fiber = yield* launchCheck({ ...input, read: () => new Promise(() => {}) }).pipe(
        Effect.forkChild,
      );
      yield* TestClock.adjust("2 seconds");
      assert.deepStrictEqual(yield* Fiber.join(fiber), { ok: true });
    }),
  );
});
