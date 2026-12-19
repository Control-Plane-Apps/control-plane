// @effect-diagnostics nodeBuiltinImport:off - reads /proc and runs sysctl with a hard timeout, outside any service.
// @effect-diagnostics globalTimers:off - a cold swap sample waits inside a plain Promise reader.
/**
 * The one capacity check for starting an agent. It runs on the machine that
 * will run the agent, right before launch (outside any write transaction),
 * and reads live kernel state only: no reservations and no ledgers. The only
 * thing kept between calls is the last swap counter reading, so a warm check
 * never sleeps.
 *
 * Refuse only when the machine is under memory pressure, is swapping right
 * now, or would drop below a fixed free-memory cushion (or a small margin
 * inside a Linux cgroup limit). Anything unexpected (a read fails, the check
 * is slow) launches anyway and logs why.
 *
 * Set `T3CODE_AGENT_LAUNCH_CHECK=off` on the server to skip it entirely.
 *
 * @module launchCheck
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as Effect from "effect/Effect";

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

export type MachineKind = "mac-mini" | "mac" | "linux";

// Free memory every launch must leave behind. A Mac mini also hosts the
// coordinators and services, so it keeps more. Office PCs run large suites
// and WSL beside Windows, so they keep the most.
const CUSHION_BYTES: Record<MachineKind, number> = {
  mac: 4 * GiB,
  "mac-mini": 6 * GiB,
  linux: 8 * GiB,
};

/** Never hold back more than a quarter of RAM, so small machines can still run agents. */
export function cushionBytes(kind: MachineKind, totalBytes: number): number {
  return Math.min(CUSHION_BYTES[kind], Math.floor(totalBytes / 4));
}

// Small reserve inside a cgroup limit, which already holds memory back for the
// host and other services (such as CI). Never apply the full host cushion on
// top of a service slice.
const CGROUP_MARGIN_MIN_BYTES = 512 * MiB;
const CGROUP_MARGIN_FRACTION = 0.05;

/** Reserve inside a cgroup limit: 512 MiB or 5% of that limit, whichever is larger. */
export function cgroupMarginBytes(limitBytes: number): number {
  return Math.max(CGROUP_MARGIN_MIN_BYTES, Math.floor(limitBytes * CGROUP_MARGIN_FRACTION));
}

// Mac mini model identifiers (M2, M2 Pro, M4, M4 Pro). A Mac mini runs
// coordinators, the Assistant and services, never workers or managers.
const MAC_MINI_MODELS = new Set(["Mac14,3", "Mac14,12", "Mac16,10", "Mac16,11"]);
export const isMacMini = (model: string) =>
  model.startsWith("Macmini") || MAC_MINI_MODELS.has(model.trim());

/** Which agent roles this machine may run. Product rule, not a measurement. */
export const executionFor = (kind: MachineKind) => ({
  worker: kind !== "mac-mini",
  manager: kind !== "mac-mini",
  standing: true,
});

// Linux PSI thresholds, as percentages of the last 10 seconds. `full` means
// every task in the cgroup was stalled on memory.
// `some` above 40% means at least one task waited on memory most of the time.
const PSI_FULL_LIMIT = 10;
const PSI_SOME_LIMIT = 40;
// Swap traffic per second that counts as swapping now. Idle machines still
// page a little; 4 MiB/s sustained is real swapping.
const SWAP_BYTES_PER_SECOND = 4 * 1024 * 1024;
const SWAP_INTERVAL_MS = 500;
// A swap counter reading this recent is the baseline for the next check, so
// the hot path reads the counters once and never sleeps. Older baselines are
// dropped and a fresh pair of readings is taken.
const SWAP_BASELINE_MAX_AGE_MS = 10_000;
// Windows shorter than this are too noisy to rate; reuse the last rate.
const SWAP_MIN_WINDOW_MS = 250;

export type Pressure = "normal" | "warn" | "critical";

const severity = { normal: 0, warn: 1, critical: 2 };

export interface CgroupMemory {
  /** Tightest `memory.max` along this process's cgroup v2 path. */
  readonly limitBytes: number;
  /** Remaining bytes below `limitBytes` (`max(0, memory.max - memory.current)`). */
  readonly headroomBytes: number;
}

export interface HostMemory {
  readonly kind: MachineKind;
  readonly totalBytes: number;
  /** Host memory a new process can get without swapping (Linux MemAvailable, macOS vm_stat). */
  readonly availableBytes: number;
  /** Tightest Linux cgroup v2 memory.max limit on this process's path, when bounded. */
  readonly cgroup?: CgroupMemory;
  readonly pressure: Pressure;
  readonly pressureDetail?: string;
  /** Bytes swapped in plus out per second, measured just now. */
  readonly swapBytesPerSecond: number;
}

