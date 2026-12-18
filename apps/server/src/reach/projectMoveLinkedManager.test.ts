// @effect-diagnostics nodeBuiltinImport:off - ephemeral loopback HTTP servers.
import { replaceDecision } from "../../scripts/publish-agent-capacity.ts";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentOrchestrationHttpApi,
  EnvironmentId,
  ProviderInstanceId,
  ServerProvider,
  CommandId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { McpInvocationContext } from "../mcp/McpInvocationContext.ts";
import { AgentsToolkitHandlersLive } from "../mcp/toolkits/agents/handlers.ts";
import { AgentsToolkit, AgentStopResult, AgentSettleResult } from "../mcp/toolkits/agents/tools.ts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { HttpRouter, HttpServer, HttpServerResponse, FetchHttpClient } from "effect/unstable/http";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import { AgentMachinesLive, agentMachineSecretName } from "../agentMachines/AgentMachines.ts";
import { linkTokenSubject } from "../agentMachines/linkToken.ts";
import { MISS_SPACING_MS } from "../agentMachines/linkLiveness.ts";
import { AGENT_MACHINE_PROTOCOL_VERSION } from "../agentMachines/AgentMachineClient.ts";
import * as Auth from "../auth/EnvironmentAuth.ts";
import * as Secrets from "../auth/ServerSecretStore.ts";
import * as Environment from "../environment/ServerEnvironment.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { makeProviderRegistryLayer } from "../provider/testUtils/providerRegistryMock.ts";
import { AgentCreateLockLive } from "./placedManagerHost.ts";
import { reachRouteLayer } from "./route.ts";
import { RemoteAgents, RemoteAgentsLive } from "../agentMachines/RemoteAgents.ts";
import { RemoteAgentStore, RemoteAgentStoreLive } from "../agentMachines/RemoteAgentStore.ts";
import { fixtureCapacityHost, makeRecord } from "../agentMachines/testFixtures.ts";
import { ServerConfig } from "../config.ts";
import { agentPushId } from "../orchestration/agentProtocol.ts";
import { AgentLineage } from "../orchestration/agentLineage.ts";
import { ProjectionProjectRepositoryLive } from "../persistence/Layers/ProjectionProjects.ts";
import { ProjectionThreadMessageRepositoryLive } from "../persistence/Layers/ProjectionThreadMessages.ts";
import { makeScheduleFixture } from "../schedules/schedules.testFixtures.ts";
import * as HttpApi from "effect/unstable/httpapi/HttpApi";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { orchestrationHttpApiLayer } from "../orchestration/http.ts";
import { environmentAuthenticatedAuthLayer } from "../auth/http.ts";
import { ProjectCloneTracker } from "../project/ProjectCloneTracker.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { verifiedRemoteManager } from "../agentMachines/remoteManager.ts";
import { admissionLayer } from "../agentMachines/admission.ts";
import { makeRemoteAgentBridge } from "../agentMachines/RemoteAgentBridge.ts";
import * as Completion from "../orchestration/AgentCompletionReactor.ts";
import { OrchestrationEngineLive } from "../orchestration/Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "../orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../orchestration/Layers/ProjectionSnapshotQuery.ts";

import * as ThreadBackgroundLiveness from "../orchestration/ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../orchestration/ThreadPlanProgress.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";

import { ReachLive } from "./Reach.ts";

import { ProjectCoordinatorMove, ProjectCoordinatorMoveLive } from "./ProjectCoordinatorMove.ts";

const encodeDecision = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const decodeProvider = Schema.decodeEffect(ServerProvider);
class MoveApi extends HttpApi.make("environment").add(EnvironmentOrchestrationHttpApi) {}

