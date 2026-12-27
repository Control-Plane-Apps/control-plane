// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Cross-process ticket expiration.  Standalone release supervisor.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { Scope } from "../release-job.ts";

export interface ServicePolicy {
  publicKey: string;
  hosts: Record<
    string,
    { root: string; generation: string; appId: string; from: string; audit: string }
  >;
}

export function serviceBuildKey(scope: Scope) {
  const policy = scope.supervisor?.serviceUpgrade;
  if (policy === undefined) return "";
  const pem = policy.publicKey.trim();
  if (!/^-----BEGIN PUBLIC KEY-----[A-Za-z0-9+/=\s]+-----END PUBLIC KEY-----$/.test(pem))
    throw Error("Expected a service public key");
  const key = NodeCrypto.createPublicKey(pem);
  if (
    key.asymmetricKeyType !== "ed25519" ||
    !scope.independent ||
    key.equals(NodeCrypto.createPublicKey(scope.independent.publicKey)) ||
    !Object.keys(policy.hosts).length
  )
    throw Error("Expected a dedicated service approval key and explicit hosts");
  for (const [host, target] of Object.entries(policy.hosts)) {
    if (
      !/^[a-zA-Z0-9_-]+$/.test(host) ||
      !scope.destinations.includes(host) ||
      !scope.hosts?.some((h) => h.host === host && h.platform === "darwin") ||
      !NodePath.isAbsolute(target.root) ||
      !target.generation.trim() ||
      !target.appId.trim() ||
      !target.audit.trim() ||
      !/^\d+\.\d+\.\d+$/.test(target.from) ||
      target.from === scope.version
    )
      throw Error("Invalid service upgrade target");
  }
  return pem;
}

function privateFile(path: string) {
  const stat = NodeFS.lstatSync(path);
  if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077 || stat.size > 8192)
    throw Error("Invalid service approval file");
  return NodeFS.readFileSync(path);
}

// The detached approval is made after codesigning. No release receipt, shell
// version, or presence of a writer is itself permission to retire that writer.
export function serviceHandoff(
  scope: Scope,
  directory: string,
  host: string,
  observe: () => Record<string, unknown>,
  guard: () => void,
  stage: boolean,
) {
  const policy = scope.supervisor?.serviceUpgrade;
  if (!policy || !Object.hasOwn(policy.hosts, host)) return;
  const key = serviceBuildKey(scope);
  const target = policy.hosts[host]!;
  const { root, generation, appId, from, audit } = target;
  const file = NodePath.join(directory, "service-upgrades", host, "upgrade.json");
  const raw = privateFile(file);
  const signature = privateFile(file + ".sig");
  if (!NodeCrypto.verify(null, raw, key, signature)) throw Error("Invalid service signature");
  const ticket = JSON.parse(raw.toString("utf8"));
  const status = observe();
  const digest = NodeCrypto.createHash("sha256").update(JSON.stringify(scope)).digest("hex");
  if (
    ticket.action !== "upgrade-desktop-service" ||
    ticket.reversible !== true ||
    ticket.host !== host ||
    ticket.job !== directory ||
    ticket.scopeSha256 !== digest ||
    ticket.approval !== scope.approval ||
    !scope.approval.trim() ||
    ticket.audit !== audit ||
    ticket.generation !== generation ||
    ticket.appId !== appId ||
    ticket.from !== from ||
    ticket.to !== scope.version ||
    !Number.isSafeInteger(ticket.expiresAt) ||
    typeof ticket.runtimeId !== "string" ||
    !/^[0-9a-f]{24}$/.test(ticket.runtimeId) ||
    typeof ticket.sourceHash !== "string" ||
    !/^[0-9a-f]{40}$/.test(ticket.sourceHash) ||
    typeof ticket.targetHash !== "string" ||
    !/^[0-9a-f]{40}$/.test(ticket.targetHash) ||
    status.host !== host ||
    status.root !== root ||
    status.generation !== generation ||
    status.appId !== appId ||
    status.version !== from ||
    status.enabled !== true ||
    status.runtimeId !== ticket.runtimeId ||
    status.sourceHash !== ticket.sourceHash ||
    status.targetHash !== ticket.targetHash
  )
    throw Error("Service approval does not match the active owner and release");
  const check = () => {
    guard();
    const stat = NodeFS.lstatSync(root);
    if (
      !stat.isDirectory() ||
      stat.uid !== process.getuid?.() ||
      stat.mode & 0o077 ||
      Date.now() >= ticket.expiresAt ||
      !privateFile(file).equals(raw) ||
      !privateFile(file + ".sig").equals(signature)
    )
      throw Error("Service approval revoked");
    for (const dir of [root, directory]) {
      const entries = NodeFS.readdirSync(dir);
      if (entries.includes("STOP") || entries.includes("HOLD")) throw Error("Service held");
    }
  };
  check();
  // Publish the signature last. Resume only with identical private files.
  for (const [name, bytes] of [
    ["upgrade.json", raw],
    ["upgrade.json.sig", signature],
  ] as const) {
    const path = NodePath.join(root, name);
    if (NodeFS.readdirSync(root).includes(name)) {
      if (!privateFile(path).equals(bytes)) throw Error("Conflicting service approval");
    } else if (stage) {
      check();
      NodeFS.writeFileSync(path, bytes, { flag: "wx", mode: 0o600, flush: true });
    }
  }
  check();
}
