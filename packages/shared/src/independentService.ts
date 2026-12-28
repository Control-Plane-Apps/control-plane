// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off - The native control socket uses cross-process timestamps and deadlines outside the Effect runtime.
// Private Mac desktop control plane. The existing HTTP and WebSocket listeners
// remain the only data plane, including for paired devices.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

export const serviceProtocol = 1;
export function serviceRoot(home: string) {
  // Whole-home aliases share the lock and socket. A separately linked userdata
  // could give the same database two independent writers and approval roots.
  if (
    NodeFS.lstatSync(NodePath.join(home, "userdata"), { throwIfNoEntry: false })?.isSymbolicLink()
  )
    throw Error("Desktop service requires a single home for userdata and writer ownership");
  return NodePath.join(home, "desktop-service");
}
export function privateRoot(root: string) {
  NodeFS.mkdirSync(root, { recursive: true, mode: 0o700 });
  const stat = NodeFS.lstatSync(root);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw Error("Desktop service directory must be private and owned by this user");
}

// The kernel releases this transaction at process exit, including SIGKILL.
// Never unlink the lock database, steal a stale PID, or probe the user database.
export function acquireWriter(root: string) {
  privateRoot(root);
  const db = new NodeSqlite.DatabaseSync(NodePath.join(root, "writer.sqlite"));
  try {
    db.exec("BEGIN IMMEDIATE");
  } catch (e) {
    db.close();
    if ((e as { errcode?: number }).errcode === 5) return undefined;
    throw e;
  }
  return db;
}
export function writerPresent(root: string) {
  const probe = acquireWriter(root);
  if (!probe) return true;
  probe.close();
  return false;
}

export interface BackendIdentity {
  port: number;
  host: string;
  tailscaleServeEnabled: boolean;
  tailscaleServePort: number;
  appId: string;
}
export interface ServiceStatus extends BackendIdentity {
  protocol: number;
  pid: number;
  version: string;
  generation: string;
  ready: boolean;
  credential?: string;
  lease?: string;
  result?: "blocked" | "stopping";
}
type Operation = "renew" | "watch" | "status" | "reattach" | "attach" | "quit" | "retire";
const random = () => NodeCrypto.randomBytes(32).toString("hex");
const mac = (key: Buffer, value: string) =>
  NodeCrypto.createHmac("sha256", key).update(value).digest("hex");
function matches(proof: unknown, expected: string) {
  return (
    typeof proof === "string" &&
    /^[a-f0-9]{64}$/.test(proof) &&
    NodeCrypto.timingSafeEqual(Buffer.from(proof), Buffer.from(expected))
  );
}
const controlPath = (root: string) => NodePath.join(root, "service.sock");

export class ServiceLeaseLost extends Error {}