const coordinator = ThreadId.make("coordinator");
const manager = ThreadId.make("manager");
const child = ThreadId.make("child");
const scenario = (withChild = true, completed = false) =>
  Effect.gen(function* () {
    const origin = ProjectId.make("old-project"),
      target = ProjectId.make("new-project"),
      workerProject = ProjectId.make("worker-project");

    const machines = ["origin", "target", "worker"].map((id) => ({
      id,
      label: id,
    }));
    const provider = yield* decodeProvider({
      instanceId: "codex",
      driver: "codex",
      enabled: true,
      installed: true,
      version: "1",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00Z",
      models: [{ slug: "gpt-5-codex", name: "Synthetic", isCustom: false, capabilities: null }],
    });
    let originRoot: string | undefined;
    const git = (cwd: string, ...args: string[]) =>
      Effect.try(() => NodeChildProcess.execFileSync("git", args, { cwd, stdio: "pipe" }));
    const addresses = new Map<string, string>();
    const setup = (machine: string, id: ProjectId) =>
      Effect.gen(function* () {
        const descriptor = {
          environmentId: EnvironmentId.make(machine),
          label: machine,
          platform: { os: "linux" as const, arch: "x64" as const },
          serverVersion: "0.0.96",
          orchestrationProtocolVersion: AGENT_MACHINE_PROTOCOL_VERSION,
          capabilities: { repositoryIdentity: true },
        };
        const identity = { getEnvironmentId: Effect.succeed(descriptor.environmentId) };
        const settings = Layer.mock(ServerSettingsService)({
          getSettings: Effect.sync(() => ({
            ...DEFAULT_SERVER_SETTINGS,
            agentPlacement: {
              ...DEFAULT_SERVER_SETTINGS.agentPlacement,
              machines: Object.fromEntries(
                machines
                  .filter((m) => m.id !== machine)
                  .map((m) => [
                    m.id,
                    {
                      label: m.label,
                      baseUrl: addresses.get(m.id) ?? "http://127.0.0.1:1",
                      enabled: true,
                      preference: 50,
                    },
                  ]),
              ),
            },
          })),
        });
        const persistence = Layer.mergeAll(
          SqlitePersistenceMemory,
          Layer.succeed(Environment.ServerEnvironmentIdentity, identity),
          Layer.succeed(Environment.ServerEnvironment, {
            ...identity,
            getDescriptor: Effect.succeed(descriptor),
          }),
        ).pipe(
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "move-manager-" + machine }),
          ),
          Layer.provideMerge(NodeServices.layer),
        );
        const engine = OrchestrationEngineLive.pipe(
          Layer.provideMerge(OrchestrationProjectionSnapshotQueryLive),
          Layer.provide(ThreadBackgroundLiveness.layer),
          Layer.provide(ThreadPlanProgress.layer),
          Layer.provideMerge(OrchestrationProjectionPipelineLive),
          Layer.provide(OrchestrationEventStoreLive),
          Layer.provide(OrchestrationCommandReceiptRepositoryLive),
          Layer.provide(RepositoryIdentityResolver.layer),
          Layer.provideMerge(admissionLayer.pipe(Layer.provide(fixtureCapacityHost))),
          Layer.provideMerge(persistence),
        );
        const foundation = Layer.mergeAll(
          AgentCreateLockLive,
          WorkspacePaths.layer,
          ProjectionProjectRepositoryLive,
          ProjectionThreadMessageRepositoryLive,
          RemoteAgentStoreLive,
          AgentLineage.layer,
          settings,
          makeProviderRegistryLayer([provider]),
          Secrets.layer,
          FetchHttpClient.layer,
        ).pipe(Layer.provideMerge(engine));
        const base = ProjectCoordinatorMoveLive.pipe(
          Layer.provideMerge(Layer.merge(RemoteAgentsLive, ReachLive)),
          Layer.provideMerge(AgentMachinesLive),
          Layer.provideMerge(Auth.layer),
          Layer.provideMerge(foundation),
        );
        const server = NodeHttpServer.layer(NodeHttp.createServer, {
          host: "127.0.0.1",
          port: 0,
        });
        const env = yield* Layer.build(Layer.merge(base, server));
        const runtimeLayer = Layer.succeedContext(env);
        const http = Context.get(env, HttpServer.HttpServer);
        if (http.address._tag !== "InetAddressV4")
          throw new Error("Expected a loopback TCP listener.");
        addresses.set(machine, "http://127.0.0.1:" + http.address.port);
        const routes = Layer.mergeAll(
          HttpApiBuilder.layer(MoveApi).pipe(
            Layer.provide(
              orchestrationHttpApiLayer.pipe(
                Layer.provide(GitVcsDriver.layer),
                Layer.provide(
                  Layer.mock(ProjectCloneTracker)({
                    get: () => Effect.succeed(null),
                    discard: () => Effect.void,
                  }),
                ),
              ),
            ),
            Layer.provide(environmentAuthenticatedAuthLayer),
          ),
          reachRouteLayer,
          HttpRouter.add(
            "GET",
            "/.well-known/t3/environment",
            HttpServerResponse.jsonUnsafe(descriptor),
          ),
        );
        yield* Layer.build(
          HttpRouter.serve(routes, { disableListenLog: true, disableLogger: true }).pipe(
            Layer.provide(runtimeLayer),
          ),
        );
        return yield* Effect.provide(
          Effect.gen(function* () {
            const fixture = yield* makeScheduleFixture,
              config = yield* ServerConfig,
              fs = yield* FileSystem.FileSystem;
            const root = config.stateDir + "/checkout";
            yield* fs.makeDirectory(root, { recursive: true });
            if (originRoot) {
              yield* git(root, "clone", "--local", originRoot, ".");
              yield* git(
                root,
                "remote",
                "set-url",
                "origin",
                "https://example.invalid/synthetic/project.git",
              );
            } else {
              yield* git(root, "init", "-b", "main");
              yield* git(
                root,
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.invalid",
                "commit",
                "--allow-empty",
                "-m",
                "Synthetic",
              );
              yield* git(
                root,
                "remote",
                "add",
                "origin",
                "https://example.invalid/synthetic/project.git",
              );
              originRoot = root;
            }
            yield* fixture.dispatch({
              type: "project.create",
              projectId: id,
              commandId: CommandId.make("init"),
              title: machine,
              workspaceRoot: root,
              createdAt: yield* fixture.now,
            });
            const store = yield* RemoteAgentStore,
              sql = yield* SqlClient.SqlClient;

            const remote = yield* RemoteAgents,
              auth = yield* Auth.EnvironmentAuth,
              secrets = yield* Secrets.ServerSecretStore;
            const issue = (holder: string) =>
              auth.issueSession({
                subject: linkTokenSubject(holder),
                scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
              });
            const save = (peer: string, session: Effect.Success<ReturnType<typeof issue>>) =>
              secrets.set(
                agentMachineSecretName(peer),
                new TextEncoder().encode(
                  JSON.stringify({
                    token: session.token,
                    expiresAt: DateTime.formatIso(session.expiresAt),
                    tagged: true,
                  }),
                ),
              );
            const toolkit = yield* AgentsToolkit.pipe(Effect.provide(AgentsToolkitHandlersLive));
            const invoke = <S extends Schema.ConstraintDecoder<unknown>, E, R>(
              call: Effect.Effect<Stream.Stream<{ readonly result: unknown }, E, R>, E, R>,
              schema: S,
            ) =>
              call.pipe(
                Stream.unwrap,
                Stream.runCollect,
                Effect.map((rows) => Schema.decodeUnknownSync(schema)(rows.at(-1)?.result)),
                Effect.provideService(McpInvocationContext, {
                  environmentId: descriptor.environmentId,
                  threadId: coordinator,
                  providerSessionId: "fixture",
                  providerInstanceId: ProviderInstanceId.make("codex"),
                  capabilities: new Set(["agents"] as const),
                  issuedAt: 0,
                }),
                Effect.provide(runtimeLayer),
              );
            const stop = invoke(toolkit.handle("cp_agent_stop", { agent: child }), AgentStopResult);
            const settleAgent = (agent: ThreadId) =>
              invoke(toolkit.handle("cp_agent_settle", { agent }), AgentSettleResult);
            const bridge = makeRemoteAgentBridge.pipe(
              Effect.provide(Completion.layer),
              Effect.provide(runtimeLayer),
            );
            const sample = Effect.gen(function* () {
              const sampledAt = DateTime.toEpochMillis(yield* DateTime.now);
              const demand = { bytes: 1024, millicores: 1 };
              yield* Effect.sync(() =>
                replaceDecision(
                  config.stateDir + "/agent-capacity.json",
                  encodeDecision({
                    boot: "fixture",
                    generation: machine + sampledAt,
                    machine,
                    execution: { worker: true, manager: true, standing: true },
                    environmentId: machine,
                    sampledAt,
                    expiresAt: sampledAt + 15000,
                    state: "admit",
                    available: demand,
                    projects: { [id]: demand },
                    accounted: {},
                  }),
                ),
              );
            });
            const management = yield* ProjectCoordinatorMove;
            const manage = (
              operation: "preflight" | "move" | "rollback" | "status",
              approvalDigest?: string,
            ) =>
              management.manage({
                action: "coordinatorMove",
                operation,
                projectId: id,
                destinationId: "target",
                moveId: "transfer",
                ...(approvalDigest ? { approvalDigest } : {}),
              });
            return {
              fixture,
              store,
              sql,
              remote,
              machine,
              save,
              issue,
              stop,
              settle: settleAgent(child),
              settleManager: settleAgent(manager),
              bridge,
              sample,
              manage,
            };
          }),
          env,
        );
      });
    const src = yield* setup("origin", origin),
      dst = yield* setup("target", target),
      guest = yield* setup("worker", workerProject);
    for (const holder of [src, dst, guest])
      for (const issuer of [src, dst, guest]) {
        if (holder !== issuer)
          yield* holder.save(issuer.machine, yield* issuer.issue(holder.machine));
      }
    yield* src.fixture.createThread(origin, coordinator, "Coordinator");
    yield* src.fixture.dispatch({
      type: "project.meta.update",
      commandId: CommandId.make("mark"),
      projectId: origin,
      assistant: { coordinatorThreadId: coordinator },
    });
    const placementHome = { machineId: src.machine, projectId: origin };
    for (const id of withChild ? [manager, child] : [manager]) {
      const creator = id === manager ? coordinator : manager;
      const createdAt = yield* guest.fixture.now;
      const suffix = creator + ":" + id;
      yield* guest.fixture.engine.dispatch(
        {
          type: "thread.create",
          commandId: CommandId.make("cp-agent-create:" + suffix),
          threadId: id,
          projectId: workerProject,
          title: id,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt,
        },
        id === manager ? { remoteManager: { ...placementHome, creatorThreadId: coordinator } } : {},
      );
      // Publish only to the disposable worker's test state. Both placements use real admission.
      yield* guest.sample;
      yield* guest.fixture.dispatch({
        type: "thread.turn.start",
        runtimeMode: "full-access",
        interactionMode: "default",
        threadId: id,
        commandId: CommandId.make("prompt-" + id),
        createdAt: yield* guest.fixture.now,
        message: {
          messageId: MessageId.make("cp-agent-message:" + suffix),
          role: "user",
          text: "Synthetic task",
          attachments: [],
          source: { kind: "agent", threadId: creator, threadTitle: creator, placementHome },
        },
      });
      yield* guest.fixture.setSession(id, "running", TurnId.make("task-" + id));
      if (completed) {
        const result = {
          threadId: id,
          turnId: TurnId.make("task-" + id),
          messageId: MessageId.make("result-" + id),
        };
        yield* guest.fixture.dispatch({
          ...result,
          type: "thread.message.assistant.delta",
          commandId: CommandId.make("delta-" + id),
          delta: "Finished",
          createdAt: yield* guest.fixture.now,
        });
        yield* guest.fixture.dispatch({
          ...result,
          type: "thread.message.assistant.complete",
          commandId: CommandId.make("complete-" + id),
          createdAt: yield* guest.fixture.now,
        });
      }
      yield* guest.fixture.setSession(id, "ready");
      yield* src.store.put(
        makeRecord({
          threadId: id,
          title: id,
          homeProjectId: origin,
          creatorThreadId: creator,
          machineId: guest.machine,
          machineLabel: guest.machine,
          peerProjectId: workerProject,
          createdAt,
          manager: id === manager,
          ...(id === manager ? { firstMessageId: "cp-agent-message:" + suffix } : {}),
        }),
      );
    }
    expect(yield* verifiedRemoteManager(guest.sql, manager)).toEqual({
      ...placementHome,
      creatorThreadId: coordinator,
    });
    const transfer = Effect.gen(function* () {
      const checked = (yield* src.manage("preflight")).coordinatorMove;
      expect(checked?.ready, checked?.detail).toBe(true);
      return (yield* src.manage("move", checked?.approvalDigest)).coordinatorMove;
    });
    const snapshot = (home: typeof src) =>
      Effect.gen(function* () {
        return {
          status: (yield* home.manage("status")).coordinatorMove,
          fences: yield* home.sql`SELECT * FROM project_move_fences ORDER BY project_id`,
          routes: yield* home.sql`SELECT * FROM project_move_agent_relays ORDER BY thread_id`,
          records: yield* home.store.listForMove,
        };
      });
    const ownership = Effect.all({ source: snapshot(src), destination: snapshot(dst) });
    return { src, dst, guest, addresses, transfer, target, placementHome, ownership };
  });