export type LaunchDecision =
  | {
      readonly ok: true;
      /** Bytes available beyond the binding cushion or cgroup margin. Undefined when the check was skipped. */
      readonly spareBytes?: number;
      readonly kind?: MachineKind;
    }
  | { readonly ok: false; readonly reason: string; readonly kind: MachineKind };

const gb = (bytes: number) => (bytes / GiB).toFixed(1).replace(/\.0$/, "") + " GB";

/** Pure decision over one reading. `estimateBytes` is an optional extra need for this agent. */
export function decideLaunch(memory: HostMemory, label: string, estimateBytes = 0): LaunchDecision {
  const { kind } = memory;
  if (memory.pressure !== "normal")
    return {
      ok: false,
      kind,
      reason: `Memory pressure on ${label} is ${memory.pressure}${memory.pressureDetail ? ` (${memory.pressureDetail})` : ""}`,
    };
  if (memory.swapBytesPerSecond >= SWAP_BYTES_PER_SECOND)
    return {
      ok: false,
      kind,
      reason: `${label} is swapping (${(memory.swapBytesPerSecond / 1024 ** 2).toFixed(1)} MB/s)`,
    };
  const hostCushion = cushionBytes(kind, memory.totalBytes);
  const hostSpare = memory.availableBytes - hostCushion;
  const cgroup = memory.cgroup;
  const cgroupMargin = cgroup ? cgroupMarginBytes(cgroup.limitBytes) : undefined;
  const cgroupSpare =
    cgroup && cgroupMargin !== undefined ? cgroup.headroomBytes - cgroupMargin : undefined;
  const serviceBound = cgroupSpare !== undefined && cgroupSpare < hostSpare;
  const spareBytes = serviceBound ? cgroupSpare : hostSpare;
  if (spareBytes <= estimateBytes) {
    const estimate = estimateBytes > 0 ? `, ${gb(estimateBytes)} estimate` : "";
    if (serviceBound && cgroup && cgroupMargin !== undefined)
      return {
        ok: false,
        kind,
        reason: `Not enough memory on ${label} (service limit): ${gb(cgroup.headroomBytes)} available below ${gb(cgroup.limitBytes)} memory.max, ${gb(cgroupMargin)} margin${estimate}`,
      };
    return {
      ok: false,
      kind,
      reason: `Not enough memory on ${label} (host): ${gb(memory.availableBytes)} available, ${gb(hostCushion)} cushion${estimate}`,
    };
  }
  return { ok: true, spareBytes, kind };
}

