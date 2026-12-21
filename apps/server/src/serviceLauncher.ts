// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalTimers:off
// The launcher supervises the server child for the boot service and must keep
// working across server versions, so it stays on Node built-ins with no Effect
// runtime: it is the one part of the executable that cannot depend on the
// rest of it being loadable.
import { runtimeChildPatch } from "@cp/shared/runtimeEnv";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { runtimeIdentity, runtimePaths, verifiedServiceReader } from "./serviceReader.ts";
import { pairSeal, registryPath, retainedEvidence, verifyRollback } from "./serviceRollback.ts";
import { LAUNCHER_THREAD_POOL_ENV } from "./threadPoolEnv.ts";

import type {
  PendingServiceUpdate,
  ServiceLauncherChildMessage,
  ServiceLauncherContext,
  ServiceLauncherParentMessage,
  ServiceState,
  ServiceUpdateRecord,
} from "./cloud/serviceProtocol.ts";
import {
  compareExactServiceVersions,
  decodeServiceLauncherChildMessage,
  isExactServiceVersion,
  parseServiceState,
  SERVICE_LAUNCHER_CAPABILITY,
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_STATE_FILE,
  SERVICE_RESTART_PENDING_FILE,
  SERVICE_STOP_MARKER_FILE,
} from "./cloud/serviceProtocol.ts";

const HANDOFF_DELAY_MS = 2_000;
const RESPONSE_DELIVERY_GRACE_MS = 2_000;
const PREPARED_TIMEOUT_MS = 120_000;
const TERMINATE_GRACE_MS = 5_000;

type TerminalStatus = "committed" | "rolled-back" | "failed";
type ChildRole = "active" | "trial";

interface ManagedChild {
  readonly version: string;
  readonly identity: string;
  role: ChildRole;
  readonly process: NodeChildProcess.ChildProcess;
}

const runtimeSpawnArguments = (paths: ReturnType<typeof runtimePaths>) => ({
  command: paths.entryPath,
  args: ["serve"],
});

const RESTORE_MARKER = ".restore-pending";

const databaseBackupDir = (baseDir: string, updateId: string) =>
  NodePath.join(baseDir, "runtime", "db-backup", updateId);

async function pathExists(target: string): Promise<boolean> {
  try {
    await NodeFSP.access(target);
    return true;
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return false;
    throw cause;
  }
}

