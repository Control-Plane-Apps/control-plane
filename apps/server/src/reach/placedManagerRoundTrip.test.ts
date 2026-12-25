import { PlacedManagerAuthority } from "../mcp/toolkits/agents/placedManagerAuthority.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  OrchestrationCommand,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
} from "@cp/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { admissionLayer } from "../agentMachines/admission.ts";
import { PeerError } from "../agentMachines/AgentMachineClient.ts";
import { AgentMachines, type AgentMachinesShape } from "../agentMachines/AgentMachines.ts";
import { makeRemoteAgentBridge } from "../agentMachines/RemoteAgentBridge.ts";
import { RemoteAgents, RemoteAgentsLive } from "../agentMachines/RemoteAgents.ts";
import { failedSendId } from "../orchestration/resultHandover.ts";
import { RemoteAgentStore, RemoteAgentStoreLive } from "../agentMachines/RemoteAgentStore.ts";
import { verifiedRemoteManager } from "../agentMachines/remoteManager.ts";
import {
  fixtureCapacityHost,
  makeFakePeer,
  RemoteAgentsLocalOnly,
  TEST_NOW,
} from "../agentMachines/testFixtures.ts";
import { ServerConfig } from "../config.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { McpInvocationContext } from "../mcp/McpInvocationContext.ts";
import { ThreadsToolkitHandlers } from "../mcp/toolkits/threads/handlers.ts";
import {
  AgentMessageResult,
  AgentPeersResult,
  ThreadSendResult,
  ThreadsToolkit,
} from "../mcp/toolkits/threads/tools.ts";
import { AgentCreateLock } from "../mcp/toolkits/agents/placedManagerAuthority.ts";
import { AgentsToolkitHandlers } from "../mcp/toolkits/agents/handlers.ts";
import {
  AgentCreateResult,
  AgentListResult,
  AgentStopResult,
  AgentsToolkit,
} from "../mcp/toolkits/agents/tools.ts";
import {
  agentCreateIds,
  agentPushId,
  assignmentAnswer,
  resumeAssignment,
} from "../orchestration/agentProtocol.ts";
import * as AgentCompletionReactor from "../orchestration/AgentCompletionReactor.ts";
import { AgentLineage } from "../orchestration/agentLineage.ts";
import { OrchestrationEngineLive } from "../orchestration/Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "../orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../orchestration/Layers/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ThreadBackgroundLiveness from "../orchestration/ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../orchestration/ThreadPlanProgress.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { ProjectionProjectRepositoryLive } from "../persistence/Layers/ProjectionProjects.ts";
import { ProjectionThreadMessageRepositoryLive } from "../persistence/Layers/ProjectionThreadMessages.ts";
import { ProjectionTurnRepositoryLive } from "../persistence/Layers/ProjectionTurns.ts";
import { makeSqlitePersistenceLive } from "../persistence/Layers/Sqlite.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { makeProviderRegistryLayer } from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makePlacedAgentPeerHost } from "./placedAgentPeers.ts";
import { AgentCreateLockLive, makePlacedManagerRpc } from "./placedManagerHost.ts";
import { PlacedManagerRpc } from "./placedManagerProtocol.ts";
import { Reach, ReachError, type ReachShape, unlinkedReach } from "./Reach.ts";

const decodeCommand = Schema.decodeUnknownEffect(OrchestrationCommand);

const homeId = ProjectId.make("home-project");
const peerId = ProjectId.make("peer-project");
const coordinator = ThreadId.make("coordinator");
const codex = ProviderInstanceId.make("codex");

const server = (dir: string, machine: string) =>
  Layer.mergeAll(
    OrchestrationEngineLive.pipe(
      Layer.provideMerge(admissionLayer.pipe(Layer.provide(fixtureCapacityHost))),
      Layer.provideMerge(OrchestrationProjectionSnapshotQueryLive),
      Layer.provide(OrchestrationProjectionPipelineLive),
      Layer.provide(ThreadBackgroundLiveness.layer),
      Layer.provide(ThreadPlanProgress.layer),
      Layer.provide(OrchestrationEventStoreLive),
      Layer.provide(OrchestrationCommandReceiptRepositoryLive),
      Layer.provide(RepositoryIdentityResolver.layer),
    ),
    ProjectionProjectRepositoryLive,
    ProjectionThreadMessageRepositoryLive,
    ProjectionTurnRepositoryLive,
    AgentLineage.layer,
    AgentCreateLockLive,
    makeProviderRegistryLayer([
      {
        instanceId: codex,
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        installed: true,
        version: "1",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: TEST_NOW,
        models: [{ slug: "gpt-5.4", name: "Test", isCustom: false, capabilities: null }],
        slashCommands: [],
        skills: [],
      },
    ]),
    ServerSettings.layerTest(),
  ).pipe(
    Layer.provideMerge(
      Layer.mock(ServerEnvironment)({
        getEnvironmentId: Effect.succeed(EnvironmentId.make(machine)),
        getDescriptor: Effect.succeed({ label: machine } as never),
      }),
    ),
    Layer.provideMerge(RemoteAgentStoreLive),
    Layer.provideMerge(makeSqlitePersistenceLive(`${dir}/${machine}.sqlite`)),
    Layer.provide(ServerConfig.layerTest(dir, `${dir}/${machine}`)),
    Layer.provideMerge(NodeServices.layer),
  );

const toolsFor = Effect.fn("toolsFor")(function* (machine: string, threadId: ThreadId) {
  const threads = yield* ThreadsToolkit.pipe(Effect.provide(ThreadsToolkitHandlers));
  const toolkit = yield* AgentsToolkit.pipe(Effect.provide(AgentsToolkitHandlers));
  const run = <S extends Schema.ConstraintDecoder<unknown>, E, R>(
    handled: Effect.Effect<Stream.Stream<{ readonly result: unknown }, E, R>, E, R>,
    schema: S,
  ) =>
    handled.pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((rows) => Schema.decodeUnknownSync(schema)(rows.at(-1)!.result)),
      Effect.provideService(McpInvocationContext, {
        environmentId: EnvironmentId.make(machine),
        providerInstanceId: codex,
        providerSessionId: "synthetic",
        capabilities: new Set(["agents"] as const),
        issuedAt: 1,
        threadId,
      }),
    );
  return {
    create: (input: Parameters<typeof toolkit.handle<"cp_agent_create">>[1]) =>
      run(toolkit.handle("cp_agent_create", input), AgentCreateResult),
    send: (input: Parameters<typeof threads.handle<"cp_thread_send">>[1]) =>
      run(threads.handle("cp_thread_send", input), ThreadSendResult),
    message: (input: Parameters<typeof threads.handle<"cp_agent_message">>[1]) =>
      run(threads.handle("cp_agent_message", input), AgentMessageResult),
    peers: () => run(threads.handle("cp_agent_peers", {}), AgentPeersResult),
    list: () => run(toolkit.handle("cp_agent_list", {}), AgentListResult),
    stop: (agent: ThreadId, archive = false) =>
      run(toolkit.handle("cp_agent_stop", { agent, archive }), AgentStopResult),
  };
});

const connect = Effect.fn("connect")(function* (
  dir: string,
  options?: {
    readonly peer: Context.Context<Layer.Success<ReturnType<typeof server>>>;
    readonly requestPrefix: string;
    readonly beforeReceive?: Effect.Effect<void>;
  },
) {
  const peer = options?.peer ?? (yield* Layer.build(Layer.fresh(server(dir, "peer"))));
  const peerEngine = Context.get(peer, OrchestrationEngineService);
  const peerQuery = Context.get(peer, ProjectionSnapshotQuery);
  // Both command queues and projections are real. Simulate the link and its capability check.
  const capabilities = { remoteManagerV1: true, returnLink: true, shellExtras: true };
  const dispatched: string[] = [];
  const refusals: PeerError[] = [];
  // Runs once on the peer, after the home's checks and before the peer admits the next turn.
  // With `loseReply`, the peer admits that turn and its answer never comes back.
  const race: { next?: Effect.Effect<void, PeerError>; loseReply?: boolean } = {};
  // Reads that get no answer. "worker" fails only after the manager itself was checked.
  // "old" is a machine from before archived threads could be read. "missing" answers without the
  // threads in `hidden`, for example while its Project moves.
  const silent: {
    read?: "manager" | "worker" | "history" | "home" | "answer" | "peer answer" | "old" | "missing";
    hidden?: ThreadId;
    /** A thread whose session and latest turn are gone, as after a reset. */
    reset?: ThreadId;
    shells: number;
  } = {
    shells: 0,
  };
  const timeout = new PeerError({
    kind: "timeout",
    detail: "The linked machine did not answer in time.",
  });
  const machines: AgentMachinesShape = {
    ...makeFakePeer({ machineId: "peer" }).service,
    shell: () =>
      Effect.suspend(() =>
        silent.read === "manager" || (silent.read === "worker" && ++silent.shells > 1)
          ? Effect.fail(timeout)
          : peerQuery.getShellSnapshot().pipe(
              Effect.orDie,
              // An older machine sends only the original snapshot fields.
              Effect.map((shell) =>
                capabilities.shellExtras
                  ? shell
                  : {
                      snapshotSequence: shell.snapshotSequence,
                      projects: shell.projects,
                      threads: shell.threads,
                      updatedAt: shell.updatedAt,
                    },
              ),
              Effect.map((shell) =>
                silent.read === "missing"
                  ? { ...shell, threads: shell.threads.filter((t) => t.id !== silent.hidden) }
                  : shell,
              ),
              Effect.map((shell) => ({
                ...shell,
                threads: shell.threads.map((t) =>
                  t.id === silent.reset ? { ...t, session: null, latestTurn: null } : t,
                ),
              })),
            ),
      ),
    thread: (_machine, threadId, turnLimit, beforeCursor, decisionRequest, includeArchived) =>
      Effect.suspend(() =>
        silent.read === "history"
          ? Effect.fail(timeout)
          : silent.read === "missing" && threadId === silent.hidden
            ? Effect.succeed(Option.none())
            : peerQuery
                .getThreadDetailSnapshot(ThreadId.make(threadId), {
                  turnLimit: turnLimit ?? 16,
                  agentTurns: true,
                  ...(beforeCursor ? { beforeCursor } : {}),
                  ...(decisionRequest ? { decisionRequest } : {}),
                  ...(includeArchived && silent.read !== "old" ? { includeArchived } : {}),
                })
                .pipe(Effect.orDie),
      ),
    placementInputs: () =>
      Effect.succeed({
        settings: {
          mode: "balanced" as const,
          localPreference: 50,
          allowLocalFallback: true,
          singleMachineId: null,
          machines: {
            peer: { label: "Peer", baseUrl: "https://peer.invalid", enabled: true, preference: 50 },
          },
        },
        localOnly: false,
        candidates: ["local", "peer"].map((id) => ({
          id,
          label: id === "local" ? "Home" : "Peer",
          ineligibleReason: null,
          capacity: {
            environmentId: id,
            machine: id,
            execution: { worker: true, manager: true, standing: true },
            managerCapable: true,
            expiresAt: 15000,
            headroom: 10,
          },
        })),
        peerProjectIds: new Map([["peer", peerId]]),
      }),
    dispatch: (machine, command, _estimate, manager) =>
      Effect.gen(function* () {
        expect(machine).toBe("peer");
        dispatched.push(command.type);
        const refusal = refusals.shift();
        if (refusal) return yield* refusal;
        if (manager && !capabilities.remoteManagerV1)
          return yield* new PeerError({ kind: "incompatible", detail: "Update Control Plane" });
        const decoded = yield* decodeCommand(command).pipe(Effect.orDie);
        const late = race.next;
        if (late && command.type === "thread.turn.start") {
          delete race.next;
          // The user stops it, so the caller's own authority does not apply.
          yield* late.pipe(
            Effect.updateContext((context: Context.Context<never>) =>
              Context.omit(PlacedManagerAuthority)(
                context as Context.Context<PlacedManagerAuthority>,
              ),
            ),
          );
        }
        const accepted = yield* peerEngine
          .dispatch(decoded, manager ? { remoteManager: manager } : {})
          .pipe(
            // The home's authority never crosses the link. Both servers share this process.
            Effect.updateContext((context: Context.Context<never>) =>
              Context.omit(PlacedManagerAuthority)(
                context as Context.Context<PlacedManagerAuthority>,
              ),
            ),
            // The peer answers a deferral as one that committed nothing.
            Effect.catchTag("AgentCapacityDeferred", (error) =>
              Effect.fail(new PeerError({ kind: "deferred", detail: error.detail })),
            ),
            Effect.catchIf((error) => error._tag !== "PeerError", Effect.die),
          );
        if (race.loseReply && command.type === "thread.turn.start") {
          race.loseReply = false;
          // Nothing else gets through until the test brings the link back.
          silent.read = "manager";
          return yield* timeout;
        }
        return accepted;
      }),
  };
  const remote = yield* Layer.build(
    RemoteAgentsLive.pipe(Layer.provideMerge(Layer.succeed(AgentMachines, machines))),
  );
  const legacyHost = yield* makePlacedAgentPeerHost.pipe(Effect.provide(remote));
  const host = yield* Effect.gen(function* () {
    const rpc = yield* makePlacedManagerRpc;
    return yield* makePlacedAgentPeerHost.pipe(Effect.provideService(PlacedManagerRpc, rpc));
  }).pipe(Effect.provide(remote));
  let calls = 0;
  let supportsManage = true;
  const reach: ReachShape = {
    ...unlinkedReach,
    machines: Effect.sync(() =>
      capabilities.returnLink ? [{ id: "home", label: "Home" }] : [{ id: "other", label: "Other" }],
    ),
    call: (machine, op, input, caller, result) =>
      Effect.gen(function* () {
        expect(machine.id).toBe("home");
        expect(op).toBe("agent.peers");
        if (silent.read === "home")
          return yield* new ReachError({
            kind: "timeout",
            machineId: machine.id,
            machineLabel: machine.label,
            detail: `${machine.label} did not answer in time.`,
          });
        const receive = supportsManage ? host : legacyHost;
        if (options?.beforeReceive) yield* options.beforeReceive;
        const response = yield* receive({
          op,
          requestId: `${options?.requestPrefix ?? "manager"}-${++calls}`,
          caller: { ...caller, environmentId: "peer", label: "Peer" },
          input,
        }).pipe(
          Effect.mapError(
            (cause) =>
              new ReachError({
                kind: "refused",
                machineId: machine.id,
                machineLabel: machine.label,
                detail: cause.message,
                ...("unsent" in cause && cause.unsent === true ? { unsent: true } : {}),
              }),
          ),
        );
        // The home finished the request, but its answer never came back.
        const { action } = input as { action?: string };
        if (silent.read === "answer" || (silent.read === "peer answer" && action === "answer"))
          return yield* new ReachError({
            kind: "offline",
            machineId: machine.id,
            machineLabel: machine.label,
            detail: `The connection to ${machine.label} dropped before it answered. It is unknown whether the message arrived.`,
          });
        // A home from before answers between agents does not list them.
        const { answers: _, ...older } = response as Record<string, unknown>;
        return yield* Schema.decodeUnknownEffect(result)(
          silent.read === "old" ? older : response,
        ).pipe(Effect.orDie);
      }),
  };
  const destination = yield* Layer.build(
    Layer.mergeAll(Layer.succeedContext(peer), RemoteAgentsLocalOnly, Layer.succeed(Reach, reach)),
  );
  return {
    peerEngine,
    peerQuery,
    capabilities,
    dispatched,
    refusals,
    race,
    silent,
    calls: () => calls,
    disableManagerRpc: () => {
      supportsManage = false;
    },
    grant: (id: ThreadId) => verifiedRemoteManager(Context.get(peer, SqlClient.SqlClient), id),
    home: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provide(effect, remote),
    destination: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provide(effect, destination),
  };
});

