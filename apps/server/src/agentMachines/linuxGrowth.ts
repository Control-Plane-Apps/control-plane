// @effect-diagnostics nodeBuiltinImport:off - Linux procfs snapshots for one spawned session.
import * as NodeFSP from "node:fs/promises";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { makeWorkloadHistory } from "./linuxCapacity.ts";

export const workloadHistory = makeWorkloadHistory();
export const TurnWorkload = Context.Reference<Effect.Effect<string | undefined> | undefined>(
  "t3/capacity/TurnWorkload",
  {
    defaultValue: () => undefined,
  },
);

// A session in a shared service cannot own the service's counters. Use only
// growth of its directly spawned process's private pages for a lower bound.
// This is never presented as total agent memory or added to an explicit peak.
export async function readPrivateMemory(
  pid: number,
  read = (path: string) => NodeFSP.readFile(path, "utf8"),
) {
  const base = "/proc/" + pid;
  const identity = async () => {
    const stat = await read(base + "/stat");
    const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    if (!start || !/^\d+$/.test(start)) throw new Error("Missing session start time");
    return start;
  };
  const start = await identity();
  const rollup = await read(base + "/smaps_rollup");
  const clean = /^Private_Clean:\s+(\d+) kB$/m.exec(rollup)?.[1];
  const dirty = /^Private_Dirty:\s+(\d+) kB$/m.exec(rollup)?.[1];
  if (!clean || !dirty || start !== (await identity())) throw new Error("Invalid session sample");
  return { start, bytes: (Number(clean) + Number(dirty)) * 1024 };
}

export function measureTurnGrowth(
  pid: number,
  workload: string,
  active: Effect.Effect<boolean>,
  sample = () => readPrivateMemory(pid),
  history = workloadHistory,
) {
  return Effect.gen(function* () {
    if (!(yield* active)) return;
    const initial = yield* Effect.tryPromise(sample);
    let peak = initial.bytes;
    while (yield* active) {
      yield* Effect.sleep("1 second");
      if (!(yield* active)) break;
      const current = yield* Effect.tryPromise(sample);
      if (initial.start !== current.start || !(yield* active)) break;
      peak = Math.max(peak, current.bytes);
    }
    history.observe(workload, peak - initial.bytes);
  }).pipe(Effect.catch((cause) => Effect.logWarning("Skipping agent growth sample", { cause })));
}