// Opened read-write: Windows refuses to flush a handle without write access.
async function syncFile(filePath: string): Promise<void> {
  const handle = await NodeFSP.open(filePath, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

// Flushes a directory entry so a rename into it survives power loss. Windows
// has no directory fsync: the handle opens but sync fails with EPERM, and
// NTFS journals the rename on its own.
async function syncDirectory(directory: string): Promise<void> {
  const handle = await NodeFSP.open(directory, "r");
  try {
    await handle.sync();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
  } finally {
    await handle.close();
  }
}

const verifyTrial = (directory: string, pending: PendingServiceUpdate) =>
  verifyRollback(directory, pending, undefined, undefined, undefined, "trial");

/**
 * Snapshots the database once per update before the first trial. A completed
 * backup is never overwritten because a restarted launcher may be looking at
 * database writes from an earlier attempt by the same trial.
 */
export async function backupDatabaseOnce(
  baseDir: string,
  pending: PendingServiceUpdate,
): Promise<void> {
  const backupDir = databaseBackupDir(baseDir, pending.id);
  if (await pathExists(backupDir)) {
    // A previous launcher may have died after the trial accepted work.
    await verifyTrial(backupDir, pending);
    return;
  }
  if (await pathExists(backupDir + ".seal")) throw new Error("Missing sealed rollback snapshot.");

  const stagingDir = `${backupDir}.staging`;
  await NodeFSP.rm(stagingDir, { recursive: true, force: true });
  await NodeFSP.mkdir(stagingDir, { recursive: true, mode: 0o700 });
  try {
    // SQLite backup folds committed WAL frames into one standalone image.
    const source = new NodeSqlite.DatabaseSync(pending.dbPath, { readOnly: true });
    const image = NodePath.join(stagingDir, "database");
    try {
      await NodeSqlite.backup(source, image);
    } finally {
      source.close();
    }
    await syncFile(image);
    const agents = registryPath(pending.dbPath);
    if (await pathExists(agents)) {
      await NodeFSP.copyFile(agents, registryPath(image));
      await syncFile(registryPath(image));
    }
    await syncDirectory(stagingDir);
    const seal = backupDir + ".seal";
    await NodeFSP.writeFile(seal, await pairSeal(stagingDir, pending), { flag: "wx", mode: 0o600 });
    await syncFile(seal);
    await NodeFSP.rename(stagingDir, backupDir);
    await syncDirectory(NodePath.dirname(backupDir));
  } catch (cause) {
    await NodeFSP.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw cause;
  }
}

const restoreMarkerPath = (baseDir: string, updateId: string) =>
  NodePath.join(databaseBackupDir(baseDir, updateId), RESTORE_MARKER);

const databaseRestorePending = (baseDir: string, pending: PendingServiceUpdate) =>
  pathExists(restoreMarkerPath(baseDir, pending.id));

/** Mark rollback before changing live files so launcher recovery cannot boot a partial restore. */
async function markDatabaseRestorePending(
  backupDir: string,
  pending: PendingServiceUpdate,
): Promise<string> {
  const markerPath = NodePath.join(backupDir, RESTORE_MARKER);
  if (!(await pathExists(markerPath))) {
    const witness = await retainedEvidence(pending);
    const temp = markerPath + "." + NodeCrypto.randomUUID();
    try {
      await NodeFSP.writeFile(temp, witness, { flag: "wx", mode: 0o600 });
      await syncFile(temp);
      // Publish only a complete witness and never overwrite a competing decision.
      await NodeFSP.link(temp, markerPath);
      await syncDirectory(backupDir);
    } finally {
      await NodeFSP.rm(temp, { force: true });
    }
  }
  const witness = await NodeFSP.readFile(markerPath, "utf8");
  if (!/^[a-f0-9]{64}$/.test(witness))
    throw new Error("Service rollback blocked: invalid retained evidence marker.");
  return witness;
}

/** Restore is retryable after any process crash while the backup directory remains. */
export async function restoreDatabaseBackup(
  baseDir: string,
  pending: PendingServiceUpdate,
): Promise<void> {
  const backupDir = databaseBackupDir(baseDir, pending.id);
  if (!(await pathExists(backupDir))) throw new Error("Missing sealed rollback snapshot.");

  const witness = await markDatabaseRestorePending(backupDir, pending);
  await verifyRollback(backupDir, pending, undefined, witness);
  // The registry writer also takes the SQLite writer lock. Leave the
  // matching registry in place and hold this lock through the atomic swap.
  const target = pending.dbPath;
  const stage = target + ".restore-" + NodeCrypto.randomUUID();
  try {
    await NodeFSP.copyFile(NodePath.join(backupDir, "database"), stage);
    const original = await NodeFSP.lstat(target, { bigint: true });
    if (!original.isFile() || original.nlink !== 1n)
      throw new Error("Service rollback blocked: ambiguous database path.");
    await NodeFSP.chmod(stage, Number(original.mode & 0o777n));
    await syncFile(stage);
    const db = new NodeSqlite.DatabaseSync(target);
    try {
      // An exclusive transaction in WAL mode still permits readers. Switching
      // to DELETE requires all WAL users to leave and checkpoints via SQLite.
      // Never unlink a live writer's sidecars or release the lock before rename.
      if (db.prepare("PRAGMA journal_mode=DELETE").get()?.journal_mode !== "delete")
        throw new Error("Service rollback blocked: cannot obtain exclusive journal access.");
      db.exec("BEGIN EXCLUSIVE");
      if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete")
        throw new Error("Service rollback blocked: journal mode changed.");
      await verifyRollback(backupDir, pending, stage, witness, db);
      const current = await NodeFSP.lstat(target, { bigint: true });
      if (current.dev !== original.dev || current.ino !== original.ino || current.nlink !== 1n)
        throw new Error("Service rollback blocked: database identity changed.");
      await NodeFS.promises.rename(stage, target);
      await syncDirectory(NodePath.dirname(target));
    } finally {
      db.close();
    }
  } finally {
    for (const suffix of ["", "-shm", "-wal"]) await NodeFSP.rm(stage + suffix, { force: true });
  }
}

async function discardDatabaseBackup(baseDir: string, updateId: string): Promise<void> {
  const backupDir = databaseBackupDir(baseDir, updateId);
  if (!(await pathExists(backupDir))) return;
  await NodeFSP.rm(backupDir, { recursive: true, force: true });
  await NodeFSP.rm(backupDir + ".seal", { force: true });
  await syncDirectory(NodePath.dirname(backupDir));
}

export async function readServiceState(filePath: string): Promise<ServiceState> {
  const contents = await NodeFSP.readFile(filePath, "utf8");
  const state = parseServiceState(contents);
  if (state === undefined) throw new Error("Service state is invalid or unsupported.");
  return state;
}

/** Durable same-directory replacement used for every runtime state transition. */
export async function writeServiceState(filePath: string, state: ServiceState): Promise<void> {
  const directory = NodePath.dirname(filePath);
  await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
  const tempPath = NodePath.join(
    directory,
    `.${NodePath.basename(filePath)}.${process.pid}.${NodeCrypto.randomUUID()}`,
  );
  let handle: NodeFSP.FileHandle | undefined;
  try {
    handle = await NodeFSP.open(tempPath, "wx", 0o600);
    await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await NodeFSP.rename(tempPath, filePath);
    await syncDirectory(directory);
  } finally {
    await handle?.close().catch(() => undefined);
    await NodeFSP.rm(tempPath, { force: true }).catch(() => undefined);
  }
}

function terminalUpdate<S extends TerminalStatus>(input: {
  readonly pending: PendingServiceUpdate;
  readonly status: S;
  readonly reason?: string;
}): Exclude<ServiceUpdateRecord, PendingServiceUpdate> & { readonly status: S } {
  return {
    id: input.pending.id,
    fromVersion: input.pending.fromVersion,
    targetVersion: input.pending.targetVersion,
    status: input.status,
    ...(input.reason === undefined ? {} : { reason: input.reason }),
  };
}

function sendMessage(
  child: NodeChildProcess.ChildProcess,
  message: ServiceLauncherParentMessage,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!child.connected || child.send === undefined) {
      reject(new Error("service child IPC is disconnected."));
      return;
    }
    child.send(message, (error) => (error === null ? resolve() : reject(error)));
  });
}

