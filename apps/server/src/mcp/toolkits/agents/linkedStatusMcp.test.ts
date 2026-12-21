import { NodeHttpServer } from "@effect/platform-node";
import { McpProtocol, McpServer } from "effect/unstable/ai";
import { HttpBody, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";
import { McpInvocationContext } from "../../McpInvocationContext.ts";
import { __testing as registry } from "../../McpSessionRegistry.ts";
import { AgentsToolkitRegistrationLive } from "./handlers.ts";
import { AgentCreateResult, type StatusSetInput } from "./tools.ts";
import { AGENT_MACHINE_PROTOCOL_VERSION } from "../../../agentMachines/AgentMachineClient.ts";
import { RemoteAgentStore, RemoteAgentStoreLive } from "../../../agentMachines/RemoteAgentStore.ts";
import { makeFakePeer, makeRecord, peerProject } from "../../../agentMachines/testFixtures.ts";
import {
  CommandId,
  MessageId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationCommand,
} from "@t3tools/contracts";
import { AgentCreateLockLive, PlacedManagerRpcLive } from "../../../reach/placedManagerHost.ts";
import { PlacedManagerRpc } from "../../../reach/placedManagerProtocol.ts";
import { ServerEnvironment } from "../../../environment/ServerEnvironment.ts";
import { AgentMachines, agentMachineSecretName } from "../../../agentMachines/AgentMachines.ts";
import { encodeTokenSecret } from "../../../agentMachines/machineToken.ts";
import { RemoteAgentsLive } from "../../../agentMachines/RemoteAgents.ts";
import { AgentCompletionReactor } from "../../../orchestration/AgentCompletionReactor.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { TestClock } from "effect/testing";
import { ServerConfig } from "../../../config.ts";
import { OrchestrationEngineLive } from "../../../orchestration/Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "../../../orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../../../orchestration/Layers/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ThreadBackgroundLiveness from "../../../orchestration/ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../../../orchestration/ThreadPlanProgress.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../../../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../../../persistence/Layers/Sqlite.ts";
import * as RepositoryIdentityResolver from "../../../project/RepositoryIdentityResolver.ts";
import { makeProviderRegistryLayer } from "../../../provider/testUtils/providerRegistryMock.ts";
import { HostTimeZoneSource } from "../../../schedules/hostZone.ts";
import type * as Types from "effect/Types";
import * as HttpClient from "effect/unstable/http/HttpClient";
import * as HttpClientResponse from "effect/unstable/http/HttpClientResponse";
import * as Secrets from "../../../auth/ServerSecretStore.ts";
import {
  checkManagerProof,
  ManagerProof,
  MANAGER_PROOF_PATH,
} from "../../../agentMachines/remoteManager.ts";

const PROJECT_ID = ProjectId.make("project-acme");
const COORDINATOR = ThreadId.make("thread-coordinator");
const CODEX = ProviderInstanceId.make("codex");
const SEEDED_AT = "2026-01-01T00:00:00.000Z";
const NOW = "2026-10-28T12:00:00.000Z";
const Engine = OrchestrationEngineLive.pipe(
  Layer.provideMerge(OrchestrationProjectionSnapshotQueryLive),
  Layer.provide(ThreadBackgroundLiveness.layer),
  Layer.provide(ThreadPlanProgress.layer),
  Layer.provideMerge(OrchestrationProjectionPipelineLive),
  Layer.provide(OrchestrationEventStoreLive),
  Layer.provide(OrchestrationCommandReceiptRepositoryLive),
  Layer.provide(RepositoryIdentityResolver.layer),
);
const TestEngine = Engine.pipe(
  Layer.provideMerge(SqlitePersistenceMemory),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-status-tools-" })),
  Layer.provideMerge(NodeServices.layer),
);
let commandCounter = 0;
const nextCommandId = () => CommandId.make(`test-command-${(commandCounter += 1)}`);

const dispatch = (command: OrchestrationCommand) =>
  Effect.flatMap(OrchestrationEngineService, (engine) => engine.dispatch(command));

const createThread = (threadId: ThreadId, projectId: ProjectId, title: string) =>
  dispatch({
    type: "thread.create",
    commandId: nextCommandId(),
    threadId,
    projectId,
    title,
    modelSelection: { instanceId: CODEX, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdAt: SEEDED_AT,
  });
const seed = Effect.gen(function* () {
  yield* dispatch({
    type: "project.create",
    commandId: nextCommandId(),
    projectId: PROJECT_ID,
    title: "Acme",
    workspaceRoot: "/tmp/acme",
    createdAt: SEEDED_AT,
  });
  yield* createThread(COORDINATOR, PROJECT_ID, "Coordinator");
  yield* dispatch({
    type: "project.meta.update",
    commandId: nextCommandId(),
    projectId: PROJECT_ID,
    assistant: { coordinatorThreadId: COORDINATOR },
  });
});
const readMarker = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const readModel = yield* (yield* ProjectionSnapshotQuery).getCommandReadModel();
    const assistant = readModel.projects.find((project) => project.id === projectId)?.assistant;
    if (assistant == null) throw new Error(`Project ${projectId} has no marker.`);
    return assistant;
  });
