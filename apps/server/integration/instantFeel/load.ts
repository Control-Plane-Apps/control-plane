// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off globalFetch:off preferSchemaOverJson:off - a plain client, so its own work stays small.
/**
 * The load: a client's requests at a fixed pace, next to what agents and linked machines ask.
 * Requests start on schedule even when earlier ones still wait, so a freeze delays every request
 * that falls into it, as it does for people. Answers are read but not decoded.
 */
import {
  type InstantFeelManifest,
  rowsWithoutAssignments,
} from "../InstantFeelFixture.integration.ts";
import type { Sample } from "./report.ts";
import type { McpSession, RunningServer } from "./server.ts";

const THREAD_TURNS = 10;
/** Coordinators that work during the run: the longest thread first. */
const WORKING_COORDINATORS = 4;
const REQUEST_TIMEOUT_MS = 30_000;

/** Every client request and how often it starts. The first run of each is spread over a second. */
const CLIENT_PACE_MS = {
  environment: 250,
  rpc: 250,
  thread: 1_000,
  "open thread": 2_000,
  shell: 3_000,
} as const;
const MCP_PACE_MS = 1_500;
const REACH_PACE_MS = 5_000;
const MCP_VERSION = "2025-06-18";
const MCP_READS = ["cp_agent_list", "cp_status_list", "cp_agent_peers", "cp_task_list"] as const;

const withTimeout = () => AbortSignal.timeout(REQUEST_TIMEOUT_MS);

/** A WebSocket in the server's RPC format, without decoding what streams in. */
class RpcSocket {
  readonly opened: Promise<void>;
  readonly #socket: WebSocket;
  readonly #waiting = new Map<string, { done: () => void; fail: (cause: Error) => void }>();
  #next = 0;

  constructor(url: string) {
    this.#socket = new WebSocket(url);
    this.opened = new Promise((resolve, reject) => {
      this.#socket.addEventListener("open", () => resolve());
      this.#socket.addEventListener("error", () => reject(new Error("The socket failed")));
    });
    this.#socket.addEventListener("close", () => {
      for (const { fail } of this.#waiting.values()) fail(new Error("The socket closed"));
      this.#waiting.clear();
    });
    this.#socket.addEventListener("message", (event) => this.#receive(String(event.data)));
  }

  /** Settles at the first answer: the result of a call, or the first content of a stream. */
  request(tag: string, payload: object): Promise<void> {
    const id = String((this.#next += 1));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiting.delete(id);
        reject(new Error(`${tag} got no answer in ${REQUEST_TIMEOUT_MS} ms`));
      }, REQUEST_TIMEOUT_MS);
      this.#waiting.set(id, {
        done: () => (clearTimeout(timer), resolve()),
        fail: (cause) => (clearTimeout(timer), reject(cause)),
      });
      this.#socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    });
  }

  close() {
    this.#socket.close();
  }

  #receive(text: string) {
    // The envelope comes first, so a large answer needs no full parse.
    const head = text.slice(0, 200);
    const tag = /"_tag":"(\w+)"/.exec(head)?.[1];
    const id = /"requestId":"(\d+)"/.exec(head)?.[1];
    if (id === undefined) return;
    if (tag === "Chunk") this.#socket.send(JSON.stringify({ _tag: "Ack", requestId: id }));
    const waiting = this.#waiting.get(id);
    if (waiting === undefined) return;
    this.#waiting.delete(id);
    if (tag === "Exit" && text.includes('"_tag":"Failure"')) {
      waiting.fail(new Error(text.slice(0, 400)));
    } else {
      waiting.done();
    }
  }
}

