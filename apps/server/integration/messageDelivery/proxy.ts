// @effect-diagnostics nodeBuiltinImport:off - A plain HTTP proxy between two real servers.
/**
 * Sits on the link between two servers and breaks one chosen request at an
 * exact point: before the receiver sees it, after the receiver committed but
 * before the sender hears back, or right after the sender heard back. It can also make the
 * link slow, or let the machine behind it vanish. All of that happens on loopback only.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import { sleep } from "./sandbox.ts";

export interface LinkRequest {
  readonly method: string;
  readonly path: string;
  readonly body: string;
}
type Match = (request: LinkRequest) => boolean;
export type Phase = "before" | "during" | "after";

export interface Fault {
  readonly match: Match;
  readonly phase: Phase;
  /** Runs at that point. The request waits for it. */
  readonly run?: () => Promise<void> | void;
  /** Reset the sender's connection instead of carrying on. */
  readonly drop?: boolean;
  /** With `before`: answer the sender like this instead of passing the request on. */
  readonly answer?: (request: LinkRequest) => { readonly status: number; readonly body: string };
}

export interface LinkDelay {
  /** Added once per connection, before anything crosses it. */
  readonly connectMs: number;
  /** Added to every request, half on the way there and half on the way back. */
  readonly requestMs: number;
}

/** Listens but never accepts. Once its queue is full, the kernel ignores every new connection. */
const HOLE = `
const server = require("node:net").createServer();
server.on("error", () => process.exit(1));
server.listen({ port: Number(process.argv[1]), host: "127.0.0.1", backlog: 1 }, () => {
  require("node:fs").writeSync(1, "ready");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
});`;