it.live("refuses pending linked children before ownership changes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { src, dst } = yield* scenario();
      yield* src.store.update(child, (record) => ({ ...record, state: "pending" }));
      expect((yield* Effect.flip(src.manage("preflight"))).detail).toMatch(/linked agent work/);
      expect(yield* dst.store.listForMove).toEqual([]);
    }),
  ),
);

it.live("refuses a linked child without its standing manager", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { src, dst, transfer } = yield* scenario();
      yield* src.store.remove(manager);
      expect((yield* Effect.flip(transfer)).detail).toMatch(/creator|manager|orphan|association/i);
      expect(yield* dst.store.listForMove).toEqual([]);
      expect(Option.isSome(yield* src.store.get(child))).toBe(true);
    }),
  ),
);

it.live("moves a standing manager and child and transfers exact child lifecycle authority", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { src, dst, guest, transfer, target, placementHome } = yield* scenario();
      expect((yield* transfer)?.phase).toBe("active");
      expect(Option.getOrThrow(yield* dst.store.get(manager))).toMatchObject({
        manager: true,
        creatorThreadId: coordinator,
        homeProjectId: target,
        placementOrigin: placementHome,
      });
      const movedChild = Option.getOrThrow(yield* dst.store.get(child));
      expect(movedChild).toMatchObject({
        creatorThreadId: manager,
        homeProjectId: target,
        placementOrigin: placementHome,
      });
      const events = guest.sql`
        SELECT stream_id, event_type FROM orchestration_events
        WHERE event_type IN ('thread.turn-interrupt-requested', 'thread.session-stop-requested', 'thread.settled')
        ORDER BY sequence
      `;
      yield* Effect.flip(src.settle);
      expect(yield* events).toEqual([]);
      const started = yield* dst.remote.send(movedChild, {
        text: "Work to interrupt",
        sender: { id: coordinator, title: "Coordinator" },
        replyTo: coordinator,
        runtimeMode: "full-access",
      });
      expect(started.queued).toBe(false);
      yield* guest.fixture.setSession(child, "running", TurnId.make("after-move"));
      yield* Effect.flip(src.stop);
      expect(yield* events).toEqual([]);
      expect(yield* dst.stop).toMatchObject({ threadId: child, stopped: true });
      yield* guest.fixture.setSession(child, "ready");
      yield* (yield* dst.bridge).pollOnce;
      expect(yield* dst.settle).toMatchObject({ threadId: child, settled: true });
      expect(yield* events).toEqual(
        ["thread.turn-interrupt-requested", "thread.session-stop-requested", "thread.settled"].map(
          (event_type) => ({ stream_id: child, event_type }),
        ),
      );
      expect(Option.getOrThrow(yield* dst.store.get(child)).state).toBe("settled");
      expect(Option.getOrThrow(yield* dst.store.get(manager)).state).toBe("open");
    }),
  ),
);