// Only the agents toolkit is mounted. Registry credentials are local to this fixture.
const decodeMcpResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.Finite,
      result: Schema.Struct({
        isError: Schema.optionalKey(Schema.Boolean),
        content: Schema.optionalKey(Schema.Array(Schema.Struct({ text: Schema.String }))),
      }),
    }),
  ),
);

const serve = Effect.fnUntraced(function* (client: HttpClient.HttpClient) {
  const sessions = yield* registry.make();
  const middleware = HttpRouter.middleware<{ provides: McpInvocationContext }>()(
    Effect.succeed(
      (
        app: Effect.Effect<
          HttpServerResponse.HttpServerResponse,
          Types.unhandled,
          McpInvocationContext
        >,
      ) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const scope = yield* sessions.resolve(request.headers.authorization?.slice(7) ?? "");
          if (!scope) return HttpServerResponse.empty({ status: 401 });
          return yield* Effect.provideService(app, McpInvocationContext, scope);
        }),
    ),
  ).layer;
  const transport = McpServer.layerHttp({
    name: "linked-status",
    version: "1",
    path: "/mcp",
    protocols: [McpProtocol.v2025_06_18],
  }).pipe(Layer.provide(middleware));
  yield* HttpRouter.serve(AgentsToolkitRegistrationLive.pipe(Layer.provide(transport)), {
    disableLogger: true,
    disableListenLog: true,
  }).pipe(Layer.build);
  return Effect.fnUntraced(function* (threadId: ThreadId, input: StatusSetInput) {
    const { config } = yield* sessions.issue({
      threadId,
      providerInstanceId: CODEX,
      capabilities: new Set(["agents"]),
    });
    const path = new URL(config.endpoint).pathname;
    const headers: Record<string, string> = {
      authorization: config.authorizationHeader,
      "mcp-protocol-version": "2025-06-18",
      accept: "application/json, text/event-stream",
    };
    const post = Effect.fnUntraced(function* (id: number, method: string, params: unknown) {
      const response = yield* client.post(path, {
        headers,
        body: yield* HttpBody.json({ jsonrpc: "2.0", id, method, params }),
      });
      expect(response.status).toBe(200);
      const session = response.headers["mcp-session-id"];
      if (session) headers["mcp-session-id"] = session;
      const text = yield* response.text;
      const data = text.startsWith("{")
        ? text
        : text
            .split("\n")
            .find((line) => line.startsWith("data:"))
            ?.slice(5);
      const envelope = yield* decodeMcpResponse(data);
      expect(envelope.id).toBe(id);
      return envelope.result;
    });
    yield* post(1, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "linked-status", version: "1" },
    });
    return yield* post(2, "tools/call", { name: "cp_status_set", arguments: input }).pipe(
      Effect.ensuring(
        client.del(path, { headers }).pipe(
          Effect.tap((response) => Effect.sync(() => expect(response.status).toBe(204))),
          Effect.orDie,
        ),
      ),
    );
  });
});

const manager = ThreadId.make("lead");
const managerHost = "manager-host";
const home = "home";
const projectId = peerProject.id;
const link = {
  label: "Manager host",
  baseUrl: "https://manager.example.test",
  enabled: true,
  preference: 50,
} as const;

