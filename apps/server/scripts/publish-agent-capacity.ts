// @effect-diagnostics nodeBuiltinImport:off
// One synchronous publication inside the owner's host admission lock.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { buildAgentDemand } from "./agent-demand.ts";

const now = () => Effect.runSync(Clock.currentTimeMillis);
const G = 2 ** 30;
const n = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const positive = Schema.Int.check(Schema.isGreaterThan(0));
const id = Schema.NonEmptyString;
const pair = Schema.Tuple([positive, positive]);
const resources = Schema.Struct({ bytes: n, millicores: n });
const readTimes = Schema.decodeUnknownSync(
  Schema.Struct({ sampledAt: positive, expiresAt: positive }),
);
const ioPressure = Schema.Struct({
  hostAvg10: Schema.Number,
  hostAvg60: Schema.Number,
  serviceAvg10: Schema.Number,
  serviceAvg60: Schema.Number,
  sustained: Schema.Literal(false),
  severe: Schema.Literal(false),
  reason: Schema.Literals(["clear", "transient"]),
});

function transientIo(io: typeof ioPressure.Type) {
  const short = [io.hostAvg10, io.serviceAvg10];
  const long = [io.hostAvg60, io.serviceAvg60];
  requireSafe(
    short.every((value) => value >= 0 && value < 25),
    "invalid or severe I/O PSI",
  );
  requireSafe(
    long.every((value) => value >= 0 && value < 8),
    "invalid or sustained I/O PSI",
  );
  const transient = short.some((value) => value >= 5);
  requireSafe(io.reason === (transient ? "transient" : "clear"), "inconsistent I/O reason");
  return transient;
}

const decode = Schema.decodeUnknownSync(
  Schema.Struct({
    machine: id,
    environmentId: id,
    boot: id,
    sampledAt: positive,
    expiresAt: positive,
    // These are owner decisions, never inferred from raw resource readings.
    authorized: Schema.Literal(true),
    responsive: Schema.Literal(true),
    releaseHold: Schema.Literal(false),
    helperPassed: Schema.Literal(true),
    swapStable: Schema.Literal(true),
    ioSafe: Schema.Literal(true),
    ciPending: Schema.Literal(false),
    // Remaining physical room committed to this server, before its SQLite claims.
    envelope: resources,
    // Only untracked future growth, excluding the controller and agent ledger.
    pending: resources,
    forecasts: Schema.Record(
      id,
      Schema.Struct({ measurement: id, bytes: positive, millicores: positive }),
    ),
    attributed: Schema.Record(id, Schema.Struct({ requestId: id, bytes: n, millicores: n })),
    source: Schema.Union([
      Schema.Struct({
        kind: Schema.Literal("mac"),
        // mac-check-capacity.measure() and live peak files, in native units.
        sample: Schema.Tuple([positive, n, positive, Schema.Literal(1)]),
        reservations: Schema.Array(Schema.Tuple([positive, positive, positive])),
      }),
      Schema.Struct({
        kind: Schema.Literal("wsl"),
        before: Schema.Unknown,
        after: Schema.Unknown,
        writer: pair,
        limits: pair,
        monotonic: Schema.Number,
        ancestorHeadroom: Schema.Array(n),
        idleMillicores: n,
        // The Office owner hook includes this server's reserved growth in
        // service.growth. Peers see the full charge. Only this server can
        // consume the matched portion of that reservation.
        backedServiceBytes: Schema.optionalKey(n),
        inventory: Schema.Struct({
          boot: id,
          ts: Schema.Number,
          unknown: Schema.Literal(false),
          growth: n,
          scopes: n,
          service: Schema.Struct({ growth: n }),
        }),
        // Includes the physical volume checked by the host-specific helper.
        volume: id,
        cpuPressureSafe: Schema.Literal(true),
        sampledIo: ioPressure,
        measuredIo: ioPressure,
      }),
    ]),
  }),
);
const report121 = Schema.decodeUnknownSync(
  Schema.Struct({
    error: Schema.optionalKey(Schema.Never),
    intended: Schema.optionalKey(Schema.Never),
    protocol: Schema.Literal(121),
    generation: id,
    mode: Schema.Literals(["idle", "sharing"]),
    mono: Schema.Number,
    writer: pair,
    boot: id,
    limits: pair,
    cap: positive,
    total: positive,
    budget: Schema.optionalKey(positive),
    available: positive,
    swap: n,
    protected: n,
    external: n,
    ci_growth: n,
    scopes: n,
    swap_charge: n,
    used: n,
    dev: n,
    pressure: Schema.Literal(false),
    ioPressureV1: ioPressure,
    ioHistory: Schema.Struct({ at: Schema.Number }),
    unknown: Schema.Literal(false),
    pending: Schema.Literal(false),
    hold: Schema.Literal(false),
    busy: Schema.Boolean,
    active: Schema.Array(Schema.Literals(["light", "heavy", "heavy2"])),
    charged: Schema.Record(id, n),
    peaks: Schema.Record(id, n),
    host: Schema.Struct({
      boot: id,
      ts: Schema.Number,
      game: Schema.Literal(0),
      disk: n,
      host: Schema.optionalKey(id),
      physical: Schema.optionalKey(n),
      volume: Schema.optionalKey(id),
      running: Schema.optionalKey(Schema.Boolean),
      filesystem: Schema.optionalKey(id),
      account: Schema.optionalKey(id),
    }),
  }),
);

