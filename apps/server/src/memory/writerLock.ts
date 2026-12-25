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
    super(`Another Memory Ledger writer holds the lock (${holder}).`);
    this.holder = holder;
    this.name = "LedgerLockedError";
  }
}

// A kernel boot UUID survives app restarts and hostname changes. On Linux
// signal probes also need the same PID namespace. Fail closed after reboot.
async function localSession() {
  try {
    let boot: string;
    let namespace = "";
    try {
      boot = await NodeFSP.readFile("/proc/sys/kernel/random/boot_id", "utf8");
      namespace = await NodeFSP.readlink("/proc/self/ns/pid");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
      boot = (
        await NodeUtil.promisify(NodeChildProcess.execFile)(
          "/usr/sbin/sysctl",
          ["-n", "kern.bootsessionuuid"],
          { timeout: 1000 },
        )
      ).stdout;
    }
    if (!/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(boot.trim())) return null;
    return NodeCrypto.createHash("sha256")
      .update(boot.trim() + namespace)
      .digest("hex");
  } catch {
    return null;
  }
}

let sessionPromise: Promise<string | null> | undefined;

function stale(text: string, session: string | null) {
  if (!session) return false;
  try {
    const owner = JSON.parse(text);
    if (
      owner?.session !== session ||
      typeof owner.host !== "string" ||
      !owner.host.trim() ||
      typeof owner.token !== "string" ||
      !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(owner.token) ||
      !Number.isSafeInteger(owner.pid) ||
      owner.pid < 1 ||
      owner.pid > 2147483647
    )
      return false;
    process.kill(owner.pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

// SQLite's OS lock fences the entire check, stale retirement, publication,
// write and release across processes. Never unlink the guard database.
// The separate marker remains compatible with older exclusive-create writers.
export async function acquireWriterLock(root: string) {
  const dir = NodePath.join(root, ".git");
  await NodeFSP.mkdir(dir, { recursive: true });
  const path = NodePath.join(dir, "ledger-writer.lock");
  const session = await (sessionPromise ??= localSession());
  const token = NodeCrypto.randomUUID();
  const marker = JSON.stringify({ pid: process.pid, host: NodeOS.hostname(), session, token });
  const guard = new NodeSqlite.DatabaseSync(NodePath.join(dir, "ledger-writer.guard"));
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        guard.exec("BEGIN EXCLUSIVE");
        break;
      } catch (error) {
        if ((error as { errcode?: number }).errcode !== 5) throw error;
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
    if (prior) {
      if (!stale(prior.text, session) || !(await same(prior)))
        throw new LedgerLockedError("unverified owner");
      await NodeFSP.unlink(path);
    }
    const temp = path + "." + token;
    try {
      await NodeFSP.writeFile(temp, marker, { flag: "wx" });
      await NodeFSP.link(temp, path).catch((error) => {
        if (error.code === "EEXIST") throw new LedgerLockedError("owner changed");
        throw error;
      });
    } finally {
      await NodeFSP.unlink(temp).catch(() => undefined);
    }
    const owned = await inspect();
    if (owned?.text !== marker) throw new LedgerLockedError("owner changed");
    return {
      async check() {
        if (!(await same(owned))) throw new LedgerLockedError("owner changed");
      },
      async release() {
        try {
          if (await same(owned)) await NodeFSP.unlink(path);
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
