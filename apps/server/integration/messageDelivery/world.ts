// @effect-diagnostics nodeBuiltinImport:off cryptoRandomUUID:off globalDate:off globalFetch:off preferSchemaOverJson:off anyUnknownInErrorContext:off - Sets up two real servers over their public APIs.
/**
 * Two linked servers: `home` runs the coordinator, `peer` runs a worker and a
 * manager it placed there. Each reaches the other only through a LinkProxy.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeSocket from "@effect/platform-node/NodeSocket";
import { ClientOrchestrationCommand, WsRpcGroup } from "@cp/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { RpcClient, RpcSerialization } from "effect/unstable/rpc";
import * as Socket from "effect/unstable/socket/Socket";

import { callTool, FakeProvider, type ToolOutcome, type Turn } from "./provider.ts";
import { fillProject } from "./largeProject.ts";
import { LinkProxy } from "./proxy.ts";
import { newAddress, setRoundTrip } from "./roundTrip.ts";
import { freePort, SandboxServer, until } from "./sandbox.ts";

const makeClient = RpcClient.make(WsRpcGroup);
type Client = typeof makeClient extends Effect.Effect<infer C, infer _E, infer _R> ? C : never;

/** One call over a fresh WebSocket with admin rights. */
export async function rpc<A, E>(
  server: SandboxServer,
  call: (client: Client) => Effect.Effect<A, E>,
): Promise<A> {
  const response = await fetch(`${server.baseUrl}/api/auth/websocket-ticket`, {
    method: "POST",
    headers: { authorization: `Bearer ${server.adminToken}` },
  });
  const { ticket } = (await response.json()) as { ticket: string };
  const url = `${server.baseUrl.replace("http", "ws")}/ws?wsTicket=${encodeURIComponent(ticket)}`;
  const protocol = RpcClient.layerProtocolSocket().pipe(
    Layer.provide(
      Socket.layerWebSocket(url).pipe(
        Layer.provide(
          Layer.succeed(
            Socket.WebSocketConstructor,
            (address, protocols) =>
              new NodeSocket.NodeWS.WebSocket(
                address,
                protocols as string | Array<string> | undefined,
              ) as unknown as globalThis.WebSocket,
          ),
        ),
      ),
    ),
    Layer.provide(RpcSerialization.layerJson),
  );
  return Effect.runPromise(
    makeClient.pipe(Effect.flatMap(call), Effect.provide(protocol), Effect.scoped),
  );
}

const decodeCommand = Schema.decodeUnknownSync(ClientOrchestrationCommand);

/** Does something as the user, the way the app does. Over plain HTTP it would count as an agent. */
export const asUser = (server: SandboxServer, command: Record<string, unknown>) =>
  rpc(server, (client) =>
    client["orchestration.dispatchCommand"](
      decodeCommand({ commandId: `harness-user:${crypto.randomUUID()}`, ...command }),
    ),
  );

const now = () => new Date().toISOString();
const MODEL = { instanceId: "codex", model: "harness-model" };

export interface AgentRecord {
  readonly threadId: string;
  readonly title: string;
  readonly state: string;
  readonly queuedSends: Array<Record<string, unknown>>;
  readonly inFlight: Record<string, unknown> | null;
  readonly waitId?: string;
  readonly requiredModel?: string;
}

export interface WorldOptions {
  readonly root: string;
  readonly homeBuild: string;
  readonly peerBuild: string;
  readonly probeFile?: string;
  /** Threads the Project on the linked machine already has. */
  readonly peerThreads?: number | undefined;
  readonly agents?: { readonly worker?: boolean; readonly manager?: boolean };
  /** The coordinator names the model of each agent. Their messages then say which one they need. */
  readonly namesModel?: boolean | undefined;
}

export class World {
  readonly provider = new FakeProvider();
  readonly coordinator = "coordinator-thread";
  readonly project = "demo-project";
  worker = "";
  manager = "";
  /** A worker of the coordinator on the home server itself. */
  localWorker = "";
  /** A worker the manager created itself. */
  ownWorker = "";
  home!: SandboxServer;
  peer!: SandboxServer;
  /** Requests the home server makes to the peer. */
  toPeer!: LinkProxy;
  /** Requests the peer makes to the home server. */
  toHome!: LinkProxy;
  private model: { readonly model?: string } = {};
  /** Both links are on this address, and nothing else is. */
  readonly linkAddress = newAddress();
  private serial = 0;

  marker = (label: string) => `[[${label}-${++this.serial}]]`;

