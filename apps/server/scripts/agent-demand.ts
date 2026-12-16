// @effect-diagnostics nodeBuiltinImport:off
import * as NodeUtil from "node:util";
import * as Schema from "effect/Schema";

const id = Schema.NonEmptyString.check(Schema.isPattern(/^\S(?:.*\S)?$/));
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const positive = Schema.Int.check(Schema.isGreaterThan(0));
const identity = { pid: positive, start: id };
const root = Schema.Struct({
  ...identity,
  projectId: id,
  threadId: id,
  requestId: id,
});

// The collector supplies the complete, dedicated provider trees only. Pair
// self CPU counters (never waited-for child time) by kernel birth identity.
// Linux uses user + system ticks and CLK_TCK, Mac uses user + system ns
// and 1e9. Memory is normalized to bytes before crossing this boundary.
const processSample = Schema.Struct({
  ...identity,
  parent: Schema.NullOr(Schema.Struct(identity)),
  before: Schema.Struct({ start: id, cpu: count, rssBytes: count }),
  cpu: count,
  rssBytes: count,
  // Only exclusive resident bytes already charged by the host are creditable.
  // Without this measurement RSS still bounds demand but earns no credit.
  chargedPrivateBytes: Schema.optionalKey(count),
});
const sampleWindow = Schema.Struct({
  machine: id,
  environmentId: id,
  boot: id,
  sampledAt: positive,
  elapsedMs: positive,
  ticksPerSecond: positive,
  complete: Schema.Literal(true),
  roots: Schema.Array(root),
  processes: Schema.Array(processSample),
});
const decode = Schema.decodeUnknownSync(
  Schema.Struct({
    history: Schema.Array(
      Schema.Struct({ ...sampleWindow.fields, measurement: id, expiresAt: positive }),
    ),
    current: sampleWindow,
  }),
);
export type AgentDemandInput = ReturnType<typeof decode>;
type Target = Pick<typeof sampleWindow.Type, "machine" | "environmentId" | "boot">;
type Forecast = { measurement: string; bytes: number; millicores: number };
type Credit = { requestId: string; bytes: number; millicores: number };

function requireEvidence(ok: boolean, message: string) {
  if (!ok) throw new Error(message);
}

function measure(target: Target, sample: typeof sampleWindow.Type) {
  const { machine, environmentId, boot, ticksPerSecond, elapsedMs } = sample;
  requireEvidence(
    machine === target.machine && environmentId === target.environmentId && boot === target.boot,
    "wrong demand destination",
  );
  requireEvidence(
    machine === "Office-1" ||
      machine === "Office-2" ||
      ((machine === "Mac16,1" || machine === "Mac14,3") && ticksPerSecond === 1e9),
    "unsupported process counter",
  );
  const children = new Map<number, number[]>();
  const processes = new Map<number, typeof processSample.Type>();
  for (const row of sample.processes) {
    const existing = processes.get(row.pid);
    if (existing) {
      requireEvidence(NodeUtil.isDeepStrictEqual(existing, row), "conflicting process samples");
      continue;
    }
    requireEvidence(row.before.start === row.start && row.cpu >= row.before.cpu, "unstable PID");
    requireEvidence((row.chargedPrivateBytes ?? 0) <= row.rssBytes, "invalid resident charge");
    processes.set(row.pid, row);
    if (row.parent) {
      const list = children.get(row.parent.pid) ?? [];
      list.push(row.pid);
      children.set(row.parent.pid, list);
    }
  }

  const seen = new Set<number>();
  const threads = new Set<string>();
  const requests = new Set<string>();
  const results = sample.roots.map((owner) => {
    requireEvidence(
      !threads.has(owner.threadId) && !requests.has(owner.requestId),
      "ambiguous agent ownership",
    );
    threads.add(owner.threadId);
    requests.add(owner.requestId);
    const provider = processes.get(owner.pid);
    requireEvidence(provider?.start === owner.start && provider.parent === null, "wrong provider");
    let before = 0;
    let after = 0;
    let resident = 0;
    let ticks = 0n;
    const queue = [owner.pid];
    for (const pid of queue) {
      const row = processes.get(pid);
      if (!row || seen.has(pid)) throw new Error("overlapping process trees");
      seen.add(pid);
      if (row.parent) {
        requireEvidence(processes.get(row.parent.pid)?.start === row.parent.start, "wrong parent");
      }
      before += row.before.rssBytes;
      after += row.rssBytes;
      resident += row.chargedPrivateBytes ?? 0;
      ticks += BigInt(row.cpu) - BigInt(row.before.cpu);
      for (const child of children.get(pid) ?? []) queue.push(child);
    }
    // Round once across the tree. Never round a credit up or a forecast down.
    const numerator = ticks * 1_000_000n;
    const denominator = BigInt(ticksPerSecond) * BigInt(elapsedMs);
    const millicores = Number((numerator + denominator - 1n) / denominator);
    const bytes = Math.max(before, after);
    requireEvidence(Number.isSafeInteger(bytes) && Number.isSafeInteger(millicores), "overflow");
    return {
      owner,
      bytes,
      millicores,
      credit: {
        requestId: owner.requestId,
        bytes: resident,
        millicores: Number(numerator / denominator),
      },
    };
  });
  requireEvidence(seen.size === processes.size, "unowned process");
  return results;
}

// Current CPU and memory must be from the same interval and accounting
// boundary as the controller sample. History is owner-approved representative
// peak evidence. Admission subtracts credit from outstanding claims exactly once.
export function buildAgentDemand(target: Target, raw: unknown, sampledAt: number) {
  const { history, current } = decode(raw);
  requireEvidence(current.sampledAt === sampledAt && current.elapsedMs <= 6000, "stale demand");
  const forecasts = new Map<string, Forecast>();
  const evidence = new Map<string, Set<string>>();
  const attributed = new Map<string, Credit>();
  let expiresAt = Number.MAX_SAFE_INTEGER;
  for (const sample of history) {
    requireEvidence(
      sample.sampledAt <= sampledAt && sample.expiresAt > sampledAt,
      "expired or future forecast",
    );
    expiresAt = Math.min(expiresAt, sample.expiresAt);
    requireEvidence(sample.ticksPerSecond === current.ticksPerSecond, "counter units changed");
    for (const { owner, bytes, millicores } of measure(target, sample)) {
      const sources = evidence.get(owner.projectId) ?? new Set<string>();
      sources.add(sample.measurement);
      evidence.set(owner.projectId, sources);
      const prior = forecasts.get(owner.projectId);
      forecasts.set(owner.projectId, {
        measurement: sample.measurement,
        bytes: Math.max(bytes, prior?.bytes ?? 0),
        millicores: Math.max(millicores, prior?.millicores ?? 0),
      });
    }
  }
  requireEvidence(forecasts.size > 0, "missing measured demand");
  for (const peak of forecasts.values()) {
    requireEvidence(peak.bytes > 0 && peak.millicores > 0, "empty measured peak");
  }
  for (const { owner, bytes, millicores, credit } of measure(target, current)) {
    attributed.set(owner.threadId, credit);
    const peak = forecasts.get(owner.projectId);
    if (peak) {
      peak.bytes = Math.max(peak.bytes, bytes);
      peak.millicores = Math.max(peak.millicores, millicores);
    }
  }
  for (const [project, peak] of forecasts) {
    const sources = evidence.get(project);
    if (sources && sources.size > 1) peak.measurement = JSON.stringify([...sources].sort());
  }
  return {
    forecasts: Object.fromEntries(forecasts),
    attributed: Object.fromEntries(attributed),
    expiresAt,
  };
}
