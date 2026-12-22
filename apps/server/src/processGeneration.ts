// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

// Prefer a kernel boot identifier plus start tick on Linux. Darwin's ps
// reports a process start second. A matching or unavailable token is always
// treated as live, including an ambiguous same-second PID reuse.
export function processGeneration(platform: NodeJS.Platform, pid: number): string | null {
  try {
    if (platform === "linux") {
      const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
      const started = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
      const bootId = NodeFS.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      return started && /^\d+$/.test(started) && bootId ? `${bootId}/${started}` : null;
    }
    if (platform === "darwin") {
      const started = NodeChildProcess.execFileSync(
        "/bin/ps",
        ["-p", String(pid), "-o", "lstart="],
        {
          encoding: "utf8",
          env: { LC_ALL: "C", TZ: "UTC" },
          timeout: 1000,
          stdio: ["ignore", "pipe", "ignore"],
        },
      ).trim();
      return started || null;
    }
  } catch {
    /* Unavailable process metadata never proves death. */
  }
  return null;
}