/** A launch refusal is temporary: a later attempt can succeed once memory frees up. */
export const isCapacityShortage = (reason: string | null | undefined) =>
  !!reason &&
  (/^(Not enough memory on |Memory pressure on )/.test(reason) ||
    / is swapping \(/.test(reason) ||
    // Linked machines on 0.0.128 and earlier report these.
    reason === "insufficient memory after pending demand" ||
    reason === "insufficient CPU after pending demand");

/**
 * Whether a refusal is worth retrying later. Peers on 0.0.128 and earlier also report
 * an expired or unsafe controller sample, which clears on its own.
 */
export const capacityWake = (reason: string | null | undefined): true | undefined =>
  isCapacityShortage(reason) ||
  reason === "stale capacity decision" ||
  reason === "capacity controller: unsafe"
    ? true
    : undefined;

// ---- Linux readers ----

export function parseMeminfo(text: string) {
  const field = (name: string) => {
    const match = new RegExp(`^${name}:\\s+(\\d+) kB`, "m").exec(text);
    return match ? Number(match[1]) * 1024 : undefined;
  };
  const total = field("MemTotal");
  const available = field("MemAvailable");
  if (total === undefined || available === undefined) throw new Error("meminfo is incomplete");
  return { totalBytes: total, availableBytes: available };
}

export function parsePsi(text: string) {
  const avg10 = (line: string) => {
    const match = new RegExp(`^${line} avg10=([\\d.]+)`, "m").exec(text);
    if (!match) throw new Error("PSI is incomplete");
    return Number(match[1]);
  };
  return { some: avg10("some"), full: avg10("full") };
}

export function psiPressure(psi: { some: number; full: number }): Pressure {
  if (psi.full > PSI_FULL_LIMIT) return "critical";
  if (psi.some > PSI_SOME_LIMIT) return "warn";
  return "normal";
}

/** Pages swapped in plus out since boot. */
export function parseVmstatSwap(text: string) {
  const field = (name: string) => {
    const match = new RegExp(`^${name} (\\d+)$`, "m").exec(text);
    if (!match) throw new Error("vmstat is incomplete");
    return Number(match[1]);
  };
  return field("pswpin") + field("pswpout");
}

/** Tightest headroom and worst pressure along this process's cgroup v2 path. */
export async function readCgroupMemory(
  read: (path: string) => Promise<string> = (path) => NodeFSP.readFile(path, "utf8"),
): Promise<Pick<HostMemory, "cgroup" | "pressure" | "pressureDetail">> {
  const self = await read("/proc/self/cgroup").catch(() => "");
  const path = /^0::(\/.*)$/m.exec(self)?.[1];
  if (!path) return { pressure: "normal" };
  let pressure: Pressure = "normal";
  let pressureDetail: string | undefined;
  let tightest:
    | { readonly limitBytes: number; readonly headroomBytes: number; readonly spare: number }
    | undefined;
  for (let dir = path; dir !== "/" && dir !== ""; dir = dir.slice(0, dir.lastIndexOf("/")) || "/") {
    const base = "/sys/fs/cgroup" + dir;
    // Root PSI includes unrelated jobs stalled inside their own memory limits.
    const [rawMax, psi] = await Promise.all([
      read(base + "/memory.max").catch(() => "max"),
      read(base + "/memory.pressure")
        .then(parsePsi)
        .catch(() => undefined),
    ]);
    if (psi) {
      const level = psiPressure(psi);
      if (pressureDetail === undefined || severity[level] > severity[pressure]) {
        pressure = level;
        pressureDetail = `${dir} PSI some ${psi.some}%, full ${psi.full}%`;
      }
    }
    const max = rawMax.trim();
    if (max === "" || max === "max") continue;
    const limitBytes = Number(max);
    const currentRaw = (await read(base + "/memory.current").catch(() => "")).trim();
    if (currentRaw === "") continue;
    const current = Number(currentRaw);
    if (!Number.isFinite(limitBytes) || limitBytes < 0 || !Number.isFinite(current)) continue;
    const headroomBytes = Math.max(0, limitBytes - current);
    const spare = headroomBytes - cgroupMarginBytes(limitBytes);
    if (
      tightest === undefined ||
      spare < tightest.spare ||
      (spare === tightest.spare && headroomBytes < tightest.headroomBytes)
    ) {
      tightest = { limitBytes, headroomBytes, spare };
    }
  }
  return {
    ...(tightest
      ? { cgroup: { limitBytes: tightest.limitBytes, headroomBytes: tightest.headroomBytes } }
      : {}),
    pressure,
    ...(pressureDetail ? { pressureDetail } : {}),
  };
}

const readText = (path: string) => NodeFSP.readFile(path, "utf8");
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface SwapSamplerOptions {
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly interval?: number;
}

/**
 * Swap traffic per second from cumulative counters. Compares this reading with
 * the previous one when it is at most 10 seconds old, so a warm call reads the
 * counters once. Only a cold call (first, or after 10 quiet seconds) waits
 * `interval` for a second reading.
 */
export function makeSwapSampler(options: SwapSamplerOptions = {}) {
  const now = options.now ?? Date.now;
  const wait = options.sleep ?? sleep;
  const interval = options.interval ?? SWAP_INTERVAL_MS;
  let baseline: { readonly at: number; readonly bytes: number } | undefined;
  let lastRate = 0;
  return async <T>(
    read: () => Promise<T>,
    swapBytes: (sample: T) => number,
  ): Promise<{ readonly sample: T; readonly bytesPerSecond: number }> => {
    const at = now();
    const sample = await read();
    const bytes = swapBytes(sample);
    const age = baseline ? at - baseline.at : Number.POSITIVE_INFINITY;
    if (baseline && age >= 0 && age <= SWAP_BASELINE_MAX_AGE_MS) {
      if (age < SWAP_MIN_WINDOW_MS) return { sample, bytesPerSecond: lastRate };
      lastRate = Math.max(0, ((bytes - baseline.bytes) * 1000) / age);
      baseline = { at, bytes };
      return { sample, bytesPerSecond: lastRate };
    }
    await wait(interval);
    const after = await read();
    const afterBytes = swapBytes(after);
    lastRate = Math.max(0, ((afterBytes - bytes) * 1000) / interval);
    baseline = { at: now(), bytes: afterBytes };
    return { sample: after, bytesPerSecond: lastRate };
  };
}
export type SwapSampler = ReturnType<typeof makeSwapSampler>;

const linuxSwap = makeSwapSampler();
const macSwap = makeSwapSampler();

/**
 * Linux reads only meminfo, memory PSI, vmstat and the cgroup files on this
 * process's path. Nothing from Windows or any published sample is consulted.
 */
export async function readLinux(
  read: (path: string) => Promise<string> = readText,
  swap: SwapSampler = linuxSwap,
): Promise<HostMemory> {
  const [meminfo, swapRate, cgroup] = await Promise.all([
    read("/proc/meminfo").then(parseMeminfo),
    swap(
      () => read("/proc/vmstat").then(parseVmstatSwap),
      (pages) => pages * 4096,
    ),
    readCgroupMemory(read),
  ]);
  return {
    kind: "linux",
    totalBytes: meminfo.totalBytes,
    availableBytes: meminfo.availableBytes,
    ...cgroup,
    swapBytesPerSecond: swapRate.bytesPerSecond,
  };
}

// ---- macOS readers ----

export function parseVmStat(text: string) {
  const pageSize = Number(/page size of (\d+) bytes/.exec(text)?.[1]);
  const field = (name: string) => {
    const match = new RegExp(`^${name}:\\s+(\\d+)\\.?$`, "m").exec(text);
    if (!match) throw new Error(`vm_stat has no ${name}`);
    return Number(match[1]);
  };
  if (!Number.isFinite(pageSize) || pageSize <= 0) throw new Error("vm_stat has no page size");
  return {
    // Free plus what the kernel hands out without swapping: inactive and
    // speculative file pages and purgeable memory.
    availableBytes:
      (field("Pages free") +
        field("Pages inactive") +
        field("Pages speculative") +
        field("Pages purgeable")) *
      pageSize,
    swapBytes: (field("Swapins") + field("Swapouts")) * pageSize,
  };
}

/** `kern.memorystatus_vm_pressure_level`: 1 normal, 2 warn, 4 critical. */
export function macPressure(level: number): Pressure {
  return level >= 4 ? "critical" : level >= 2 ? "warn" : "normal";
}

const run = (file: string, args: readonly string[]) =>
  new Promise<string>((resolve, reject) =>
    NodeChildProcess.execFile(
      file,
      args,
      { timeout: 1500, maxBuffer: 64 * 1024, encoding: "utf8" },
      (error, output) => (error ? reject(error) : resolve(output)),
    ),
  );

// The model never changes while the server runs, so read it once.
let macKind: Promise<MachineKind> | undefined;
const cachedMacKind = () =>
  (macKind ??= run("/usr/sbin/sysctl", ["-n", "hw.model"]).then(
    (model) => (isMacMini(model) ? "mac-mini" : "mac"),
    () => {
      macKind = undefined;
      return "mac" as const;
    },
  ));

/** One sysctl and one vm_stat when warm; a cold call adds a second vm_stat. */
export async function readMac(
  exec: (file: string, args: readonly string[]) => Promise<string> = run,
  swap: SwapSampler = macSwap,
  kind: () => Promise<MachineKind> = cachedMacKind,
): Promise<HostMemory> {
  const [level, vm, machine] = await Promise.all([
    exec("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"]).then((out) =>
      out.trim(),
    ),
    swap(
      () => exec("/usr/bin/vm_stat", []).then(parseVmStat),
      (sample) => sample.swapBytes,
    ),
    kind(),
  ]);
  const pressure = macPressure(Number(level));
  return {
    kind: machine,
    totalBytes: NodeOS.totalmem(),
    availableBytes: vm.sample.availableBytes,
    pressure,
    ...(pressure === "normal" ? {} : { pressureDetail: `level ${level}` }),
    swapBytesPerSecond: vm.bytesPerSecond,
  };
}

