// @effect-diagnostics nodeBuiltinImport:off - Standalone release tooling.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

function validDigest(value: string) {
  return (
    value.length === 88 &&
    Buffer.from(value, "base64").length === 64 &&
    Buffer.from(value, "base64").toString("base64") === value
  );
}

export interface DistributionAsset {
  sha512: string;
  size: number;
}

// The caller supplies a trusted published manifest and a private, host-local cache.
export async function stageAsset(
  cache: string,
  asset: DistributionAsset,
  download: () => AsyncIterable<Uint8Array>,
): Promise<string> {
  if (!validDigest(asset.sha512) || !Number.isSafeInteger(asset.size) || asset.size <= 0) {
    throw new Error("Invalid release asset");
  }
  const path = NodePath.join(cache, Buffer.from(asset.sha512, "base64").toString("hex"));
  async function verify(file: string) {
    const hash = NodeCrypto.createHash("sha512");
    let bytes = 0;
    for await (const chunk of NodeFS.createReadStream(file)) {
      bytes += chunk.length;
      hash.update(chunk);
    }
    if (bytes !== asset.size || hash.digest("base64") !== asset.sha512) {
      throw new Error("Release asset size or digest mismatch");
    }
  }
  await NodeFSP.mkdir(cache, { recursive: true, mode: 0o700 });
  try {
    await verify(path);
    return path;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  const temp = await NodeFSP.mkdtemp(NodePath.join(cache, ".download-"));
  try {
    const partial = NodePath.join(temp, "asset");
    async function* bounded() {
      let remaining = asset.size;
      for await (const chunk of download()) {
        remaining -= chunk.byteLength;
        if (remaining < 0) throw new Error("Oversized release asset");
        yield chunk;
      }
    }
    await NodeFSP.writeFile(partial, bounded(), { mode: 0o600 });
    await verify(partial);
    try {
      await NodeFSP.link(partial, path);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      await verify(path);
    }
    return path;
  } finally {
    await NodeFSP.rm(temp, { recursive: true });
  }
}

export interface BuildProfile {
  platform: "darwin" | "linux";
  arch: string;
  runtime: string;
  nativeModules: string;
  systemLibraries: string;
}

export interface BuildTarget extends BuildProfile {
  host: string;
}

// One invocation is scoped to a single approved source tree and component.
export function planBuilds(targets: readonly BuildTarget[]) {
  const groups = new Map<string, { profile: BuildProfile; hosts: string[] }>();
  const seen = new Set<string>();
  for (const { host, platform, arch, runtime, nativeModules, systemLibraries } of targets) {
    const profile = { platform, arch, runtime, nativeModules, systemLibraries };
    if (!host.trim() || seen.has(host) || Object.values(profile).some((field) => !field.trim())) {
      throw new Error("Missing build identity or duplicate host");
    }
    seen.add(host);
    const key = JSON.stringify(profile);
    const group = groups.get(key) ?? { profile, hosts: [] };
    group.hosts.push(host);
    groups.set(key, group);
  }
  return [...groups.values()];
}

export async function buildPackages<T>(
  targets: readonly BuildTarget[],
  build: (profile: BuildProfile) => Promise<T>,
) {
  const groups = planBuilds(targets);
  const results = await Promise.allSettled(
    groups.map(async ({ profile, hosts }) => ({
      hosts,
      artifact: await build(profile),
    })),
  );
  return results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

export interface Destination {
  host: string;
  role: "mini" | "office" | "macbook";
  installed: string;
  target: string;
  sha512: string;
}

type Outcome =
  | { state: "healthy"; evidence: string; installed: string }
  | { state: "waiting" | "offline" | "rolled-back" | "failed"; evidence: string; blocker: string };

export interface DistributionRow extends Destination {
  state: Outcome["state"] | "downloading" | "staged" | "switching" | "uncertain" | "pending";
  startedAt: number;
  elapsedMs: number;
  approvalToVerifiedMs?: number;
  lastCheck: number | null;
  evidence: string;
  blocker: string;
  next: string;
}

export interface DistributionOptions {
  independent?: boolean;
  mode?: "stage" | "inspect" | "install";
  targets: readonly Destination[];
  previous: readonly DistributionRow[];
  checkpoint: (row: DistributionRow) => Promise<void>;
  stopped: () => boolean;
  notify: (target: Destination) => Promise<void>;
  stage: (
    target: Destination,
  ) => Promise<{ state: "staged"; evidence: string } | { state: "offline"; blocker: string }>;
  // The installer owns drain, recovery, staged digest recheck and all health probes.
  activate: (target: Destination) => Promise<Outcome>;
  now?: () => number;
}

// Called on publication, reconnect and fallback poll under the durable job's writer lock.
// Only fetching is repeatable after a crash. Reconcile switch intents externally.
export async function distributeRelease(options: DistributionOptions) {
  const { targets, previous, stopped, now = Date.now } = options;
  const rows = new Map<string, DistributionRow>();
  for (const target of targets) {
    const { host, role, sha512 } = target;
    if (
      !host.trim() ||
      rows.has(host) ||
      !["mini", "office", "macbook"].includes(role) ||
      !target.target.trim() ||
      !validDigest(sha512)
    )
      throw new Error("Invalid distribution target");
    rows.set(host, {
      ...target,
      state: "pending",
      startedAt: now(),
      elapsedMs: 0,
      lastCheck: null,
      evidence: "",
      blocker: "",
      next: "stage",
    });
  }
  if (previous.length !== new Set(previous.map((row) => row.host)).size)
    throw new Error("Duplicate receipts");
  for (const row of previous) {
    const target = rows.get(row.host);
    if (
      !target ||
      (row.state !== "healthy" && row.installed !== target.installed) ||
      row.role !== target.role ||
      row.target !== target.target ||
      row.sha512 !== target.sha512
    ) {
      throw new Error("Distribution scope changed");
    }
    if (row.state === "healthy" && (row.installed !== target.target || !row.evidence.trim()))
      throw new Error("Invalid health receipt");
    rows.set(row.host, row);
  }
  async function save(host: string, update: Partial<DistributionRow>) {
    const prior = rows.get(host)!;
    const row = { ...prior, ...update, elapsedMs: now() - prior.startedAt };
    await options.checkpoint(row);
    rows.set(host, row);
  }
  async function processHost(target: Destination, dependencies: Promise<void>[]) {
    if (options.mode === "inspect") return;
    const { host, role } = target;
    const prior = rows.get(host)!;
    if (
      stopped() ||
      ["switching", "uncertain", "healthy", "rolled-back", "failed"].includes(prior.state)
    )
      return;
    if (prior.state !== "staged" && prior.state !== "waiting") {
      await save(host, { state: "downloading", blocker: "", next: "verify" });
      if (stopped()) return;
      if (prior.state === "pending") await options.notify(target).catch(() => undefined);
      if (stopped()) return;
      let stage;
      try {
        stage = await options.stage(target);
      } catch {
        return save(host, { state: "failed", blocker: "Staging failed", next: "inspect download" });
      }
      if (stage.state === "offline") return save(host, { ...stage, next: "poll or reconnect" });
      if (!stage.evidence.trim()) throw new Error("Missing staging evidence");
      await save(host, { ...stage, lastCheck: now(), next: "activate" });
    }
    if (options.mode === "stage") return;
    await Promise.all(dependencies);
    const blockers = [...rows.values()].filter(
      (row) =>
        !options.independent &&
        row.state !== "healthy" &&
        (role === "macbook" ? row.role !== "macbook" : role === "office" && row.role === "mini"),
    );
    if (blockers.length)
      return save(host, {
        blocker: blockers.map((row) => row.host).join(", "),
        next: "wait for health",
      });
    if (stopped()) return;
    await save(host, { state: "switching", blocker: "", next: "reconcile installation" });
    if (stopped()) return save(host, { state: "staged", next: "activate" });
    let result;
    try {
      result = await options.activate(target);
      if (
        !result.evidence.trim() ||
        (result.state === "healthy" && result.installed !== target.target)
      ) {
        throw new Error("Unverified outcome");
      }
    } catch {
      return save(host, { state: "uncertain", blocker: "Switch outcome unknown" });
    }
    if (result.state === "healthy")
      return save(host, { ...result, lastCheck: now(), next: "done" });
    return save(host, {
      ...result,
      next:
        result.state === "waiting"
          ? "retry when idle"
          : result.state === "offline"
            ? "reconnect"
            : "review recovery",
    });
  }

  const jobs: Promise<void>[] = [];
  for (const role of ["mini", "office", "macbook"] as const) {
    const dependencies = options.independent ? [] : jobs.slice();
    jobs.push(
      ...targets
        .filter((target) => target.role === role)
        .map((target) => processHost(target, dependencies)),
    );
  }
  const results = await Promise.allSettled(jobs);
  for (const result of results) if (result.status === "rejected") throw result.reason;
  return [...rows.values()].map((row) => ({ ...row, elapsedMs: now() - row.startedAt }));
}

// Use the publication writer's scope and lock. The journal retains every transition.
export async function distributeFromJournal(
  journal: {
    guard: () => void;
    get: (key: string) => string | undefined;
    save: (key: string, value: string) => void;
  },
  options: Omit<DistributionOptions, "checkpoint" | "previous" | "stopped">,
) {
  journal.guard();
  const previous: DistributionRow[] = [];
  for (const { host } of options.targets) {
    const saved = journal.get("distribution/" + host);
    if (saved !== undefined) {
      const row: DistributionRow = JSON.parse(saved);
      if (row.host !== host) throw new Error("Host receipt mismatch");
      previous.push(row);
    }
  }
  return distributeRelease({
    ...options,
    previous,
    stopped: () => {
      journal.guard();
      return false;
    },
    checkpoint: async (row) => journal.save("distribution/" + row.host, JSON.stringify(row)),
  });
}
