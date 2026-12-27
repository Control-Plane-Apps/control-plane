#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalTimers:off preferSchemaOverJson:off - a small stand-in program.
/**
 * Stands in for the Cursor agent. A prompt starts a turn that never ends and streams text and tool
 * calls at a steady rate, like a working agent. The MCP address and credential the server gives
 * each session go to `INSTANT_FEEL_MCP_LOG`, so the load can read through the same endpoint.
 */
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";

const TEXT_MS = 400;
const TOOL_MS = 2_500;

if (process.argv.includes("about")) {
  process.stdout.write(
    JSON.stringify({ cliVersion: "2026.12.01-synthetic", userEmail: "synthetic@example.test" }),
  );
  process.exit(0);
}

const sessionId = `synthetic-${process.pid}`;
const configOptions = [
  {
    id: "mode",
    name: "Mode",
    category: "mode",
    type: "select",
    currentValue: "code",
    options: [{ value: "code", name: "Code" }],
  },
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "default",
    options: [{ value: "default", name: "Auto" }],
  },
];
const session = {
  sessionId,
  modes: { currentModeId: "code", availableModes: [{ id: "code", name: "Code" }] },
  configOptions,
};

const send = (message: object) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const update = (value: object) =>
  send({ method: "session/update", params: { sessionId, update: value } });

function startTurn() {
  let count = 0;
  setInterval(
    () =>
      update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Synthetic progress on the task. ".repeat(2) },
      }),
    TEXT_MS,
  );
  setInterval(() => {
    count += 1;
    const toolCallId = `${sessionId}-tool-${count}`;
    update({
      sessionUpdate: "tool_call",
      toolCallId,
      title: "Synthetic command",
      kind: "execute",
      status: "in_progress",
      rawInput: { command: "synthetic --check" },
    });
    update({
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: "completed",
      content: [
        { type: "content", content: { type: "text", text: "synthetic output\n".repeat(80) } },
      ],
    });
  }, TOOL_MS);
}

interface Incoming {
  readonly id?: number | string;
  readonly method?: string;
  readonly params?: { readonly mcpServers?: ReadonlyArray<unknown>; readonly cwd?: string };
}

NodeReadline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim() === "") return;
  const { id, method, params } = JSON.parse(line) as Incoming;
  if (id === undefined || method === undefined) return;
  const answer = (result: object) => send({ id, result });
  switch (method) {
    case "initialize":
      answer({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        authMethods: [{ id: "cursor_login", name: "Synthetic" }],
      });
      return;
    case "session/new":
    case "session/load": {
      const [server] = params?.mcpServers ?? [];
      const log = process.env.INSTANT_FEEL_MCP_LOG;
      if (server !== undefined && log !== undefined) {
        NodeFS.appendFileSync(log, `${JSON.stringify({ cwd: params?.cwd, server })}\n`);
      }
      answer(session);
      return;
    }
    case "session/set_config_option":
      answer({ configOptions });
      return;
    case "session/prompt":
      // Never answered: the turn runs until the server stops.
      startTurn();
      return;
    case "cursor/list_available_models":
      answer({ models: [{ value: "default", name: "Default" }] });
      return;
    default:
      answer({});
  }
});
