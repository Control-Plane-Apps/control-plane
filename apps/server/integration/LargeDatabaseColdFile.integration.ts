// @effect-diagnostics nodeBuiltinImport:off - asks the operating system about one file's cache.
/**
 * Takes one file out of the operating system's memory, so the next read comes from the disk as
 * it does after a restart. Only that file: the machine's other files stay in memory.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

export type FileCacheDrop =
  | { readonly kind: "failed"; readonly reason: string }
  | { readonly kind: "dropped"; readonly residentBytes: number };

/** Bytes of `file` in this system's memory. Throws where `fincore` is missing. */
export function residentBytes(file: string): number {
  const resident = NodeChildProcess.execFileSync(
    "fincore",
    ["--bytes", "--noheadings", "--output", "RES", file],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
  if (!/^\d+$/.test(resident)) throw new Error("fincore gave no size");
  return Number(resident);
}

/** `file` must have no writes waiting in a `-wal` file, because reads would find them there. */
export function dropFileCache(file: string, platform: string): FileCacheDrop {
  if (platform !== "linux") {
    return {
      kind: "failed",
      reason: `${platform} has no posix_fadvise, and a fresh copy of the file is not cold by itself`,
    };
  }
  try {
    // Pages that still wait to be written cannot be dropped.
    const descriptor = NodeFS.openSync(file, "r+");
    try {
      NodeFS.fsyncSync(descriptor);
    } finally {
      NodeFS.closeSync(descriptor);
    }
    // Node cannot call posix_fadvise(POSIX_FADV_DONTNEED). With count=0, GNU dd does only that.
    NodeChildProcess.execFileSync("dd", [`if=${file}`, "iflag=nocache", "count=0", "status=none"], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    return { kind: "dropped", residentBytes: residentBytes(file) };
  } catch (cause) {
    return { kind: "failed", reason: cause instanceof Error ? cause.message : String(cause) };
  }
}

/** Bytes this process has read from a disk so far, or null where the system does not say. */
export function diskBytesRead(): number | null {
  try {
    const match = /^read_bytes: (\d+)$/m.exec(NodeFS.readFileSync("/proc/self/io", "utf8"));
    return match === null ? null : Number(match[1]);
  } catch {
    return null;
  }
}

export type Coldness =
  | { readonly kind: "cold" }
  | { readonly kind: "not a cold run"; readonly reason: string };

/**
 * Whether a read made right after `drop` really came from the disk. Nothing of the file may be
 * left in memory: the lookup reads so little that even 1% of the file could hold all of it.
 */
export function judgeColdness(drop: FileCacheDrop, readBytes: number | null): Coldness {
  const not = (reason: string) => ({ kind: "not a cold run", reason }) as const;
  if (drop.kind === "failed") return not(drop.reason);
  if (drop.residentBytes > 0) {
    return not(`${drop.residentBytes} bytes of the file were still in memory`);
  }
  if (readBytes === null) return not("bytes read are not known");
  if (readBytes === 0) return not("nothing was read from the disk");
  return { kind: "cold" };
}
