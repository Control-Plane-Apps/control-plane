// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Native upgrade tickets use absolute expiry across processes.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import type { ServiceStatus } from "@t3tools/shared/independentService";

declare const __CPLANE_SERVICE_UPGRADE_PUBLIC_KEY__: string;

type Runtime = { executablePath: string; entryPath: string };
export type UpgradeSource = Runtime & {
  version: string;
  permitted: () => Promise<boolean>;
  verify: (runtime: Runtime, kind: "source" | "target") => Promise<void>;
};

async function readPrivate(file: string) {
  const stat = await NodeFSP.lstat(file);
  if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077 || stat.size > 8192)
    throw Error("Invalid service approval file");
  return NodeFSP.readFile(file);
}

async function unblocked(root: string) {
  for (const flag of ["STOP", "HOLD"]) {
    try {
      await NodeFSP.lstat(NodePath.join(root, flag));
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }
  }
  return true;
}

// The release supervisor signs a single generation and audited pair. The ticket
// names a staged runtime by id only. Executable paths come from the desktop.
export async function approvedUpgrade(
  root: string,
  version: string,
  owner: ServiceStatus,
  runtime: Runtime,
): Promise<UpgradeSource | undefined> {
  if (
    typeof __CPLANE_SERVICE_UPGRADE_PUBLIC_KEY__ === "undefined" ||
    !__CPLANE_SERVICE_UPGRADE_PUBLIC_KEY__
  )
    return;
  try {
    const key = NodeCrypto.createPublicKey(__CPLANE_SERVICE_UPGRADE_PUBLIC_KEY__);
    if (key.asymmetricKeyType !== "ed25519") return;
    const file = NodePath.join(root, "upgrade.json");
    const raw = await readPrivate(file);
    const signature = await readPrivate(file + ".sig");
    if (!NodeCrypto.verify(null, raw, key, signature)) return;
    const ticket = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
    const { from, to, runtimeId, expiresAt, sourceHash, targetHash, job, host, scopeSha256 } =
      ticket;
    if (
      typeof job !== "string" ||
      !NodePath.isAbsolute(job) ||
      typeof host !== "string" ||
      !/^[a-zA-Z0-9_-]+$/.test(host) ||
      typeof scopeSha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(scopeSha256) ||
      ticket.action !== "upgrade-desktop-service" ||
      ticket.generation !== owner.generation ||
      ticket.appId !== owner.appId ||
      ticket.reversible !== true ||
      typeof ticket.approval !== "string" ||
      !ticket.approval.trim() ||
      typeof ticket.audit !== "string" ||
      !ticket.audit.trim() ||
      typeof expiresAt !== "number" ||
      !Number.isSafeInteger(expiresAt) ||
      from !== owner.version ||
      to !== version ||
      from === to ||
      !/^\d+\.\d+\.\d+$/.test(from) ||
      !/^\d+\.\d+\.\d+$/.test(to) ||
      typeof runtimeId !== "string" ||
      !/^[a-f0-9]{24}$/.test(runtimeId) ||
      typeof sourceHash !== "string" ||
      !/^[a-f0-9]{40}$/.test(sourceHash) ||
      typeof targetHash !== "string" ||
      !/^[a-f0-9]{40}$/.test(targetHash)
    )
      return;
    const source = NodePath.join(job, "service-upgrades", host, "upgrade.json");
    const permitted = async () => {
      try {
        return (
          (await readPrivate(file)).equals(raw) &&
          (await readPrivate(file + ".sig")).equals(signature) &&
          (await readPrivate(source)).equals(raw) &&
          (await readPrivate(source + ".sig")).equals(signature) &&
          NodeCrypto.createHash("sha256")
            .update(
              JSON.stringify(
                JSON.parse(await NodeFSP.readFile(NodePath.join(job, "scope.json"), "utf8")),
              ),
            )
            .digest("hex") === scopeSha256 &&
          (await unblocked(job)) &&
          (await unblocked(root)) &&
          Date.now() < expiresAt
        );
      } catch {
        return false;
      }
    };
    if (!(await permitted())) return;
    const app = NodePath.resolve(runtime.executablePath, "../../..");
    const previous = NodePath.join(
      await NodeFSP.realpath(root),
      "runtimes",
      from + "-" + runtimeId,
      NodePath.basename(app),
    );
    if ((await NodeFSP.realpath(previous)) !== previous) return;
    const entry = NodePath.relative(app, runtime.entryPath);
    if (!entry.startsWith("Contents/Resources/")) return;
    return {
      version: from,
      executablePath: NodePath.join(
        previous,
        "Contents/MacOS",
        NodePath.basename(runtime.executablePath),
      ),
      entryPath: NodePath.join(previous, entry),
      permitted,
      async verify(staged, kind) {
        const hash = kind === "source" ? sourceHash : targetHash;
        await NodeUtil.promisify(NodeChildProcess.execFile)(
          "/usr/bin/codesign",
          [
            "--verify",
            "--strict",
            '-R=cdhash H"' + hash + '"',
            NodePath.resolve(staged.executablePath, "../../.."),
          ],
          { env: {}, timeout: 15000 },
        );
      },
    };
  } catch {
    // Missing, invalid or revoked authorization leaves the running owner intact.
    return;
  }
}
