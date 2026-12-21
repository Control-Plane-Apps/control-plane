// @effect-diagnostics nodeBuiltinImport:off - External release supervisor.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import { HostProcessArchitecture, HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as NodePath from "node:path";
import type { Transport } from "../release-adapter.ts";
import type { Reply, Request, Scope } from "../release-job.ts";
import { proofBytes, verifyProof } from "./release-proof.ts";
import { releaseBlocker } from "./release-distribution-job.ts";

// Git binds the whole clean checkout, including manifests and lockfile. The
// approved list covers external tool binaries and non-secret build configuration.
export function measureInputs(config: NonNullable<Scope["supervisor"]>, cwd = process.cwd()) {
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", args, { encoding: "utf8", cwd }).trim();
  if (git("status", "--porcelain")) throw Error("Dirty release inputs");
  const hash = NodeCrypto.createHash("sha256");
  hash.update(
    JSON.stringify([
      git("rev-parse", "HEAD^{tree}"),
      HostProcessPlatform.defaultValue(),
      HostProcessArchitecture.defaultValue(),
    ]),
  );
  if (config.serviceUpgrade !== undefined) hash.update(JSON.stringify(config.serviceUpgrade));
  if (config.uiPublicKey !== undefined)
    hash.update(JSON.stringify(["uiPublicKey", config.uiPublicKey]));
  const buffer = Buffer.allocUnsafe(256 * 1024);
  for (const path of [process.execPath, config.command, ...config.inputs]) {
    if (!NodePath.isAbsolute(path) || !NodeFS.statSync(path).isFile())
      throw Error("Expected absolute release input file");
    const digest = NodeCrypto.createHash("sha256");
    const fd = NodeFS.openSync(path, "r");
    try {
      for (;;) {
        const count = NodeFS.readSync(fd, buffer);
        if (!count) break;
        digest.update(buffer.subarray(0, count));
      }
    } finally {
      NodeFS.closeSync(fd);
    }
    hash.update(JSON.stringify([path, digest.digest("hex")]));
  }
  return hash.digest("hex");
}

export function checkInputs(scope: Scope) {
  if (scope.supervisor && measureInputs(scope.supervisor) !== scope.independent?.inputsSha256)
    throw Error("Measured release inputs changed");
}

// The approved executable speaks one JSON request/response over stdio per
// operation. Its host supervisor owns the durable fence, keyed by attempt and
// acquisition, and exposes private mounted directories outside the live apps.
// Never retry a failed call here. Only the journal may schedule reconciliation.
export function commandTransport(request: Request): Transport {
  const { scope, acquisition } = request;
  const config = scope.supervisor;
  if (!config || !scope.independent) throw Error("Missing release supervisor");
  const command = config.command;
  const blocked = releaseBlocker(request);
  const payload = (method: string, args: unknown[]) => JSON.stringify({ request, method, args });
  function call<T>(method: string, ...args: unknown[]): Promise<T> {
    return new Promise((resolve, reject) => {
      const child = NodeChildProcess.execFile(
        command,
        [method],
        { timeout: method === "prepare" ? 3600000 : 120000, maxBuffer: 1024 * 1024 },
        (error, stdout) => {
          if (error) return reject(Error("Supervisor outcome unknown: " + method));
          try {
            resolve(JSON.parse(stdout));
          } catch {
            reject(Error("Invalid supervisor reply: " + method));
          }
        },
      );
      child.stdin!.on("error", reject);
      child.stdin!.end(payload(method, args));
    });
  }
  return {
    capacity: (_, estimate) => call("capacity", estimate),
    async prepare(_, groups) {
      checkInputs(scope);
      if (blocked()) throw Error("Release blocked");
      const reply = await call<Reply>("prepare", groups);
      checkInputs(scope);
      if (reply.status !== "done") return reply;
      if (blocked()) throw Error("Release blocked");
      if (request.action === "run") {
        reply.signature = await call<string>("sign", proofBytes(request, reply).toString("base64"));
      }
      verifyProof(request, reply);
      return reply;
    },
    notify: (host, version) => call("notify", host.host, version),
    async connect({ host }) {
      const endpoint = await call<{ directory: string; reversible: boolean } | null>(
        "connect",
        host,
      );
      if (endpoint === null) return undefined;
      if (!NodePath.isAbsolute(endpoint.directory)) throw Error("Invalid supervisor mount");
      let owner: string | undefined;
      const invoke = <T>(method: string, ...args: unknown[]) =>
        call<T>(method, host, owner ?? null, ...args);
      return {
        directory: endpoint.directory,
        reversible: endpoint.reversible,
        held: () => {
          if (blocked()) return true;
          const answer = NodeChildProcess.execFileSync(config.command, ["held"], {
            input: payload("held", [host, owner ?? null]),
            encoding: "utf8",
            timeout: 5000,
            stdio: ["pipe", "pipe", "pipe"],
          });
          return JSON.parse(answer) !== false;
        },
        async acquire(attempt, mode) {
          const granted = await invoke<boolean>("acquire", attempt, mode, acquisition);
          if (granted === false) return undefined;
          if (granted !== true) throw Error("Unconfirmed host fence");
          owner = attempt;
          return async (delivery) => {
            if ((await invoke<boolean>("release", delivery)) !== true)
              throw Error("Unconfirmed delivery fence");
            owner = undefined;
          };
        },
        released: (attempt) => invoke("released", attempt),
        status: () => invoke("status"),
        drain: () => invoke("drain"),
        stop: (version) => invoke("stop", version),
        snapshot: () => invoke("snapshot"),
        verifyBackup: (...args) => invoke("verifyBackup", ...args),
        replace: (...args) => invoke("replace", ...args),
        launch: (version) => invoke("launch", version),
        session: () => invoke("session"),
      };
    },
  };
}
