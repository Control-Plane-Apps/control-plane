// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import {
  decodeServicePreflightResult,
  servicePreflightArguments,
} from "./cloud/servicePreflight.ts";

// Mirrors pinnedRuntimePaths: a runtime is an unpacked release archive whose
// executable runs on its own. Kept inline so this file stays on Node
// built-ins only.
export const runtimePaths = (baseDir: string, version: string) => {
  const versionDir = NodePath.join(baseDir, "runtime", "versions", version);
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  const executableName = process.platform === "win32" ? "t3.exe" : "t3";
  return {
    versionDir,
    entryPath: NodePath.join(versionDir, executableName),
    sentinelPath: NodePath.join(versionDir, ".install-complete"),
  };
};

export async function digest(file: string) {
  const hash = NodeCrypto.createHash("sha256");
  for await (const chunk of NodeFS.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

export async function runtimeIdentity(baseDir: string, version: string) {
  const paths = runtimePaths(baseDir, version);
  try {
    if (
      !(await NodeFSP.lstat(paths.versionDir)).isDirectory() ||
      !(await NodeFSP.lstat(paths.sentinelPath)).isFile() ||
      (await NodeFSP.readFile(paths.sentinelPath, "utf8")).trim() !== version ||
      !(await NodeFSP.lstat(paths.entryPath)).isFile()
    )
      return undefined;
    await NodeFSP.access(paths.entryPath, NodeFS.constants.X_OK);
    return await digest(paths.entryPath);
  } catch {
    return undefined;
  }
}

// The installer checks release archive digests. Ask each installed executable
// about its own reader without passing server state, inherited IPC or a live DB.
export async function verifiedServiceReader(baseDir: string, version: string) {
  const identity = await runtimeIdentity(baseDir, version);
  if (!identity) return undefined;
  const paths = runtimePaths(baseDir, version);
  try {
    const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(
      paths.entryPath,
      servicePreflightArguments(":memory:"),
      { env: {}, cwd: paths.versionDir, timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 16_384 },
    );
    const result = decodeServicePreflightResult(JSON.parse(stdout));
    if (
      result?.status === "ready" &&
      result.version === version &&
      identity === (await runtimeIdentity(baseDir, version))
    )
      return identity;
  } catch {
    // Unknown, failed and timed out probes all refuse handoff.
  }
  return undefined;
}

export async function trustedServiceReader(baseDir: string, version: string) {
  return (await verifiedServiceReader(baseDir, version)) !== undefined;
}