it.live("reports a transferred manager's completion once across reconnect", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { src, dst, guest, transfer, addresses } = yield* scenario(false);
      expect((yield* transfer)?.phase).toBe("active");
      const record = Option.getOrThrow(yield* dst.store.get(manager));
      const sent = yield* dst.remote.send(record, {
        text: "Review after transfer",
        sender: { id: coordinator, title: "Coordinator" },
        replyTo: coordinator,
        runtimeMode: "full-access",
      });
      expect(sent.queued).toBe(false);
      const request = Option.getOrThrow(yield* dst.store.get(manager)).inFlight!;
      const turnId = TurnId.make("review");
      const messageId = MessageId.make("review-result");
      const fixture = guest.fixture;
      yield* fixture.setSession(manager, "running", turnId);
      const url = addresses.get(guest.machine)!;
      addresses.delete(guest.machine);
      // The link is judged down after three consecutive misses, counted at most one per spacing.
      for (let miss = 0; miss < 3; miss++) {
        if (miss > 0) yield* Effect.sleep(MISS_SPACING_MS);
        yield* (yield* dst.bridge).pollOnce;
      }
      expect(Option.getOrThrow(yield* dst.store.get(manager)).unreachableSince).toBeTruthy();
      yield* fixture.dispatch({
        type: "thread.message.assistant.delta",
        threadId: manager,
        commandId: CommandId.make("delta"),
        turnId,
        messageId,
        delta: "Review complete",
        createdAt: yield* fixture.now,
      });
      yield* fixture.dispatch({
        type: "thread.message.assistant.complete",
        threadId: manager,
        commandId: CommandId.make("complete"),
        turnId,
        messageId,
        createdAt: yield* fixture.now,
      });
      yield* fixture.setSession(manager, "ready");
      addresses.set(guest.machine, url);
      // Rebuild the poller to discard transport backoff while retaining the owner's durable state.
      yield* (yield* dst.bridge).pollOnce;
      yield* (yield* dst.bridge).pollOnce;
      const reports = (host: typeof src) =>
        host.fixture
          .userMessages(coordinator)
          .pipe(Effect.map((rows) => rows.filter((row) => row.text.includes("Review complete"))));
      expect(yield* reports(src)).toEqual([]);
      expect(yield* reports(dst)).toMatchObject([{ id: agentPushId(manager, request.messageId) }]);
      expect(Option.getOrThrow(yield* dst.store.get(manager)).inFlight).toBeNull();
    }),
  ),
);