async function http(url: string, init: RequestInit & { token?: string } = {}) {
  const { token, ...rest } = init;
  const response = await fetch(url, {
    ...rest,
    signal: withTimeout(),
    headers: {
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      ...(rest.body === undefined ? {} : { "content-type": "application/json" }),
      ...rest.headers,
    },
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`${response.status} ${url}: ${body.slice(0, 300)}`);
  return { body, headers: response.headers };
}

const socketUrl = async (server: RunningServer) => {
  const { body } = await http(`${server.url}/api/auth/websocket-ticket`, {
    method: "POST",
    token: server.token,
  });
  const { ticket } = JSON.parse(body) as { ticket: string };
  return `${server.url.replace("http", "ws")}/ws?wsTicket=${encodeURIComponent(ticket)}`;
};

const subscribeThread = (socket: RpcSocket, threadId: string) =>
  socket.request("orchestration.subscribeThread", {
    threadId,
    turnLimit: THREAD_TURNS,
    reasoningMessages: true,
    requestCompletionMarker: true,
  });

/** One agent's MCP session, opened the way a provider opens it. */
async function openMcp(session: McpSession) {
  let id = 0;
  let mcpSessionId: string | null = null;
  const call = async (method: string, params: object, isNotification = false) => {
    const { body, headers } = await http(session.url, {
      method: "POST",
      headers: {
        authorization: session.authorization,
        accept: "application/json, text/event-stream",
        ...(mcpSessionId === null
          ? {}
          : { "mcp-session-id": mcpSessionId, "mcp-protocol-version": MCP_VERSION }),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method,
        params,
        ...(isNotification ? {} : { id: (id += 1) }),
      }),
    });
    mcpSessionId ??= headers.get("mcp-session-id");
    return body;
  };
  await call("initialize", {
    protocolVersion: MCP_VERSION,
    capabilities: {},
    clientInfo: { name: "synthetic", version: "1" },
  });
  await call("notifications/initialized", {}, true);
  return async (name: string) => {
    const body = await call("tools/call", { name, arguments: {} });
    if (body.includes('"isError":true') || body.includes('"error":{')) {
      throw new Error(`${name}: ${body.slice(0, 300)}`);
    }
  };
}

export interface Load {
  readonly samples: ReadonlyArray<Sample>;
  /** How late this client itself ran, which would inflate its numbers. */
  readonly clientDelayMs: number;
}

export interface PreparedLoad {
  /** Sends the load for `durationMs`, then waits for the answers that are still due. */
  readonly run: (durationMs: number) => Promise<Load>;
  readonly close: () => void;
}