const destination = Schema.Struct({
  machine: Schema.Literals(["Office-1", "Office-2", "Mac16,1", "Mac14,3"]),
  environmentId: id,
  boot: id,
});
type Destination = typeof destination.Type;

// Only the publisher binds a verified controller identity to a host role.
// The input report and editable placement labels cannot grant capabilities.
const development = { worker: true, manager: true, standing: true };
const hostCapabilities = {
  "Office-1": development,
  "Office-2": development,
  "Mac16,1": development,
  "Mac14,3": { worker: false, manager: false, standing: true },
} as const satisfies Record<Destination["machine"], typeof development>;

function requireSafe(ok: boolean, message: string) {
  if (!ok) throw new Error(message);
}

export const MAC_TTL_MS = 12000;

function deadline(at: number, now: number, ttl: number) {
  requireSafe(at <= now && now - at < ttl, "stale or future controller evidence");
  return Math.floor(at + ttl);
}

// 121C remaining_ci protects the light runner separately from the shared heavy slice.
function remainingCI(report: ReturnType<typeof report121>) {
  const { active, charged, peaks } = report;
  requireSafe(new Set(active).size === active.length, "duplicate CI slot");
  let light = 0,
    heavy = 0,
    used = 0;
  for (const slot of active) {
    const resident = charged[slot];
    const peak = peaks[slot];
    if (resident === undefined || peak === undefined) throw new Error("missing CI demand");
    if (slot === "light") light = Math.max(0, 2 * G - resident);
    else {
      const ceiling = (peak === 9 * G || peak === 16 * G) && resident < peak ? peak : 18 * G;
      heavy += Math.max(0, ceiling - resident);
      used += resident;
    }
  }
  return light + Math.min(heavy, Math.max(0, 26 * G - used));
}

