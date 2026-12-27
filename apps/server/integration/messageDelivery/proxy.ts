// @effect-diagnostics nodeBuiltinImport:off - A plain HTTP proxy between two real servers.
/**
 * Sits on the link between two servers and breaks one chosen request at an
 * exact point: before the receiver sees it, after the receiver committed but
 * before the sender hears back, or right after the sender heard back.
 */
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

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

export class LinkProxy {
  readonly seen: Array<LinkRequest & { at: number; status: number | null }> = [];
  /** Completed reads of the peer's thread list: one per bridge poll. */
  polls = 0;
  refuse: Match | undefined;
  private fault: (Fault & { done: () => void; failed: (error: unknown) => void }) | undefined;
  private readonly agent = new NodeHttp.Agent({ keepAlive: false });
  private readonly server = NodeHttp.createServer((req, res) => void this.handle(req, res));
  private readonly target: () => string;

  constructor(target: () => string) {
    this.target = target;
    this.server.on("upgrade", (req, client, head) => {
      const { hostname, port } = new URL(this.target());
      const upstream = NodeNet.connect(Number(port), hostname, () => {
        const headers = req.rawHeaders.reduce(
          (lines, value, index) => lines + (index % 2 ? `${value}\r\n` : `${value}: `),
          "",
        );
        upstream.write(`${req.method} ${req.url} HTTP/1.1\r\n${headers}\r\n`);
        upstream.write(head);
        client.pipe(upstream);
        upstream.pipe(client);
      });
      for (const [side, other] of [
        [client, upstream],
        [upstream, client],
      ] as const) {
        side.on("error", () => other.destroy());
        side.on("close", () => other.destroy());
      }
    });
  }

  listen(port: number): Promise<string> {
    return new Promise((resolve) =>
      this.server.listen(port, "127.0.0.1", () => resolve(`http://127.0.0.1:${port}`)),
    );
  }
  close() {
    this.server.close();
    this.server.closeAllConnections();
  }

  /** Breaks the first matching request. Resolves once the fault has run. */
  arm(fault: Fault): Promise<void> {
    return new Promise((done, failed) => {
      this.fault = { ...fault, done, failed };
    });
  }

  private async handle(req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) {
    const chunks: Array<Buffer> = [];
    try {
      for await (const chunk of req) chunks.push(chunk as Buffer);
    } catch {
      return;
    }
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
    const upstream = NodeHttp.request(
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
    // A sender that gives up closes its connection, and the receiver sees that.
    res.on("close", () => {
      if (!res.writableFinished) upstream.destroy();
    });
    upstream.end(body);
  }
}