export async function contact(
  root: string,
  operation: Operation = "status",
  lease = "",
  protocol = serviceProtocol,
  signal?: AbortSignal,
): Promise<ServiceStatus> {
  const timeout = AbortSignal.timeout(operation === "retire" ? 15000 : 2500);
  const bounded = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const stat = await NodeFS.promises.lstat(root);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw Error("Desktop service directory must be private and owned by this user");
  const key = await NodeFS.promises.readFile(NodePath.join(root, "key"), { signal: bounded });
  const nonce = random();
  const query = [protocol, operation, lease, Date.now(), nonce].join(":");
  return new Promise((resolve, reject) => {
    const req = NodeHttp.request(
      {
        socketPath: controlPath(root),
        path: "/",
        method: "POST",
        agent: false,
        signal: bounded,
        headers: { "x-query": query, "x-proof": mac(key, query) },
      },
      (res) => {
        let body = "";
        res.on("error", reject);
        res.on("data", (chunk) => {
          body += chunk;
          if (body.length > 8192) res.destroy(Error("Invalid service reply"));
        });
        res.on("end", () => {
          if (!matches(res.headers["x-proof"], mac(key, nonce + ":" + body)))
            return reject(Error("Service authentication failed"));
          if (operation === "status" && lease && res.statusCode === 403)
            return reject(new ServiceLeaseLost("Desktop service lease superseded"));
          if (res.statusCode !== 200)
            return reject(Error("Incompatible or unavailable desktop service"));
          try {
            const info = JSON.parse(body) as ServiceStatus;
            if (
              info.protocol !== protocol ||
              !Number.isInteger(info.port) ||
              info.port < 1 ||
              info.port > 65535
            )
              throw Error("Invalid desktop service");
            resolve(info);
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

export interface ServiceHooks {
  credential: () => string;
  drain: () => Promise<"blocked" | "drained">;
  resume: () => Promise<void>;
  shutdown: () => void;
}

// Called only by the process holding the per-home writer transaction.
export async function serveControl(
  root: string,
  identity: BackendIdentity,
  version: string,
  hooks: ServiceHooks,
) {
  const key = NodeCrypto.randomBytes(32);
  const generation = random();
  const seen = new Map<string, number>();
  let revokeWatch: (() => void) | undefined;
  let ready = false,
    lease = "",
    stopping = false;
  const path = controlPath(root);
  if (Buffer.byteLength(path) > 102) throw Error("Desktop service socket path too long");
  const tmp = NodePath.join(root, generation + ".tmp");
  NodeFS.writeFileSync(tmp, key, { mode: 0o600, flag: "wx" });
  NodeFS.renameSync(tmp, NodePath.join(root, "key"));
  NodeFS.rmSync(path, { force: true });
  const server = NodeHttp.createServer(async (req, res) => {
    const query = req.headers["x-query"];
    if (typeof query !== "string" || !matches(req.headers["x-proof"], mac(key, query))) {
      res.writeHead(401).end();
      return;
    }
    const [protocol, op, owner, time, nonce] = query.split(":");
    const now = Date.now();
    for (const [id, deadline] of seen) if (deadline < now) seen.delete(id);
    const reply = (code: number, extra: Partial<ServiceStatus> = {}) => {
      const body = JSON.stringify({
        ...identity,
        version,
        protocol: serviceProtocol,
        generation,
        pid: process.pid,
        ready,
        ...extra,
      });
      res.writeHead(code, { "x-proof": mac(key, nonce + ":" + body) }).end(body);
    };
    if (
      !nonce ||
      seen.has(nonce) ||
      !Number.isFinite(Number(time)) ||
      Math.abs(now - Number(time)) > 30000
    ) {
      reply(401);
      return;
    }
    seen.set(nonce, now + 61000);
    if (protocol !== String(serviceProtocol)) {
      reply(426);
      return;
    }
    if (op === "status") {
      if (owner && owner !== lease) {
        reply(403);
        return;
      }
      reply(200);
      return;
    }
    if (!ready || stopping) {
      reply(409);
      return;
    }
    // Hold one authenticated status request so losing the socket or changing
    // the desktop lease invalidates the reader without waiting for a poll.
    if (op === "watch" && lease && owner === lease) {
      revokeWatch?.();
      const finish = (code: number) => {
        clearTimeout(timer);
        if (revokeWatch === revoke) revokeWatch = undefined;
        if (!res.destroyed) reply(code);
      };
      const revoke = () => finish(403);
      const timer = setTimeout(() => finish(200), 750);
      revokeWatch = revoke;
      res.once("close", () => {
        clearTimeout(timer);
        if (revokeWatch === revoke) revokeWatch = undefined;
      });
      return;
    }
    // Automatic recovery can claim only the observed, still-unclaimed generation.
    // A competing desktop's explicit attachment always takes precedence.
    if (op === "reattach" && (owner !== generation || lease)) {
      reply(409);
      return;
    }
    // A desktop that stays open outlives its startup credential. The lease stays as it is.
    if (op === "renew" && lease && owner === lease) {
      try {
        reply(200, { credential: hooks.credential() });
      } catch {
        reply(503);
      }
      return;
    }
    if (op === "attach" || op === "reattach") {
      try {
        const credential = hooks.credential();
        revokeWatch?.();
        lease = random();
        reply(200, { lease, credential });
      } catch {
        reply(503);
      }
      return;
    }
    if (!lease || owner !== lease || (op !== "quit" && op !== "retire")) {
      reply(403);
      return;
    }
    stopping = true;
    revokeWatch?.();
    if (op === "retire") {
      let drained = false;
      try {
        drained = (await hooks.drain()) === "drained";
      } catch {
        /* Unknown activity blocks retirement. */
      }
      if (!drained || res.destroyed) {
        try {
          await hooks.resume();
        } catch {
          reply(503);
          return;
        }
        stopping = false;
        reply(200, { result: "blocked" });
        return;
      }
    }
    ready = false;
    reply(200, { result: "stopping" });
    setImmediate(hooks.shutdown);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => resolve());
  });
  server.unref();
  return {
    markReady: () => {
      ready = true;
    },
    close: () => {
      revokeWatch?.();
      server.close();
    },
  };
}
