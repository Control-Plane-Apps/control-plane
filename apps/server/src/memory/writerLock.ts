// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";

export class LedgerLockedError extends Error {
  readonly holder: string;
  constructor(holder: string) {
    super(
      `Another Memory Ledger writer holds the lock (${holder}). If no other Control Plane is running on this machine, restart the machine and try again.`,
    );
    this.holder = holder;
    this.name = "LedgerLockedError";
  }
}

/** The guard can't be locked. Never repaired here: replacing it under a running writer lets two in. */
export class LedgerGuardError extends Error {
  constructor(path: string, cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(
      `The Memory Ledger can't lock its guard file ${path} (${reason}). If the file is damaged or read-only, close every Control Plane on this machine and then delete it. Never delete it while one is running.`,
      { cause },
    );
    this.name = "LedgerGuardError";
  }
}

const TORN_WRITE_MS = 10_000;
/** How far a process start and a file time may disagree before the order is trusted. */
const CLOCK_SLACK_MS = 60_000;
// Longer than an older version takes between reading a dead owner and removing its marker.
const OLD_RECOVERY_MS = 100;

/** When a running process started, or null when the system doesn't say. */
async function startedAt(pid: number) {
  try {
    const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(
      "ps",
      ["-p", String(pid), "-o", "lstart="],
      { env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, timeout: 2000 },
    );
    const at = Date.parse(`${stdout.trim()} UTC`);
    return Number.isNaN(at) ? null : at;
  } catch {
    return null;
  }
}

/**
 * Whether a marker's owner is gone. Only asked while holding the guard.
 *
 * Every version with the guard holds it for as long as its marker exists, and the
 * system drops the guard when a process dies, so a marker with a token is left over
 * whatever the host name, boot or pid now says. Older versions write only a pid and a
 * host name. The host name changes with the network and each machine has its own
 * ledger, so the process with that pid decides.
 */
async function abandoned(text: string, writtenAtMs: number) {
  let owner: { pid?: unknown; token?: unknown } | null;
  try {
    owner = JSON.parse(text);
  } catch {
    // An older version crashed while writing it, unless it is writing it right now.
    return Date.now() - writtenAtMs > TORN_WRITE_MS;
  }
  if (typeof owner?.token === "string") return true;
  const pid = owner?.pid;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 1 || pid > 2147483647) {
    return false;
  }
  // This process never writes a marker without a token, so its pid was reused.
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
  } catch (error) {
    // Anything else, such as another user's process, is judged by its start time.
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
  }
  // In use, but by a later process when that one started after the marker was written.
  const started = await startedAt(pid);
  return started !== null && started > writtenAtMs + CLOCK_SLACK_MS;
}

/**
 * Takes the ledger's one writer lock, waiting up to about two seconds for another
 * process to finish. SQLite's OS lock on the guard file covers the whole lease,
 * from checking the marker to releasing it. Never unlink the guard. The marker
 * keeps out older versions, which know nothing else and hold it until they exit.
 */
export async function acquireWriterLock(root: string) {
  const dir = NodePath.join(root, ".git");
  await NodeFSP.mkdir(dir, { recursive: true });
  const path = NodePath.join(dir, "ledger-writer.lock");
  const token = NodeCrypto.randomUUID();
  const marker = JSON.stringify({ pid: process.pid, host: NodeOS.hostname(), token });
  const guardPath = NodePath.join(dir, "ledger-writer.guard");
  let guard: NodeSqlite.DatabaseSync;
  try {
    guard = new NodeSqlite.DatabaseSync(guardPath);
  } catch (error) {
    throw new LedgerGuardError(guardPath, error);
  }
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        // On a read-only file BEGIN EXCLUSIVE succeeds without locking, and only a write
        // fails. The write stays in memory and is dropped when the guard closes.
        guard.exec("PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE; PRAGMA user_version = 1");
        break;
      } catch (error) {
        if ((error as { errcode?: number }).errcode !== 5)
          throw new LedgerGuardError(guardPath, error);
        if (attempt >= 12) throw new LedgerLockedError("busy");
        await NodeTimersPromises.setTimeout(Math.min(20 * 2 ** attempt, 200));
      }
    }
    const inspect = async () => {
      try {
        const stat = await NodeFSP.lstat(path, { bigint: true });
        if (!stat.isFile() || stat.size > 2048) throw new LedgerLockedError("invalid marker");
        return { stat, text: await NodeFSP.readFile(path, "utf8") };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    };
    const same = async (prior: NonNullable<Awaited<ReturnType<typeof inspect>>>) => {
      const now = await inspect();
      return (
        now?.text === prior.text &&
        now.stat.ino === prior.stat.ino &&
        now.stat.dev === prior.stat.dev
      );
    };
    const prior = await inspect();
    if (prior && !(await abandoned(prior.text, Number(prior.stat.mtimeMs))))
      throw new LedgerLockedError(prior.text);
    const temp = path + "." + token;
    try {
      await NodeFSP.writeFile(temp, marker, { flag: "wx" });
      if (prior) {
        // Replaced in one step, so a failure here still leaves the sign of a crash.
        if (!(await same(prior))) throw new LedgerLockedError(prior.text);
        await NodeFSP.rename(temp, path);
      } else {
        await NodeFSP.link(temp, path)
          .catch((error) => {
            if (error.code === "EEXIST") throw error;
            // No hard links on this file system.
            return NodeFSP.writeFile(path, marker, { flag: "wx" });
          })
          .catch((error) => {
            if (error.code === "EEXIST") throw new LedgerLockedError("owner changed");
            throw error;
          });
      }
    } finally {
      await NodeFSP.unlink(temp).catch(() => undefined);
    }
    // An older version recovering the same dead owner may still remove our marker.
    if (prior) await NodeTimersPromises.setTimeout(OLD_RECOVERY_MS);
    const owned = await inspect();
    if (owned?.text !== marker) throw new LedgerLockedError("owner changed");
    return {
      /** The last writer died holding the lock, so its change may be half applied. */
      recovered: prior !== null,
      async check() {
        if (!(await same(owned))) throw new LedgerLockedError("owner changed");
      },
      /** `unrecovered` leaves the marker, so the next writer rolls back before it writes. */
      async release(unrecovered: boolean) {
        try {
          if (!unrecovered && (await same(owned))) await NodeFSP.unlink(path);
        } catch {
          // The change stands, and the next writer clears a marker left behind.
        } finally {
          guard.close();
        }
      },
    };
  } catch (error) {
    guard.close();
    throw error;
  }
}