for (const direction of ["transfer", "rollback"] as const) {
  it.live(`rejects a settled manager without a final reply on ${direction}`, () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { src, dst, transfer, ownership } = yield* scenario(false);
        const rollback = direction === "rollback";
        if (rollback) expect((yield* transfer)?.phase).toBe("active");
        yield* (rollback ? dst : src).settleManager;
        const before = yield* ownership;
        const rejected = rollback
          ? yield* Effect.flip(src.manage("rollback"))
          : yield* Effect.flip(transfer);
        expect(rejected.detail).toMatch(/settled linked manager/i);
        expect(yield* ownership).toEqual(before);
      }),
    ),
  );
  it.live(`verifies settled manager forwarding on ${direction} without waking it`, () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { src, dst, guest, transfer, ownership } = yield* scenario(false, true);
        const rollback = direction === "rollback";
        if (rollback) expect((yield* transfer)?.phase).toBe("active");
        const owner = rollback ? dst : src;
        expect(yield* owner.settleManager).toMatchObject({ threadId: manager, settled: true });
        expect(
          yield* guest.sql`SELECT stream_id FROM orchestration_events
          WHERE event_type='thread.settled'`,
        ).toEqual([{ stream_id: manager }]);
        const before = yield* ownership;
        expect(before.source.status?.ownerId).toBe(rollback ? dst.machine : "local");
        expect(before.source.fences).toHaveLength(rollback ? 1 : 0);
        expect(before.source.routes).toHaveLength(rollback ? 1 : 0);
        expect(before.destination.fences).toEqual([]);
        expect((rollback ? before.destination : before.source).records).toMatchObject([
          { threadId: manager, manager: true, state: "settled" },
        ]);
        const events = guest.sql`SELECT sequence FROM orchestration_events WHERE stream_id=${manager}`;
        const original = yield* events;
        if (!rollback) {
          expect((yield* transfer)?.phase).toBe("active");
          expect((yield* ownership).source.routes).toMatchObject([
            { thread_id: manager, worker_id: guest.machine },
          ]);
          expect(
            yield* guest.sql`SELECT * FROM worker_return_routes WHERE thread_id=${manager}`,
          ).toMatchObject([
            {
              origin: src.machine,
              destination: dst.machine,
              home: "old-project",
              target: "new-project",
            },
          ]);
          expect(Option.getOrThrow(yield* dst.store.get(manager)).state).toBe("settled");
        }
        expect((yield* src.manage("rollback")).coordinatorMove?.phase).toBe("rolled-back");
        expect(Option.getOrThrow(yield* src.store.get(manager)).state).toBe("settled");
        expect(yield* dst.store.listForMove).toEqual([]);
        expect(yield* events).toEqual(original);
      }),
    ),
  );
}