function waitForExit(child: NodeChildProcess.ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once("exit", () => resolve()));
}

async function terminateChild(
  child: NodeChildProcess.ChildProcess,
  signal: NodeJS.Signals = "SIGTERM",
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill(signal);
  const force = setTimeout(() => child.kill("SIGKILL"), TERMINATE_GRACE_MS);
  try {
    await waitForExit(child);
  } finally {
    clearTimeout(force);
  }
}

const stopMarkerPath = (baseDir: string) =>
  NodePath.join(baseDir, "runtime", SERVICE_STOP_MARKER_FILE);
const restartPendingPath = (baseDir: string) =>
  NodePath.join(baseDir, "runtime", SERVICE_RESTART_PENDING_FILE);

export class Launcher {
  readonly #baseDir: string;
  readonly #statePath: string;
  #state: ServiceState;
  #child: ManagedChild | null = null;
  #timer: NodeJS.Timeout | undefined;
  #transitions: Promise<void> = Promise.resolve();
  #stopRequested = false;
  #stopping = false;
  #done = false;
  readonly #completion = Promise.withResolvers<void>();

  constructor(baseDir: string, state: ServiceState) {
    this.#baseDir = baseDir;
    this.#statePath = NodePath.join(baseDir, "runtime", SERVICE_STATE_FILE);
    this.#state = state;
  }