const initializeHome = Effect.fn("initializeHome")(function* (dir: string) {
  const createProject = (projectId: ProjectId) => ({
    type: "project.create" as const,
    commandId: CommandId.make("create-" + projectId),
    projectId,
    title: "Demo",
    workspaceRoot: dir,
    createdAt: TEST_NOW,
  });
  const engine = yield* OrchestrationEngineService;
  yield* engine.dispatch(createProject(homeId));
  yield* engine.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create-coordinator"),
    projectId: homeId,
    threadId: coordinator,
    title: "Coordinator",
    modelSelection: { instanceId: codex, model: "gpt-5.4" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdAt: TEST_NOW,
  });
  yield* engine.dispatch({
    type: "project.meta.update",
    commandId: CommandId.make("mark-coordinator"),
    projectId: homeId,
    assistant: { coordinatorThreadId: coordinator },
  });
  return createProject;
});

it.effect("a placed manager delegates and stops only its home children across a peer restart", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "placed-manager-" });
    const homeRoot = `${dir}/home-workspace`;
    const peerRoot = `${dir}/peer-workspace`;
    yield* fs.makeDirectory(homeRoot);
    yield* fs.makeDirectory(peerRoot);
    const home = yield* Layer.build(server(dir, "home"));
    yield* Effect.gen(function* () {
      const snapshots = yield* ProjectionSnapshotQuery;
      const lineage = yield* AgentLineage;
      const records = yield* RemoteAgentStore;
      const sql = yield* SqlClient.SqlClient;
      const createProject = yield* initializeHome(homeRoot);
      const assignment = {
        title: "manager: Review",
        message: "Delegate the review",
        machine: "peer",
        manager: true,
      };
      const { manager, child, sibling } = yield* Effect.scoped(
        Effect.gen(function* () {
          const link = yield* connect(dir);
          yield* link.peerEngine.dispatch({ ...createProject(peerId), workspaceRoot: peerRoot });
          const owner = yield* link.home(toolsFor("home", coordinator));
          link.capabilities.remoteManagerV1 = false;
          yield* Effect.flip(link.home(owner.create(assignment)));
          expect(link.dispatched).toEqual(["thread.create"]);
          expect((yield* link.peerQuery.getShellSnapshot()).threads).toEqual([]);
          expect((yield* snapshots.getShellSnapshot()).threads.map((t) => t.id)).toEqual([
            coordinator,
          ]);

          link.capabilities.remoteManagerV1 = true;
          const { threadId: manager } = yield* link.home(owner.create(assignment));
          expect(yield* link.grant(manager)).toEqual({
            machineId: "home",
            projectId: homeId,
            creatorThreadId: coordinator,
          });
          expect(Option.getOrThrow(yield* records.get(manager))).toMatchObject({
            manager: true,
            machineId: "peer",
            state: "open",
          });
          const { threadId: sibling } = yield* link.home(
            owner.create({ title: "Independent", message: "Check totals", machine: "local" }),
          );
          yield* link.peerEngine.dispatch({
            type: "thread.message.user.append",
            threadId: manager,
            commandId: CommandId.make("follow-up"),
            createdAt: TEST_NOW,
            message: {
              messageId: MessageId.make("cp-remote-send:manager:follow-up"),
              text: "Resume the review",
              attachments: [],
              source: { kind: "agent", threadId: coordinator, threadTitle: "Coordinator" },
            },
          });
          expect(yield* link.grant(manager)).toMatchObject({ creatorThreadId: coordinator });
          const client = yield* link.destination(toolsFor("peer", manager));
          link.capabilities.returnLink = false;
          for (const denied of [
            yield* Effect.flip(link.destination(client.list())),
            yield* Effect.flip(
              link.destination(client.create({ title: "Reviewer", message: "Review changes" })),
            ),
          ]) {
            expect(denied.message).toContain("no return link to the manager's home (home)");
          }
          expect(link.calls()).toBe(0);
          link.capabilities.returnLink = true;
          const { threadId: child } = yield* link.destination(
            client.create({ title: "Reviewer", message: "Review changes", machine: "local" }),
          );
          expect(link.calls()).toBe(1);
          expect(yield* lineage.creatorOf(child)).toBe(manager);
          expect(yield* lineage.creatorOf(sibling)).toBe(coordinator);
          const detail = Option.getOrThrow(yield* snapshots.getThreadDetailSnapshot(child));
          expect(detail.thread).toMatchObject({
            projectId: homeId,
            pinnedAt: null,
            messages: [
              {
                text: "Review changes",
                source: { kind: "agent", threadId: manager, replyTo: manager },
              },
            ],
          });
          expect((yield* link.peerQuery.getShellSnapshot()).threads.map((t) => t.id)).toEqual([
            manager,
          ]);
          // A home without the management RPC must not cause a local retry on the peer.
          link.disableManagerRpc();
          yield* Effect.flip(
            link.destination(client.create({ title: "Unsupported", message: "Review" })),
          );
          expect(link.calls()).toBe(2);
          expect((yield* link.peerQuery.getShellSnapshot()).threads).toHaveLength(1);
          expect((yield* snapshots.getShellSnapshot()).threads).toHaveLength(3);
          return { manager, child, sibling };
        }),
      );

      // Close the destination engine and SQLite connection before reopening the same file.
      const link = yield* connect(dir);
      const client = yield* link.destination(toolsFor("peer", manager));
      expect((yield* link.destination(client.peers())).self.role).toBe("standing");
      expect((yield* link.destination(client.list())).agents).toMatchObject([{ threadId: child }]);
      yield* Effect.flip(link.destination(client.stop(sibling)));
      yield* Effect.flip(link.destination(client.create(assignment)));
      expect(yield* link.destination(client.stop(child))).toMatchObject({
        threadId: child,
        stopped: true,
      });
      expect(
        yield* sql`
        SELECT stream_id, event_type FROM orchestration_events
        WHERE event_type IN ('thread.turn-interrupt-requested', 'thread.session-stop-requested')
        ORDER BY sequence
      `,
      ).toEqual([
        { stream_id: child, event_type: "thread.turn-interrupt-requested" },
        { stream_id: child, event_type: "thread.session-stop-requested" },
      ]);

      // A still-pinned destination cannot use a revoked home grant.
      const active = Option.getOrThrow(yield* records.get(manager));
      yield* records.put({ ...active, manager: false });
      expect((yield* link.destination(client.peers())).self.role).toBe("agent");
      const sent = link.calls();
      yield* Effect.flip(link.destination(client.list()));
      expect(link.calls()).toBe(sent + 1);
      yield* records.put(active);

      // Re-pinning manually must not restore the original destination grant.
      for (const type of ["thread.unpin", "thread.pin"] as const) {
        yield* link.peerEngine.dispatch({
          type,
          threadId: manager,
          commandId: CommandId.make(type),
        });
      }
      expect(yield* link.grant(manager)).toBeNull();
      yield* Effect.flip(link.destination(client.create({ title: "Denied", message: "Review" })));
      expect(link.calls()).toBe(sent + 1);
      expect((yield* link.peerQuery.getShellSnapshot()).threads.map((t) => t.id)).toEqual([
        manager,
      ]);
      expect((yield* snapshots.getShellSnapshot()).threads).toHaveLength(3);
    }).pipe(Effect.provide(home));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("deduplicates one placed manager request across two handlers and a full restart", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "manager-create-race-" });
    const homeRoot = `${dir}/home-workspace`;
    const peerRoot = `${dir}/peer-workspace`;
    yield* fs.makeDirectory(homeRoot);
    yield* fs.makeDirectory(peerRoot);
    // The surrounding home layer already memoized its engine and repositories.
    // Build a fresh graph per peer boot, then share that peer between both callers.
    const openPeer = () => Layer.build(Layer.fresh(server(dir, "peer")));
    const request = {
      title: "Review",
      message: "Check totals",
      machine: "local",
      clientRequestId: "totals-review",
    };
    const attempts: string[] = [];
    const observeDispatch = Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const { lock } = yield* AgentCreateLock;
      return OrchestrationEngineService.of({
        ...engine,
        dispatch: (command, options) =>
          Effect.gen(function* () {
            // Count attempts before the engine can replay a receipt for a duplicate command.
            attempts.push(command.type);
            expect(yield* lock.withPermitsIfAvailable(1)(Effect.void)).toEqual(Option.none());
            return yield* engine.dispatch(command, options);
          }),
      });
    });
    const receipts = (child: ThreadId) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql`
          SELECT command_id, status, result_sequence FROM orchestration_command_receipts
          WHERE aggregate_kind = 'thread' AND aggregate_id = ${child}
          ORDER BY result_sequence
        `;
      });

    const { manager, child, accepted } = yield* Effect.scoped(
      Effect.gen(function* () {
        const createProject = yield* initializeHome(homeRoot);
        const peer = yield* openPeer();
        yield* Context.get(peer, OrchestrationEngineService).dispatch({
          ...createProject(peerId),
          workspaceRoot: peerRoot,
        });
        const peerQuery = Context.get(peer, ProjectionSnapshotQuery);
        expect((yield* peerQuery.getShellSnapshot()).projects).toMatchObject([
          { id: peerId, workspaceRoot: peerRoot },
        ]);
        const snapshots = yield* ProjectionSnapshotQuery;
        expect((yield* snapshots.getShellSnapshot()).projects).toMatchObject([
          { id: homeId, workspaceRoot: homeRoot },
        ]);
        const placement = yield* connect(dir, { peer, requestPrefix: "placement" });
        const owner = yield* placement.home(toolsFor("home", coordinator));
        const { threadId: manager } = yield* placement.home(
          owner.create({
            title: "Review manager",
            message: "Delegate the review",
            machine: "peer",
            manager: true,
            standing: true,
          }),
        );
        expect(yield* placement.grant(manager)).toMatchObject({ creatorThreadId: coordinator });
        const { threadId: standing } = yield* placement.home(
          owner.create({ title: "Pinned", message: "Inspect", machine: "local", standing: true }),
        );
        expect(
          Option.getOrThrow(yield* snapshots.getThreadShellById(standing)).pinnedAt,
        ).toBeTruthy();
        const records = yield* RemoteAgentStore;
        expect(yield* records.get(standing)).toEqual(Option.none());

        // Each connection builds its own toolkit and home RPC against the same home services.
        // Hold both requests at the transport boundary until both clients have verified the grant.
        const ready = yield* Deferred.make<void>();
        let arrivals = 0;
        const beforeReceive = Effect.gen(function* () {
          if (++arrivals === 2) yield* Deferred.succeed(ready, undefined);
          yield* Deferred.await(ready);
        });
        const observed = yield* observeDispatch;
        const submit = (requestPrefix: string) =>
          Effect.gen(function* () {
            const link = yield* connect(dir, { peer, requestPrefix, beforeReceive }).pipe(
              Effect.provideService(OrchestrationEngineService, observed),
            );
            const client = yield* link.destination(toolsFor("peer", manager));
            return yield* link.destination(client.create(request));
          });
        const [first, second] = yield* Effect.all([submit("first"), submit("second")], {
          concurrency: 2,
        });
        expect(arrivals).toBe(2);
        expect(first.threadId).toBe(second.threadId);
        expect([first, second].filter((result) => result.created)).toHaveLength(1);
        expect(attempts).toEqual(["thread.create", "thread.turn.start"]);
        const child = first.threadId;
        const ids = agentCreateIds(manager, request.clientRequestId);
        const accepted = yield* receipts(child);
        expect(accepted).toMatchObject([
          { command_id: ids.createCommandId, status: "accepted" },
          { command_id: ids.startCommandId, status: "accepted" },
        ]);
        return { manager, child, accepted };
      }).pipe(Effect.provide(server(dir, "home"))),
    );

    // Rebuild both engines, the persisted placement registry and the MCP and Reach handlers.
    yield* Effect.gen(function* () {
      expect(yield* receipts(child)).toEqual(accepted);
      const observed = yield* observeDispatch;
      const peer = yield* openPeer();
      const link = yield* connect(dir, { peer, requestPrefix: "reopened" }).pipe(
        Effect.provideService(OrchestrationEngineService, observed),
      );
      const client = yield* link.destination(toolsFor("peer", manager));
      expect(yield* link.destination(client.create(request))).toMatchObject({
        threadId: child,
        created: false,
      });
      expect(link.calls()).toBe(1);
      expect(attempts).toEqual(["thread.create", "thread.turn.start"]);
      expect(yield* receipts(child)).toEqual(accepted);
      const sql = yield* SqlClient.SqlClient;
      expect(
        yield* sql`
        SELECT event_type FROM orchestration_events
        WHERE stream_id = ${child} AND event_type IN ('thread.created', 'thread.turn-start-requested')
        ORDER BY sequence
      `,
      ).toEqual([{ event_type: "thread.created" }, { event_type: "thread.turn-start-requested" }]);
      const snapshots = yield* ProjectionSnapshotQuery;
      const detail = Option.getOrThrow(yield* snapshots.getThreadDetailSnapshot(child));
      expect(detail.thread.messages).toMatchObject([
        { text: request.message, source: { threadId: manager, replyTo: manager } },
      ]);
    }).pipe(Effect.provide(server(dir, "home")));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a duplicate waiter sees a committed local Stop before the session projection", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "local-waiter-" });
    yield* Effect.gen(function* () {
      yield* initializeHome(dir);
      const engine = yield* OrchestrationEngineService;
      const link = yield* connect(dir);
      const attempts: string[] = [];
      const observed = OrchestrationEngineService.of({
        ...engine,
        dispatch: (command, options) =>
          Effect.gen(function* () {
            attempts.push(command.type);
            const receipt = yield* engine.dispatch(command, options);
            if (command.type === "thread.turn.start")
              yield* engine.dispatch({
                type: "thread.session.stop",
                commandId: CommandId.make("stop-before-receipt"),
                threadId: command.threadId,
                createdAt: TEST_NOW,
              });
            return receipt;
          }),
      });
      const client = yield* link
        .home(toolsFor("home", coordinator))
        .pipe(Effect.provideService(OrchestrationEngineService, observed));
      const submit = link
        .home(
          client.create({
            title: "Review",
            message: "Check totals",
            machine: "local",
            clientRequestId: "local-stop",
          }),
        )
        .pipe(Effect.result);
      const results = yield* Effect.all([submit, submit], { concurrency: 2 });
      expect(results).toContainEqual(
        expect.objectContaining({
          success: expect.objectContaining({ created: true }),
        }),
      );
      expect(results).toContainEqual(
        expect.objectContaining({
          failure: expect.objectContaining({ detail: expect.stringContaining("stopped") }),
        }),
      );
      expect(attempts).toEqual(["thread.create", "thread.turn.start"]);
    }).pipe(Effect.provide(server(dir, "home")));
  }).pipe(Effect.provide(NodeServices.layer)),
);

