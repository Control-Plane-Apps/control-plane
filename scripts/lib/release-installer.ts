// @effect-diagnostics nodeBuiltinImport:off - Standalone release tooling.
import * as DateTime from "effect/DateTime";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

interface Target {
  host: string;
  installed: string;
  target: string;
  sha512: string;
}

interface Queue {
  queued: string[];
  delivered: string[];
}

interface HostStatus {
  host: string;
  installed: string;
  running: string | null;
  physicalHealthy: boolean;
  recoveryReachable: boolean;
  nativeUpdate: boolean;
}

// Run in an external supervisor. All calls are bounded and settle before returning.
// The exclusive lease inhibits native updates and new work across all projects,
// survives service restarts and allows probes through. A busy lease returns undefined.
export interface InstallerHost {
  directory: string;
  commit: string;
  stagedPackage: string;
  reversible: boolean;
  // Check live permission, Stop and safety holds at each mutation boundary.
  held: () => boolean;
  // Release updater ownership but keep delivery paused on an uncertain switch.
  // Recovery requires the same durable fence and proof its former owner is gone.
  acquire: (
    attempt: string,
    mode: "install" | "recover",
  ) => Promise<undefined | ((delivery: "resume" | "pause") => Promise<void>)>;
  // Positive proof this attempt released ownership and delivery is currently enabled.
  released: (attempt: string) => Promise<boolean>;
  status: () => Promise<HostStatus>;
  // Use live execution ownership, not stale running labels. Include every Project.
  drain: () => Promise<
    Queue & {
      complete: boolean;
      active: number;
      pendingSends: number;
      approvals: number;
      inFlight: number;
    }
  >;
  stop: (expected: string) => Promise<void>;
  // Return immutable sources for the complete stopped profile and last working package.
  snapshot: () => Promise<{ profile: string; previous: string }>;
  // Independently check archive completeness, profile integrity and package identity.
  verifyBackup: (profile: string, previous: string, version: string) => Promise<boolean>;
  // Atomically check the expected install, native exclusion and digest before replacing.
  replace: (expected: string, version: string, file: string, sha512: string) => Promise<void>;
  launch: (version: string) => Promise<void>;
  session: () => Promise<
    Queue & {
      reconnected: boolean;
      signedIn: boolean;
      workspaceUsable: boolean;
      agentRoundTrip: boolean;
      manualReloads: number;
    }
  >;
}

async function digest(path: string) {
  const hash = NodeCrypto.createHash("sha512");
  let size = 0;
  for await (const chunk of NodeFS.createReadStream(path)) {
    hash.update(chunk);
    size += chunk.length;
  }
  if (!size) throw Error("Empty installer file");
  return hash.digest("base64");
}

async function preserve(source: string, file: string) {
  const sha512 = await digest(source);
  await NodeFSP.copyFile(source, file, NodeFS.constants.COPYFILE_EXCL);
  if ((await digest(file)) !== sha512) throw Error("Incomplete backup");
  return { file, sha512 };
}

function reconcile(before: Queue, after: Queue) {
  const ids = [...after.queued, ...after.delivered];
  const seen = new Set(ids);
  const delivered = new Set(after.delivered);
  if (
    seen.size !== ids.length ||
    ids.some((id) => !id.trim()) ||
    before.queued.some((id) => !seen.has(id)) ||
    before.delivered.some((id) => !delivered.has(id))
  )
    throw Error("Queue receipt mismatch");
}

type Result =
  | { state: "healthy"; installed: string; evidence: string }
  | { state: "rolled-back"; blocker: string; evidence: string }
  | { state: "waiting" | "failed"; blocker: string; evidence: string };

function check(status: HostStatus, host: string, installed: string, running: string | null) {
  if (
    status.host !== host ||
    status.installed !== installed ||
    status.running !== running ||
    status.nativeUpdate !== false ||
    status.physicalHealthy !== true ||
    status.recoveryReachable !== true
  )
    throw Error("Host, recovery, native updater or version check failed");
}

async function healthy(
  host: InstallerHost,
  t: Target,
  version: string,
  queue: Queue,
  evidence: string,
) {
  const session = await host.session();
  const observed = await host.status();
  reconcile(queue, session);
  // A receipt observed before rollback must never revert to queued.
  queue.queued = [...session.queued];
  queue.delivered = [...session.delivered];
  await NodeFSP.appendFile(
    evidence,
    JSON.stringify({
      at: DateTime.toEpochMillis(DateTime.nowUnsafe()),
      step: "health",
      data: { observed, session },
    }) + "\n",
    { flush: true },
  );
  check(observed, t.host, version, version);
  if (
    session.reconnected !== true ||
    session.signedIn !== true ||
    session.workspaceUsable !== true ||
    session.agentRoundTrip !== true ||
    session.manualReloads !== 0
  )
    throw Error("Session or agent unavailable");
}

type Backup = Awaited<ReturnType<typeof preserve>>;
type Terminal = Extract<Result, { state: "healthy" | "rolled-back" }>;
type Intent = { evidence: string; queue: Queue; previous?: Backup } & (
  | { state: "switching" }
  | { state: "releasing" | "complete"; result: Terminal }
);