for (const [problem, id, change, reason] of [
  [
    "split return origin",
    child,
    { placementOrigin: { machineId: "origin", projectId: "other" } },
    /former home/,
  ],
  ["wrong creator", manager, { creatorThreadId: "other" }, /return route|creator/],
  [
    "held manager",
    manager,
    { waitId: "pending-handoff" },
    /linked worker manager needs a completed turn/,
  ],
  ["nested manager", child, { manager: true }, /return route|manager/],
] as const) {
  it.live(`blocks linked manager transfer with ${problem}`, () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { src, transfer, ownership } = yield* scenario();
        yield* src.store.update(id, (record) => ({ ...record, ...change }));
        const before = yield* ownership;
        expect((yield* Effect.flip(transfer)).detail).toMatch(reason);
        expect(yield* ownership).toEqual(before);
      }),
    ),
  );
}

it.live("rejects a settled manager after its grant is revoked", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { src, guest, ownership, transfer } = yield* scenario(false);
      yield* src.settleManager;
      yield* guest.fixture.dispatch({
        type: "thread.unpin",
        threadId: manager,
        commandId: CommandId.make("revoke"),
      });
      const before = yield* ownership;
      expect((yield* Effect.flip(transfer)).detail).toMatch(/grant|manager/);
      expect(yield* ownership).toEqual(before);
    }),
  ),
);

