// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalFetch:off preferSchemaOverJson:off - Talks newline-delimited JSON to the fake provider.
/**
 * The harness's side of the fake provider. Every turn any server starts is
 * recorded here, outside the servers, so killing one loses no evidence.
 */
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import { until } from "./sandbox.ts";
import { isReport } from "./verdict.ts";

interface Session {
  readonly server: string;
  readonly endpoint: string;
  readonly token: string;
  readonly socket: NodeNet.Socket;
}
export interface Turn {
  readonly session: Session;
  readonly providerThreadId: string;
  readonly turnId: string;
  readonly text: string;
  readonly at: number;
  finished: boolean;
}
type Report =
  | { type: "hello"; server: string; endpoint?: string; token?: string }
  | { type: "turn"; providerThreadId: string; turnId: string; text: string; params?: unknown }
  | { type: "continue"; providerThreadId: string; key: string | number }
  | { type: "answer"; id: string };

/** A server's request to go on with an interrupted turn, which its provider has not answered. */
export interface Stalled {
  readonly server: string;
  readonly providerThreadId: string;
  readonly release: () => void;
  readonly refuse: () => void;
}

const DEFAULT_REPLY = "Done.";

const send = (socket: NodeNet.Socket, message: Record<string, string | number>) => {
  if (socket.writable) socket.write(`${JSON.stringify(message)}\n`);
};

export class FakeProvider {
  readonly turns: Array<Turn> = [];
  /** Turns whose input contains one of these stay open until the scenario finishes them. */
  readonly hold = new Set<string>();
  /** Also keep turns of this provider thread open that continue an interrupted one. Those carry no text. */
  holdContinued = "";
  /** Do not let this provider thread go on with an interrupted turn before the scenario says so. */
  stallContinued = "";
  readonly stalled: Array<Stalled> = [];
  private record = "";
  private folder = "";
  private readonly server = NodeNet.createServer((socket) => this.connect(socket));

  /** Starts listening and returns the launcher to configure as a server's Codex binary. */
  async listen(folder: string): Promise<(server: string) => string> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    const address = this.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    this.folder = folder;
    this.record = NodePath.join(folder, "turns.jsonl");
    const script = NodePath.join(import.meta.dirname, "fakeCodex.mjs");
    return (name) => {
      const launcher = NodePath.join(folder, `codex-${name}`);
      NodeFS.writeFileSync(
        launcher,
        `#!/bin/sh\nexec '${process.execPath}' '${script}' ${port} ${name} '${this.refusal(name)}' "$@"\n`,
        { mode: 0o755 },
      );
      return launcher;
    };
  }
  close() {
    this.server.close();
  }

  private refusal = (server: string) => NodePath.join(this.folder, `refuse-${server}`);
  /** From now on this server's provider answers every new message with an error. */
  refuseStarts(server: string) {
    NodeFS.writeFileSync(this.refusal(server), "");
  }

  private connect(socket: NodeNet.Socket) {
    let session: Session | undefined;
    // Killing a server resets its provider's connection, which both of these report.
    socket.on("error", () => socket.destroy());
    const lines = NodeReadline.createInterface({ input: socket });
    lines.on("error", () => socket.destroy());
    lines.on("line", (line) => {
      const report = JSON.parse(line) as Report;
      if (report.type === "hello")
        session = {
          server: report.server,
          endpoint: report.endpoint ?? "",
          token: report.token ?? "",
          socket,
        };
      if (report.type === "continue" && session) {
        const { providerThreadId, key } = report;
        const answer = (type: string) => () => void send(socket, { type, key });
        const release = answer("continue");
        if (this.stallContinued !== providerThreadId) return release();
        const refuse = answer("refuse-continue");
        this.stalled.push({ server: session.server, providerThreadId, release, refuse });
      }
      if (report.type !== "turn" || !session) return;
      const { providerThreadId, turnId, text, params } = report;
      const turn: Turn = {
        session,
        providerThreadId,
        turnId,
        text,
        at: performance.now(),
        finished: false,
      };
      this.turns.push(turn);
      const entry = {
        at: new Date().toISOString(),
        server: session.server,
        providerThreadId,
        text,
        params,
      };
      NodeFS.appendFileSync(this.record, `${JSON.stringify(entry)}\n`);
      const held = text
        ? [...this.hold].some((marker) => text.includes(marker))
        : this.holdContinued === providerThreadId;
      if (!held) this.finish(turn);
    });
  }

  finish(turn: Turn, text = DEFAULT_REPLY, status: "completed" | "failed" = "completed") {
    turn.finished = true;
    this.order(turn, { type: "finish", turnId: turn.turnId, status, text });
  }
  /** Adds an answer to a turn that goes on. */
  say(turn: Turn, text: string) {
    this.order(turn, { type: "say", turnId: turn.turnId, text });
  }
  askApproval(turn: Turn) {
    this.order(turn, { type: "approval", turnId: turn.turnId });
  }
  private order(turn: Turn, message: Record<string, string>) {
    send(turn.session.socket, message);
  }

  /** Turns on one server whose input carries the marker: the delivery count. */
  deliveries(server: string, marker: string): Array<Turn> {
    return this.turns.filter(
      (turn) =>
        turn.session.server === server && turn.text.includes(marker) && !isReport(turn.text),
    );
  }
  turn(server: string, marker: string, timeoutMs?: number): Promise<Turn> {
    return until(
      `a turn with ${marker} on ${server}`,
      () => this.deliveries(server, marker)[0],
      timeoutMs,
    );
  }
}

export type ToolOutcome =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly error: string }
  /** The connection died, so the caller was told nothing. */
  | { readonly ok: null; readonly error: string };

/** Calls a Control Plane tool as the agent whose turn this is. */
export async function callTool(
  turn: Turn,
  name: string,
  input: Record<string, unknown>,
  /** Runs right before the call itself leaves, when everything before it has been answered. */
  leaving?: () => void,
): Promise<ToolOutcome> {
  const headers = {
    authorization: `Bearer ${turn.session.token}`,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-06-18",
  };
  const post = async (body: Record<string, unknown>, session?: string) => {
    const response = await fetch(turn.session.endpoint, {
      method: "POST",
      headers: { ...headers, ...(session ? { "mcp-session-id": session } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", ...body }),
    });
    const text = await response.text();
    return { response, text };
  };
  try {
    const opened = await post({
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "message-delivery-harness", version: "0.0.0" },
      },
    });
    const session = opened.response.headers.get("mcp-session-id") ?? undefined;
    await post({ method: "notifications/initialized" }, session);
    leaving?.();
    const { response, text } = await post(
      { id: 2, method: "tools/call", params: { name, arguments: input } },
      session,
    );
    // A server that is shutting down answers without a word about the message.
    if (!response.ok && !text.trim()) return { ok: null, error: `HTTP ${response.status}` };
    const data = text.startsWith("{") ? text : /^data: (.*)$/m.exec(text)?.[1];
    if (!response.ok || !data) return { ok: false, error: `HTTP ${response.status}: ${text}` };
    const answer = JSON.parse(data) as {
      error?: { message: string };
      result?: {
        isError?: boolean;
        structuredContent?: Record<string, unknown>;
        content?: Array<{ text?: string }>;
      };
    };
    const said = answer.result?.content?.map((part) => part.text ?? "").join("\n") ?? "";
    if (answer.error || answer.result?.isError)
      return { ok: false, error: answer.error?.message ?? said };
    return { ok: true, value: answer.result?.structuredContent ?? {} };
  } catch (error) {
    return { ok: null, error: String(error) };
  }
}