/** Puts coordinators to work, connects a client that stays, and opens the agents' MCP sessions. */
export async function prepareLoad(
  server: RunningServer,
  manifest: InstantFeelManifest,
): Promise<PreparedLoad> {
  const { token, url } = server;
  // Without this work full Project reads look far cheaper than on a real machine.
  const shell = JSON.parse((await http(`${url}/api/orchestration/shell`, { token })).body) as {
    readonly projects: Parameters<typeof rowsWithoutAssignments>[1];
  };
  const wrong = rowsWithoutAssignments(manifest, shell.projects);
  if (manifest.assignmentRows.length === 0 || wrong.length > 0) {
    throw new Error(
      `A full Project read did not work through the assignments: ${wrong.length} of ${manifest.assignmentRows.length} Status rows are wrong`,
    );
  }
  const working = manifest.projects.slice(0, WORKING_COORDINATORS);
  for (const [index, { coordinatorThreadId }] of working.entries()) {
    await http(`${url}/api/orchestration/dispatch`, {
      method: "POST",
      token,
      body: JSON.stringify({
        type: "thread.turn.start",
        commandId: `client:instant-feel-${index}`,
        threadId: coordinatorThreadId,
        message: {
          messageId: `instant-feel-${index}`,
          role: "user",
          text: "Synthetic request",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        createdAt: new Date(manifest.nowMs).toISOString(),
      }),
    });
  }
  const deadline = performance.now() + 120_000;
  // The server may also resume a worker, whose session cannot read what a coordinator's can.
  const readers: Array<Awaited<ReturnType<typeof openMcp>>> = [];
  let seen = 0;
  while (readers.length < working.length) {
    if (performance.now() > deadline) throw new Error("The stand-in agents did not start");
    const sessions = server.mcpSessions();
    for (const session of sessions.slice(seen)) {
      const reader = await openMcp(session);
      const isCoordinator = await reader("cp_agent_list").then(
        () => true,
        () => false,
      );
      if (isCoordinator) readers.push(reader);
    }
    seen = sessions.length;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  const socket = new RpcSocket(await socketUrl(server));
  await socket.opened;
  await socket.request("orchestration.subscribeShell", {});
  await subscribeThread(socket, manifest.longThreadId);

  // Every fourth thread is a coordinator's, the rest run from short to long.
  const { openThreadIds } = manifest;
  const threadAt = (index: number) =>
    index % 4 === 3
      ? manifest.projects[(index >> 2) % Math.min(8, manifest.projects.length)]!.coordinatorThreadId
      : openThreadIds[Math.floor((((index * 7) % 60) / 60) * openThreadIds.length)]!;

  const run = async (durationMs: number): Promise<Load> => {
    const samples: Array<Sample> = [];
    const due = new Set<Promise<void>>();
    const timers: Array<NodeJS.Timeout> = [];
    let clientDelayMs = 0;

    const measure = async (type: string, isClient: boolean, work: () => Promise<unknown>) => {
      const started = performance.now();
      let error: string | null = null;
      try {
        await work();
      } catch (cause) {
        error = cause instanceof Error ? cause.message : String(cause);
      }
      samples.push({ type, isClient, ms: performance.now() - started, error });
    };
    const track = (work: Promise<void>) => {
      due.add(work);
      void work.finally(() => due.delete(work));
    };
    const every = (paceMs: number, offsetMs: number, start: (index: number) => Promise<void>) => {
      let index = 0;
      const next = () => track(start(index++));
      timers.push(
        setTimeout(() => {
          next();
          timers.push(setInterval(next, paceMs));
        }, offsetMs),
      );
    };

    every(CLIENT_PACE_MS.environment, 0, () =>
      measure("environment", true, () => http(`${url}/.well-known/t3/environment`)),
    );
    every(CLIENT_PACE_MS.rpc, 120, () =>
      measure("rpc", true, () => socket.request("server.probe", {})),
    );
    every(CLIENT_PACE_MS.thread, 330, (index) =>
      measure("thread", true, () =>
        http(
          `${url}/api/orchestration/threads/${threadAt(index)}?turnLimit=${THREAD_TURNS}&reasoningMessages=true`,
          { token },
        ),
      ),
    );
    every(CLIENT_PACE_MS.shell, 610, () =>
      measure("shell", true, () => http(`${url}/api/orchestration/shell`, { token })),
    );
    // What a client does when it opens on a thread, step by step and as a whole.
    every(CLIENT_PACE_MS["open thread"], 830, (index) =>
      measure("open to content", false, async () => {
        let address = "";
        await measure("socket ticket", true, async () => {
          address = await socketUrl(server);
        });
        const opening = new RpcSocket(address);
        try {
          await measure("socket connect", true, () => opening.opened);
          await measure("socket thread", true, () =>
            subscribeThread(opening, threadAt(index * 3 + 1)),
          );
        } finally {
          opening.close();
        }
      }),
    );
    every(MCP_PACE_MS, 70, (index) => {
      const tool = MCP_READS[index % MCP_READS.length]!;
      return measure(`mcp ${tool}`, false, () => readers[index % readers.length]!(tool));
    });
    every(REACH_PACE_MS, 1_400, (index) =>
      measure("reach overview", false, () =>
        http(`${url}/api/reach`, {
          method: "POST",
          token,
          body: JSON.stringify({
            op: "overview",
            requestId: `instant-feel-${index}`,
            caller: {
              environmentId: "synthetic-machine-1",
              label: "Synthetic machine 1",
              threadId: "synthetic-assistant",
              threadTitle: "Synthetic Assistant",
            },
            input: {},
          }),
        }),
      ),
    );
    let last = performance.now();
    timers.push(
      setInterval(() => {
        const now = performance.now();
        clientDelayMs = Math.max(clientDelayMs, now - last - 10);
        last = now;
      }, 10),
    );

    await new Promise((resolve) => setTimeout(resolve, durationMs));
    for (const timer of timers) clearTimeout(timer);
    await Promise.all(due);
    return { samples, clientDelayMs };
  };
  return { run, close: () => socket.close() };
}
