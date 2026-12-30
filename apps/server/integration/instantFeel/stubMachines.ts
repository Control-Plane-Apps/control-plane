// @effect-diagnostics nodeBuiltinImport:off globalDate:off preferSchemaOverJson:off - a small stand-in program.
/**
 * Stands in for the linked machines. Each answers what the server's linked-agent poll asks: who it
 * is, its thread list, and the workspace of a running agent. Its agents are always at work, so
 * every poll finds something to save.
 */
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";

import type { RemoteAgentRecord } from "@cp/contracts";

import type { LinkedMachine } from "../InstantFeelFixture.integration.ts";

const { registry, machines, nowMs } = JSON.parse(process.argv[2]!) as {
  readonly registry: string;
  readonly machines: ReadonlyArray<LinkedMachine>;
  readonly nowMs: number;
};
/** Threads of the machine's own work, which the poll has to read past. */
const OTHER_THREADS = 150;
/** A busy agent's thread changes about this often. */
const CHANGE_MS = 5_000;

const offsetMs = nowMs - Date.now();
const iso = (ms: number) => new Date(ms).toISOString();
const { agents } = JSON.parse(NodeFS.readFileSync(registry, "utf8")) as {
  readonly agents: ReadonlyArray<RemoteAgentRecord>;
};

const threadShell = (id: string, projectId: string, createdAt: string, isRunning: boolean) => {
  const updatedAt = isRunning
    ? iso(Math.floor((Date.now() + offsetMs) / CHANGE_MS) * CHANGE_MS)
    : createdAt;
  const turnId = `turn-${id}`;
  return {
    id,
    projectId,
    title: "Synthetic linked thread",
    modelSelection: { instanceId: "cursor", model: "default" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    pullRequests: [],
    latestTurn: {
      turnId,
      state: isRunning ? "running" : "completed",
      requestedAt: createdAt,
      startedAt: createdAt,
      completedAt: isRunning ? null : createdAt,
      assistantMessageId: null,
    },
    createdAt,
    updatedAt,
    archivedAt: null,
    settledOverride: isRunning ? null : "settled",
    settledAt: isRunning ? null : createdAt,
    pinnedAt: null,
    session: {
      threadId: id,
      status: isRunning ? "running" : "ready",
      providerName: "cursor",
      runtimeMode: "full-access",
      activeTurnId: isRunning ? turnId : null,
      lastError: null,
      updatedAt,
    },
    latestUserMessageAt: createdAt,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
  };
};

function answer(machine: LinkedMachine, path: string): object | null {
  if (path === "/.well-known/t3/environment") {
    return {
      environmentId: machine.id,
      label: machine.label,
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.148",
      orchestrationProtocolVersion: 1,
      capabilities: { repositoryIdentity: true },
    };
  }
  if (path === "/api/orchestration/shell") {
    const own = agents.filter((agent) => agent.machineId === machine.id);
    const createdAt = iso(nowMs - 48 * 3_600_000);
    return {
      snapshotSequence: Math.floor(Date.now() / 1_000),
      projects: [...new Set(own.map((agent) => agent.peerProjectId))].map((id) => ({
        id,
        title: "Synthetic linked project",
        workspaceRoot: `/synthetic/${id}`,
        defaultModelSelection: null,
        scripts: [],
        createdAt,
        updatedAt: createdAt,
      })),
      threads: [
        ...own.map((agent) =>
          threadShell(agent.threadId, agent.peerProjectId, agent.createdAt, agent.state === "open"),
        ),
        ...Array.from({ length: OTHER_THREADS }, (_, index) =>
          threadShell(`${machine.id}-thread-${index}`, own[0]!.peerProjectId, createdAt, false),
        ),
      ],
      updatedAt: iso(Date.now() + offsetMs),
    };
  }
  if (path.endsWith("/workspace")) {
    const workspace = {
      root: "/synthetic/workspace",
      branch: "synthetic",
      commit: Math.floor(Date.now() / CHANGE_MS)
        .toString(16)
        .padStart(40, "0"),
    };
    return { root: workspace.root, position: workspace, workspace, idle: false };
  }
  return null;
}

const ports: Record<string, number> = {};
for (const machine of machines) {
  const server = NodeHttp.createServer((request, response) => {
    const body = answer(machine, new URL(request.url ?? "/", "http://localhost").pathname);
    response.writeHead(body === null ? 404 : 200, { "content-type": "application/json" });
    response.end(JSON.stringify(body ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No port");
  ports[machine.id] = address.port;
}
process.stdout.write(`${JSON.stringify(ports)}\n`);
// The runner holds the other end. If it goes away, so does this.
process.stdin.resume().on("end", () => process.exit(0));
