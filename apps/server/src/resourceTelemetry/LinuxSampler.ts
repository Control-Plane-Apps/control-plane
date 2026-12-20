// @effect-diagnostics nodeBuiltinImport:off - Direct procfs/cgroup v2 reads outside the Effect runtime.
import * as NodeFSP from "node:fs/promises";
import { parseMeminfo, swapCounters } from "./LinuxCounters.ts";

type Read = (path: string) => Promise<string>;

function counter(value: string | undefined) {
  if (!value || !/^\d+$/.test(value.trim())) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : null;
}

function cgroup(text: string) {
  const path = /^0::(\/.*)$/m.exec(text)?.[1];
  return path && !path.split("/").some((part) => part === "." || part === "..") ? path : null;
}

function cpu(text: string) {
  // guest and guest_nice are already included in user and nice.
  const fields = /^cpu\s+(.+)$/m.exec(text)?.[1]?.trim().split(/\s+/).slice(0, 8).map(Number);
  if (!fields || fields.length !== 8 || !fields.every((n) => Number.isSafeInteger(n) && n >= 0))
    return null;
  return { fields, total: fields.reduce((a, b) => a + b, 0), idle: fields[3]!, wait: fields[4]! };
}

function delta(now: number | null, before: number | null | undefined) {
  return now !== null && before != null && now >= before ? now - before : null;
}

export interface LinuxAgentTarget {
  readonly threadId: string;
  /** Only a dedicated scope assigned by the launcher can establish ownership. */
  readonly expectedCgroup?: string | null;
  readonly pid?: number | null;
}

interface AgentCounter {
  identity: string;
  usage: number | null;
  peak: number | null;
}