/** A placed manager is on its turn for one worker's collected result, with the worker in `state`. */
const reportedWorker = Effect.fn("reportedWorker")(function* (
  link: Effect.Success<ReturnType<typeof connect>>,
  createProject: Effect.Success<ReturnType<typeof initializeHome>>,
  { relay, linked, state }: { relay: boolean; linked: boolean; state: string },
) {
  yield* link.peerEngine.dispatch(createProject(peerId));
  const owner = yield* link.home(toolsFor("home", coordinator));
  const { threadId: manager } = yield* link.home(
    owner.create({
      title: "manager: Review",
      message: "Delegate review",
      machine: "peer",
      manager: true,
    }),
  );
  const client = yield* link.destination(toolsFor("peer", manager));
  const { threadId: child } = yield* link.destination(
    client.create({
      title: "Writer",
      message: "Correct the draft",
      machine: linked ? "peer" : "local",
    }),
  );
  const query = linked ? link.peerQuery : yield* ProjectionSnapshotQuery;
  const assignment = Option.getOrThrow(yield* query.getThreadDetailSnapshot(child)).thread
    .messages[0]!.id;
  const engine = yield* OrchestrationEngineService;
  let changes = 0;
  const session = (threadId: ThreadId, turn: string | null, idle: "ready" | "stopped" = "ready") =>
    (threadId === manager || linked ? link.peerEngine : engine).dispatch({
      type: "thread.session.set",
      threadId,
      commandId: CommandId.make(`${threadId}:session:${++changes}`),
      createdAt: TEST_NOW,
      session: {
        threadId,
        status: turn ? "running" : idle,
        providerName: "codex",
        providerInstanceId: codex,
        runtimeMode: "approval-required",
        activeTurnId: turn ? TurnId.make(turn) : null,
        lastError: null,
        updatedAt: TEST_NOW,
      },
    });
  yield* session(child, "draft");
  yield* session(child, null);
  if (state === "settled")
    yield* (linked ? link.peerEngine : engine).dispatch({
      type: "thread.settle",
      commandId: CommandId.make("settle-child"),
      threadId: child,
    });
  if (state === "asleep" || state === "settled") yield* session(child, null, "stopped");
  yield* session(manager, "delegate");
  yield* session(manager, null);
  const push = agentPushId(child, assignment);
  const report = `cp-remote-send:${manager}:result:${encodeURIComponent(push)}`;
  const messageId = MessageId.make(
    relay ? `cp-remote-send:${manager}:peer:${agentPushId(manager, report)}` : report,
  );
  const replyPath = relay ? [manager, child, manager, coordinator] : [manager, child];
  const records = yield* RemoteAgentStore;
  const worker = Option.getOrUndefined(yield* records.get(child));
  const text = relay ? assignmentAnswer("Use the corrected total") : "Review complete";
  yield* records.update(manager, (record) => ({
    ...record,
    resultReceipts: [push],
    resultAssignments: { [push]: { assignment: record.firstMessageId!, child } },
    ...(worker
      ? {
          resultPlacements: {
            [push]: {
              threadId: child,
              machineId: worker.machineId,
              peerProjectId: worker.peerProjectId,
              createdAt: worker.createdAt,
              peerCreatedAt: worker.peerCreatedAt ?? worker.createdAt,
            },
          },
        }
      : {}),
    peerReceipts: relay ? [{ messageId, senderThreadId: coordinator, text }] : [],
    inFlight: {
      messageId,
      replyPath,
      replyTo: coordinator,
      sentAt: TEST_NOW,
      baselineTurnId: "delegate",
      suppressed: false,
    },
  }));
  // The home already collected the worker's result.
  if (worker)
    yield* records.update(child, (record) => ({
      ...record,
      inFlight: null,
      ...(state === "settled" ? { state: "settled", endedAt: TEST_NOW } : {}),
    }));
  yield* link.peerEngine.dispatch({
    type: "thread.turn.start",
    threadId: manager,
    commandId: CommandId.make(messageId),
    message: {
      messageId,
      role: "user",
      text,
      attachments: [],
      source: {
        kind: "agent",
        threadId: relay ? coordinator : child,
        replyPath,
        ...(relay ? { revisionOf: TurnId.make("delegate") } : {}),
      },
    },
    runtimeMode: "approval-required",
    interactionMode: "default",
    createdAt: TEST_NOW,
  });
  yield* session(manager, "answer");
  // The manager's next request already started when it answers the report.
  if (state === "busy" || state === "moved on") yield* session(child, "newer");
  // Its own background work ran another turn, which no message started.
  if (state === "moved on") yield* session(child, null);
  return { manager, child, client, query, records, replyPath, session };
});

/** Runs the clock until the effect is over. */
const overTime = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const running = yield* Effect.forkChild(effect);
    const clock = yield* Effect.forkChild(
      TestClock.adjust("1 second").pipe(Effect.andThen(Effect.yieldNow), Effect.forever),
    );
    return yield* Fiber.join(running).pipe(Effect.ensuring(Fiber.interrupt(clock)));
  });

const outcome = <A, E extends { readonly message: string }, R>(sent: Effect.Effect<A, E, R>) =>
  Effect.match(sent, { onFailure: (error) => error.message, onSuccess: () => "sent" });

// Each case compares the tool's own words, so a regression shows what the manager was told.
for (const linked of [true, false])
  for (const state of ["awake", "asleep", "busy", "moved on"] as const)
    for (const attempt of ["first", "retry", "continue", "follow up", "peer"] as const) {
      // Only an idle linked worker's machine can refuse a turn after the home accepts the call.
      if ((!linked || state === "busy" || state === "moved on") && attempt !== "first") continue;
      it.effect(
        `a placed manager reaches its ${state} ${linked ? "linked" : "home"} worker (${attempt})`,
        () =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const dir = yield* fs.makeTempDirectoryScoped({ prefix: "placed-reach-" });
            yield* Effect.gen(function* () {
              const createProject = yield* initializeHome(dir);
              const link = yield* connect(dir);
              const { child, client, query, records } = yield* reportedWorker(link, createProject, {
                relay: false,
                linked,
                state,
              });
              const message = "Correct the total";
              const send = outcome(
                link.destination(
                  client.send(
                    attempt === "continue"
                      ? { threadId: child, message: resumeAssignment }
                      : attempt === "follow up"
                        ? { threadId: child, message: resumeAssignment, followUp: "review-ready" }
                        : { threadId: child, message },
                  ),
                ),
              );
              if (attempt === "continue") {
                // A bare continuation could rerun finished work, so it needs a recovered delivery.
                expect(yield* send).not.toBe("sent");
                const { firstMessageId } = Option.getOrThrow(yield* records.get(child));
                yield* records.update(child, (record) => ({
                  ...record,
                  ...(firstMessageId ? { recoveredRequestId: firstMessageId } : {}),
                }));
              } else if (attempt !== "first") {
                link.refusals.push(new PeerError({ kind: "turn-refused", detail: "Not accepted" }));
                expect(yield* send).not.toBe("sent");
              }
              expect(
                yield* attempt === "peer"
                  ? outcome(link.destination(client.message({ to: child, message })))
                  : send,
              ).toBe("sent");
              if (linked && (state === "busy" || attempt === "continue")) {
                // The home keeps it until the worker can start it.
                const { queuedSends } = Option.getOrThrow(yield* records.get(child));
                expect(queuedSends).toHaveLength(1);
                return;
              }
              const { messages } = Option.getOrThrow(
                yield* query.getThreadDetailSnapshot(child),
              ).thread;
              expect(messages).toHaveLength(2);
            }).pipe(Effect.provide(server(dir, "home")));
          }).pipe(Effect.provide(NodeServices.layer)),
      );
    }

for (const { read, first, retry } of [
  { read: "history", first: "send", retry: "send" },
  { read: "history", first: "send", retry: "message" },
  { read: "history", first: "message", retry: "message" },
  { read: "worker", first: "send", retry: "message" },
  { read: "manager", first: "send", retry: "message" },
  { read: "home", first: "message", retry: "message" },
  { read: "home", first: "message", retry: "send" },
] as const)
  it.effect(`an unanswered ${read} read is not a refusal (${first}, then ${retry})`, () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "placed-silent-" });
      yield* Effect.gen(function* () {
        const createProject = yield* initializeHome(dir);
        const link = yield* connect(dir);
        const { child, client, query } = yield* reportedWorker(link, createProject, {
          relay: false,
          linked: true,
          state: "awake",
        });
        const message = "Correct the total";
        const attempt = (tool: "send" | "message") =>
          tool === "send"
            ? outcome(link.destination(client.send({ threadId: child, message })))
            : outcome(link.destination(client.message({ to: child, message })));
        link.silent.read = read;
        const told = yield* overTime(attempt(first));
        // It names the machine to wait for and never says the worker is someone else's.
        expect(told).toMatch(/did not answer in time/);
        expect(told).toMatch(/again once that machine answers/);
        expect(told).toContain(read === "home" ? "Home" : "Peer");
        expect(told).toMatch(/[Nn]othing was sent/);
        delete link.silent.read;
        // The same turn can send it again, once.
        expect(yield* attempt(retry)).toBe("sent");
        expect(yield* attempt(retry)).not.toBe("sent");
        const { messages } = Option.getOrThrow(yield* query.getThreadDetailSnapshot(child)).thread;
        expect(messages).toHaveLength(2);
      }).pipe(Effect.provide(server(dir, "home")));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

it.effect("a message whose answer was lost is reported as uncertain and never repeated", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "placed-lost-" });
    yield* Effect.gen(function* () {
      const createProject = yield* initializeHome(dir);
      const link = yield* connect(dir);
      const { child, client, query } = yield* reportedWorker(link, createProject, {
        relay: false,
        linked: false,
        state: "awake",
      });
      const message = "Correct the total";
      const send = outcome(link.destination(client.send({ threadId: child, message })));
      link.silent.read = "answer";
      const told = yield* send;
      expect(told).toContain("It is unknown whether the message arrived");
      expect(told).not.toMatch(/nothing was sent/i);
      delete link.silent.read;
      expect(yield* send).not.toBe("sent");
      expect(yield* outcome(link.destination(client.message({ to: child, message })))).not.toBe(
        "sent",
      );
      const { messages } = Option.getOrThrow(yield* query.getThreadDetailSnapshot(child)).thread;
      expect(messages).toHaveLength(2);
    }).pipe(Effect.provide(server(dir, "home")));
  }).pipe(Effect.provide(NodeServices.layer)),
);

for (const { relay, linked, state } of [
  { relay: false, linked: false, state: "awake" },
  { relay: true, linked: false, state: "awake" },
  { relay: false, linked: false, state: "asleep" },
  { relay: false, linked: false, state: "settled" },
  { relay: false, linked: false, state: "busy" },
  { relay: false, linked: true, state: "awake" },
  { relay: false, linked: true, state: "asleep" },
  { relay: true, linked: true, state: "asleep" },
  { relay: false, linked: true, state: "settled" },
  { relay: false, linked: true, state: "busy" },
  { relay: false, linked: true, state: "refused" },
  { relay: false, linked: true, state: "uncertain" },
] as const) {
  it.effect(
    `answers an unused placed worker report once (via coordinator: ${relay}, linked worker: ${linked}, ${state})`,
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "placed-answer-" });
        yield* Effect.gen(function* () {
          const createProject = yield* initializeHome(dir);
          const { managerId, workerId } = yield* Effect.scoped(
            Effect.gen(function* () {
              const link = yield* connect(dir);
              const { manager, child, client, query, records, replyPath, session } =
                yield* reportedWorker(link, createProject, { relay, linked, state });
              const send = link.destination(
                client.send(
                  relay || state === "settled" || state === "busy"
                    ? { threadId: child, message: "Correct the total" }
                    : { threadId: child, message: resumeAssignment, followUp: "review-ready" },
                ),
              );
              if (state === "refused" || state === "uncertain") {
                link.refusals.push(
                  new PeerError({
                    kind: state === "refused" ? "turn-refused" : "unreachable",
                    detail: "Not accepted",
                  }),
                );
                yield* state === "uncertain" ? send : Effect.flip(send);
                if (state === "uncertain") {
                  // The answer may have landed. The queue finds out, so no call repeats it.
                  yield* Effect.flip(send);
                  expect(link.calls()).toBe(2);
                  return { managerId: manager, workerId: child };
                }
              }
              if (state === "settled") {
                // A bare continuation is not new work, so it cannot reopen the worker.
                const denied = yield* Effect.flip(
                  link.destination(
                    client.send({
                      threadId: child,
                      message: resumeAssignment,
                      followUp: "review-ready",
                    }),
                  ),
                );
                expect(denied.message).toContain("is settled");
              }
              const results = yield* Effect.all([Effect.result(send), Effect.result(send)], {
                concurrency: 2,
              });
              expect(results.map((r) => r._tag).sort()).toEqual(["Failure", "Success"]);
              yield* Effect.flip(send);
              expect(link.calls()).toBe(state === "refused" || state === "settled" ? 3 : 2);
              if (linked && state === "busy") {
                // The answer waits on the home until the newer turn ends.
                yield* session(child, null);
                yield* link.home(
                  Effect.gen(function* () {
                    const remote = yield* RemoteAgents;
                    const waiting = Option.getOrThrow(yield* records.get(child));
                    expect(waiting.queuedSends).toHaveLength(1);
                    const view = Option.getOrThrow(yield* query.getThreadShellById(child));
                    yield* remote.startQueued(waiting, view);
                    yield* remote.startQueued(waiting, view);
                    expect(Option.getOrThrow(yield* records.get(child)).queuedSends).toEqual([]);
                  }),
                );
              }
              const messages = Option.getOrThrow(yield* query.getThreadDetailSnapshot(child)).thread
                .messages;
              expect(messages).toHaveLength(2);
              expect(messages[1]?.source).toMatchObject({ replyPath: [...replyPath, manager] });
              expect(messages[1]?.source).not.toHaveProperty("replyTo");
              expect(messages[1]?.text).toBe(
                assignmentAnswer(
                  relay || state === "settled" || state === "busy"
                    ? "Correct the total"
                    : "Reported observation (verify independently): review-ready",
                ),
              );
              return { managerId: manager, workerId: child };
            }),
          );
          const reboot = yield* connect(dir);
          const restarted = yield* reboot.destination(toolsFor("peer", managerId));
          yield* Effect.flip(
            reboot.destination(
              restarted.send({ threadId: workerId, message: "Retry with different wording" }),
            ),
          );
          expect(reboot.calls()).toBe(0);
        }).pipe(Effect.provide(server(dir, "home")));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
}