for (const startReceipt of [true, false]) {
  it.live(
    startReceipt
      ? "rejects an empty worker with a conflicting start receipt"
      : "retains an unstarted create as inert history through move and rollback",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { src, dst, guest, transfer, ownership } = yield* scenario(false);
          const id = ThreadId.make("empty");
          const projectId = ProjectId.make("worker-project");
          const suffix = coordinator + ":unstarted";
          const createdAt = yield* guest.fixture.now;
          yield* guest.fixture.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cp-agent-create:" + suffix),
            threadId: id,
            projectId,
            title: id,
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdAt,
          });
          const record = makeRecord({
            threadId: id,
            homeProjectId: "old-project",
            peerProjectId: projectId,
            machineId: guest.machine,
            creatorThreadId: coordinator,
            state: "pending",
            createAttempted: true,
            firstMessageId: "cp-agent-message:" + suffix,
            createdAt: "2026-01-01T00:00:00.123Z",
          });
          yield* src.store.put(record);
          yield* Effect.flip(transfer);
          yield* guest.fixture.dispatch({
            type: "thread.settle",
            threadId: id,
            // Use a command ID collision to produce a durable receipt without a turn.
            commandId: CommandId.make(startReceipt ? "cp-agent-start:" + suffix : "settle-empty"),
          });
          if (startReceipt) {
            const before = yield* ownership;
            expect((yield* Effect.flip(transfer)).detail).toMatch(/start receipts/);
            expect(yield* ownership).toEqual(before);
            return;
          }
          for (const change of [
            { firstMessageId: record.firstMessageId + "x" },
            { peerCreatedAt: "wrong" },
            { stoppingAt: createdAt },
            { firstMessageAccepted: true },
          ]) {
            yield* src.store.put({ ...record, ...change });
            const before = yield* ownership;
            yield* Effect.flip(transfer);
            expect(yield* ownership).toEqual(before);
          }
          yield* src.store.put(record);
          expect((yield* transfer)?.phase).toBe("active");
          const inert = {
            threadId: id,
            state: "lost",
            unstartedMove: true,
            firstMessageId: record.firstMessageId,
          };
          expect(Option.getOrThrow(yield* dst.store.get(id))).toMatchObject(inert);
          yield* (yield* dst.bridge).pollOnce;
          expect((yield* src.manage("rollback")).coordinatorMove?.phase).toBe("rolled-back");
          expect(Option.getOrThrow(yield* src.store.get(id))).toMatchObject(inert);
          expect(
            yield* guest.sql`SELECT event_type FROM orchestration_events WHERE stream_id=${id} ORDER BY sequence`,
          ).toEqual([{ event_type: "thread.created" }, { event_type: "thread.settled" }]);
          expect(
            yield* guest.sql`SELECT * FROM worker_return_routes WHERE thread_id=${id}`,
          ).toEqual([]);
        }),
      ),
  );
}