export function buildCapacity(target: Destination, raw: unknown, now: number) {
  // Resolve the entire profile from one source. An incomplete measurement
  // must never fall back to a caller-supplied peak or unrelated credits.
  let snapshot = raw;
  if (typeof raw === "object" && raw !== null && "demand" in raw) {
    requireSafe(!("forecasts" in raw || "attributed" in raw), "ambiguous demand sources");
    const at = readTimes(raw);
    const measured = buildAgentDemand(target, raw.demand, at.sampledAt);
    snapshot = { ...raw, ...measured, expiresAt: Math.min(at.expiresAt, measured.expiresAt) };
  }
  const input = decode(snapshot);
  const { source, machine, environmentId, sampledAt, boot } = input;
  requireSafe(
    machine === target.machine && environmentId === target.environmentId && boot === target.boot,
    "destination mismatch",
  );
  // Mac cycles include a 2 s iostat sample. Keep within the 15 s server guard.
  let expiresAt = Math.min(
    input.expiresAt,
    deadline(sampledAt, now, source.kind === "mac" ? MAC_TTL_MS : 6000),
  );
  let bytes: number;
  let transient = false;
  let millicores: number;
  if (source.kind === "mac") {
    requireSafe(machine === "Mac16,1" || machine === "Mac14,3", "Mac identity mismatch");
    const [memory, cpu, disk] = source.sample;
    bytes = memory - G / 4;
    millicores = (cpu - 50) * 10;
    let freeDisk = disk - 2 * G;
    for (const [mem, percent, storage] of source.reservations) {
      bytes -= mem;
      millicores -= percent * 10;
      freeDisk -= storage;
    }
    requireSafe(freeDisk > 0, "Mac disk reserve exhausted");
  } else {
    const first = machine === "Office-1";
    requireSafe(first || machine === "Office-2", "Linux identity mismatch");
    requireSafe(
      NodeUtil.isDeepStrictEqual(source.before, source.after),
      "controller changed during sampling",
    );
    const r = report121(source.before);
    const h = r.host;
    const inv = source.inventory;
    const [high, hard] = source.limits;
    requireSafe(
      /^[0-9a-f]{32}$/.test(r.generation) &&
        boot === r.boot &&
        boot === h.boot &&
        boot === inv.boot &&
        NodeUtil.isDeepStrictEqual(r.writer, source.writer) &&
        NodeUtil.isDeepStrictEqual(r.limits, source.limits) &&
        high <= hard &&
        // A scope can become resident during collection. Keep the larger
        // published charge until refresh. New growth requires a fresh decision.
        inv.growth <= r.external &&
        inv.service.growth === r.protected &&
        inv.scopes === r.scopes,
      "incoherent controller snapshot",
    );
    const age = source.monotonic - Math.min(r.mono, r.ioHistory.at);
    requireSafe(
      Math.min(r.mono, r.ioHistory.at) > 0 &&
        Math.max(r.mono, r.ioHistory.at) <= source.monotonic &&
        age < 6,
      "controller heartbeat expired",
    );
    expiresAt = Math.min(
      expiresAt,
      Math.floor(sampledAt + 6000 - age * 1000),
      deadline(h.ts * 1000, now, 18000),
      deadline(inv.ts * 1000, now, 6000),
    );
    requireSafe(
      r.available <= r.total &&
        r.swap >= 2 * G &&
        h.disk >= 10 * G &&
        source.ancestorHeadroom.length > 0 &&
        source.volume === (first ? "C" : "D") &&
        (!h.host || h.host.toLowerCase() === machine.toLowerCase()) &&
        (!h.volume || h.volume === source.volume) &&
        (h.physical === undefined || h.physical === (first ? 64 : 32) * G),
      "invalid physical or Linux capacity",
    );
    if (first)
      requireSafe(
        h.host !== undefined &&
          h.volume === "C" &&
          h.physical === 64 * G &&
          h.running === true &&
          h.filesystem === "NTFS" &&
          h.account?.toLowerCase() === "n" &&
          r.total === r.budget &&
          r.total <= 55 * G &&
          r.total >= 4 * G &&
          r.mode === "idle",
        "Office-1 identity or mode mismatch",
      );
    else requireSafe(r.total >= 31 * G && r.total <= 32 * G, "Office-2 memory profile mismatch");
    requireSafe(
      r.mode === "idle"
        ? !r.busy && !r.active.length && r.ci_growth === 0
        : r.busy && r.active.length > 0,
      "inconsistent CI state",
    );
    // 121C caps already include system reserve, external growth and remaining CI.
    // Compare independent constraints instead of subtracting those terms twice.
    const available = r.available - (first ? 0 : r.total - 26 * G);
    const cap =
      Math.floor((r.dev + available - 3 * G - r.external - r.ci_growth) / (G / 4)) * (G / 4);
    requireSafe(cap === r.cap && r.dev <= r.used, "invalid controller cap");
    requireSafe(
      remainingCI(r) === r.ci_growth && hard <= cap,
      "inconsistent CI reserve or service limit",
    );
    const backed = source.backedServiceBytes ?? 0;
    requireSafe(
      backed <= r.protected && backed <= input.envelope.bytes,
      "service backing exceeds the observed commitment",
    );
    const protectedGrowth = r.protected - backed + r.swap_charge;
    bytes =
      Math.min(cap - r.dev, high - r.used, hard - r.used - 2 * G, ...source.ancestorHeadroom) -
      protectedGrowth;
    // Validate every reading, even if the first already indicates a spike.
    transient = [r.ioPressureV1, source.sampledIo, source.measuredIo]
      .map(transientIo)
      .includes(true);
    millicores = source.idleMillicores;
  }
  // A Mac room is already measured physical memory less a fixed cushion and
  // locked foreign peaks. Its envelope only sizes the shared helper reservation,
  // so it does not cap memory there (Nick, Dec 18). Office keeps the cap.
  bytes =
    source.kind === "mac"
      ? bytes - input.pending.bytes
      : Math.min(bytes - input.pending.bytes, input.envelope.bytes);
  if (transient) bytes = Math.floor(bytes / 2);
  millicores = Math.min(millicores - input.pending.millicores, input.envelope.millicores);
  requireSafe(expiresAt > now && bytes > 0 && millicores > 0, "no current resource authority");
  const projects = Object.fromEntries(
    Object.entries(input.forecasts).map(([project, { bytes, millicores }]) => [
      project,
      { bytes, millicores },
    ]),
  );
  requireSafe(Object.keys(projects).length > 0, "no measured demand");
  return {
    machine: target.machine,
    execution: { ...hostCapabilities[target.machine] },
    boot,
    generation:
      source.kind === "wsl" ? report121(source.before).generation : NodeCrypto.randomUUID(),
    environmentId,
    sampledAt,
    expiresAt,
    state: "admit" as const,
    available: { bytes, millicores },
    projects,
    accounted: input.attributed,
  };
}