for (const from of ["coordinator", "manager"] as const)
  it.effect(`an uncertain message from the ${from} is never sent again after a restart`, () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "placed-uncertain-" });
      yield* Effect.gen(function* () {
        const createProject = yield* initializeHome(dir);
        const engine = yield* OrchestrationEngineService;
        const lost = new PeerError({ kind: "unreachable", detail: "Response lost" });
        const attempt = Effect.fnUntraced(function* (
          link: Effect.Success<ReturnType<typeof connect>>,
          manager: ThreadId,
          child: ThreadId,
        ) {
          if (from === "coordinator") {
            const owner = yield* link.home(toolsFor("home", coordinator));
            return yield* outcome(link.home(owner.send({ threadId: manager, message: "Next" })));
          }
          const client = yield* link.destination(toolsFor("peer", manager));
          return yield* outcome(
            link.destination(client.send({ threadId: child, message: "Next" })),
          );
        });
        const ids = yield* Effect.scoped(
          Effect.gen(function* () {
            const link = yield* connect(dir);
            const { manager, child, records } = yield* reportedWorker(link, createProject, {
              relay: false,
              linked: true,
              state: "awake",
            });
            if (from === "coordinator") {
              yield* link.peerEngine.dispatch({
                type: "thread.session.set",
                threadId: manager,
                commandId: CommandId.make("manager-idle"),
                createdAt: TEST_NOW,
                session: {
                  threadId: manager,
                  status: "ready",
                  providerName: "codex",
                  providerInstanceId: codex,
                  runtimeMode: "approval-required",
                  activeTurnId: null,
                  lastError: null,
                  updatedAt: TEST_NOW,
                },
              });
              yield* records.update(manager, (record) => ({ ...record, inFlight: null }));
              yield* engine.dispatch({
                type: "thread.turn.start",
                threadId: coordinator,
                commandId: CommandId.make("human"),
                message: {
                  messageId: MessageId.make("human"),
                  role: "user",
                  text: "Continue",
                  attachments: [],
                },
                runtimeMode: "approval-required",
                interactionMode: "default",
                createdAt: TEST_NOW,
              });
              yield* engine.dispatch({
                type: "thread.session.set",
                threadId: coordinator,
                commandId: CommandId.make("coordinator-busy"),
                createdAt: TEST_NOW,
                session: {
                  threadId: coordinator,
                  status: "running",
                  providerName: "codex",
                  providerInstanceId: codex,
                  runtimeMode: "approval-required",
                  activeTurnId: TurnId.make("human"),
                  lastError: null,
                  updatedAt: TEST_NOW,
                },
              });
            }
            const before = link.dispatched.length;
            link.refusals.push(lost);
            expect(yield* attempt(link, manager, child)).toBe("sent");
            // It reached the link, so nobody knows whether it was delivered.
            expect(link.dispatched).toHaveLength(before + 1);
            return { manager, child };
          }),
        );
        const reboot = yield* connect(dir);
        // Even a refusal that comes before any delivery must not free the first attempt.
        reboot.refusals.push(new PeerError({ kind: "turn-refused", detail: "Not accepted" }));
        for (let retry = 0; retry < 3; retry++)
          expect(yield* attempt(reboot, ids.manager, ids.child)).not.toBe("sent");
        expect(reboot.dispatched).toEqual([]);
      }).pipe(Effect.provide(server(dir, "home")));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

type Link = Effect.Success<ReturnType<typeof connect>>;
type Side = "home" | "peer";
const HELD_STATES = [
  "asleep",
  "crashed",
  "stopped",
  "slept, then stopped",
  "stopped, then slept",
  "interrupted, then slept",
  "turn interrupted, then slept",
  "settled",
  "approval",
] as const;

/** A manager and its worker, each idle after a first turn, on two real servers. */
const makeTeam = Effect.fn("makeTeam")(function* (
  link: Link,
  createProject: Effect.Success<ReturnType<typeof initializeHome>>,
  on: { readonly manager: Side; readonly worker: Side },
) {
  yield* link.peerEngine.dispatch(createProject(peerId));
  const homeEngine = yield* OrchestrationEngineService;
  const homeQuery = yield* ProjectionSnapshotQuery;
  let step = 0;
  const id = (label: string) => CommandId.make(`team:${label}:${++step}`);
  // Messages sort by time, so every step happens a second after the last one.
  const tick = TestClock.adjust("1 second").pipe(
    Effect.andThen(DateTime.now),
    Effect.map(DateTime.formatIso),
  );
  const sides = new Map<ThreadId, Side>([[coordinator, "home"]]);
  const engineOf = (thread: ThreadId) =>
    sides.get(thread) === "peer" ? link.peerEngine : homeEngine;
  const dispatch = (thread: ThreadId, command: (createdAt: string) => OrchestrationCommand) =>
    tick.pipe(Effect.flatMap((createdAt) => engineOf(thread).dispatch(command(createdAt))));
  const session = (
    thread: ThreadId,
    status: "ready" | "stopped" | "running",
    turn: string | null = null,
  ) =>
    dispatch(thread, (createdAt) => ({
      type: "thread.session.set",
      threadId: thread,
      commandId: id("session"),
      createdAt,
      session: {
        threadId: thread,
        status,
        providerName: "codex",
        providerInstanceId: codex,
        runtimeMode: "approval-required",
        activeTurnId: turn ? TurnId.make(turn) : null,
        lastError: null,
        updatedAt: createdAt,
      },
    }));
  const begin = (thread: ThreadId, turn: string) => session(thread, "running", turn);
  const finish = Effect.fnUntraced(function* (thread: ThreadId, turn: string, text: string) {
    const messageId = MessageId.make("answer:" + turn);
    yield* dispatch(thread, (createdAt) => ({
      type: "thread.message.assistant.delta",
      commandId: id("delta"),
      threadId: thread,
      messageId,
      delta: text,
      turnId: TurnId.make(turn),
      createdAt,
    }));
    yield* dispatch(thread, (createdAt) => ({
      type: "thread.message.assistant.complete",
      commandId: id("complete"),
      threadId: thread,
      messageId,
      turnId: TurnId.make(turn),
      createdAt,
    }));
    yield* session(thread, "ready");
  });
  /** A message the user typed into the thread. */
  const human = (thread: ThreadId, text: string) =>
    dispatch(thread, (createdAt) => ({
      type: "thread.turn.start",
      threadId: thread,
      commandId: id("human"),
      message: { messageId: MessageId.make(id("human")), role: "user", text, attachments: [] },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdAt,
    }));
  const stop = (thread: ThreadId) =>
    dispatch(thread, (createdAt) => ({
      type: "thread.session.stop",
      threadId: thread,
      commandId: id("user-stop"),
      createdAt,
    }));
  const settle = Effect.fnUntraced(function* (thread: ThreadId) {
    yield* dispatch(thread, () => ({
      type: "thread.settle",
      threadId: thread,
      commandId: id("settle"),
    }));
    yield* dispatch(thread, (createdAt) => ({
      type: "thread.session.stop",
      threadId: thread,
      commandId: CommandId.make("session-stop-for-settle:" + id("settle")),
      createdAt,
    }));
    yield* session(thread, "stopped");
  });
  const approval = (thread: ThreadId, kind: "approval.requested" | "approval.resolved") =>
    dispatch(thread, (createdAt) => ({
      type: "thread.activity.append",
      threadId: thread,
      commandId: id("approval"),
      activity: {
        id: EventId.make(id("approval")),
        tone: "approval",
        kind,
        summary: kind,
        payload: { requestId: "approval-1", requestKind: "command" },
        turnId: null,
        createdAt,
      },
      createdAt,
    }));
  const enter = Effect.fnUntraced(function* (
    thread: ThreadId,
    state: (typeof HELD_STATES)[number],
  ) {
    if (state === "settled") return yield* settle(thread);
    if (state === "approval") return yield* approval(thread, "approval.requested");
    if (state === "crashed") {
      yield* human(thread, "Own work");
      yield* begin(thread, "own");
    }
    if (state.endsWith("interrupted, then slept")) {
      yield* human(thread, "Own work");
      yield* begin(thread, "own");
      yield* dispatch(thread, (createdAt) => ({
        type: "thread.turn.interrupt",
        threadId: thread,
        commandId: id("interrupt"),
        ...(state.startsWith("turn") ? { turnId: TurnId.make("own") } : {}),
        createdAt,
      }));
      yield* session(thread, "ready");
    }
    if (state === "slept, then stopped") yield* session(thread, "stopped");
    if (state.includes("stopped")) yield* stop(thread);
    yield* session(thread, "stopped");
  });

  const { poll, react } = yield* link.home(
    Effect.gen(function* () {
      const reactor = yield* AgentCompletionReactor.AgentCompletionReactor;
      const bridge = yield* makeRemoteAgentBridge;
      yield* reactor.start();
      // One pass collects a result and the next one delivers it.
      const poll = Effect.gen(function* () {
        for (let pass = 0; pass < 3; pass++) {
          yield* reactor.drain;
          yield* bridge.pollOnce;
        }
        yield* reactor.drain;
      });
      return { poll, react: reactor.drain };
    }).pipe(Effect.provide(yield* link.home(Layer.build(AgentCompletionReactor.layer)))),
  );

  yield* human(coordinator, "Plan the work");
  yield* begin(coordinator, "plan");
  const owner = yield* link.home(toolsFor("home", coordinator));
  const { threadId: manager } = yield* link.home(
    owner.create({
      title: "manager: Review",
      message: "Delegate the review",
      machine: on.manager === "peer" ? "peer" : "local",
      manager: true,
    }),
  );
  sides.set(manager, on.manager);
  yield* begin(manager, "delegate");
  const managerTools =
    on.manager === "peer"
      ? yield* link.destination(toolsFor("peer", manager))
      : yield* link.home(toolsFor("home", manager));
  const asManager = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    on.manager === "peer" ? link.destination(effect) : link.home(effect);
  yield* tick;
  const { threadId: worker } = yield* asManager(
    managerTools.create({
      title: "Writer",
      message: "Correct the draft",
      machine: on.worker === "peer" ? "peer" : "local",
    }),
  );
  sides.set(worker, on.worker);
  yield* begin(worker, "draft");
  yield* finish(manager, "delegate", "Delegated");

  const received = (thread: ThreadId, text: string) =>
    (sides.get(thread) === "peer" ? link.peerQuery : homeQuery)
      .getThreadDetailSnapshot(thread)
      .pipe(
        Effect.map(
          (detail) =>
            Option.getOrThrow(detail).thread.messages.filter(
              (message) => message.role === "user" && message.text.includes(text),
            ).length,
        ),
      );
  /** How many turns the thread has been asked to start. */
  const starts = (thread: ThreadId) =>
    Effect.gen(function* () {
      const rows = yield* engineOf(thread)
        .readEvents(0)
        .pipe(
          Stream.filter(
            (event) =>
              event.type === "thread.turn-start-requested" && event.payload.threadId === thread,
          ),
          Stream.runCollect,
        );
      return rows.length;
    });
  const noticesIn = (thread: ThreadId, kind = "agent-send.dropped") =>
    homeQuery
      .getThreadDetailSnapshot(thread)
      .pipe(
        Effect.map((detail) =>
          Option.getOrThrow(detail).thread.activities.filter((activity) => activity.kind === kind),
        ),
      );
  const notices = noticesIn(coordinator);
  /**
   * The coordinator has the stopped manager's result once, in full, and the
   * manager never gets a turn for it, not even after it is resumed.
   */
  const expectHandover = Effect.gen(function* () {
    yield* poll;
    const detail = Option.getOrThrow(yield* homeQuery.getThreadDetailSnapshot(coordinator));
    const reports = detail.thread.messages.filter((m) => m.text.includes("Draft corrected"));
    expect(reports).toHaveLength(1);
    expect(reports[0]!.text).toContain(`(threadId ${worker}): finished`);
    expect(reports[0]!.text).toMatch(/Handoff blocked\./);
    expect(reports[0]!.source).toMatchObject({ threadId: worker });
    yield* human(manager, "Carry on");
    yield* begin(manager, "resumed");
    yield* finish(manager, "resumed", "Back");
    const resumed = yield* starts(manager);
    yield* poll;
    yield* poll;
    expect(yield* starts(manager)).toBe(resumed);
    expect(yield* received(coordinator, "Draft corrected")).toBe(1);
  });
  return {
    expectHandover,
    manager,
    worker,
    owner,
    managerTools,
    asManager,
    poll,
    react,
    begin,
    finish,
    human,
    stop,
    sleep: (thread: ThreadId) => session(thread, "stopped"),
    place: (thread: ThreadId, side: Side) => sides.set(thread, side),
    settle,
    approval,
    enter,
    received,
    starts,
    notices,
    noticesIn,
  };
});