  static async open(options: WorldOptions): Promise<World> {
    const world = new World();
    try {
      await world.setUp(options);
      return world;
    } catch (error) {
      await world.close();
      throw error;
    }
  }

  private async setUp({
    root,
    homeBuild,
    peerBuild,
    probeFile,
    peerThreads,
    agents,
    namesModel,
  }: WorldOptions) {
    if (namesModel) this.model = { model: MODEL.model };
    const launcher = await this.provider.listen(root);
    const server = (name: string, build: string, probe?: string) =>
      new SandboxServer({
        root,
        name,
        build,
        codexBinary: launcher(name),
        ...(probe ? { probeFile: probe } : {}),
      });
    this.home = server("home", homeBuild, probeFile);
    this.peer = server("peer", peerBuild);
    this.toPeer = new LinkProxy(() => this.peer.baseUrl);
    this.toHome = new LinkProxy(() => this.home.baseUrl);
    const [peerUrl, homeUrl] = await Promise.all([
      this.toPeer.listen(await freePort(), this.linkAddress),
      this.toHome.listen(await freePort(), this.linkAddress),
      this.home.start(),
      this.peer.start(),
    ]);

    await Promise.all([this.home, this.peer].map((side) => this.addProject(side)));
    if (peerThreads) await fillProject(this.peer, this.project, peerThreads);
    await this.addCoordinator();
    await this.link(peerUrl, homeUrl);

    if (agents?.worker === false && !agents.manager) return;
    const turn = await this.userTurn("setup");
    for (const role of ["worker", "manager"] as const) {
      if (role === "worker" ? agents?.worker === false : !agents?.manager) continue;
      const created = await callTool(turn, "cp_agent_create", {
        title: `Demo ${role}`,
        message: `Say hello, ${role}.`,
        machine: "peer",
        ...(role === "manager" ? { manager: true } : {}),
        ...this.model,
      });
      if (!created.ok) throw new Error(`Could not create the ${role}: ${created.error}`);
      this[role] = String(created.value.threadId);
      if (this.record(this[role])?.requiredModel !== this.model.model)
        throw new Error(`The ${role} does not have the model it was created with.`);
    }

    this.provider.finish(turn);
    await this.quiet();
  }

  /** The coordinator creates a worker on its own machine. */
  async addLocalWorker() {
    const turn = await this.userTurn("staff");
    const created = await callTool(turn, "cp_agent_create", {
      title: "Demo local worker",
      message: "Say hello, local worker.",
      machine: "local",
      ...this.model,
    });
    if (!created.ok) throw new Error(`Could not create the local worker: ${created.error}`);
    this.localWorker = String(created.value.threadId);
    this.provider.finish(turn);
    await until("the local worker to rest", () => this.idle(this.home, this.localWorker));
    await this.quiet();
  }

  /** The placed manager creates a worker of its own on the peer. */
  async addOwnWorker() {
    const turn = await this.userTurn("staff", this.peer, this.manager);
    const created = await callTool(turn, "cp_agent_create", {
      title: "Demo own worker",
      message: "Say hello, own worker.",
      machine: "peer",
    });
    if (!created.ok) throw new Error(`Could not create the manager's worker: ${created.error}`);
    this.ownWorker = String(created.value.threadId);
    this.provider.finish(turn);
    await this.quiet();
  }

