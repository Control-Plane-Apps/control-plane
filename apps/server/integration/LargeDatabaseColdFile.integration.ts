// @effect-diagnostics nodeBuiltinImport:off - asks the operating system about one file's cache.
/**
 * Takes one file out of the operating system's memory, so the next read comes from the disk as
 * it does after a restart. Only that file: the machine's other files stay in memory.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

/** A file with more than this share still in memory is not cold. */
const COLD_RESIDENT_SHARE = 0.01;

export type FileCacheDrop =
  /** This system cannot drop one file. Nothing was tried. */
  | { readonly kind: "unsupported"; readonly reason: string }
  | { readonly kind: "failed"; readonly reason: string }
  | { readonly kind: "dropped"; readonly residentBytes: number; readonly fileBytes: number };

/** `file` must have no writes waiting in a `-wal` file, because reads would find them there. */
export function dropFileCache(file: string, platform: string): FileCacheDrop {
  if (platform !== "linux") {
    return {
      kind: "unsupported",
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
    const resident = NodeChildProcess.execFileSync(
      "fincore",
      ["--bytes", "--noheadings", "--output", "RES", file],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
    if (!/^\d+$/.test(resident)) return { kind: "failed", reason: "fincore gave no size" };
    return {
      kind: "dropped",
      residentBytes: Number(resident),
      fileBytes: NodeFS.statSync(file).size,
    };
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
  | { readonly kind: "not cold"; readonly reason: string }
  | { readonly kind: "skipped"; readonly reason: string };

/** Whether a read made right after `drop` really came from the disk. */
export function judgeColdness(drop: FileCacheDrop, readBytes: number | null): Coldness {
  if (drop.kind === "unsupported") return { kind: "skipped", reason: drop.reason };
  if (drop.kind === "failed") return { kind: "not cold", reason: drop.reason };
  if (drop.residentBytes > drop.fileBytes * COLD_RESIDENT_SHARE) {
    const share = Math.round((100 * drop.residentBytes) / drop.fileBytes);
    return { kind: "not cold", reason: `${share}% of the file was still in memory` };
  }
  if (readBytes === null) return { kind: "not cold", reason: "bytes read are not known" };
  if (readBytes === 0) return { kind: "not cold", reason: "nothing was read from the disk" };
  return { kind: "cold" };
}