async function save(file: string, intent: Intent) {
  const temp = file + "." + NodeCrypto.randomUUID();
  await NodeFSP.writeFile(temp, JSON.stringify(intent), { flag: "wx", mode: 0o600, flush: true });
  await NodeFSP.rename(temp, file);
}

async function switchHost(
  host: InstallerHost,
  t: Target,
  evidence: string,
  checkpoint: (queue: Queue, previous?: Backup) => Promise<void>,
): Promise<Result> {
  const { installed: old, target: next } = t;
  const record = (step: string, data?: unknown) =>
    NodeFSP.appendFile(
      evidence,
      JSON.stringify({ at: DateTime.toEpochMillis(DateTime.nowUnsafe()), step, data }) + "\n",
      {
        flush: true,
        mode: 0o600,
      },
    );
  const wait = (blocker: string): Result => ({ state: "waiting", blocker, evidence });
  await record("preflight", { host: t.host, old, next, commit: host.commit, sha512: t.sha512 });
  if (host.reversible !== true)
    return { state: "failed", blocker: "Separate migration and recovery plan required", evidence };
  if (host.held()) return wait("Stopped or held");
  const status = await host.status();
  if (status.nativeUpdate) return wait("Native update in progress");
  check(status, t.host, old, old);
  const queue = structuredClone(await host.drain());
  if (queue.complete !== true) return wait("Incomplete Project inventory");
  for (const key of ["active", "pendingSends", "approvals", "inFlight"] as const)
    if (queue[key] !== 0) return wait("Drain blocked by " + key);
  reconcile(queue, queue);
  await record("drained", queue);
  if ((await digest(host.stagedPackage)) !== t.sha512) throw Error("Staged package changed");
  let previous: Awaited<ReturnType<typeof preserve>> | undefined;
  await record("stop", old);
  check(await host.status(), t.host, old, old);
  if (host.held()) return wait("Stopped or held");
  let blocker = "Service stop failed";
  try {
    await checkpoint(queue);
    if (host.held()) throw Error("Stopped or held");
    await host.stop(old);
    blocker = "Stopped service or recovery route unavailable";
    check(await host.status(), t.host, old, null);
    blocker = "Backup incomplete";
    const sources = await host.snapshot();
    const dir = NodePath.dirname(evidence);
    previous = await preserve(sources.previous, NodePath.join(dir, "previous"));
    const profile = await preserve(sources.profile, NodePath.join(dir, "profile"));
    if ((await host.verifyBackup(profile.file, previous.file, old)) !== true)
      throw Error("Incomplete backup");
    await record("backup-verified", { previous, profile });
    blocker = "Activation interrupted or package changed";
    await checkpoint(queue, previous);
    await record("replace", next);
    check(await host.status(), t.host, old, null);
    if (host.held()) throw Error("Stopped or held");
    await host.replace(old, next, host.stagedPackage, t.sha512);
    blocker = "Launch failed";
    check(await host.status(), t.host, next, null);
    await record("launch", next);
    if (host.held()) throw Error("Stopped or held");
    await host.launch(next);
    blocker = "Target health or queue verification failed";
    try {
      await healthy(host, t, next, queue, evidence);
    } finally {
      // Preserve newly observed delivery receipts even when session checks fail.
      await checkpoint(queue, previous);
    }
    return { state: "healthy", installed: next, evidence };
  } catch {
    // Probe independently before recovery, including when replace lost its reply.
    // Never replay sends or rewind live queue state from a profile snapshot.
    const observed = await host.status();
    check(observed, t.host, observed.installed, observed.running);
    if (observed.installed === next && previous) {
      if (observed.running !== null && observed.running !== next)
        throw Error("Unknown running service");
      if ((await digest(previous.file)) !== previous.sha512)
        throw Error("Recovery package changed");
      await record("restore", old);
      if (observed.running === next) await host.stop(next);
      check(await host.status(), t.host, next, null);
      await host.replace(next, old, previous.file, previous.sha512);
    } else if (observed.installed !== old) throw Error("Unexpected install during recovery");
    const restored = await host.status();
    check(restored, t.host, old, restored.running);
    if (restored.running === null) await host.launch(old);
    await healthy(host, t, old, queue, evidence);
    await checkpoint(queue, previous);
    return { state: "rolled-back", blocker, evidence };
  }
}

