// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSea from "node:sea";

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

// A version or installation sentinel alone says nothing about reader semantics.
// Trust only the same bundled server as this launcher. Plain Node can execute
// arbitrary scripts, so its identity never establishes reader compatibility.
export async function trustedServiceReader(baseDir: string, version: string) {
  if (!NodeSea.isSea()) return false;
  const paths = runtimePaths(baseDir, version);
  try {
    if (
      (await NodeFSP.readFile(paths.sentinelPath, "utf8")).trim() !== version ||
      !(await NodeFSP.lstat(paths.entryPath)).isFile()
    )
      return false;
    // oxlint-disable-next-line t3code/no-global-process-runtime
    const launcher = process.platform === "linux" ? "/proc/self/exe" : process.execPath;
    return (await digest(launcher)) === (await digest(paths.entryPath));
  } catch {
    return false;
  }
}