  private async addProject(server: SandboxServer) {
    const workspaceRoot = NodePath.join(server.home, "work", "demo");
    NodeFS.mkdirSync(workspaceRoot, { recursive: true });
    const git = (...args: Array<string>) =>
      NodeChildProcess.execFileSync(
        "git",
        ["-c", "user.name=Harness", "-c", "user.email=harness@example.invalid", ...args],
        {
          cwd: workspaceRoot,
          env: { PATH: "/usr/bin:/bin", HOME: workspaceRoot, GIT_CONFIG_NOSYSTEM: "1" },
          stdio: "pipe",
        },
      );
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "Start");
    await server.dispatch({
      type: "project.create",
      projectId: this.project,
      title: "Demo",
      workspaceRoot,
      defaultModelSelection: MODEL,
      createdAt: now(),
    });
  }

  /**
   * The coordinator worked on the linked machine before it moved home, and its old thread with
   * the same ID is still there. The mark that a real move leaves on that Project is not made.
   */
  leaveOldCoordinator = () => this.createCoordinatorThread(this.peer);

  private createCoordinatorThread(server: SandboxServer) {
    return server.dispatch({
      type: "thread.create",
      threadId: this.coordinator,
      projectId: this.project,
      title: "Demo coordinator",
      modelSelection: MODEL,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdAt: now(),
    });
  }

  private async addCoordinator() {
    await this.createCoordinatorThread(this.home);
    await this.home.dispatch({
      type: "project.meta.update",
      projectId: this.project,
      assistant: { coordinatorThreadId: this.coordinator },
    });
  }

  private async link(peerUrl: string, homeUrl: string) {
    const { home, peer } = this;
    const { pairingUrl } = await rpc(peer, (client) =>
      client["server.agentMachinePairing"]({ baseUrl: peerUrl, label: "home" }),
    );
    await rpc(home, (client) =>
      client["server.agentMachines"]({
        action: "link",
        pairingUrl,
        baseUrl: peerUrl,
        expectedId: peer.environmentId,
      }),
    );
    await rpc(home, (client) =>
      client["server.agentMachines"]({
        action: "linkBack",
        id: peer.environmentId,
        baseUrl: homeUrl,
      }),
    );
    await rpc(home, (client) =>
      client["server.updateSettings"]({
        patch: {
          agentPlacement: {
            mode: "single",
            singleMachineId: peer.environmentId,
            machines: {
              [peer.environmentId]: {
                label: "peer",
                baseUrl: peerUrl,
                enabled: true,
                preference: 50,
              },
            },
          },
        },
      }),
    );
  }

  async close() {
    setRoundTrip(this.linkAddress, null);
    await Promise.all([this.home?.kill(), this.peer?.kill()]);
    this.toPeer?.close();
    this.toHome?.close();
    this.provider.close();
  }

  /** Sends a user message and returns its turn, held open. */
  async userTurn(
    label: string,
    server = this.home,
    threadId = this.coordinator,
    write = (marker: string) => `Made-up request ${marker}`,
  ): Promise<Turn> {
    const marker = this.marker(label);
    this.provider.hold.add(marker);
    await asUser(server, {
      type: "thread.turn.start",
      threadId,
      message: {
        messageId: `harness-user:${marker}`,
        role: "user",
        text: write(marker),
        attachments: [],
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      createdAt: now(),
    });
    const turn = await this.provider.turn(server.name, marker);
    await this.recorded(server, threadId);
    return turn;
  }

  /** The server knows the turn runs. Until then it refuses the agent's own tool calls. */
  async recorded(server: SandboxServer, threadId: string) {
    await until("the turn to be recorded", () =>
      server
        .query<{ status: string; active_turn_id: string | null }>(
          "SELECT status, active_turn_id FROM projection_thread_sessions WHERE thread_id = ?",
          threadId,
        )
        .some((row) => row.status === "running" && row.active_turn_id !== null),
    );
  }

  record = (threadId: string) => this.records().find((agent) => agent.threadId === threadId);

  /** What the home server keeps about every linked agent. */
  records(): ReadonlyArray<AgentRecord> {
    const file = this.home.userdata("remote-agents.json");
    if (!NodeFS.existsSync(file)) return [];
    const { agents } = JSON.parse(NodeFS.readFileSync(file, "utf8")) as {
      agents: Array<AgentRecord>;
    };
    return agents;
  }

  /** The latest turn of a thread is over in that server's own projection. */
  idle(server: SandboxServer, threadId: string): boolean {
    const [row] = server.query<{ status: string }>(
      "SELECT status FROM projection_thread_sessions WHERE thread_id = ?",
      threadId,
    );
    return row !== undefined && row.status !== "running" && row.status !== "starting";
  }

  /** Every agent has answered, every answer has been read, and nothing is in flight. */
  async quiet(timeoutMs = 90_000) {
    const agents = [this.worker, this.manager, this.ownWorker].filter(Boolean);
    let polls = this.toPeer.polls;
    let turns = this.provider.turns.length;
    await until(
      "everything to go quiet",
      () => {
        const busy =
          this.provider.turns.some(
            (turn) => !turn.finished && turn.session.socket.writable && !turn.session.socket.closed,
          ) ||
          !this.idle(this.home, this.coordinator) ||
          agents.some((agent) => {
            const record = this.record(agent);
            return (
              !record ||
              record.inFlight ||
              record.queuedSends.length ||
              !this.idle(this.peer, agent)
            );
          });
        if (busy || turns !== this.provider.turns.length) {
          polls = this.toPeer.polls;
          turns = this.provider.turns.length;
        }
        return this.toPeer.polls >= polls + 2;
      },
      timeoutMs,
    );
  }

  instruct(turn: Turn, message: string, threadId = this.worker): Promise<ToolOutcome> {
    return callTool(turn, "cp_thread_send", { threadId, message });
  }
}
