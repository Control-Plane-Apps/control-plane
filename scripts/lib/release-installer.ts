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
type Recovery = { blocker: string; attempted: number };
type Intent = { evidence: string; queue: Queue; previous?: Backup } & (
  | { state: "switching"; recovery?: Recovery }
  | { state: "releasing" | "complete"; result: Terminal }
);

type Preflight = { state: "preflight"; evidence: string };

async function save(file: string, intent: Intent | Preflight) {
  const temp = file + "." + NodeCrypto.randomUUID();
  await NodeFSP.writeFile(temp, JSON.stringify(intent), { flag: "wx", mode: 0o600, flush: true });
  await NodeFSP.rename(temp, file);
}

function authorize(host: InstallerHost) {
  if (host.held()) throw Error("Stopped or held");
}

// Save each intent before issuing it. A lost response must be reconciled by
// observing progress under the same fence, never by repeating the operation.
async function restore(
  host: InstallerHost,
  t: Target,
  evidence: string,
  previous: Backup | undefined,
  recovery: Recovery,
  persist: (progress: Recovery) => Promise<void>,
) {
  const { installed: old, target: next } = t;
  async function mutate(step: number, action: () => Promise<void>) {
    if (step <= recovery.attempted) throw Error("Unconfirmed recovery action");
    authorize(host);
    await persist({ ...recovery, attempted: step });
    if (host.held()) {
      await persist(recovery);
      throw Error("Stopped or held");
    }
    recovery.attempted = step;
    await action();
  }
  const observed = await host.status();
  if (observed.installed === next) {
    check(observed, t.host, next, observed.running === next ? next : null);
    if (
      !previous ||
      previous.file !== NodePath.join(NodePath.dirname(evidence), "previous") ||
      (await digest(previous.file)) !== previous.sha512
    )
      throw Error("Recovery package changed");
    if (observed.running === next) await mutate(1, () => host.stop(next));
    check(await host.status(), t.host, next, null);
    await mutate(2, () => host.replace(next, old, previous.file, previous.sha512));
  }
  const restored = await host.status();
  check(restored, t.host, old, restored.running === old ? old : null);
  if (restored.running === null) await mutate(3, () => host.launch(old));
}

async function switchHost(
  host: InstallerHost,
  t: Target,
  evidence: string,
  checkpoint: (queue: Queue, previous?: Backup, recovery?: Recovery) => Promise<void>,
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
  if (host.held()) return wait("Stopped or held");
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
    authorize(host);
    const sources = await host.snapshot();
    const dir = NodePath.dirname(evidence);
    authorize(host);
    previous = await preserve(sources.previous, NodePath.join(dir, "previous"));
    authorize(host);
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
    const recovery = { blocker, attempted: 0 };
    const persist = (progress: Recovery) => checkpoint(queue, previous, progress);
    await persist(recovery);
    await restore(host, t, evidence, previous, recovery, persist);
    try {
      await healthy(host, t, old, queue, evidence);
    } finally {
      await persist(recovery);
    }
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
    const saved: Intent | Preflight = JSON.parse(await NodeFSP.readFile(file, "utf8"));
    if (saved.state === "preflight") {
      // No stop intent was written. Retire only this attempt's delivery fence.
      if (host.held()) return undefined;
      if (!(await host.released(saved.evidence))) {
        const release = await host.acquire(saved.evidence, "recover");
        if (!release) return undefined;
        let resume = false;
        try {
          check(await host.status(), t.host, t.installed, t.installed);
          if (host.held()) return undefined;
          resume = true;
        } finally {
          await release(resume ? "resume" : "pause");
        }
      }
      if (!(await host.released(saved.evidence)) || host.held()) return undefined;
      return {
        state: "not-started" as const,
        host: t.host,
        commit: host.commit,
        sha512: t.sha512,
        evidence: saved.evidence,
      };
    }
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
      if (saved.state !== "switching") {
        result = saved.result;
        if (
          result.evidence !== evidence ||
          (result.state !== "healthy" && result.state !== "rolled-back") ||
          (result.state === "healthy" && result.installed !== t.target)
        )
          return undefined;
      } else {
        if (!saved.recovery && status.installed === t.target && status.running === t.target) {
          check(status, t.host, t.target, t.target);
          if (
            !previous ||
            previous.file !== NodePath.join(NodePath.dirname(evidence), "previous") ||
            (await digest(previous.file)) !== previous.sha512
          )
            return undefined;
          result = { state: "healthy", installed: t.target, evidence };
        } else {
          const recovery = saved.recovery ?? {
            blocker: "Recovered interrupted switch",
            attempted: 0,
          };
          saved.recovery = recovery;
          await save(file, saved);
          await restore(host, t, evidence, previous, recovery, (progress) =>
            save(file, { ...saved, state: "switching", recovery: progress }),
          );
          result = { state: "rolled-back", blocker: recovery.blocker, evidence };
        }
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
    let preflight: string | undefined;
    if (NodeFS.existsSync(file)) {
      const prior = await inspect(t);
      if (!prior) throw Error("Check prior installation intent");
      if (prior.state !== "not-started") return prior;
      preflight = prior.evidence;
    }
    if (host.held())
      return { state: "waiting", blocker: "Stopped or held", evidence: host.directory };
    const dir = await NodeFSP.mkdtemp(NodePath.join(host.directory, "attempt-"));
    const evidence = NodePath.join(dir, "events.jsonl");
    if (host.held()) return { state: "waiting", blocker: "Stopped or held", evidence };
    const release = await host.acquire(evidence, "install");
    if (!release) return { state: "waiting", blocker: "Updater busy", evidence: host.directory };
    let intent: Intent | undefined;
    let pause = false;
    let owned = false;
    try {
      if (NodeFS.existsSync(file)) {
        const prior = JSON.parse(await NodeFSP.readFile(file, "utf8"));
        if (!preflight || prior.state !== "preflight" || prior.evidence !== preflight)
          throw Error("Concurrent installation intent");
      }
      owned = true;
      const result = await switchHost(host, t, evidence, async (queue, previous, recovery) => {
        intent = {
          state: "switching",
          evidence,
          queue,
          ...(previous ? { previous } : {}),
          ...(recovery ? { recovery } : {}),
        };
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
      let resume = false;
      try {
        resume = !pause && !host.held();
        if (!resume && !intent && owned) await save(file, { state: "preflight", evidence });
      } finally {
        await release(resume ? "resume" : "pause");
      }
    }
    const confirmed = await confirm(t, intent);
    if (!confirmed) throw Error("Delivery release unconfirmed");
    return confirmed;
  }
  return { activate, inspect };
}