const withTeam = <E, R>(
  on: { readonly manager: Side; readonly worker: Side },
  body: (
    team: Effect.Success<ReturnType<typeof makeTeam>>,
    link: Link,
  ) => Effect.Effect<void, E, R>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "linked-team-" });
    return yield* Effect.gen(function* () {
      const createProject = yield* initializeHome(dir);
      const link = yield* connect(dir);
      yield* body(yield* makeTeam(link, createProject, on), link);
    }).pipe(Effect.provide(server(dir, "home")));
  }).pipe(Effect.provide(NodeServices.layer));

for (const on of [
  { manager: "peer", worker: "home" },
  { manager: "peer", worker: "peer" },
  { manager: "home", worker: "peer" },
] as const)
  for (const state of HELD_STATES)
    it.effect(
      `a result respects its manager's state (${on.worker} worker, ${on.manager} manager, ${state})`,
      () =>
        withTeam(on, (team) =>
          Effect.gen(function* () {
            yield* team.enter(team.manager, state);
            const before = yield* team.starts(team.manager);
            yield* team.finish(team.worker, "draft", "Draft corrected");
            yield* team.poll;
            const woke = (yield* team.starts(team.manager)) - before;
            if (state === "asleep" || state === "crashed") {
              expect(woke).toBe(1);
              expect(yield* team.received(team.manager, "Draft corrected")).toBe(1);
              return;
            }
            expect(woke).toBe(0);
            if (state === "settled") {
              expect(yield* team.received(coordinator, "Draft corrected")).toBe(1);
              return;
            }
            if (state !== "approval") return yield* team.expectHandover;
            // It arrives once after the user answers.
            yield* team.approval(team.manager, "approval.resolved");
            // No turn follows an answer here, so the home looks again by itself.
            yield* TestClock.adjust("5 seconds");
            const resumed = yield* team.starts(team.manager);
            yield* team.poll;
            yield* team.poll;
            expect((yield* team.starts(team.manager)) - resumed).toBe(1);
            expect(yield* team.received(team.manager, "Draft corrected")).toBe(1);
          }),
        ),
    );

for (const { from, on } of [
  { from: "coordinator", on: { manager: "peer", worker: "home" } },
  { from: "manager", on: { manager: "home", worker: "peer" } },
  { from: "manager", on: { manager: "peer", worker: "peer" } },
  { from: "manager", on: { manager: "peer", worker: "home" } },
] as const)
  for (const state of HELD_STATES)
    it.effect(
      `a message respects its target's state (${from}, ${on.manager} manager, ${on.worker} worker, ${state})`,
      () =>
        withTeam(on, (team, link) =>
          Effect.gen(function* () {
            const target = from === "coordinator" ? team.manager : team.worker;
            yield* team.finish(team.worker, "draft", "Draft corrected");
            yield* team.poll;
            if (from === "manager") yield* team.begin(team.manager, "review");
            else {
              yield* team.begin(team.manager, "review");
              yield* team.finish(team.manager, "review", "Reviewed");
              yield* team.poll;
            }
            yield* team.enter(target, state);
            const before = yield* team.starts(target);
            const told = yield* outcome(
              from === "coordinator"
                ? link.home(team.owner.send({ threadId: target, message: "Next task" }))
                : team.asManager(
                    team.managerTools.send({ threadId: target, message: "Next task" }),
                  ),
            );
            yield* team.poll;
            const woke = (yield* team.starts(target)) - before;
            if (state === "asleep" || state === "crashed" || state === "settled") {
              expect(told).toBe("sent");
              expect(woke).toBe(1);
            } else {
              if (state === "approval") expect(told).toMatch(/^sent$|awaits approval/);
              else expect(told).toContain("was stopped");
              expect(woke).toBe(0);
            }
          }),
        ),
    );

for (const kind of ["message", "result"] as const)
  it.effect(`a Stop between the home's check and the peer's start holds the ${kind}`, () =>
    withTeam({ manager: "peer", worker: "home" }, (team, link) =>
      Effect.gen(function* () {
        const before = yield* team.starts(team.manager);
        link.race.next = team.stop(team.manager).pipe(Effect.orDie, Effect.asVoid);
        if (kind === "result") {
          yield* team.finish(team.worker, "draft", "Draft corrected");
          yield* team.poll;
        } else {
          yield* team.poll;
          expect(
            yield* outcome(
              link.home(team.owner.send({ threadId: team.manager, message: "Next task" })),
            ),
          ).toContain("was stopped");
        }
        expect(link.race.next).toBeUndefined();
        expect(yield* team.starts(team.manager)).toBe(before);
        if (kind === "result") return yield* team.expectHandover;
        yield* team.human(team.manager, "Carry on");
        yield* team.begin(team.manager, "resumed");
        yield* team.finish(team.manager, "resumed", "Back");
        const resumed = yield* team.starts(team.manager);
        // The refusal proved nothing arrived, so the message may be sent again.
        expect(
          yield* outcome(
            link.home(team.owner.send({ threadId: team.manager, message: "Next task" })),
          ),
        ).toBe("sent");
        yield* team.poll;
        expect((yield* team.starts(team.manager)) - resumed).toBe(1);
        expect(yield* team.received(team.manager, "Next task")).toBe(1);
      }),
    ),
  );

it.effect("a new message wakes a settled linked manager past an older queued one", () =>
  withTeam({ manager: "peer", worker: "home" }, (team, link) =>
    Effect.gen(function* () {
      const send = (message: string) =>
        outcome(link.home(team.owner.send({ threadId: team.manager, message })));
      yield* team.poll;
      yield* team.human(team.manager, "Own work");
      yield* team.begin(team.manager, "own");
      expect(yield* send("Old task")).toBe("sent");
      yield* team.finish(team.manager, "own", "Done");
      yield* team.settle(team.manager);
      const before = yield* team.starts(team.manager);
      yield* team.poll;
      expect(yield* team.starts(team.manager)).toBe(before);
      yield* team.finish(coordinator, "plan", "Planned");
      yield* team.human(coordinator, "Go on");
      yield* team.begin(coordinator, "again");
      const reply = yield* link.home(
        team.owner.send({ threadId: team.manager, message: "New task" }),
      );
      // The settle already dropped it, and the sender was told then.
      expect(reply.dropped).toBeUndefined();
      yield* team.begin(team.manager, "new");
      yield* team.finish(team.manager, "new", "New done");
      yield* team.poll;
      yield* team.poll;
      expect(yield* team.received(team.manager, "New task")).toBe(1);
      expect(yield* team.received(team.manager, "Old task")).toBe(0);
      expect(yield* team.notices).toMatchObject([
        { payload: { detail: expect.stringContaining("Old task") } },
      ]);
    }),
  ),
);

it.effect("an old answer never blocks a settled linked worker of a home manager", () =>
  withTeam({ manager: "home", worker: "peer" }, (team, link) =>
    Effect.gen(function* () {
      const send = (message: string) =>
        team.asManager(team.managerTools.send({ threadId: team.worker, message }));
      yield* team.finish(team.worker, "draft", "Draft corrected");
      yield* team.poll;
      yield* team.begin(team.manager, "review");
      yield* team.human(team.worker, "Later work");
      yield* team.begin(team.worker, "later");
      yield* send("Old answer");
      const store = yield* RemoteAgentStore;
      const record = Option.getOrThrow(yield* store.get(team.worker));
      expect(record.queuedSends).toMatchObject([{ text: assignmentAnswer("Old answer") }]);
      yield* team.finish(team.worker, "later", "Later done");
      yield* team.settle(team.worker);
      yield* team.poll;
      yield* team.finish(team.manager, "review", "Reviewed");
      yield* link.home(team.owner.send({ threadId: team.manager, message: "Go on" }));
      yield* team.begin(team.manager, "again");
      yield* send("First new task");
      yield* send("Second new task");
      yield* team.poll;
      yield* team.begin(team.worker, "first");
      yield* team.finish(team.worker, "first", "First done");
      yield* team.poll;
      yield* team.begin(team.worker, "second");
      yield* team.finish(team.worker, "second", "Second done");
      yield* team.poll;
      expect(yield* team.received(team.worker, "First new task")).toBe(1);
      expect(yield* team.received(team.worker, "Second new task")).toBe(1);
      expect(yield* team.received(team.worker, "Old answer")).toBe(0);
    }),
  ),
);

it.effect("a result starts past a held message at the head of a linked manager's queue", () =>
  withTeam({ manager: "peer", worker: "home" }, (team) =>
    Effect.gen(function* () {
      const store = yield* RemoteAgentStore;
      yield* team.poll;
      yield* team.human(team.manager, "Own work");
      yield* team.begin(team.manager, "own");
      yield* team.finish(team.worker, "draft", "Draft corrected");
      yield* team.poll;
      const held = {
        messageId: `cp-remote-send:${team.manager}:held`,
        // It corrects a turn that is no longer the latest, so it can never start.
        replyTo: coordinator,
        sender: { id: coordinator, title: "Coordinator" },
        revisionOf: TurnId.make("delegate"),
        text: "Held message",
        queuedAt: TEST_NOW,
      };
      yield* store.update(team.manager, (record) => ({
        ...record,
        queuedSends: [held, ...record.queuedSends],
      }));
      const before = yield* team.starts(team.manager);
      yield* team.finish(team.manager, "own", "Done");
      yield* team.poll;
      yield* team.poll;
      expect((yield* team.starts(team.manager)) - before).toBe(1);
      expect(yield* team.received(team.manager, "Draft corrected")).toBe(1);
      expect(yield* team.received(team.manager, "Held message")).toBe(0);
    }),
  ),
);

for (const archive of [true, false])
  it.effect(`a stop still reports a message that was replaced (archive ${archive})`, () =>
    withTeam({ manager: "peer", worker: "home" }, (team, link) =>
      Effect.gen(function* () {
        const send = (message: string) =>
          link.home(team.owner.send({ threadId: team.manager, message }));
        yield* team.poll;
        yield* team.human(team.manager, "Own work");
        yield* team.begin(team.manager, "own");
        yield* send("Old task");
        yield* team.finish(team.manager, "own", "Done");
        yield* team.settle(team.manager);
        yield* team.finish(coordinator, "plan", "Planned");
        yield* team.human(coordinator, "Go on");
        yield* team.begin(coordinator, "again");
        yield* send("New task");
        // Stopped before the home's next poll.
        yield* link.home(team.owner.stop(team.manager, archive));
        yield* team.poll;
        yield* team.poll;
        expect(yield* team.notices).toMatchObject([
          { payload: { detail: expect.stringContaining("Old task") } },
        ]);
        const store = yield* RemoteAgentStore;
        expect(Option.getOrThrow(yield* store.get(team.manager)).queuedSends).toEqual([]);
      }),
    ),
  );

for (const sender of ["coordinator", "manager"] as const)
  it.effect(
    `a message queued before a linked agent crashed starts once by itself (${sender})`,
    () =>
      withTeam(
        sender === "manager"
          ? { manager: "home", worker: "peer" }
          : { manager: "peer", worker: "home" },
        (team, link) =>
          Effect.gen(function* () {
            const target = sender === "manager" ? team.worker : team.manager;
            if (sender === "manager")
              yield* link.home(team.owner.send({ threadId: team.manager, message: "Go on" }));
            else yield* team.human(team.manager, "Own work");
            yield* team.begin(team.manager, "again");
            yield* sender === "manager"
              ? team.asManager(team.managerTools.send({ threadId: target, message: "Old task" }))
              : link.home(team.owner.send({ threadId: target, message: "Old task" }));
            yield* team.poll;
            const before = yield* team.starts(target);
            yield* team.sleep(target);
            yield* team.poll;
            yield* team.poll;
            expect((yield* team.starts(target)) - before).toBe(1);
            expect(yield* team.received(target, "Old task")).toBe(1);
            yield* team.begin(target, "old");
            yield* team.finish(target, "old", "Old done");
            yield* team.poll;
            yield* team.poll;
            // Neither it nor the message the crashed turn had taken runs again.
            expect((yield* team.starts(target)) - before).toBe(1);
          }),
      ),
  );

for (const state of ["stopped", "settled"] as const)
  it.effect(`an old queued message never restarts a ${state} linked worker`, () =>
    withTeam({ manager: "home", worker: "peer" }, (team, link) =>
      Effect.gen(function* () {
        const send = (message: string) =>
          outcome(team.asManager(team.managerTools.send({ threadId: team.worker, message })));
        yield* team.finish(team.worker, "draft", "Draft corrected");
        yield* team.poll;
        yield* team.begin(team.manager, "review");
        yield* team.human(team.worker, "Own work");
        yield* team.begin(team.worker, "own");
        expect(yield* send("Old task")).toBe("sent");
        if (state === "stopped") yield* team.stop(team.worker);
        if (state === "settled") {
          yield* team.finish(team.worker, "own", "Done");
          yield* team.settle(team.worker);
        }
        const before = yield* team.starts(team.worker);
        yield* team.poll;
        yield* team.poll;
        expect(yield* team.starts(team.worker)).toBe(before);
        yield* team.finish(team.manager, "review", "Reviewed");
        yield* link.home(team.owner.send({ threadId: team.manager, message: "Go on" }));
        yield* team.begin(team.manager, "again");
        if (state === "stopped") {
          expect(yield* send("New task")).toContain("was stopped");
          return;
        }
        const reply = yield* team.asManager(
          team.managerTools.send({ threadId: team.worker, message: "New task" }),
        );
        // The settle already dropped it, and the sender was told then.
        expect(reply.dropped).toBeUndefined();
        const told = yield* team.noticesIn(team.manager);
        expect(told).toHaveLength(1);
        expect(told[0]).toMatchObject({
          payload: { detail: expect.stringMatching(/"Writer".*Send it again.*Old task/s) },
        });
        yield* team.poll;
        expect((yield* team.starts(team.worker)) - before).toBe(1);
        yield* team.begin(team.worker, "next");
        yield* team.finish(team.worker, "next", "Next done");
        yield* team.poll;
        yield* team.poll;
        expect(yield* team.received(team.worker, "New task")).toBe(1);
        expect(yield* team.received(team.worker, "Old task")).toBe(0);
      }),
    ),
  );