it.live("does not overwrite another placement's manager return route", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { src, guest, ownership, transfer } = yield* scenario(false);
      yield* src.settleManager;
      yield* guest.sql`INSERT INTO worker_return_routes
      (thread_id,worker_project,origin,home,destination,target,move_id)
      VALUES (${manager},'worker-project','origin','unrelated','target','other','previous')`;
      const before = yield* ownership;
      expect((yield* Effect.flip(transfer)).detail).toMatch(/different placement/);
      expect(yield* ownership).toEqual(before);
      expect(yield* guest.sql`SELECT move_id FROM worker_return_routes`).toEqual([
        { move_id: "previous" },
      ]);
    }),
  ),
);

it.live(
  "keeps a settled manager's completed child held without installing an active child route",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { src, dst, guest, transfer, ownership } = yield* scenario(true, true);
        const original = Option.getOrThrow(yield* src.store.get(child));
        yield* src.store.remove(child);
        yield* src.settleManager;
        const held = {
          ...original,
          waitId: child + ":1234",
          firstMessageId: "cp-agent-message:" + manager + ":" + child,
          createdAt: "2026-01-01T00:00:00.123Z",
        };
        yield* src.store.put(held);
        const before = yield* ownership;
        yield* Effect.flip(transfer);
        expect(yield* ownership).toEqual(before);
        yield* guest.fixture.dispatch({
          type: "thread.settle",
          threadId: child,
          commandId: CommandId.make("settle-child"),
        });
        const events = guest.sql`SELECT sequence FROM orchestration_events WHERE stream_id IN (${manager},${child}) ORDER BY sequence`;
        const history = yield* events;
        expect((yield* transfer)?.phase).toBe("active");
        expect((yield* ownership).source.routes).toMatchObject([{ thread_id: manager }]);
        expect(yield* guest.sql`SELECT thread_id FROM worker_return_routes`).toEqual([
          { thread_id: manager },
        ]);
        const preserved = { state: "open", waitId: held.waitId, preservedMoveWaitId: held.waitId };
        expect(Option.getOrThrow(yield* dst.store.get(child))).toMatchObject(preserved);
        expect((yield* src.manage("rollback")).coordinatorMove?.phase).toBe("rolled-back");
        expect(Option.getOrThrow(yield* src.store.get(child))).toMatchObject(preserved);
        expect(yield* events).toEqual(history);
      }),
    ),
);