const setupPeer = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  const sql = yield* SqlClient.SqlClient;
  const placementHome = { machineId: home, projectId: PROJECT_ID };
  const suffix = COORDINATOR + ":" + manager;
  yield* dispatch({
    type: "project.create",
    projectId,
    commandId: nextCommandId(),
    title: "Workspace",
    workspaceRoot: "/tmp/peer",
    createdAt: SEEDED_AT,
  });
  yield* engine.dispatch(
    {
      type: "thread.create",
      threadId: manager,
      projectId,
      commandId: CommandId.make("cp-agent-create:" + suffix),
      title: "manager: review",
      createdAt: NOW,
      modelSelection: { instanceId: CODEX, model: "synthetic" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    },
    { remoteManager: { ...placementHome, creatorThreadId: COORDINATOR } },
  );
  yield* dispatch({
    type: "thread.message.user.append",
    threadId: manager,
    commandId: nextCommandId(),
    createdAt: NOW,
    message: {
      messageId: MessageId.make("cp-agent-message:" + suffix),
      text: "Review",
      attachments: [],
      source: { kind: "agent", threadId: COORDINATOR, threadTitle: "Coordinator", placementHome },
    },
  });
  const state: {
    mode: "online" | "outage" | "unsupported" | "replaced";
    duringProof?: Effect.Effect<void>;
    onRequest?: Effect.Effect<void>;
    proofs: number;
    descriptors: number;
  } = { mode: "online", proofs: 0, descriptors: 0 };
  const http = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      if (state.onRequest) yield* state.onRequest;
      const answer = (status: number, body: unknown) =>
        HttpClientResponse.fromWeb(request, Response.json(body, { status }));
      if (url.pathname === "/.well-known/t3/environment") {
        state.descriptors++;
        return answer(200, {
          environmentId: state.mode === "replaced" ? "other" : managerHost,
          label: link.label,
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.122",
          orchestrationProtocolVersion: AGENT_MACHINE_PROTOCOL_VERSION,
          capabilities: state.mode === "unsupported" ? {} : { remoteManagerV1: true },
        });
      }
      if (
        url.pathname !== MANAGER_PROOF_PATH ||
        request.method !== "POST" ||
        request.body._tag !== "Uint8Array" ||
        request.headers.authorization !== "Bearer synthetic"
      )
        return answer(404, {});
      state.proofs++;
      if (state.mode === "outage") return answer(503, {});
      const proof = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ManagerProof))(
        new TextDecoder().decode(request.body.body),
      ).pipe(Effect.orDie);
      const verified = yield* checkManagerProof(sql, home, managerHost, proof).pipe(Effect.orDie);
      if (state.duringProof) yield* state.duringProof;
      return answer(200, { verified });
    }),
  );
  return {
    state,
    http,
    shell: (yield* ProjectionSnapshotQuery).getShellSnapshot().pipe(Effect.orDie),
    pin: (type: "thread.pin" | "thread.unpin") =>
      engine.dispatch({ type, threadId: manager, commandId: nextCommandId() }),
  };
});