// Use a stable private directory per host, outside both the app and its profile.
// A crash with an outstanding intent needs explicit inspection, never a blind retry.
export function releaseInstaller(host: InstallerHost) {
  const receipt = (t: Target) =>
    NodePath.join(
      host.directory,
      NodeCrypto.createHash("sha256")
        .update(JSON.stringify([host.commit, t.host, t.installed, t.target, t.sha512]))
        .digest("hex") + ".json",
    );
  async function confirm(t: Target, saved: Intent) {
    if (saved.state !== "releasing" && saved.state !== "complete") return undefined;
    const { result, evidence, queue } = saved;
    if (host.held() || (await host.released(evidence)) !== true) return undefined;
    const version = result.state === "healthy" ? t.target : t.installed;
    await healthy(host, t, version, queue, evidence);
    if (host.held() || (await host.released(evidence)) !== true) return undefined;
    await save(receipt(t), { ...saved, state: "complete" });
    return { ...result, host: t.host, commit: host.commit, sha512: t.sha512 };
  }

  async function inspect(t: Target) {
    const file = receipt(t);
    if (!NodeFS.existsSync(file)) return undefined;
    const saved: Intent = JSON.parse(await NodeFSP.readFile(file, "utf8"));
    if (saved.state === "complete") return confirm(t, saved);
    if (saved.state !== "switching" && saved.state !== "releasing") return undefined;
    if (saved.state === "releasing" && (await host.released(saved.evidence)))
      return confirm(t, saved);
    if (host.held() || !host.reversible) return undefined;
    const { evidence, queue, previous } = saved;
    const release = await host.acquire(evidence, "recover");
    if (!release) return undefined;
    let pending: Intent | undefined;
    try {
      // A different supervisor may have advanced this attempt while we acquired the fence.
      const current = JSON.parse(await NodeFSP.readFile(file, "utf8"));
      if (JSON.stringify(current) !== JSON.stringify(saved) || host.held()) return undefined;
      const status = await host.status();
      reconcile(queue, queue);
      let result: Terminal;
      if (saved.state === "releasing") {
        result = saved.result;
        if (
          result.evidence !== evidence ||
          (result.state !== "healthy" && result.state !== "rolled-back") ||
          (result.state === "healthy" && result.installed !== t.target)
        )
          return undefined;
      } else {
        const runningTarget = status.running === t.target;
        if (status.installed === t.target) {
          check(status, t.host, t.target, runningTarget ? t.target : null);
          if (
            !previous ||
            previous.file !== NodePath.join(NodePath.dirname(evidence), "previous") ||
            (await digest(previous.file)) !== previous.sha512 ||
            host.held()
          )
            return undefined;
          if (!runningTarget)
            await host.replace(t.target, t.installed, previous.file, previous.sha512);
        } else {
          check(status, t.host, t.installed, status.running === null ? null : t.installed);
        }
        if (status.running === null) {
          check(await host.status(), t.host, t.installed, null);
          if (host.held()) return undefined;
          await host.launch(t.installed);
        }
        result = runningTarget
          ? { state: "healthy", installed: t.target, evidence }
          : { state: "rolled-back", blocker: "Recovered interrupted switch", evidence };
      }
      // A live service is observed, never relaunched. Recheck before resuming delivery.
      const version = result.state === "healthy" ? t.target : t.installed;
      check(await host.status(), t.host, version, version);
      try {
        await healthy(host, t, version, queue, evidence);
      } catch {
        await save(file, saved);
        return undefined;
      }
      const recovered: Intent = { ...saved, state: "releasing", result };
      await save(file, recovered);
      if (host.held()) return undefined;
      pending = recovered;
    } finally {
      await release(pending ? "resume" : "pause");
    }
    return confirm(t, pending);
  }

  async function activate(t: Target): Promise<Result> {
    if (
      !t.host.trim() ||
      !t.installed.trim() ||
      !t.target.trim() ||
      !host.commit.trim() ||
      t.installed === t.target
    )
      throw Error("Invalid installation identity");
    await NodeFSP.mkdir(host.directory, { recursive: true, mode: 0o700 });
    const file = receipt(t);
    if (NodeFS.existsSync(file)) {
      const prior = await inspect(t);
      if (!prior) throw Error("Check prior installation intent");
      return prior;
    }
    if (host.held())
      return { state: "waiting", blocker: "Stopped or held", evidence: host.directory };
    const dir = await NodeFSP.mkdtemp(NodePath.join(host.directory, "attempt-"));
    const evidence = NodePath.join(dir, "events.jsonl");
    const release = await host.acquire(evidence, "install");
    if (!release) return { state: "waiting", blocker: "Updater busy", evidence: host.directory };
    let intent: Intent | undefined;
    let pause = false;
    try {
      if (NodeFS.existsSync(file)) throw Error("Concurrent installation intent");
      const result = await switchHost(host, t, evidence, async (queue, previous) => {
        intent = { state: "switching", evidence, queue, ...(previous ? { previous } : {}) };
        await save(file, intent);
        pause = true;
      });
      if (result.state !== "healthy" && result.state !== "rolled-back") return result;
      if (!intent) throw Error("Missing switch checkpoint");
      intent = { ...intent, state: "releasing", result };
      await save(file, intent);
      if (host.held()) throw Error("Delivery paused after health check");
      pause = false;
    } finally {
      await release(pause ? "pause" : "resume");
    }
    const confirmed = await confirm(t, intent);
    if (!confirmed) throw Error("Delivery release unconfirmed");
    return confirmed;
  }
  return { activate, inspect };
}