  async run(): Promise<void> {
    const onSigterm = () => void this.stop("SIGTERM");
    const onSigint = () => void this.stop("SIGINT");
    process.once("SIGTERM", onSigterm);
    process.once("SIGINT", onSigint);
    try {
      this.#enqueue(() => this.#recover());
      await this.#completion.promise;
    } finally {
      process.off("SIGTERM", onSigterm);
      process.off("SIGINT", onSigint);
    }
  }

  #enqueue(transition: () => Promise<void>): void {
    this.#transitions = this.#transitions
      .then(transition, transition)
      .catch((cause: unknown) =>
        this.#fatal(cause instanceof Error ? cause : new Error(String(cause))),
      );
  }

  async #fatal(error: Error): Promise<void> {
    if (this.#done) return;
    this.#done = true;
    this.#stopping = true;
    this.#clearTimer();
    const child = this.#child?.process;
    this.#child = null;
    if (child !== undefined) await terminateChild(child);
    this.#completion.reject(error);
  }

  async stop(signal: NodeJS.Signals): Promise<void> {
    // This must happen synchronously at signal receipt. A queued update
    // transition may already be terminating the active child, and that child
    // needs to see the marker in its shutdown finalizer. KillMode=mixed also
    // ensures systemd signals the launcher before the rest of the cgroup, and
    // launchd signals only the job's main process (this launcher), so the
    // marker lands before the child sees any signal on both platforms.
    try {
      NodeFS.writeFileSync(stopMarkerPath(this.#baseDir), "", { mode: 0o600 });
    } catch {
      // Err toward keeping the tunnel; the next link or unlink reconciles it.
    }
    if (this.#stopRequested || this.#stopping) {
      await this.#completion.promise.catch(() => undefined);
      return;
    }
    this.#stopRequested = true;
    this.#clearTimer();
    this.#enqueue(async () => {
      // Let an update transition already in progress start its replacement
      // before this queued stop tears it down. That replacement owns the
      // pre-activation tunnel cleanup path and observes the marker above.
      this.#stopping = true;
      const child = this.#child?.process;
      this.#child = null;
      if (child !== undefined) await terminateChild(child, signal);
      this.#done = true;
      this.#completion.resolve();
    });
    await this.#completion.promise.catch(() => undefined);
  }

  #clearTimer(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  async #recover(): Promise<void> {
    // A fresh launcher means servers are running again: any stop marker from
    // a previous explicit stop is stale and must not make a future update
    // handoff release its tunnel. A restart deferred by `t3 update` is done
    // no matter who restarted the service, but only once this launcher is
    // the version the marker waits for: a launcher that came up between the
    // CLI writing the marker and writing the new state still runs the old
    // version, and the marker has to outlive it.
    await NodeFSP.rm(stopMarkerPath(this.#baseDir), { force: true }).catch(() => undefined);
    const restartPending = restartPendingPath(this.#baseDir);
    const awaitedVersion = await NodeFSP.readFile(restartPending, "utf8").catch(() => undefined);
    if (awaitedVersion?.trim() === this.#state.activeVersion) {
      await NodeFSP.rm(restartPending, { force: true }).catch(() => undefined);
    }
    const update = this.#state.update;
    if (update?.status !== "pending") {
      await this.#startChild(this.#state.activeVersion, "active", update);
      if (update !== undefined) {
        await discardDatabaseBackup(this.#baseDir, update.id).catch(() => undefined);
      }
      return;
    }
    // Pending state alone cannot prove a trial never ran. Never recreate a
    // missing snapshot from potentially newer data during launcher recovery.
    if (!(await pathExists(databaseBackupDir(this.#baseDir, update.id))))
      throw new Error("Missing sealed rollback snapshot during recovery.");
    if (await databaseRestorePending(this.#baseDir, update)) {
      await this.#returnToPrevious(update, "failed", "rollback-interrupted");
      return;
    }
    if (!(await runtimeIdentity(this.#baseDir, update.targetVersion))) {
      await this.#returnToPrevious(update, "failed", "target-runtime-missing");
      return;
    }
    await this.#startTrial(update, true);
  }

  async #startTrial(pending: PendingServiceUpdate, recovering = false): Promise<void> {
    // The previous child is dead here, so all three SQLite files are quiescent.
    try {
      verifyServiceDatabasePath(this.#baseDir, pending.dbPath);
      if (!recovering) await backupDatabaseOnce(this.#baseDir, pending);
      await verifyTrial(databaseBackupDir(this.#baseDir, pending.id), pending);
    } catch {
      await this.#returnToPrevious(pending, "failed", "db-backup-failed");
      return;
    }
    try {
      // Recovery may outlive the launcher's original preflight. Keep the
      // snapshot if the return executable is no longer a compatible reader.
      if (!(await verifiedServiceReader(this.#baseDir, pending.fromVersion))) {
        throw new Error("Unverified return reader.");
      }
      await this.#startChild(pending.targetVersion, "trial", pending);
    } catch {
      await this.#returnToPrevious(pending, "failed", "candidate-start-failed");
    }
  }

  async #startChild(version: string, role: ChildRole, update?: ServiceUpdateRecord): Promise<void> {
    if (this.#stopping) return;
    const identity = await verifiedServiceReader(this.#baseDir, version);
    if (!identity) {
      throw new Error(
        `Selected t3@${version} runtime is missing, incomplete or an unverified reader.`,
      );
    }
    if (this.#stopping) return;
    const paths = runtimePaths(this.#baseDir, version);
    const context: ServiceLauncherContext = {
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      launcherCapability: SERVICE_LAUNCHER_CAPABILITY,
      childVersion: version,
      ...(update === undefined ? {} : { update }),
    };
    const spawnArguments = runtimeSpawnArguments(paths);
    const child = NodeChildProcess.spawn(spawnArguments.command, spawnArguments.args, {
      env: {
        ...process.env,
        ...runtimeChildPatch(process.env),
        // The server awaits file reads, DNS and crypto on libuv's pool (4 threads by
        // default). Peer polls and registry writes queue there, so size it up front:
        // the pool is created while modules load, before the server could set it.
        ...(process.env.UV_THREADPOOL_SIZE === undefined
          ? { UV_THREADPOOL_SIZE: "16", [LAUNCHER_THREAD_POOL_ENV]: "1" }
          : {}),
        CP_SERVICE_LAUNCHER_CONTEXT: JSON.stringify(context),
        [SERVICE_LAUNCHER_CONTEXT_ENV]: JSON.stringify(context),
      },
      stdio: ["inherit", "inherit", "inherit", "ipc"],
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      child.once("error", onError);
      child.once("spawn", () => {
        child.removeListener("error", onError);
        child.on("error", (error) => this.#enqueue(() => Promise.reject(error)));
        resolve();
      });
    });
    if (this.#stopping) {
      await terminateChild(child);
      return;
    }

    const managed: ManagedChild = {
      version,
      identity,
      role,
      process: child,
    };
    this.#child = managed;
    child.on("message", (value) => {
      const message = decodeServiceLauncherChildMessage(value);
      if (message !== undefined) this.#enqueue(() => this.#handleMessage(managed, message));
    });
    child.once("exit", (code, signal) =>
      this.#enqueue(() => this.#handleExit(managed, code, signal)),
    );

    if (role === "trial") {
      this.#timer = setTimeout(
        () => this.#enqueue(() => this.#handlePreparedTimeout(managed)),
        PREPARED_TIMEOUT_MS,
      );
    }
  }

  async #handleMessage(child: ManagedChild, message: ServiceLauncherChildMessage): Promise<void> {
    if (this.#child !== child || this.#stopping) return;
    if (message.type === "request-update") {
      await this.#handleUpdateRequest(child, message);
      return;
    }
    await this.#handlePrepared(child, message.updateId);
  }

  async #handleUpdateRequest(
    child: ManagedChild,
    message: Extract<ServiceLauncherChildMessage, { readonly type: "request-update" }>,
  ): Promise<void> {
    const reject = (reason: string) =>
      sendMessage(child.process, { type: "update-rejected", reason });
    if (child.role !== "active") {
      await reject("Only the active server can request an update.");
      return;
    }
    if (child.version !== this.#state.activeVersion) {
      await reject("The requesting server is not the selected active version.");
      return;
    }
    if (this.#state.update?.status === "pending") {
      await reject("Another server update is already pending.");
      return;
    }
    if (!isExactServiceVersion(message.targetVersion)) {
      await reject("The requested target is not an exact version.");
      return;
    }
    if (compareExactServiceVersions(message.targetVersion, child.version) <= 0) {
      await reject("Remote updates must select a newer server version.");
      return;
    }
    try {
      verifyServiceDatabasePath(this.#baseDir, message.dbPath);
    } catch {
      await reject("The requested database does not belong to this service.");
      return;
    }
    const [previous, target] = await Promise.all([
      verifiedServiceReader(this.#baseDir, child.version),
      verifiedServiceReader(this.#baseDir, message.targetVersion),
    ]);
    if (previous !== child.identity || !target) {
      await reject("Unable to verify both service readers. Update the service locally.");
      return;
    }

    const pending: PendingServiceUpdate = {
      id: NodeCrypto.randomUUID(),
      fromVersion: child.version,
      targetVersion: message.targetVersion,
      dbPath: message.dbPath,
      status: "pending",
    };
    const next: ServiceState = { ...this.#state, update: pending };
    await writeServiceState(this.#statePath, next);
    this.#state = next;
    this.#timer = setTimeout(
      () => this.#enqueue(() => this.#beginTrial(child, target)),
      HANDOFF_DELAY_MS,
    );
  }

  async #beginTrial(child: ManagedChild, target: string): Promise<void> {
    const pending = this.#state.update;
    if (this.#child !== child || child.role !== "active" || pending?.status !== "pending") {
      return;
    }
    this.#timer = undefined;
    // The active child can keep serving during the handoff delay. Never stop
    // it if either verified executable has since been replaced.
    const [previousIdentity, targetIdentity] = await Promise.all([
      runtimeIdentity(this.#baseDir, child.version),
      runtimeIdentity(this.#baseDir, pending.targetVersion),
    ]);
    if (previousIdentity !== child.identity || targetIdentity !== target) {
      const update = terminalUpdate({ pending, status: "failed", reason: "runtime-changed" });
      const next = { ...this.#state, update };
      await writeServiceState(this.#statePath, next);
      this.#state = next;
      await sendMessage(child.process, {
        type: "update-rejected",
        reason: "A service runtime changed during handoff. Verify the installation and retry.",
      });
      return;
    }
    // Acceptance is final for the client. Keep its request open until drift
    // can no longer cancel the handoff and leave the same server running.
    await sendMessage(child.process, { type: "update-accepted", updateId: pending.id });
    // The IPC callback only confirms the send. Give the child time to drain
    // its update stream and write the terminal response before SIGTERM.
    await new Promise<void>((resolve) => setTimeout(resolve, RESPONSE_DELIVERY_GRACE_MS));
    this.#child = null;
    await terminateChild(child.process);
    await this.#startTrial(pending);
  }

  async #handlePrepared(child: ManagedChild, updateId: string): Promise<void> {
    const pending = this.#state.update;
    if (
      child.role !== "trial" ||
      pending?.status !== "pending" ||
      pending.id !== updateId ||
      pending.targetVersion !== child.version
    ) {
      if (child.role === "trial" && pending?.status === "pending") {
        await this.#returnToPrevious(pending, "rolled-back", "invalid-prepared", child);
        return;
      }
      throw new Error("Trial child reported prepared for an unexpected update.");
    }
    this.#clearTimer();
    if (child.identity !== (await runtimeIdentity(this.#baseDir, child.version))) {
      await this.#returnToPrevious(pending, "rolled-back", "runtime-changed", child);
      return;
    }
    const committed = terminalUpdate({ pending, status: "committed" });
    const next: ServiceState = {
      ...this.#state,
      activeVersion: pending.targetVersion,
      update: committed,
    };
    await writeServiceState(this.#statePath, next);
    this.#state = next;
    child.role = "active";
    await discardDatabaseBackup(this.#baseDir, committed.id).catch(() => undefined);
    await sendMessage(child.process, { type: "committed", updateId: committed.id });
  }

  async #handlePreparedTimeout(child: ManagedChild): Promise<void> {
    const pending = this.#state.update;
    if (this.#child !== child || child.role !== "trial" || pending?.status !== "pending") {
      return;
    }
    this.#timer = undefined;
    await this.#returnToPrevious(pending, "rolled-back", "prepared-timeout", child);
  }

  async #handleExit(
    child: ManagedChild,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): Promise<void> {
    if (this.#child !== child || this.#stopping) return;
    this.#child = null;
    if (child.role === "trial") {
      this.#clearTimer();
      const pending = this.#state.update;
      if (pending?.status !== "pending") {
        throw new Error("Trial child exited without matching pending state.");
      }
      await this.#returnToPrevious(
        pending,
        "rolled-back",
        `candidate-exited:${String(code ?? signal ?? "unknown")}`,
      );
      return;
    }

    this.#clearTimer();
    const pending = this.#state.update;
    if (pending?.status === "pending") {
      await this.#startTrial(pending);
      return;
    }
    throw new Error(`Active child exited unexpectedly (${String(code ?? signal ?? "unknown")}).`);
  }

  async #returnToPrevious(
    pending: PendingServiceUpdate,
    status: "rolled-back" | "failed",
    reason: string,
    child?: ManagedChild,
  ): Promise<void> {
    if (child !== undefined) {
      this.#child = null;
      await terminateChild(child.process);
    }
    await restoreDatabaseBackup(this.#baseDir, pending);
    const outcome = terminalUpdate({ pending, status, reason });
    const next: ServiceState = {
      ...this.#state,
      activeVersion: pending.fromVersion,
      update: outcome,
    };
    await writeServiceState(this.#statePath, next);
    this.#state = next;
    await this.#startChild(next.activeVersion, "active", outcome);
    await discardDatabaseBackup(this.#baseDir, pending.id).catch(() => undefined);
  }
}

// Never rewrite a sealed update's database path. Its spelling is part of
// the evidence, but its directory must still belong to this service.
export function verifyServiceDatabasePath(baseDir: string, dbPath: string): void {
  const expected = NodePath.join(baseDir, "userdata");
  if (
    !NodePath.isAbsolute(dbPath) ||
    NodePath.basename(dbPath) !== "state.sqlite" ||
    NodeFS.realpathSync(NodePath.dirname(dbPath)) !== NodeFS.realpathSync(expected) ||
    !NodeFS.lstatSync(dbPath).isFile()
  ) {
    throw new Error("Pending database does not belong to the installed service home.");
  }
}

export async function main(): Promise<void> {
  const baseDir = process.env.T3CODE_HOME?.trim();
  if (baseDir === undefined || baseDir === "") {
    throw new Error("T3CODE_HOME is required by the Control Plane service launcher.");
  }
  const statePath = NodePath.join(baseDir, "runtime", SERVICE_STATE_FILE);
  const state = await readServiceState(statePath);
  if (state.update?.status === "pending") verifyServiceDatabasePath(baseDir, state.update.dbPath);
  await new Launcher(baseDir, state).run();
}
