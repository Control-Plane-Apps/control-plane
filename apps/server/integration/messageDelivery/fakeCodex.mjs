// A stand-in for `codex app-server`. It never calls a model: it tells the
// harness about every turn it is asked to run and does what the harness says.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeReadline from "node:readline";

/** `refusal`: while this file exists, no new message gets a turn. */
const [port, server, refusal, ...args] = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("codex-cli 0.145.0");
  process.exit(0);
}
if (!args.includes("app-server")) process.exit(1);

const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const notify = (method, params) => write({ jsonrpc: "2.0", method, params });
const harness = NodeNet.connect(Number(port), "127.0.0.1");
const tell = (message) => harness.write(`${JSON.stringify(message)}\n`);
harness.on("error", () => process.exit(1));
harness.on("close", () => process.exit(0));

const endpoint = args
  .map((arg) => /^mcp_servers\.cplane\.url="?([^"]+)"?$/.exec(arg)?.[1])
  .find(Boolean);
tell({ type: "hello", server, endpoint, token: process.env.CP_MCP_BEARER_TOKEN });

const active = new Map();
/** Starts of continued turns, by request, that wait for the harness. */
const stalled = new Map();
const turnOf = (id, status, error = null) => ({
  id,
  items: [],
  itemsView: "notLoaded",
  status,
  error,
  startedAt: null,
  completedAt: null,
  durationMs: null,
});
const say = (turnId, text) =>
  notify("item/completed", {
    threadId: active.get(turnId),
    turnId,
    completedAtMs: Date.now(),
    item: { type: "agentMessage", id: `item-${crypto.randomUUID()}`, text },
  });
const finish = (turnId, status, text) => {
  const threadId = active.get(turnId);
  if (threadId === undefined) return;
  if (text) say(turnId, text);
  active.delete(turnId);
  notify("turn/completed", {
    threadId,
    turn: turnOf(
      turnId,
      status,
      status === "failed" ? { message: "Harness failed this turn" } : null,
    ),
  });
};

NodeReadline.createInterface({ input: harness }).on("line", (line) => {
  const order = JSON.parse(line);
  if (order.type === "finish") finish(order.turnId, order.status, order.text);
  if (order.type === "say") say(order.turnId, order.text);
  if (order.type === "continue") stalled.get(order.key)?.();
  if (order.type === "refuse-continue")
    write({ jsonrpc: "2.0", id: order.key, error: { code: -32000, message: "Harness refused" } });
  if (order.type === "approval")
    write({
      jsonrpc: "2.0",
      id: `approval-${order.turnId}`,
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: active.get(order.turnId),
        turnId: order.turnId,
        itemId: `item-${crypto.randomUUID()}`,
        startedAtMs: Date.now(),
        command: "echo made-up",
        cwd: process.cwd(),
      },
    });
});

const thread = (id, params) => ({
  thread: {
    id,
    extra: null,
    sessionId: id,
    forkedFromId: null,
    parentThreadId: null,
    preview: "",
    projectId: null,
    ephemeral: false,
    historyMode: "legacy",
    modelProvider: "openai",
    createdAt: 1785898342,
    updatedAt: 1785898342,
    recencyAt: 1785898342,
    status: { type: "idle" },
    path: null,
    cwd: params?.cwd ?? process.cwd(),
    cliVersion: "0.145.0",
    source: "vscode",
    canAcceptDirectInput: true,
    threadSource: null,
    agentNickname: null,
    agentRole: null,
    gitInfo: null,
    name: null,
    turns: [],
  },
  model: params?.model ?? "harness-model",
  modelProvider: "openai",
  serviceTier: "default",
  cwd: params?.cwd ?? process.cwd(),
  runtimeWorkspaceRoots: [],
  instructionSources: [],
  approvalPolicy: "on-request",
  approvalsReviewer: "user",
  sandbox: { type: "dangerFullAccess" },
  activePermissionProfile: null,
  reasoningEffort: "high",
  multiAgentMode: "explicitRequestOnly",
});

const handlers = {
  initialize: () => ({
    userAgent: "message-delivery-harness/0.0.0",
    codexHome: process.cwd(),
    platformFamily: "unix",
    platformOs: "linux",
  }),
  "account/read": () => ({ account: { type: "apiKey" }, requiresOpenaiAuth: false }),
  "skills/list": () => ({ data: [] }),
  "model/list": () => ({
    data: [
      {
        id: "harness-model",
        model: "harness-model",
        displayName: "Harness",
        description: "Made up",
        hidden: false,
        isDefault: true,
        defaultReasoningEffort: "high",
        supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High" }],
      },
    ],
  }),
  "thread/start": (params) => thread(crypto.randomUUID(), params),
  "thread/resume": (params) => thread(params.threadId, params),
  "thread/read": (params) => ({ thread: thread(params.threadId, params).thread }),
};

NodeReadline.createInterface({ input: process.stdin })
  .on("line", (line) => {
    const { id, method, params } = JSON.parse(line);
    if (method === undefined) return tell({ type: "answer", id });
    if (method === "turn/start" || method === "turn/steer") {
      const steering = method === "turn/steer";
      const text = (params.input ?? []).map((part) => part.text ?? "").join("\n");
      if (text && NodeFS.existsSync(refusal))
        return write({ jsonrpc: "2.0", id, error: { code: -32000, message: "Harness refused" } });
      const run = () => begin(id, params, steering, text);
      if (text) return run();
      stalled.set(id, run);
      return tell({ type: "continue", key: id, providerThreadId: params.threadId });
    }
    if (method === "turn/interrupt") {
      write({ id, result: {} });
      return finish(params.turnId, "interrupted");
    }
    if (id !== undefined) write({ id, result: handlers[method]?.(params) ?? {} });
  })
  .on("close", () => process.exit(0));

function begin(id, params, steering, text) {
  const turnId = steering ? params.expectedTurnId : crypto.randomUUID();
  if (!steering) active.set(turnId, params.threadId);
  write({ id, result: steering ? { turnId } : { turn: turnOf(turnId, "inProgress") } });
  if (!steering)
    notify("turn/started", { threadId: params.threadId, turn: turnOf(turnId, "inProgress") });
  tell({
    type: "turn",
    providerThreadId: params.threadId,
    turnId,
    text,
    // A turn without text continues an interrupted one. Keep what it was given instead.
    ...(text ? {} : { params }),
  });
}