it.effect(
  "verifies linked child ownership on each MCP Status write and preserves revoked grants",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      // Capture the MCP client before the home engine installs the synthetic peer client.
      const mcpClient = yield* HttpClient.HttpClient;
      const guest = yield* Effect.provide(setupPeer, yield* Layer.build(Layer.fresh(TestEngine)));
      const now = Date.parse(NOW);
      const machineId = "test-host";
      const label = "Office-1";
      const offer = {
        environmentId: machineId,
        machine: label,
        execution: { manager: true, worker: true, standing: true },
        managerCapable: true,
        headroom: 40,
        expiresAt: now + 10_000,
      };
      const peer = makeFakePeer({ machineId });
      const machines = Layer.succeed(AgentMachines, {
        ...peer.service,
        shell: (id, options) =>
          id === managerHost ? guest.shell : peer.service.shell(id, options),
        linked: Effect.succeed([{ id: machineId, label }]),
        placementInputs: () =>
          Effect.succeed({
            settings: {
              mode: "single",
              singleMachineId: machineId,
              localPreference: 50,
              allowLocalFallback: false,
              machines: {
                [machineId]: {
                  label,
                  baseUrl: "https://example.test",
                  enabled: true,
                  preference: 50,
                },
              },
            },
            localOnly: false,
            candidates: [
              {
                id: "local",
                label: "Local",
                capacity: null,
                ineligibleReason: "local unavailable",
              },
              { id: machineId, label, ineligibleReason: null, capacity: offer },
            ],
            peerProjectIds: new Map([[machineId, projectId]]),
          }),
      });
      // Supply link services to the engine before it captures its ownership resolver.
      let afterPlacementRead: Effect.Effect<void> = Effect.void;
      const observedStore = Layer.effect(
        RemoteAgentStore,
        Effect.map(RemoteAgentStore, (store) => ({
          ...store,
          listForStatus: store.listForStatus.pipe(Effect.tap(() => afterPlacementRead)),
        })),
      ).pipe(Layer.provide(RemoteAgentStoreLive));
      const homeEngine = Engine.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            observedStore,
            Secrets.layer,
            ServerSettings.layerTest({ agentPlacement: { machines: { [managerHost]: link } } }),
            Layer.succeed(HttpClient.HttpClient, guest.http),
            Layer.mock(ServerEnvironment)({
              getEnvironmentId: Effect.succeed(EnvironmentId.make(home)),
            }),
          ),
        ),
        Layer.provideMerge(SqlitePersistenceMemory),
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), { prefix: "linked-status-home-" }),
        ),
        Layer.provideMerge(NodeServices.layer),
      );
      const linked = PlacedManagerRpcLive.pipe(
        Layer.provideMerge(
          Layer.mergeAll(AgentCreateLockLive, makeProviderRegistryLayer(), RemoteAgentsLive),
        ),
        Layer.provideMerge(machines),
        Layer.provideMerge(
          Layer.mock(AgentCompletionReactor)({ enqueueProject: () => Effect.void }),
        ),
        Layer.provideMerge(homeEngine),
      );
      yield* Effect.gen(function* () {
        yield* seed;
        const secrets = yield* Secrets.ServerSecretStore;
        yield* secrets.set(
          agentMachineSecretName(managerHost),
          new TextEncoder().encode(
            encodeTokenSecret({
              token: "synthetic",
              expiresAt: "2099-10-29T12:00:00.000Z",
              tagged: true,
            }),
          ),
        );
        const store = yield* RemoteAgentStore;
        const parent = makeRecord({
          threadId: manager,
          manager: true,
          creatorThreadId: COORDINATOR,
          homeProjectId: PROJECT_ID,
          machineId: managerHost,
          machineLabel: link.label,
          createdAt: NOW,
          peerCreatedAt: NOW,
        });
        yield* store.put(parent);
        const rpc = yield* PlacedManagerRpc;
        const input = {
          action: "manage",
          threadId: manager,
          projectId,
          createdAt: NOW,
          homeProjectId: PROJECT_ID,
          creatorThreadId: COORDINATOR,
          operation: {
            op: "create",
            input: { title: "Linked child", message: "Inspect", machine: machineId },
          },
        } as const;
        const result = yield* rpc(
          {
            op: "agent.peers",
            requestId: "test-linked",
            caller: {
              environmentId: managerHost,
              label: link.label,
              threadId: manager,
              threadTitle: "Lead",
            },
            input,
          },
          input,
          PROJECT_ID,
        );
        const { threadId: worker } = yield* Schema.decodeUnknownEffect(AgentCreateResult)(result);
        expect((yield* store.listForStatus).find((row) => row.threadId === worker)).toMatchObject({
          creatorThreadId: manager,
          machineId,
          homeProjectId: PROJECT_ID,
          creatorPlacement: {
            machineId: managerHost,
            peerProjectId: projectId,
            createdAt: NOW,
            peerCreatedAt: NOW,
          },
        });
        const set = yield* serve(mcpClient);
        const sql = yield* SqlClient.SqlClient;
        const snapshot = Effect.gen(function* () {
          return {
            marker: yield* readMarker(PROJECT_ID),
            events: yield* sql`SELECT count(*) AS n FROM orchestration_events`,
            records: yield* store.listForStatus,
          };
        });
        const update = (summary: string): StatusSetInput => ({
          id: "linked",
          title: "Linked",
          kind: "in-progress",
          summary,
          agents: [worker, manager],
        });
        const accept = Effect.fnUntraced(function* (summary: string) {
          const before = guest.state.proofs;
          const response = yield* set(COORDINATOR, update(summary));
          expect(response.isError, response.content?.[0]?.text).toBeFalsy();
          expect(guest.state.proofs).toBeGreaterThan(before);
          expect((yield* readMarker(PROJECT_ID)).statuses).toContainEqual(
            expect.objectContaining({ id: "linked", summary, agents: [worker, manager] }),
          );
        });
        const deny = Effect.fnUntraced(function* (
          caller: ThreadId,
          change: StatusSetInput,
          reason: string,
        ) {
          const before = yield* snapshot;
          const response = yield* set(caller, change);
          expect(response.isError, change.summary).toBe(true);
          expect(response.content?.[0]?.text.toLowerCase()).toContain(reason.toLowerCase());
          expect(yield* snapshot).toEqual(before);
        });
        const reject = (summary: string) =>
          deny(COORDINATOR, update(summary), "is not a thread in this Project");
        // Replace the home caller while the peer is answering the first write.
        guest.state.duringProof = sql`UPDATE projection_threads SET created_at = ${NOW}
          WHERE thread_id = ${COORDINATOR}`.pipe(Effect.asVoid, Effect.orDie);
        yield* deny(COORDINATOR, update("Replaced caller"), "changed before dispatch");
        delete guest.state.duringProof;
        yield* sql`UPDATE projection_threads SET created_at = ${SEEDED_AT}
          WHERE thread_id = ${COORDINATOR}`;
        // Change A after both concurrent proofs have read their local snapshots, before commit.
        const first = Option.getOrThrow(yield* store.get(worker));
        const second = ThreadId.make("second-linked-worker");
        let requestsInTransaction = 0;
        guest.state.onRequest = Effect.gen(function* () {
          if (Option.isSome(yield* Effect.serviceOption(sql.transactionService)))
            requestsInTransaction++;
        });
        for (const change of [{ waitId: "held" }, { state: "settled", endedAt: NOW }] as const) {
          yield* store.put({ ...first, threadId: second });
          const before = yield* snapshot;
          const proofs = guest.state.proofs;
          let completed = 0;
          let checked = 0;
          guest.state.duringProof = Effect.sync(() => {
            completed++;
          });
          afterPlacementRead = Effect.gen(function* () {
            if (checked < completed && ++checked === 2)
              yield* store.put({ ...first, ...change }).pipe(Effect.orDie);
          });
          const response = yield* set(COORDINATOR, {
            ...update("Changed first worker"),
            agents: [worker, second],
          });
          delete guest.state.duringProof;
          afterPlacementRead = Effect.void;
          expect(checked).toBe(2);
          expect(guest.state.proofs - proofs).toBe(2);
          expect(requestsInTransaction).toBe(0);
          expect(response.isError).toBe(true);
          expect(response.content?.[0]?.text).toContain("changed before dispatch");
          const after = yield* snapshot;
          expect(after.marker).toEqual(before.marker);
          expect(after.events).toEqual(before.events);
          expect(after.records.find((row) => row.threadId === worker)).toMatchObject(change);
          yield* store.remove(second);
          yield* store.put(first);
        }
        delete guest.state.onRequest;
        yield* accept("Initial");
        yield* accept("Fresh proof");
        const decisionRow = {
          id: "approval",
          title: "Scope",
          kind: "decide",
          summary: "Choose scope",
          question: "Ship?",
          recommendation: "Wait",
          answer: "Wait",
        } as const;
        for (const caller of [manager, worker]) yield* deny(caller, decisionRow, "coordinator");
        expect((yield* set(COORDINATOR, decisionRow)).isError).toBeFalsy();
        expect((yield* readMarker(PROJECT_ID)).statuses).toContainEqual(
          expect.objectContaining({
            id: "approval",
            decision: expect.objectContaining({ question: "Ship?" }),
          }),
        );
        yield* deny(manager, { id: "approval", remove: true }, "coordinator");
        for (const mode of ["unsupported", "replaced", "outage"] as const) {
          guest.state.mode = mode;
          const { proofs, descriptors } = guest.state;
          yield* reject(mode);
          expect(guest.state.descriptors).toBeGreaterThan(descriptors);
          if (mode === "outage") expect(guest.state.proofs).toBeGreaterThan(proofs);
          else expect(guest.state.proofs).toBe(proofs);
        }
        guest.state.mode = "online";
        yield* accept("Recovered");
        yield* store.put({ ...parent, peerCreatedAt: SEEDED_AT });
        yield* reject("Replaced placement");
        yield* store.put({ ...parent, lastPhase: "stale" });
        yield* reject("Stale manager");
        yield* store.put(parent);
        yield* accept("Restored");
        for (const action of ["thread.unpin", "thread.pin"] as const) {
          yield* guest.pin(action);
          const lead = (yield* guest.shell).threads.find((thread) => thread.id === manager);
          expect(lead).toBeDefined();
          expect(lead?.pinnedAt != null).toBe(action === "thread.pin");
          const before = guest.state.proofs;
          yield* reject(action);
          expect(guest.state.proofs).toBeGreaterThan(before);
        }
      }).pipe(Effect.provide(linked));
    }).pipe(
      Effect.scoped,
      Effect.provide(NodeHttpServer.layerTest),
      Effect.provideService(HostTimeZoneSource, () => ({ zone: "UTC", processZone: "UTC" })),
    ),
);
