// @effect-diagnostics nodeBuiltinImport:off - reads /proc and runs sysctl with a hard timeout, outside any service.
// @effect-diagnostics globalTimers:off - the swap sample waits inside a plain Promise reader.
/**
 * The one capacity check for starting an agent. It runs on the machine that
 * will run the agent, right before launch, and reads live kernel state only:
 * no reservations, no ledgers, no samples kept between calls.
 *
 * Refuse only when the machine is under memory pressure, is swapping right
 * now, or would drop below a fixed free-memory cushion. Anything unexpected
 * (a read fails, the check is slow) launches anyway and logs why.
 *
 * Set `T3CODE_AGENT_LAUNCH_CHECK=off` on the server to skip it entirely.
 *
 * @module launchCheck
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as Effect from "effect/Effect";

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
// every task was stalled on memory; above 10% the machine is thrashing.
// `some` above 40% means at least one task waited on memory most of the time.
const PSI_FULL_LIMIT = 10;
const PSI_SOME_LIMIT = 40;
// Swap traffic per second that counts as swapping now. Idle machines still
// page a little; 4 MiB/s sustained is real swapping.
const SWAP_BYTES_PER_SECOND = 4 * 1024 * 1024;
const SWAP_INTERVAL_MS = 500;

export type Pressure = "normal" | "warn" | "critical";

export interface HostMemory {
  readonly kind: MachineKind;
  readonly totalBytes: number;
  /** Memory a new process can get without swapping, after any service limit. */
  readonly availableBytes: number;
  readonly pressure: Pressure;
  readonly pressureDetail?: string;
  /** Bytes swapped in plus out per second, measured just now. */
  readonly swapBytesPerSecond: number;
}

export type LaunchDecision =
  | {
      readonly ok: true;
      /** Bytes available beyond the cushion. Undefined when the check was skipped. */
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
  const cushion = cushionBytes(kind, memory.totalBytes);
  const spareBytes = memory.availableBytes - cushion;
  if (spareBytes <= estimateBytes)
    return {
      ok: false,
      kind,
      reason:
        `Not enough memory on ${label}: ${gb(memory.availableBytes)} available, ${gb(cushion)} cushion` +
        (estimateBytes > 0 ? `, ${gb(estimateBytes)} estimate` : ""),
    };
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

/** Smallest `memory.max - memory.current` along this process's cgroup v2 path. */
export async function cgroupHeadroom(
  read: (path: string) => Promise<string> = (path) => NodeFSP.readFile(path, "utf8"),
): Promise<number | undefined> {
  const self = await read("/proc/self/cgroup").catch(() => "");
  const path = /^0::(\/.*)$/m.exec(self)?.[1];
  if (!path) return undefined;
  let headroom: number | undefined;
  for (let dir = path; dir !== "/" && dir !== ""; dir = dir.slice(0, dir.lastIndexOf("/")) || "/") {
    const base = "/sys/fs/cgroup" + dir;
    const max = (await read(base + "/memory.max").catch(() => "max")).trim();
    if (max === "max") continue;
    const current = Number((await read(base + "/memory.current").catch(() => "")).trim());
    if (!Number.isFinite(current)) continue;
    const room = Math.max(0, Number(max) - current);
    headroom = headroom === undefined ? room : Math.min(headroom, room);
  }
  return headroom;
}

const readText = (path: string) => NodeFSP.readFile(path, "utf8");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Linux reads only meminfo, memory PSI, vmstat and the cgroup files on this
 * process's path. Nothing from Windows or any published sample is consulted.
 */
export async function readLinux(
  read: (path: string) => Promise<string> = readText,
  interval = SWAP_INTERVAL_MS,
): Promise<HostMemory> {
  const [meminfo, psi, before] = await Promise.all([
    read("/proc/meminfo").then(parseMeminfo),
    // Kernels without PSI cannot report pressure; swap and the cushion still apply.
    read("/proc/pressure/memory").then(parsePsi, () => undefined),
    read("/proc/vmstat").then(parseVmstatSwap),
  ]);
  const headroom = await cgroupHeadroom(read);
  await sleep(interval);
  const after = parseVmstatSwap(await read("/proc/vmstat"));
  return {
    kind: "linux",
    totalBytes: meminfo.totalBytes,
    availableBytes:
      headroom === undefined ? meminfo.availableBytes : Math.min(meminfo.availableBytes, headroom),
    pressure: psi ? psiPressure(psi) : "normal",
    ...(psi ? { pressureDetail: `PSI some ${psi.some}%, full ${psi.full}%` } : {}),
    swapBytesPerSecond: ((after - before) * 4096 * 1000) / interval,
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

async function readMac(): Promise<HostMemory> {
  const [sysctl, before] = await Promise.all([
    run("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level", "hw.model"]),
    run("/usr/bin/vm_stat", []).then(parseVmStat),
  ]);
  const [level = "", model = ""] = sysctl.trim().split("\n");
  await sleep(SWAP_INTERVAL_MS);
  const after = parseVmStat(await run("/usr/bin/vm_stat", []));
  const pressure = macPressure(Number(level));
  return {
    kind: isMacMini(model) ? "mac-mini" : "mac",
    totalBytes: NodeOS.totalmem(),
    availableBytes: after.availableBytes,
    pressure,
    ...(pressure === "normal" ? {} : { pressureDetail: `level ${level.trim()}` }),
    swapBytesPerSecond: ((after.swapBytes - before.swapBytes) * 1000) / SWAP_INTERVAL_MS,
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
      ? run("/usr/sbin/sysctl", ["-n", "hw.model"]).then(
          (model) => (isMacMini(model) ? "mac-mini" : "mac"),
          () => "mac" as const,
        )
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