// Keep the rollback-journal inode stable. An exclusive publisher waits
// for any admission transaction using the prior revision to finish.
export function replaceDecision(file: string, data: string) {
  const tmp = file + "." + NodeCrypto.randomUUID();
  requireSafe(Buffer.byteLength(data) <= 1048576, "oversize capacity decision");
  const gate = file + ".sqlite";
  if (!NodeFS.existsSync(gate)) NodeFS.closeSync(NodeFS.openSync(gate, "wx", 0o600));
  const db = new NodeSqlite.DatabaseSync(gate);
  try {
    db.exec("PRAGMA busy_timeout=1000");
    requireSafe(
      db.prepare("PRAGMA journal_mode").get()?.journal_mode === "delete",
      "invalid journal",
    );
    db.exec(
      "BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS authority(id INTEGER PRIMARY KEY, decision TEXT)",
    );
    db.prepare("INSERT OR REPLACE INTO authority VALUES(1, ?)").run(data);
    NodeFS.writeFileSync(tmp, data, { flag: "wx", mode: 0o600 });
    NodeFS.renameSync(tmp, file);
    db.exec("COMMIT");
  } finally {
    db.close();
    NodeFS.rmSync(tmp, { force: true });
  }
}

// Caller holds the controller lock through collection and replacement. If the
// collector fails, invalidate the last positive decision before returning.
export function publishCapacity(
  stateDir: string,
  target: Destination,
  collect: () => unknown,
  clock: () => number,
) {
  const file = NodePath.join(stateDir, "agent-capacity.json");
  const replace = (value: unknown) => replaceDecision(file, JSON.stringify(value));
  try {
    const decision = buildCapacity(target, collect(), clock());
    replace(decision);
    return decision;
  } catch (error) {
    let sampledAt = now();
    try {
      const timestamp = clock();
      if (Number.isSafeInteger(timestamp) && timestamp > 0) sampledAt = timestamp;
    } catch {
      // Even a failed owner clock must invalidate the previous decision.
    }
    replace({
      environmentId: target.environmentId,
      sampledAt,
      expiresAt: sampledAt + 1000,
      state: "unsafe",
      available: { bytes: 0, millicores: 0 },
      projects: {},
      accounted: {},
    });
    throw error;
  }
}

// One-shot owner entry point. Pin destination separately from the snapshot.
// The caller retains the lock and the backing resource commitment.
if (import.meta.main) {
  const [stateDir, machine, environmentId, boot] = process.argv.slice(2);
  if (!stateDir) throw new Error("capacity state directory required");
  const target = Schema.decodeUnknownSync(destination)({ machine, environmentId, boot });
  const collect = () => JSON.parse(NodeFS.readFileSync(0, "utf8"));
  if (stateDir === "--evaluate") {
    // The controller owner still holds its reservation lock. Only the owner
    // may publish, after its final identity, authority and freshness checks.
    const decision = buildCapacity(target, collect(), now());
    process.stdout.write(JSON.stringify(decision));
  } else {
    publishCapacity(stateDir, target, collect, now);
  }
}