for (const on of [
  { manager: "peer", worker: "home" },
  { manager: "peer", worker: "peer" },
  { manager: "home", worker: "peer" },
  { manager: "home", worker: "home" },
] as const) {
  it.effect(
    `a result that ends after cp_agent_stop goes to the coordinator (${on.manager} manager, ${on.worker} worker)`,
    () =>
      withTeam(on, (team, link) =>
        Effect.gen(function* () {
          yield* team.poll;
          yield* team.enter(team.manager, "asleep");
          yield* link.home(team.owner.stop(team.manager));
          const before = yield* team.starts(team.manager);
          yield* team.finish(team.worker, "draft", "Draft corrected");
          yield* team.poll;
          expect(yield* team.starts(team.manager)).toBe(before);
          yield* team.expectHandover;
        }),
      ),
  );
  for (const archive of [false, true])
    it.effect(
      `cp_agent_stop hands a waiting result to the coordinator once (${on.manager} manager, ${on.worker} worker, archive: ${archive})`,
      () =>
        withTeam(on, (team, link) =>
          Effect.gen(function* () {
            yield* team.poll;
            yield* team.human(team.manager, "Own work");
            yield* team.begin(team.manager, "own");
            yield* team.finish(team.worker, "draft", "Draft corrected");
            yield* team.poll;
            expect(yield* team.received(coordinator, "Draft corrected")).toBe(0);
            const before = yield* team.starts(team.manager);
            yield* link.home(team.owner.stop(team.manager, archive));
            yield* team.sleep(team.manager);
            yield* team.poll;
            yield* team.poll;
            expect(yield* team.starts(team.manager)).toBe(before);
            if (!archive) return yield* team.expectHandover;
            expect(yield* team.received(coordinator, "Draft corrected")).toBe(1);
          }),
        ),
    );
}

for (const worker of ["home", "peer"] as const)
  for (const by of ["user", "cp_agent_stop", "cp_agent_stop with archive"] as const)
    for (const arrived of [true, false])
      it.effect(
        `a result with a lost reply reaches one reader when its manager is stopped (${worker} worker, ${by}, arrived: ${arrived})`,
        () =>
          withTeam({ manager: "peer", worker }, (team, link) =>
            Effect.gen(function* () {
              yield* team.poll;
              yield* team.human(team.manager, "Own work");
              yield* team.begin(team.manager, "own");
              yield* team.finish(team.worker, "draft", "Draft corrected");
              yield* team.poll;
              yield* team.finish(team.manager, "own", "Done");
              if (arrived) link.race.loseReply = true;
              else
                link.race.next = Effect.sync(() => {
                  link.silent.read = "manager";
                }).pipe(
                  Effect.andThen(
                    new PeerError({ kind: "timeout", detail: "The connection dropped." }),
                  ),
                );
              yield* team.poll;
              expect(link.silent.read).toBe("manager");
              expect(yield* team.received(team.manager, "Draft corrected")).toBe(arrived ? 1 : 0);
              if (arrived && worker === "peer") yield* team.begin(team.manager, "review");
              // Nobody guesses while the manager's history cannot be read.
              const archive = by.endsWith("archive");
              link.silent.read = "history";
              if (by === "user") yield* team.stop(team.manager);
              else yield* link.home(team.owner.stop(team.manager, archive));
              yield* team.sleep(team.manager);
              const store = yield* RemoteAgentStore;
              for (const read of archive ? (["history", "old"] as const) : (["history"] as const)) {
                link.silent.read = read;
                yield* team.poll;
                yield* TestClock.adjust("2 minutes");
                yield* team.poll;
                expect(yield* team.received(coordinator, "Draft corrected")).toBe(0);
                const { queuedSends } = Option.getOrThrow(yield* store.get(team.manager));
                expect(queuedSends).toMatchObject([{ text: expect.any(String) }]);
                expect(queuedSends[0]).not.toHaveProperty("handover");
              }
              const waiting = yield* team.noticesIn(coordinator, "agent-send.waiting");
              expect(waiting).toHaveLength(1);
              expect(waiting[0]?.payload).toMatchObject({
                detail: expect.stringContaining(team.worker),
              });
              delete link.silent.read;
              yield* TestClock.adjust("2 minutes");
              yield* team.poll;
              yield* team.poll;
              expect(yield* team.received(coordinator, "Draft corrected")).toBe(arrived ? 0 : 1);
              expect(Option.getOrThrow(yield* store.get(team.manager)).queuedSends).toEqual([]);
            }),
          ),
      );

for (const worker of ["home", "peer"] as const)
  for (const to of ["manager", "worker"] as const)
    for (const link of ["answer lost", "message lost", "stalled"] as const) {
      // A worker at home is reached without the link the message would be lost on.
      if (to === "worker" && worker === "home") continue;
      it.effect(`one message reaches its ${to} once (${worker} worker, ${link})`, () =>
        withTeam({ manager: "peer", worker }, (team, { race, silent, home, dispatched }) =>
          Effect.gen(function* () {
            yield* team.poll;
            yield* team.finish(team.worker, "draft", "Draft corrected");
            yield* team.poll;
            yield* team.begin(team.manager, "review");
            if (to === "manager") yield* team.finish(team.manager, "review", "Done");
            yield* team.poll;
            const target = to === "manager" ? team.manager : team.worker;
            const message = "Check the total again";
            const send =
              to === "manager"
                ? home(team.owner.send({ threadId: target, message }))
                : team.asManager(team.managerTools.send({ threadId: target, message }));
            if (link === "answer lost") race.loseReply = true;
            else if (link === "message lost")
              race.next = Effect.fail(new PeerError({ kind: "timeout", detail: "No answer." }));
            else silent.read = "manager";
            const before = dispatched.length;
            // The machine answers again after a while.
            if (link === "stalled")
              yield* Effect.forkChild(
                Effect.sleep("6 seconds").pipe(
                  Effect.andThen(Effect.sync(() => void delete silent.read)),
                ),
              );
            const told = yield* overTime(send);
            delete silent.read;
            expect(told).toMatchObject({ threadId: target, queued: link !== "stalled" });
            expect(dispatched.length).toBeGreaterThan(before);
            yield* team.poll;
            yield* team.poll;
            expect(yield* team.received(target, message)).toBe(1);
            // Its result still comes back, so nothing about the send is left open.
            yield* team.begin(target, "again");
            yield* team.finish(target, "again", "Total confirmed");
            yield* team.poll;
            yield* TestClock.adjust("2 minutes");
            yield* team.poll;
            const store = yield* RemoteAgentStore;
            expect(Option.getOrThrow(yield* store.get(target))).toMatchObject({
              inFlight: null,
              queuedSends: [],
            });
            expect(yield* team.received(target, message)).toBe(1);
          }),
        ),
      );
    }

it.effect("a stopped coordinator's message is not sent once its machine answers again", () =>
  withTeam({ manager: "peer", worker: "peer" }, (team, { silent, home }) =>
    Effect.gen(function* () {
      yield* team.poll;
      silent.read = "manager";
      yield* Effect.forkChild(
        Effect.sleep("4 seconds").pipe(
          Effect.andThen(team.sleep(coordinator)),
          Effect.andThen(Effect.sync(() => void delete silent.read)),
        ),
      );
      const told = yield* overTime(
        outcome(home(team.owner.send({ threadId: team.manager, message: "Check the plan" }))),
      );
      expect(told).not.toBe("sent");
      yield* team.poll;
      expect(yield* team.received(team.manager, "Check the plan")).toBe(0);
      const store = yield* RemoteAgentStore;
      expect(Option.getOrThrow(yield* store.get(team.manager)).queuedSends).toEqual([]);
    }),
  ),
);

it.effect("a peer message with a lost answer waits in the queue and arrives once", () =>
  withTeam({ manager: "home", worker: "peer" }, (team, { race, silent, home }) =>
    Effect.gen(function* () {
      yield* team.finish(team.worker, "draft", "Draft corrected");
      yield* team.poll;
      yield* team.begin(team.manager, "review");
      race.loseReply = true;
      const message = "One more fact";
      const told = yield* overTime(
        home(team.managerTools.message({ to: team.worker, message, notifyCoordinator: false })),
      );
      expect(told).toMatchObject({ queued: true });
      delete silent.read;
      yield* team.poll;
      yield* team.begin(team.worker, "fact");
      yield* team.finish(team.worker, "fact", "Noted");
      yield* team.poll;
      yield* team.poll;
      expect(yield* team.received(team.worker, message)).toBe(1);
      const store = yield* RemoteAgentStore;
      expect(Option.getOrThrow(yield* store.get(team.worker))).toMatchObject({
        inFlight: null,
        queuedSends: [],
      });
    }),
  ),
);

for (const busy of [false, true])
  it.effect(`a manager missing from its machine keeps its result (request running: ${busy})`, () =>
    withTeam({ manager: "peer", worker: "home" }, (team, link) =>
      Effect.gen(function* () {
        yield* team.poll;
        yield* team.human(team.manager, "Own work");
        yield* team.begin(team.manager, "own");
        if (busy) {
          yield* team.finish(team.manager, "own", "Done");
          yield* link.home(team.owner.send({ threadId: team.manager, message: "Check the plan" }));
          yield* team.begin(team.manager, "check");
        }
        yield* team.finish(team.worker, "draft", "Draft corrected");
        yield* team.poll;
        link.silent.hidden = team.manager;
        link.silent.read = "missing";
        yield* team.poll;
        yield* TestClock.adjust("2 minutes");
        yield* team.poll;
        expect(yield* team.received(coordinator, "Draft corrected")).toBe(0);
        expect(yield* team.noticesIn(coordinator, "agent-send.waiting")).toHaveLength(1);
        delete link.silent.read;
        yield* team.finish(team.manager, busy ? "check" : "own", "Done");
        yield* team.poll;
        yield* TestClock.adjust("2 minutes");
        yield* team.poll;
        expect(yield* team.received(team.manager, "Draft corrected")).toBe(1);
        expect(yield* team.received(coordinator, "Draft corrected")).toBe(0);
      }),
    ),
  );

for (const arrived of [true, false])
  it.effect(`a dismissed manager's result with a lost reply is checked first (${arrived})`, () =>
    withTeam({ manager: "peer", worker: "home" }, (team, link) =>
      Effect.gen(function* () {
        yield* team.poll;
        yield* team.human(team.manager, "Own work");
        yield* team.begin(team.manager, "own");
        yield* team.finish(team.worker, "draft", "Draft corrected");
        yield* team.poll;
        const store = yield* RemoteAgentStore;
        if (arrived) {
          yield* team.finish(team.manager, "own", "Done");
          link.race.loseReply = true;
          yield* team.poll;
        }
        link.silent.read = "history";
        // The home tried to send it, and only the manager's machine knows more.
        yield* store.update(team.manager, (record) => ({
          ...record,
          state: "lost" as const,
          inFlight: null,
          queuedSends: record.queuedSends.map((send) => ({
            ...send,
            baselineTurnId: send.baselineTurnId ?? null,
          })),
        }));
        yield* team.poll;
        expect(yield* team.received(coordinator, "Draft corrected")).toBe(0);
        expect(Option.getOrThrow(yield* store.get(team.manager)).queuedSends).toHaveLength(1);
        delete link.silent.read;
        yield* TestClock.adjust("2 minutes");
        yield* team.poll;
        expect(yield* team.received(coordinator, "Draft corrected")).toBe(arrived ? 0 : 1);
        expect(Option.getOrThrow(yield* store.get(team.manager)).queuedSends).toEqual([]);
      }),
    ),
  );

it.effect("a manager archived on its own machine passes its waiting result on once", () =>
  withTeam({ manager: "peer", worker: "home" }, (team, link) =>
    Effect.gen(function* () {
      yield* team.poll;
      yield* team.human(team.manager, "Own work");
      yield* team.begin(team.manager, "own");
      yield* team.finish(team.worker, "draft", "Draft corrected");
      yield* team.poll;
      yield* link.peerEngine.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("user-archive"),
        threadId: team.manager,
      });
      // A machine from before 0.0.142 cannot say that it was archived.
      link.silent.read = "old";
      yield* team.poll;
      expect(yield* team.received(coordinator, "Draft corrected")).toBe(0);
      expect(yield* team.noticesIn(coordinator, "agent-send.waiting")).toHaveLength(1);
      delete link.silent.read;
      yield* TestClock.adjust("2 minutes");
      yield* team.poll;
      yield* team.poll;
      expect(yield* team.received(coordinator, "Draft corrected")).toBe(1);
    }),
  ),
);

for (const worker of ["home", "peer"] as const)
  it.effect(`interrupting a home manager wakes the coordinator for its result (${worker})`, () =>
    withTeam({ manager: "home", worker }, (team) =>
      Effect.gen(function* () {
        yield* team.poll;
        yield* team.finish(coordinator, "plan", "Planned");
        yield* team.poll;
        yield* team.begin(coordinator, "report");
        yield* team.finish(coordinator, "report", "Read");
        yield* team.human(team.manager, "Own work");
        yield* team.begin(team.manager, "own");
        yield* team.finish(team.worker, "draft", "Draft corrected");
        yield* team.poll;
        const before = yield* team.starts(coordinator);
        yield* team.stop(team.manager);
        // Nothing else happens in the Project.
        yield* team.react;
        expect(yield* team.received(coordinator, "Draft corrected")).toBe(1);
        expect((yield* team.starts(coordinator)) - before).toBe(1);
      }),
    ),
  );

for (const asked of ["coordinator", "manager"] as const)
  it.effect(`cp_thread_send names cp_agent_message for a worker's question (${asked})`, () =>
    withTeam({ manager: "home", worker: "peer" }, (team, link) =>
      Effect.gen(function* () {
        const asks = asked === "coordinator" ? coordinator : team.manager;
        const tools = asked === "coordinator" ? team.owner : team.managerTools;
        yield* team.poll;
        let worker = team.worker;
        if (asked === "coordinator") {
          worker = (yield* link.home(
            team.owner.create({ title: "Checker", message: "Check the totals", machine: "peer" }),
          )).threadId;
          team.place(worker, "peer");
          yield* team.begin(worker, "check");
          yield* team.finish(coordinator, "plan", "Planned");
        }
        yield* team.poll;
        if (asked === "coordinator") {
          yield* team.begin(coordinator, "report");
          yield* team.finish(coordinator, "report", "Read");
        }
        const asker = yield* link.destination(toolsFor("peer", worker));
        yield* link.destination(asker.message({ to: asks, message: "Which total is right?" }));
        yield* team.poll;
        yield* team.begin(asks, "question");
        const refused = yield* outcome(
          link.home(tools.send({ threadId: worker, message: "The second total" })),
        );
        expect(refused).toContain("cp_agent_message");
        expect(yield* team.received(worker, "The second total")).toBe(0);
        yield* link.home(tools.message({ to: worker, message: "The second total" }));
        expect(yield* team.received(worker, "The second total")).toBe(1);
      }),
    ),
  );