async function readAgent(
  read: Read,
  target: LinuxAgentTarget,
  own: string | null,
  unique: boolean,
  previous: AgentCounter | undefined,
  elapsed: number,
) {
  const { threadId, pid, expectedCgroup: path } = target;
  const unknown = {
    threadId,
    cpuMillicores: null,
    peakCpuMillicores: null,
    memoryBytes: null,
    peakMemoryBytes: null,
  };
  if (
    !unique ||
    !own ||
    !path?.endsWith(".scope") ||
    path === own ||
    own.startsWith(path + "/") ||
    !pid ||
    !Number.isSafeInteger(pid) ||
    pid < 1
  )
    return { sample: unknown };
  const proc = "/proc/" + pid;
  const membership = async () => {
    const [group, stat] = await Promise.all([read(proc + "/cgroup"), read(proc + "/stat")]);
    // comm may contain spaces and parentheses. starttime is field 22.
    const start = counter(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
    return cgroup(group) === path && start !== null ? JSON.stringify([path, pid, start]) : null;
  };
  const identity = await membership();
  if (!identity) return { sample: unknown };
  const base = "/sys/fs/cgroup" + path;
  const [cpuStat, current, peak] = await Promise.all(
    ["/cpu.stat", "/memory.current", "/memory.peak"].map((name) => read(base + name)),
  );
  if (identity !== (await membership())) return { sample: unknown };
  const usage = counter(/^usage_usec (\d+)$/m.exec(cpuStat ?? "")?.[1]);
  const prior = previous?.identity === identity ? previous : undefined;
  const change = delta(usage, prior?.usage);
  const cpuMillicores = change === null ? null : Math.round(change / elapsed);
  const peakCpuMillicores =
    cpuMillicores === null ? null : Math.max(cpuMillicores, prior?.peak ?? 0);
  return {
    sample: {
      threadId,
      cpuMillicores,
      peakCpuMillicores,
      memoryBytes: counter(current),
      peakMemoryBytes: counter(peak),
    },
    next: { identity, usage, peak: peakCpuMillicores },
  };
}

export async function readLinuxGroups(read: Read) {
  return readLimits(read, cgroup(await read("/proc/self/cgroup")));
}

async function readLimits(read: Read, own: string | null) {
  const groups: string[] = [];
  for (let path = own; path && path !== "/"; path = path.slice(0, path.lastIndexOf("/")))
    groups.push(path);
  return Promise.all(
    groups.map(async (path) => {
      const base = "/sys/fs/cgroup" + path;
      const [max, high, current, pressure, quota, cpuStat] = await Promise.all([
        read(base + "/memory.max"),
        read(base + "/memory.high"),
        read(base + "/memory.current"),
        read(base + "/memory.pressure"),
        read(base + "/cpu.max"),
        read(base + "/cpu.stat"),
      ]);
      const [budget, period] = quota.trim().split(/\s+/).map(counter);
      const avg = (kind: string) => {
        const value = Number(new RegExp("^" + kind + " avg10=([\\d.]+)", "m").exec(pressure)?.[1]);
        return value >= 0 && value <= 100 ? value : null;
      };
      const limitBytes = counter(max);
      const currentBytes = counter(current);
      return {
        path,
        limitBytes,
        limitKnown: currentBytes !== null && (max.trim() === "max" || limitBytes !== null),
        highKnown: high.trim() === "max" || counter(high) !== null,
        highBytes: counter(high),
        currentBytes,
        headroomBytes:
          limitBytes !== null && currentBytes !== null
            ? Math.max(0, limitBytes - currentBytes)
            : null,
        someAvg10: avg("some"),
        fullAvg10: avg("full"),
        usageUsec: counter(/^usage_usec (\d+)$/m.exec(cpuStat)?.[1]),
        quotaKnown: !!period && (quota.trim().startsWith("max ") || budget != null),
        quotaMillicores: budget != null && period ? Math.round((budget * 1000) / period) : null,
      };
    }),
  );
}

interface Baseline {
  at: number;
  cpu: ReturnType<typeof cpu>;
  swap: ReturnType<typeof swapCounters> | null;
  agents: Map<string, AgentCounter>;
  usage: Map<string, number | null>;
  cpuCount: number;
}

/** One instance per host reader. Sampling is driven entirely by callers. */
export function makeLinuxSampler(
  options: {
    read?: Read;
    now?: () => number;
  } = {},
) {
  const source = options.read ?? ((path: string) => NodeFSP.readFile(path, "utf8"));
  const read: Read = (path) => source(path).catch(() => "");
  const now = options.now ?? (() => performance.now());
  let baseline: Baseline | undefined;
  let older: Baseline | undefined;
  let latest: Baseline | undefined;
  return async (targets: readonly LinuxAgentTarget[] = []) => {
    const at = now();
    const sampledAt = Math.round(performance.timeOrigin + at);
    // A rapid follow-up still measures fresh counters against a long enough interval.
    const anchor = baseline && at - baseline.at < 100 ? older : baseline;
    const elapsed = anchor ? at - anchor.at : 0;
    // After an idle period the old interval would hide recent activity.
    const previous = elapsed >= 100 && elapsed <= 3000 ? anchor : undefined;
    const [meminfo, stat, vmstat, group] = await Promise.all([
      read("/proc/meminfo"),
      read("/proc/stat"),
      read("/proc/vmstat"),
      read("/proc/self/cgroup"),
    ]);
    const own = cgroup(group);
    const counts = new Map<string, number>();
    for (const { expectedCgroup: path } of targets)
      if (path) counts.set(path, (counts.get(path) ?? 0) + 1);
    const [cgroups, rows] = await Promise.all([
      readLimits(read, own),
      Promise.all(
        targets.map((target) =>
          readAgent(
            read,
            target,
            own,
            counts.get(target.expectedCgroup ?? "") === 1,
            previous?.agents.get(target.threadId),
            elapsed,
          ),
        ),
      ),
    ]);
    const agents = new Map<string, AgentCounter>();
    for (const row of rows) if (row.next) agents.set(row.sample.threadId, row.next);
    const ticks = cpu(stat);
    let swap = null;
    try {
      swap = swapCounters(vmstat);
    } catch {
      /* Counter unavailable. */
    }
    const total = delta(ticks?.total ?? null, previous?.cpu?.total);
    const idle = delta(ticks?.idle ?? null, previous?.cpu?.idle);
    const wait = delta(ticks?.wait ?? null, previous?.cpu?.wait);
    const pages = delta(swap?.pages ?? null, previous?.swap?.pages);
    const cpuCount = stat.match(/^cpu\d+ /gm)?.length ?? 0;
    const usage = new Map(cgroups.map((group) => [group.path, group.usageUsec]));
    // These are overlapping budgets. Never add their usage or deduct a child twice.
    let cpuHeadroomMillicores =
      total && idle !== null && idle <= total && cpuCount && previous?.cpuCount === cpuCount
        ? Math.floor((cpuCount * 1000 * idle) / total)
        : null;
    for (const group of cgroups) {
      if (!group.quotaKnown) {
        cpuHeadroomMillicores = null;
        break;
      }
      if (group.quotaMillicores === null) continue;
      const used = delta(group.usageUsec, previous?.usage.get(group.path));
      if (used === null || cpuHeadroomMillicores === null) {
        cpuHeadroomMillicores = null;
        break;
      }
      cpuHeadroomMillicores = Math.min(
        cpuHeadroomMillicores,
        Math.max(0, group.quotaMillicores - Math.ceil(used / elapsed)),
      );
    }
    const last = latest;
    const swapReset =
      !!last?.swap &&
      swap !== null &&
      (swap.input < last.swap.input || swap.output < last.swap.output);
    const reset =
      !!last &&
      (at < last.at ||
        cpuCount !== last.cpuCount ||
        ticks?.fields.some((value, i) => value < (last.cpu?.fields[i] ?? 0)) ||
        swapReset ||
        usage.size !== last.usage.size ||
        cgroups.some(
          ({ path, usageUsec }) =>
            !last.usage.has(path) ||
            (usageUsec !== null && usageUsec < (last.usage.get(path) ?? 0)),
        ));
    const incompleteCpu =
      !ticks || !cpuCount || cgroups.some((group) => !group.quotaKnown || group.usageUsec === null);
    if (!own || reset || incompleteCpu) cpuHeadroomMillicores = null;
    const current = { at, cpu: ticks, swap, agents, usage, cpuCount };
    if (!last || at >= last.at) {
      latest = current;
      if (reset || incompleteCpu || swap === null || !baseline || at - baseline.at >= 100) {
        older = reset || incompleteCpu || swap === null ? undefined : baseline;
        baseline = current;
      }
    }
    const memory = parseMeminfo(meminfo);
    return {
      sampledAt,
      swapPages: swap?.pages ?? null,
      incompleteCounters: reset || incompleteCpu || swap === null,
      incompleteInterval:
        cpuHeadroomMillicores === null ||
        pages === null ||
        wait === null ||
        !total ||
        idle === null ||
        idle + wait > total,
      incompleteMemory:
        !own ||
        !cgroups.length ||
        cgroups.some(
          (group) =>
            !group.limitKnown ||
            !group.highKnown ||
            group.someAvg10 === null ||
            group.fullAvg10 === null,
        ),
      availableMemoryBytes: memory.availableBytes,
      totalMemoryBytes: memory.totalBytes,
      cpuCount,
      cpuHeadroomMillicores,
      cpuUtilization:
        total && idle !== null && wait !== null && idle + wait <= total
          ? 1 - (idle + wait) / total
          : null,
      ioWaitUtilization: total && wait !== null && wait <= total ? wait / total : null,
      swapBytesPerSecond:
        swapReset || pages === null ? null : Math.round((pages * 4096 * 1000) / elapsed),
      cgroups,
      agents: rows.map((row) => row.sample),
    };
  };
}
export type LinuxSample = Awaited<ReturnType<ReturnType<typeof makeLinuxSampler>>>;