/** Makes a free port behave like the address of a machine that is gone. Returns how to end that. */
async function openHole(port: number): Promise<() => void> {
  const child = NodeChildProcess.spawn(process.execPath, ["--eval", HOLE, String(port)], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  const sockets: Array<NodeNet.Socket> = [];
  const kill = () => void child.kill("SIGKILL");
  process.once("exit", kill);
  const close = () => {
    process.off("exit", kill);
    kill();
    for (const socket of sockets) socket.destroy();
  };
  const ready = await new Promise<boolean>((resolve) => {
    child.stdout.once("data", () => resolve(true));
    child.once("exit", () => resolve(false));
  });
  for (let filled = 0; filled < (ready ? 16 : 0); filled += 1) {
    const socket = NodeNet.connect(port, "127.0.0.1");
    socket.on("error", () => {});
    sockets.push(socket);
    const opened = await Promise.race([
      new Promise<boolean>((resolve) => socket.once("connect", () => resolve(true))),
      sleep(500).then(() => false),
    ]);
    if (!opened) return close;
  }
  close();
  throw new Error(`Port ${port} still takes connections.`);
}

export class LinkProxy {
  readonly seen: Array<LinkRequest & { at: number; status: number | null }> = [];
  /** Completed reads of the peer's thread list: one per bridge poll. */
  polls = 0;
  refuse: Match | undefined;
  delay: LinkDelay | undefined;
  private dead = false;
  private closeHole: (() => void) | undefined;
  /** Connections that have crossed the link before. */
  private readonly open = new WeakSet<NodeNet.Socket>();
  private fault: (Fault & { done: () => void; failed: (error: unknown) => void }) | undefined;
  private readonly agent = new NodeHttp.Agent({ keepAlive: false });
  private readonly server = NodeHttp.createServer((req, res) => void this.handle(req, res));
  private readonly target: () => string;

  constructor(target: () => string) {
    this.target = target;
    this.server.on("upgrade", async (req, client, head) => {
      const { connectMs = 0, requestMs = 0 } = this.delay ?? {};
      const half = requestMs / 2;
      const later = (run: () => void) => void (half ? sleep(half).then(run) : run());
      client.on("error", () => client.destroy());
      if (connectMs + half) await sleep(connectMs + half);
      if (this.dead || client.destroyed) return;
      const { hostname, port } = new URL(this.target());
      const upstream = NodeNet.connect(Number(port), hostname, () => {
        const headers = req.rawHeaders.reduce(
          (lines, value, index) => lines + (index % 2 ? `${value}\r\n` : `${value}: `),
          "",
        );
        upstream.write(`${req.method} ${req.url} HTTP/1.1\r\n${headers}\r\n`);
        upstream.write(head);
        for (const [from, to] of [
          [client, upstream],
          [upstream, client],
        ] as const) {
          if (!half) {
            from.pipe(to);
            continue;
          }
          from.on("data", (chunk: Buffer) => later(() => void (to.writable && to.write(chunk))));
          from.on("end", () => later(() => to.end()));
        }
      });
      for (const [side, other] of [
        [client, upstream],
        [upstream, client],
      ] as const) {
        side.on("error", () => later(() => other.destroy()));
        side.on("close", () => later(() => other.destroy()));
      }
    });
  }

  listen(port: number): Promise<string> {
    return new Promise((resolve) =>
      this.server.listen(port, "127.0.0.1", () => resolve(`http://127.0.0.1:${this.port}`)),
    );
  }
  get port(): number {
    const address = this.server.address();
    if (typeof address !== "object" || !address) throw new Error("The link is not open.");
    return address.port;
  }
  close() {
    this.closeHole?.();
    this.server.close();
    this.server.closeAllConnections();
  }

  /** The machine behind this link is gone: nothing answers, and new connections never open. */
  async die(): Promise<void> {
    const { port } = this;
    this.dead = true;
    this.server.close();
    this.closeHole = await openHole(port);
  }

  /** Breaks the first matching request. Resolves once the fault has run. */
  arm(fault: Fault): Promise<void> {
    return new Promise((done, failed) => {
      this.fault = { ...fault, done, failed };
    });
  }

  /** Forgets a fault that has not struck. */
  disarm() {
    this.fault = undefined;
  }

  private async handle(req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) {
    const { connectMs, requestMs } = this.delay ?? { connectMs: 0, requestMs: 0 };
    const half = requestMs / 2;
    const isNew = !this.open.has(req.socket);
    this.open.add(req.socket);
    let upstream: NodeHttp.ClientRequest | undefined;
    let left = false;
    // A sender that gives up closes its connection, and the receiver sees that as late as
    // everything else. What was already on its way still arrives.
    res.on("close", () => {
      if (res.writableFinished) return;
      const leave = () => {
        left = true;
        upstream?.destroy();
      };
      if (half) void sleep(half).then(leave);
      else leave();
    });
    const chunks: Array<Buffer> = [];
    try {
      for await (const chunk of req) chunks.push(chunk as Buffer);
    } catch {
      return;
    }
    if (isNew && connectMs) {
      await sleep(connectMs);
      // It gave up before there was a connection, so the request never left.
      if (req.socket.destroyed) return;
    }
    if (half) await sleep(half);
    if (this.dead) return;
    const body = Buffer.concat(chunks);
    const request = { method: req.method ?? "GET", path: req.url ?? "/", body: body.toString() };
    const entry = { ...request, at: performance.now(), status: null as number | null };
    this.seen.push(entry);
    if (this.refuse?.(request)) return void req.socket.destroy();

    const fault = this.fault?.match(request) ? this.fault : undefined;
    if (fault) this.fault = undefined;
    const at = async (phase: Phase) => {
      if (fault?.phase !== phase) return false;
      try {
        await fault.run?.();
        fault.done();
      } catch (error) {
        fault.failed(error);
      }
      if (fault.drop) req.socket.destroy();
      return fault.drop === true;
    };
    if (await at("before")) return;
    if (fault?.answer) {
      const { status, body: text } = fault.answer(request);
      entry.status = status;
      res.writeHead(status, { "content-type": "application/json" });
      return void res.end(text);
    }

    const target = new URL(request.path, this.target());
    upstream = NodeHttp.request(
      target,
      { method: request.method, agent: this.agent, headers: { ...req.headers, host: target.host } },
      (answer) => {
        const parts: Array<Buffer> = [];
        answer.on("data", (part: Buffer) => parts.push(part));
        answer.on("error", () => req.socket.destroy());
        answer.on("end", () => {
          void (async () => {
            entry.status = answer.statusCode ?? null;
            if (await at("during")) return;
            if (half) await sleep(half);
            if (this.dead) return;
            const { "transfer-encoding": _, ...headers } = answer.headers;
            const text = Buffer.concat(parts);
            res.writeHead(answer.statusCode ?? 502, { ...headers, "content-length": text.length });
            res.end(text, () => {
              if (request.path.startsWith("/api/orchestration/shell")) this.polls += 1;
              void at("after");
            });
          })();
        });
      },
    );
    upstream.on("error", () => req.socket.destroy());
    upstream.end(body);
    if (left) upstream.destroy();
  }
}