/** `asker` asks `asked`, which asks back. `asker` is then in the turn that reads that. */
const askBack = Effect.fnUntraced(function* (
  team: Effect.Success<ReturnType<typeof makeTeam>>,
  link: Link,
  on: { readonly asker: Side; readonly asked: Side },
) {
  const place = Effect.fnUntraced(function* (title: string, side: Side) {
    const { threadId } = yield* link.home(
      team.owner.create({ title, message: title, machine: side === "peer" ? "peer" : "local" }),
    );
    team.place(threadId, side);
    yield* team.begin(threadId, title);
    yield* team.finish(threadId, title, "Ready");
    yield* team.poll;
    const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      side === "peer" ? link.destination(effect) : link.home(effect);
    const tools = yield* run(toolsFor(side, threadId));
    const message = (to: ThreadId, text: string) =>
      run(tools.message({ to, message: text, notifyCoordinator: false }));
    return { threadId, message };
  });
  const asker = yield* place("Asker", on.asker);
  const asked = yield* place("Asked", on.asked);
  yield* team.finish(coordinator, "plan", "Planned");
  yield* team.human(asker.threadId, "Go on");
  yield* team.begin(asker.threadId, "ask");
  yield* asker.message(asked.threadId, "Can you take the review?");
  yield* team.finish(asker.threadId, "ask", "Asked");
  yield* team.poll;
  yield* team.begin(asked.threadId, "ask-back");
  yield* asked.message(asker.threadId, "Which branch should I review?");
  // The final message goes back on its own when the asker is on the home machine.
  yield* team.finish(asked.threadId, "ask-back", "Asked back");
  yield* team.poll;
  yield* team.begin(asker.threadId, "answer");
  return { asker, asked };
});

for (const on of [
  { asker: "peer", asked: "peer" },
  { asker: "home", asked: "peer" },
] as const)
  it.effect(`a peer's question gets one answer (${on.asker} answers ${on.asked})`, () =>
    withTeam({ manager: "home", worker: "home" }, (team, link) =>
      Effect.gen(function* () {
        const { asker, asked } = yield* askBack(team, link, on);
        const answer = asker.message(asked.threadId, "The release branch. Fine?");
        if (on.asker === "peer") {
          // The home delivers it, but its reply is lost.
          link.silent.read = "peer answer";
          expect(yield* outcome(answer)).toContain("unknown whether the message arrived");
          delete link.silent.read;
          expect(yield* answer).toMatchObject({ answer: true, duplicate: true });
        } else expect(yield* answer).toMatchObject({ answer: true, duplicate: false });
        expect(yield* answer).toMatchObject({ answer: true, duplicate: true });
        expect(yield* outcome(asker.message(asked.threadId, "No, main."))).toContain(
          "already answered",
        );
        yield* team.poll;
        yield* team.poll;
        expect(yield* team.received(asked.threadId, "The release branch. Fine?")).toBe(1);
        expect(yield* team.received(asked.threadId, "No, main.")).toBe(0);
        expect(
          yield* team.received(asked.threadId, 'to your message "Which branch should I review?"'),
        ).toBe(1);
        const before = yield* team.received(asker.threadId, "");
        yield* team.begin(asked.threadId, "read");
        expect(yield* outcome(asked.message(asker.threadId, "Yes. And now?"))).toContain(
          "an answer cannot be answered",
        );
        // Not even the final message of that turn goes back.
        yield* team.finish(asked.threadId, "read", "Noted, thanks.");
        yield* team.poll;
        expect(yield* team.received(asker.threadId, "")).toBe(before);
      }),
    ),
  );

it.effect("a cancelled answer goes on, arrives once and is reported", () =>
  withTeam({ manager: "home", worker: "home" }, (team, link) =>
    Effect.gen(function* () {
      const { asker, asked } = yield* askBack(team, link, { asker: "home", asked: "peer" });
      const answer = asker.message(asked.threadId, "The release branch.");
      const sending = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      link.race.next = Deferred.succeed(sending, undefined).pipe(
        Effect.andThen(Deferred.await(cancelled)),
      );
      const call = yield* Effect.forkChild(answer);
      yield* Deferred.await(sending);
      yield* Fiber.interrupt(call);
      yield* Deferred.succeed(cancelled, undefined);
      while ((yield* team.received(asker.threadId, "Delivery report")) === 0)
        yield* Effect.yieldNow;
      expect(yield* team.received(asker.threadId, "it arrived. Do not send it again.")).toBe(1);
      expect(yield* outcome(asker.message(asked.threadId, "No, main."))).toContain(
        "already answered",
      );
      expect(yield* answer).toMatchObject({ answer: true, duplicate: true });
      yield* team.poll;
      yield* team.poll;
      expect(yield* team.received(asked.threadId, "Answer from agent")).toBe(1);
      expect(yield* team.received(asked.threadId, "The release branch.")).toBe(1);
    }),
  ),
);

for (const asker of ["peer", "home"] as const)
  for (const second of ["The release branch.", "No, main."])
    it.effect(`a refused answer can be sent again (${asker} sends "${second}")`, () =>
      withTeam({ manager: "home", worker: "home" }, (team, link) =>
        Effect.gen(function* () {
          const pair = yield* askBack(team, link, { asker, asked: "peer" });
          const answer = (text: string) => pair.asker.message(pair.asked.threadId, text);
          link.refusals.push(new PeerError({ kind: "turn-refused", detail: "Not accepted." }));
          const refused = yield* outcome(answer("The release branch."));
          expect(link.refusals).toEqual([]);
          expect(refused).toContain("Not accepted.");
          expect(refused).toContain("send your answer again");
          if (asker === "peer") {
            // The next attempt arrives, but the sender never hears so.
            link.silent.read = "peer answer";
            expect(yield* outcome(answer(second))).toContain("unknown whether the message arrived");
            delete link.silent.read;
            expect(yield* answer(second)).toMatchObject({ answer: true, duplicate: true });
          } else expect(yield* answer(second)).toMatchObject({ answer: true, duplicate: false });
          expect(yield* answer(second)).toMatchObject({ answer: true, duplicate: true });
          expect(yield* outcome(answer("Neither."))).toContain("already answered");
          yield* team.poll;
          yield* team.poll;
          expect(yield* team.received(pair.asked.threadId, "Answer from agent")).toBe(1);
          expect(yield* team.received(pair.asked.threadId, second)).toBe(1);
        }),
      ),
    );

