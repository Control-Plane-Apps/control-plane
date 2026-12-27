import { assert, describe, expect, it } from "@effect/vitest";
import { makeLinuxSampler } from "./LinuxSampler.ts";

const scope = "/work/agent.scope";
const target = { threadId: "a", pid: 25, expectedCgroup: scope };
const root = "/sys/fs/cgroup";
const leaf = root + "/work/server.service";
const psi = (some: number, full: number) =>
  `some avg10=${some} avg60=0.00\nfull avg10=${full} avg60=0.00`;

function fixture() {
  const files: Record<string, string> = {
    "/proc/meminfo": "MemTotal: 10240 kB\nMemFree: 1 kB\nMemAvailable: 8200 kB\n",
    "/proc/stat": "cpu  50 0 0 50 0 0 0 0 10 0\ncpu0 50 0 0 50",
    "/proc/vmstat": "pswpin 100\npswpout 30",
    "/proc/self/cgroup": "0::/work/server.service",
    [leaf + "/memory.pressure"]: psi(0, 0),
    [leaf + "/memory.max"]: "max",
    [leaf + "/memory.current"]: "150",
    [root + "/work/cpu.max"]: "100000 100000",
    [root + "/work/cpu.stat"]: "usage_usec 100",
    [leaf + "/cpu.stat"]: "usage_usec 10",
    [leaf + "/cpu.max"]: "62500 100000",
    [root + "/work/memory.max"]: "1000",
    [root + "/work/memory.high"]: "950",
    [root + "/work/memory.current"]: "800",
    [root + "/work/memory.pressure"]: psi(3, 1),
    [root + "/memory.pressure"]: psi(92, 82),
    [root + "/work/noisy.scope/memory.pressure"]: psi(90, 70),
    "/proc/25/cgroup": "0::" + scope,
    "/proc/25/stat": "25 (a)b c) S " + "0 ".repeat(18) + "400 12",
    [root + scope + "/cpu.stat"]: "usage_usec 1234",
    [root + scope + "/memory.current"]: "500",
    [root + scope + "/memory.peak"]: "735",
  };
  let at = 0;
  const paths: string[] = [];
  const read = async (path: string) => {
    paths.push(path);
    const text = files[path];
    if (text === undefined) throw new Error("missing " + path);
    return text;
  };
  return {
    files,
    paths,
    sample: makeLinuxSampler({ read, now: () => at }),
    advance: (ms = 1000) => {
      at += ms;
    },
  };
}

describe("Linux telemetry", () => {
  it("samples only on demand and keeps host and nested cgroup readings separate", async () => {
    const { sample, paths } = fixture();
    assert.isEmpty(paths);
    const result = await sample();
    assert.equal(result.availableMemoryBytes, 8200 * 1024);
    assert.equal(result.cgroups.length, 2);
    assert.include(result.cgroups[0], { limitBytes: null, quotaMillicores: 625, someAvg10: 0 });
    assert.include(result.cgroups[1], {
      headroomBytes: 200,
      highBytes: 950,
      someAvg10: 3,
      fullAvg10: 1,
    });
    assert.isFalse(
      paths.some(
        (p) =>
          p.startsWith("/proc/pressure") || p.includes("noisy") || p === root + "/memory.pressure",
      ),
    );
  });
  it("measures CPU, IO wait and swap traffic over the observed interval excluding guest double counts", async () => {
    const { sample, advance, files } = fixture();
    assert.isNull((await sample()).swapBytesPerSecond);
    advance(2000);
    files["/proc/stat"] = "cpu  75 0 0 115 10 0 0 0 20 0";
    files["/proc/vmstat"] = "pswpin 104\npswpout 32";
    assert.include(await sample(), {
      cpuUtilization: 0.25,
      ioWaitUtilization: 0.1,
      swapBytesPerSecond: 12288,
    });
    advance();
    files["/proc/vmstat"] = "pswpin 0\npswpout 0";
    assert.isNull((await sample()).swapBytesPerSecond);
  });
  it("takes the minimum remaining CPU quota without charging children twice", async () => {
    const { sample, advance, files } = fixture();
    await sample();
    advance();
    files["/proc/stat"] = "cpu  60 0 0 140 0 0 0 0 0 0\ncpu0 60 0 0 140";
    files[root + "/work/cpu.stat"] = "usage_usec 700100";
    files[leaf + "/cpu.stat"] = "usage_usec 200010";
    assert.equal((await sample()).cpuHeadroomMillicores, 300);
    advance();
    delete files[leaf + "/cpu.stat"];
    files["/proc/stat"] = "cpu  60 0 0 240 0 0 0 0 0 0\ncpu0 60 0 0 240";
    assert.isNull((await sample()).cpuHeadroomMillicores);
  });
  it("reports dedicated scope memory, kernel memory peak and peak observed CPU", async () => {
    const { sample, advance, files } = fixture();
    assert.include((await sample([target])).agents[0], {
      cpuMillicores: null,
      memoryBytes: 500,
      peakMemoryBytes: 735,
    });
    advance();
    files[root + scope + "/cpu.stat"] = "usage_usec 1501234";
    assert.include((await sample([target])).agents[0], {
      cpuMillicores: 1500,
      peakCpuMillicores: 1500,
    });
    advance();
    assert.include((await sample([target])).agents[0], {
      cpuMillicores: 0,
      peakCpuMillicores: 1500,
    });
    advance(5000);
    const stale = await sample([target]);
    assert.isNull(stale.agents[0]?.peakCpuMillicores);
    assert.isNull(stale.swapBytesPerSecond);
  });
  it("rejects unverified, shared, reused and moved process associations", async () => {
    const { sample, advance, files } = fixture();
    const shared = await sample([target, { ...target, threadId: "b" }, { threadId: "c" }]);
    assert.isTrue(shared.agents.every((a) => a.memoryBytes === null));
    await sample([target]);
    advance();
    files["/proc/25/stat"] = "25 (new) S " + "0 ".repeat(18) + "500 12";
    assert.isNull((await sample([target])).agents[0]?.cpuMillicores);
    files["/proc/25/cgroup"] = "0::/work/other.scope";
    assert.isNull((await sample([target])).agents[0]?.memoryBytes);
  });
  it("leaves missing counters unknown and rejects absent MemAvailable", async () => {
    const { sample, files } = fixture();
    delete files["/proc/self/cgroup"];
    delete files["/proc/stat"];
    const result = await sample([target]);
    assert.isEmpty(result.cgroups);
    assert.isNull(result.agents[0]?.memoryBytes);
    assert.isNull(result.cpuUtilization);
    files["/proc/meminfo"] = "MemTotal: 10 kB\nMemFree: 4 kB";
    await expect(sample()).rejects.toThrow(/incomplete/);
  });
});