/** Reads this machine's memory state. Unsupported platforms fail, which launches anyway. */
export const readHostMemory = (platform: NodeJS.Platform): Promise<HostMemory> =>
  platform === "linux"
    ? readLinux()
    : platform === "darwin"
      ? readMac()
      : Promise.reject(new Error(`no launch check for ${platform}`));

/** Machine kind without measuring, for the role rule. */
export const machineKind = (platform: NodeJS.Platform): Promise<MachineKind> =>
  platform === "linux"
    ? Promise.resolve("linux")
    : platform === "darwin"
      ? cachedMacKind()
      : Promise.resolve("linux");

export interface LaunchCheckInput {
  readonly label: string;
  readonly estimateBytes?: number;
  readonly env: NodeJS.ProcessEnv;
  readonly read: () => Promise<HostMemory>;
}

/**
 * Runs the check with a 2 second budget. Fails open: any error or timeout
 * logs a warning and allows the launch.
 */
export const launchCheck = (input: LaunchCheckInput): Effect.Effect<LaunchDecision> => {
  if (input.env.T3CODE_AGENT_LAUNCH_CHECK?.trim().toLowerCase() === "off")
    return Effect.succeed({ ok: true });
  return Effect.tryPromise(input.read).pipe(
    Effect.timeout("2 seconds"),
    Effect.map((memory) => decideLaunch(memory, input.label, input.estimateBytes)),
    Effect.catch((cause) =>
      Effect.logWarning("agent launch check skipped, launching anyway", { cause }).pipe(
        Effect.as<LaunchDecision>({ ok: true }),
      ),
    ),
  );
};