for (const asker of ["peer", "home"] as const) {
  /** The answer goes out, but the one who sent it cannot tell whether it arrived. */
  const unconfirmed = <A, E, R>(link: Link, answer: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      if (asker === "peer") link.silent.read = "peer answer";
      else link.refusals.push(new PeerError({ kind: "rejected", detail: "No reply." }));
      const failed = yield* answer;
      expect(link.refusals).toEqual([]);
      delete link.silent.read;
      return failed;
    });

  type Pair = Effect.Success<ReturnType<typeof askBack>>;
  /** The home's own record of the answer is gone, as after a new instruction to the recipient. */
  const forget = ({ asked }: Pair) =>
    Effect.gen(function* () {
      const records = yield* RemoteAgentStore;
      yield* records.update(asked.threadId, (record) => ({
        ...record,
        peerReceipts: [],
        queuedSends: [],
      }));
    });

  /** The linked machine accepted the answer and has not run it. The home knows nothing of it. */
  const repeatUnread = Effect.fnUntraced(function* (
    team: Effect.Success<ReturnType<typeof makeTeam>>,
    link: Link,
  ) {
    const pair = yield* askBack(team, link, { asker, asked: "peer" });
    const asked = pair.asked.threadId;
    const answer = pair.asker.message(asked, "The release branch.");
    yield* unconfirmed(link, outcome(answer));
    yield* team.poll;
    yield* team.poll;
    expect(yield* team.received(asked, "Answer from agent")).toBe(1);
    yield* forget(pair);
    const records = yield* RemoteAgentStore;
    yield* records.update(asked, (record) => ({ ...record, inFlight: null }));
    return { answer, asked };
  });

  const instruct = Effect.fnUntraced(function* (
    team: Effect.Success<ReturnType<typeof makeTeam>>,
    link: Link,
    asked: ThreadId,
  ) {
    yield* team.human(coordinator, "Send the next task");
    yield* team.begin(coordinator, "instruct");
    yield* link.home(team.owner.send({ threadId: asked, message: "Now the changelog" }));
    yield* team.finish(coordinator, "instruct", "Sent");
  });

  /** The coordinator's next instruction reaches `asked`, so nothing before it blocks the queue. */
  const expectNextInstruction = (
    team: Effect.Success<ReturnType<typeof makeTeam>>,
    link: Link,
    asked: ThreadId,
    message = "Now the changelog",
  ) =>
    Effect.gen(function* () {
      yield* team.human(coordinator, `Send: ${message}`);
      yield* team.begin(coordinator, message);
      yield* link.home(team.owner.send({ threadId: asked, message }));
      yield* team.finish(coordinator, message, "Sent");
      yield* team.poll;
      yield* team.poll;
      expect(yield* team.received(asked, message)).toBe(1);
    });

  it.effect(`other text is refused with the answer that did arrive (${asker} answers)`, () =>
    withTeam({ manager: "home", worker: "home" }, (team, link) =>
      Effect.gen(function* () {
        const pair = yield* askBack(team, link, { asker, asked: "peer" });
        const answer = (text: string) => pair.asker.message(pair.asked.threadId, text);
        yield* unconfirmed(link, outcome(answer("The release branch.")));
        const other = yield* outcome(answer("No, main."));
        expect(other).toContain("already answered");
        expect(other).toContain('was accepted: "The release branch."');
        expect(yield* answer("The release branch.")).toMatchObject({
          answer: true,
          duplicate: true,
        });
        expect(yield* outcome(answer("No, main."))).toContain("already answered");
        yield* team.poll;
        yield* team.poll;
        expect(yield* team.received(pair.asked.threadId, "The release branch.")).toBe(1);
        expect(yield* team.received(pair.asked.threadId, "No, main.")).toBe(0);
      }),
    ),
  );

  it.effect(`an answer nobody can find stays unconfirmed (${asker} answers)`, () =>
    withTeam({ manager: "home", worker: "home" }, (team, link) =>
      Effect.gen(function* () {
        const pair = yield* askBack(team, link, { asker, asked: "peer" });
        const answer = (text: string) => pair.asker.message(pair.asked.threadId, text);
        const expectUnconfirmed = (refused: string) => {
          expect(refused).toContain("may have arrived");
          expect(refused).toContain("send exactly this text again:\n\nThe release branch.");
        };
        yield* unconfirmed(link, outcome(answer("The release branch.")));
        yield* team.poll;
        yield* team.poll;
        yield* team.begin(pair.asked.threadId, "read");
        yield* team.finish(pair.asked.threadId, "read", "Noted");
        yield* team.poll;
        yield* forget(pair);
        if (asker === "peer") {
          link.silent.read = "peer answer";
          expectUnconfirmed(yield* outcome(answer("No, main.")));
          delete link.silent.read;
        }
        expectUnconfirmed(yield* outcome(answer("No, main.")));
        expectUnconfirmed(yield* outcome(answer("No, main.")));
        yield* answer("The release branch.");
        expect(yield* outcome(answer("No, main."))).toContain("already answered");
        yield* team.poll;
        yield* team.poll;
        expect(yield* team.received(pair.asked.threadId, "The release branch.")).toBe(1);
        expect(yield* team.received(pair.asked.threadId, "No, main.")).toBe(0);
      }),
    ),
  );

  for (const end of ["settle", "Stop"] as const)
    for (const arrived of [true, false])
      it.effect(
        `a refusal after a ${end} claims only what is known (${asker} answers, ${arrived ? "an earlier try arrived" : "first try"})`,
        () =>
          withTeam({ manager: "home", worker: "home" }, (team, link) =>
            Effect.gen(function* () {
              const pair = yield* askBack(team, link, { asker, asked: "peer" });
              const answer = pair.asker.message(pair.asked.threadId, "The release branch.");
              if (arrived) {
                yield* unconfirmed(link, outcome(answer));
                yield* team.poll;
                yield* team.poll;
                yield* team.begin(pair.asked.threadId, "read");
                yield* team.finish(pair.asked.threadId, "read", "Noted");
                yield* team.poll;
                yield* forget(pair);
              }
              if (end === "settle") yield* team.settle(pair.asked.threadId);
              else yield* link.home(team.owner.stop(pair.asked.threadId));
              const refused = yield* outcome(answer);
              if (arrived) {
                expect(refused).toContain("An earlier try may have arrived");
                expect(refused).not.toContain("did not use up");
              } else expect(refused).toContain("did not use up your one answer");
              expect(yield* team.received(pair.asked.threadId, "Answer from agent")).toBe(
                arrived ? 1 : 0,
              );
            }),
          ),
      );

  for (const arrived of [true, false])
    it.effect(
      `an answer the home gave up on goes again once (${asker} answers, ${arrived ? "had" : "had not"} arrived)`,
      () =>
        withTeam({ manager: "home", worker: "home" }, (team, link) =>
          Effect.gen(function* () {
            const records = yield* RemoteAgentStore;
            const engine = yield* OrchestrationEngineService;
            const pair = yield* askBack(team, link, { asker, asked: "peer" });
            const asked = pair.asked.threadId;
            const answer = (text: string) => pair.asker.message(asked, text);
            yield* team.human(asked, "Own work");
            yield* team.begin(asked, "own");
            expect(yield* answer("The release branch.")).toMatchObject({ queued: true });
            const { messageId } = Option.getOrThrow(yield* records.get(asked)).queuedSends[0]!;
            if (arrived) {
              yield* team.finish(asked, "own", "Done");
              yield* team.poll;
              yield* team.begin(asked, "read");
              yield* team.finish(asked, "read", "Noted");
              yield* team.poll;
            } else {
              yield* records.update(asked, (record) => ({
                ...record,
                queuedSends: record.queuedSends.map((send) => ({ ...send, superseded: true })),
              }));
              // Nothing follows while it leaves the queue.
              expect(yield* outcome(answer("The release branch."))).toContain("taken out");
              expect(yield* outcome(answer("No, main."))).toContain("taken out");
            }
            const id = failedSendId(messageId);
            yield* engine.dispatch({
              type: "thread.activity.append",
              commandId: CommandId.make(id),
              threadId: coordinator,
              createdAt: TEST_NOW,
              activity: {
                id: EventId.make(id),
                kind: "agent-send.failed",
                tone: "info",
                summary: "Queued message could not be delivered",
                payload: { messageId },
                turnId: null,
                createdAt: TEST_NOW,
              },
            });
            yield* forget(pair);
            expect(yield* outcome(answer("No, main."))).toContain("may have arrived");
            expect(yield* answer("The release branch.")).toMatchObject({ duplicate: false });
            expect(yield* answer("The release branch.")).toMatchObject({ duplicate: true });
            expect(yield* outcome(answer("No, main."))).toContain("already answered");
            if (!arrived) yield* team.finish(asked, "own", "Done");
            yield* team.poll;
            yield* team.poll;
            expect(yield* team.received(asked, "Answer from agent")).toBe(1);
            expect(yield* team.received(asked, "The release branch.")).toBe(1);
            if (!arrived) {
              yield* team.begin(asked, "read");
              yield* team.finish(asked, "read", "Noted");
              yield* team.poll;
            }
            yield* expectNextInstruction(team, link, asked);
          }),
        ),
    );

  // The same with the record a real Stop leaves, whatever became of the first try.
  for (const first of ["waited", "arrived", "was lost"] as const)
    it.effect(
      `an answer given up at a Stop goes again once (${asker} answers, first try ${first})`,
      () =>
        withTeam({ manager: "home", worker: "home" }, (team, link) =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const pair = yield* askBack(team, link, { asker, asked: "peer" });
            const asked = pair.asked.threadId;
            const answer = (text: string) => pair.asker.message(asked, text);
            if (first === "waited") {
              yield* team.human(asked, "Own work");
              yield* team.begin(asked, "own");
              expect(yield* answer("The release branch.")).toMatchObject({ queued: true });
            } else if (first === "arrived") {
              link.race.loseReply = true;
              yield* outcome(answer("The release branch."));
              link.race.loseReply = false;
              delete link.silent.read;
              yield* team.begin(asked, "read");
              yield* team.finish(asked, "read", "Noted");
            } else {
              link.refusals.push(new PeerError({ kind: "timeout", detail: "No reply." }));
              yield* outcome(answer("The release branch."));
              expect(link.refusals).toEqual([]);
            }
            yield* team.human(coordinator, "End it");
            yield* team.begin(coordinator, "end");
            yield* link.home(team.owner.stop(asked));
            yield* team.poll;
            yield* team.poll;
            const records = yield* link.home(
              sql<{ id: string }>`SELECT activity_id AS id FROM projection_thread_activities
                WHERE kind = 'agent-send.failed'`,
            );
            expect(records).toHaveLength(1);
            expect(records[0]!.id).toMatch(/^cp-queued-failed:.*:answer:/);
            yield* team.human(asked, "Wake up");
            yield* team.poll;
            yield* team.begin(asked, "awake");
            yield* team.finish(asked, "awake", "Awake");
            yield* team.poll;
            expect(yield* outcome(answer("No, main."))).toContain("may have arrived");
            yield* answer("The release branch.");
            expect(yield* answer("The release branch.")).toMatchObject({ duplicate: true });
            expect(yield* outcome(answer("No, main."))).toContain("already answered");
            yield* team.poll;
            yield* team.poll;
            expect(yield* team.received(asked, "Answer from agent")).toBe(1);
            expect(yield* team.received(asked, "No, main.")).toBe(0);
          }),
        ),
    );

  it.effect(`an answer whose turn starts late is not cut off (${asker} answers)`, () =>
    withTeam({ manager: "home", worker: "home" }, (team, link) =>
      Effect.gen(function* () {
        const records = yield* RemoteAgentStore;
        const pair = yield* askBack(team, link, { asker, asked: "peer" });
        const asked = pair.asked.threadId;
        yield* pair.asker.message(asked, "The release branch.");
        yield* team.human(coordinator, "Send the next task");
        yield* team.begin(coordinator, "next");
        yield* link.home(team.owner.send({ threadId: asked, message: "Now the changelog" }));
        for (let minute = 0; minute < 60; minute += 5) {
          yield* TestClock.adjust("5 minutes");
          yield* team.poll;
        }
        expect(Option.getOrThrow(yield* records.get(asked)).inFlight).toMatchObject({
          noResult: true,
        });
        expect(yield* team.received(asked, "Now the changelog")).toBe(0);
        yield* team.begin(asked, "read");
        yield* team.finish(asked, "read", "Noted");
        yield* team.poll;
        yield* team.poll;
        expect(yield* team.received(asked, "Answer from agent")).toBe(1);
        expect(yield* team.received(asked, "Now the changelog")).toBe(1);
      }),
    ),
  );

  for (const machine of ["current", "older"] as const)
    it.effect(
      `a repeat of an answer that was read holds nothing back (${asker} answers, ${machine} machine)`,
      () =>
        withTeam({ manager: "home", worker: "home" }, (team, link) =>
          Effect.gen(function* () {
            link.capabilities.shellExtras = machine === "current";
            const pair = yield* askBack(team, link, { asker, asked: "peer" });
            const asked = pair.asked.threadId;
            const answer = pair.asker.message(asked, "The release branch.");
            yield* unconfirmed(link, outcome(answer));
            yield* team.poll;
            yield* team.poll;
            yield* team.begin(asked, "read");
            yield* team.finish(asked, "read", "Noted");
            yield* team.poll;
            // A new instruction clears the home's record of the answer.
            yield* expectNextInstruction(team, link, asked);
            yield* team.begin(asked, "next");
            yield* team.finish(asked, "next", "Done");
            yield* team.poll;
            yield* answer;
            yield* team.poll;
            expect(yield* team.received(asked, "Answer from agent")).toBe(1);
            yield* expectNextInstruction(team, link, asked, "And the notes");
          }),
        ),
    );

  for (const machine of ["current", "older"] as const)
    it.effect(
      `an instruction after a repeated answer gets its own result (${asker} answers, ${machine} machine)`,
      () =>
        withTeam({ manager: "home", worker: "home" }, (team, link) =>
          Effect.gen(function* () {
            link.capabilities.shellExtras = machine === "current";
            const { answer, asked } = yield* repeatUnread(team, link);
            yield* answer;
            yield* team.poll;
            yield* instruct(team, link, asked);
            yield* team.poll;
            // The machine accepted the answer, but its turn has not started.
            expect(yield* team.received(asked, "Now the changelog")).toBe(0);
            yield* team.begin(asked, "read");
            yield* team.finish(asked, "read", "Noted");
            yield* team.poll;
            yield* team.poll;
            expect(yield* team.received(asked, "Now the changelog")).toBe(1);
            yield* team.begin(asked, "next");
            yield* team.finish(asked, "next", "Changelog written");
            yield* team.poll;
            yield* team.poll;
            expect(yield* team.received(asked, "Answer from agent")).toBe(1);
            expect(yield* team.received(coordinator, "Noted")).toBe(0);
            expect(yield* team.received(coordinator, "Changelog written")).toBe(1);
          }),
        ),
    );

  it.effect(`an answer with a lost reply is not taken for the next result (${asker} answers)`, () =>
    withTeam({ manager: "home", worker: "home" }, (team, link) =>
      Effect.gen(function* () {
        const pair = yield* askBack(team, link, { asker, asked: "peer" });
        const asked = pair.asked.threadId;
        link.race.loseReply = true;
        yield* outcome(pair.asker.message(asked, "The release branch."));
        expect(link.race.loseReply).toBe(false);
        delete link.silent.read;
        yield* instruct(team, link, asked);
        // The queue sends the answer again by itself before its turn starts.
        yield* team.poll;
        yield* team.poll;
        expect(yield* team.received(asked, "Now the changelog")).toBe(0);
        yield* team.begin(asked, "read");
        yield* team.finish(asked, "read", "Noted");
        yield* team.poll;
        yield* team.poll;
        expect(yield* team.received(asked, "Now the changelog")).toBe(1);
        yield* team.begin(asked, "next");
        yield* team.finish(asked, "next", "Did it");
        yield* team.poll;
        yield* team.poll;
        expect(yield* team.received(asked, "Answer from agent")).toBe(1);
        expect(yield* team.received(coordinator, "Noted")).toBe(0);
        expect(yield* team.received(coordinator, "Did it")).toBe(1);
      }),
    ),
  );

  it.effect(`a repeated answer to a reset agent holds nothing back (${asker} answers)`, () =>
    withTeam({ manager: "home", worker: "home" }, (team, link) =>
      Effect.gen(function* () {
        const { answer, asked } = yield* repeatUnread(team, link);
        yield* team.begin(asked, "read");
        yield* team.finish(asked, "read", "Noted");
        link.silent.reset = asked;
        yield* answer;
        yield* team.poll;
        yield* instruct(team, link, asked);
        yield* TestClock.adjust("3 minutes");
        yield* team.poll;
        yield* team.poll;
        expect(yield* team.received(asked, "Answer from agent")).toBe(1);
        expect(yield* team.received(asked, "Now the changelog")).toBe(1);
      }),
    ),
  );
}

for (const asker of ["peer", "home"] as const)
  it.effect(`an answer refused after it waited can be sent again (${asker} answers)`, () =>
    withTeam({ manager: "home", worker: "home" }, (team, link) =>
      Effect.gen(function* () {
        const pair = yield* askBack(team, link, { asker, asked: "peer" });
        const answer = (text: string) => pair.asker.message(pair.asked.threadId, text);
        yield* team.human(pair.asked.threadId, "Own work");
        yield* team.begin(pair.asked.threadId, "own");
        expect(yield* answer("The release branch.")).toMatchObject({ queued: true });
        yield* team.finish(pair.asked.threadId, "own", "Done");
        link.refusals.push(new PeerError({ kind: "turn-refused", detail: "Not accepted." }));
        yield* team.poll;
        expect(link.refusals).toEqual([]);
        expect(yield* team.received(pair.asked.threadId, "Answer from agent")).toBe(0);
        // The sender had recorded the first one as sent.
        expect(yield* answer("No, main.")).toMatchObject({ answer: true, duplicate: false });
        expect(yield* answer("No, main.")).toMatchObject({ answer: true, duplicate: true });
        expect(yield* outcome(answer("The release branch."))).toContain("already answered");
        yield* team.poll;
        yield* team.poll;
        expect(yield* team.received(pair.asked.threadId, "Answer from agent")).toBe(1);
        expect(yield* team.received(pair.asked.threadId, "No, main.")).toBe(1);
      }),
    ),
  );

it.effect("a linked agent answers a home agent's question with its final message, once", () =>
  withTeam({ manager: "home", worker: "home" }, (team, link) =>
    Effect.gen(function* () {
      const { asker, asked } = yield* askBack(team, link, { asker: "peer", asked: "home" });
      expect(yield* outcome(asker.message(asked.threadId, "The release branch."))).toContain(
        "Put your answer there. Nothing was sent now.",
      );
      yield* team.finish(asker.threadId, "answer", "The release branch.");
      yield* team.poll;
      yield* team.poll;
      expect(yield* team.received(asked.threadId, "The release branch.")).toBe(1);
      const before = yield* team.received(asker.threadId, "");
      yield* team.begin(asked.threadId, "read");
      yield* outcome(asked.message(asker.threadId, "And now?"));
      yield* team.poll;
      expect(yield* team.received(asker.threadId, "")).toBe(before);
    }),
  ),
);

it.effect("an older home refuses an answer clearly and delivers nothing", () =>
  withTeam({ manager: "home", worker: "home" }, (team, link) =>
    Effect.gen(function* () {
      const { asker, asked } = yield* askBack(team, link, { asker: "peer", asked: "peer" });
      link.silent.read = "old";
      const refused = yield* outcome(asker.message(asked.threadId, "The release branch."));
      expect(refused).toContain("Update Control Plane on Home");
      expect(refused).toContain("Nothing was sent");
      yield* team.poll;
      expect(yield* team.received(asked.threadId, "The release branch.")).toBe(0);
      // Once the home is updated, the same answer goes out.
      delete link.silent.read;
      yield* asker.message(asked.threadId, "The release branch.");
      yield* team.poll;
      expect(yield* team.received(asked.threadId, "The release branch.")).toBe(1);
    }),
  ),
);

for (const on of [
  { manager: "home", worker: "peer" },
  { manager: "peer", worker: "peer" },
] as const) {
  const send = (team: Effect.Success<ReturnType<typeof makeTeam>>, message: string) =>
    outcome(team.asManager(team.managerTools.send({ threadId: team.worker, message })));
  /** The manager reads the worker's report in a turn of its own. */
  const review = (team: Effect.Success<ReturnType<typeof makeTeam>>) =>
    Effect.gen(function* () {
      yield* team.finish(team.worker, "draft", "Draft corrected");
      yield* team.poll;
      yield* team.begin(team.manager, "review");
    });
  /** Another instruction from the user, so the manager may send again. */
  const again = (team: Effect.Success<ReturnType<typeof makeTeam>>) =>
    Effect.gen(function* () {
      yield* team.finish(team.manager, "review", "Reviewed");
      yield* team.poll;
      yield* team.human(team.manager, "Go on");
      yield* team.begin(team.manager, "again");
    });

  it.effect(
    `an answer queued behind later work never blocks a worker that then settles (${on.manager} manager)`,
    () =>
      withTeam(on, (team) =>
        Effect.gen(function* () {
          yield* review(team);
          yield* team.human(team.worker, "Own work");
          yield* team.begin(team.worker, "own");
          expect(yield* send(team, "Use the first option")).toBe("sent");
          yield* team.finish(team.worker, "own", "Done");
          yield* team.settle(team.worker);
          yield* again(team);
          expect(yield* send(team, "Next task")).toBe("sent");
          yield* team.poll;
          yield* team.begin(team.worker, "next");
          yield* team.finish(team.worker, "next", "Next done");
          yield* team.poll;
          expect(yield* team.received(team.worker, "Next task")).toBe(1);
        }),
      ),
  );

  it.effect(
    `an answer refused by a Stop never blocks a resumed worker (${on.manager} manager)`,
    () =>
      withTeam(on, (team, link) =>
        Effect.gen(function* () {
          yield* review(team);
          link.race.next = team.stop(team.worker).pipe(Effect.orDie, Effect.asVoid);
          yield* send(team, "Use the first option");
          expect(link.race.next).toBeUndefined();
          yield* team.sleep(team.worker);
          yield* team.poll;
          yield* team.human(team.worker, "Carry on");
          yield* team.begin(team.worker, "resumed");
          yield* team.finish(team.worker, "resumed", "Back");
          yield* again(team);
          expect(yield* send(team, "Next task")).toBe("sent");
          for (const turn of ["one", "two"]) {
            yield* team.poll;
            yield* team.begin(team.worker, turn);
            yield* team.finish(team.worker, turn, "Done");
          }
          yield* team.poll;
          expect(yield* team.received(team.worker, "Next task")).toBe(1);
          expect(yield* team.received(team.worker, "Use the first option")).toBeLessThan(2);
        }),
      ),
  );
}
