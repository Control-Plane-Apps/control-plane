import { PlacedManagerAuthority } from "../mcp/toolkits/agents/placedManagerAuthority.ts";
import { openSend, recoverOpenSends } from "../mcp/toolkits/threads/openSends.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CheckpointRef,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  OrchestrationCommand,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type RemoteAgentRecord,
  ThreadId,
  TurnId,
} from "@cp/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { markFailed } from "../agentMachines/failedSends.ts";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { admissionLayer } from "../agentMachines/admission.ts";
import { PeerError, REACH_REFUSED } from "../agentMachines/AgentMachineClient.ts";
import { AgentMachines, type AgentMachinesShape } from "../agentMachines/AgentMachines.ts";
import { makeRemoteAgentBridge } from "../agentMachines/RemoteAgentBridge.ts";
import { RemoteAgents, RemoteAgentsLive } from "../agentMachines/RemoteAgents.ts";
import { failedSendId } from "../orchestration/resultHandover.ts";
import { RemoteAgentStore, RemoteAgentStoreLive } from "../agentMachines/RemoteAgentStore.ts";
import { isRemoteAgentLocked, withRemoteAgentLock } from "../agentMachines/remoteAgentLock.ts";
import { verifiedRemoteManager } from "../agentMachines/remoteManager.ts";
import {
  fixtureCapacityHost,
  makeFakePeer,
  RemoteAgentsLocalOnly,
  TEST_NOW,
} from "../agentMachines/testFixtures.ts";
import { ENDED_BY_RESTART } from "../orchestration/restartStop.ts";
import { ServerShutdown } from "../serverShutdown.ts";
import { ServerConfig } from "../config.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { McpInvocationContext } from "../mcp/McpInvocationContext.ts";
import { ThreadsToolkitHandlers } from "../mcp/toolkits/threads/handlers.ts";
import { claimInstruction } from "../mcp/toolkits/threads/instructionClaim.ts";
import {
  INSTRUCTION_LIMIT,
  INSTRUCTION_RATE_LIMIT,
  PLACED_CLAIM_KIND,
} from "../mcp/toolkits/threads/instructionWindow.ts";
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
import { OrchestrationCommandInvariantError } from "../orchestration/Errors.ts";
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
import { ProviderSessionDirectoryLive } from "../provider/Layers/ProviderSessionDirectory.ts";
import { ProviderAuthService } from "../provider/Services/ProviderAuthService.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import { ProviderCommandReactorLive } from "../orchestration/Layers/ProviderCommandReactor.ts";
import { ProviderCommandReactor } from "../orchestration/Services/ProviderCommandReactor.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { TextGeneration } from "../textGeneration/TextGeneration.ts";
import { VcsStatusBroadcaster } from "../vcs/VcsStatusBroadcaster.ts";
import { makePlacedAgentPeerHost } from "./placedAgentPeers.ts";
import { AgentCreateLockLive, makePlacedManagerRpc } from "./placedManagerHost.ts";
import { PlacedManagerRpc } from "./placedManagerProtocol.ts";
import { make as makeReach, Reach, ReachError, type ReachShape, unlinkedReach } from "./Reach.ts";
import { makeReachBridge } from "./ReachBridge.ts";
import {
  type OutcomeInput,
  reachRepeat,
  type ReachRequest,
  type ReachResponse,
} from "./reachProtocol.ts";
import { makeReachReceipts } from "./reachReceipts.ts";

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
        getDescriptor: Effect.succeed({ environmentId: machine, label: machine } as never),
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

const withoutInstruction = (request: unknown) => {
  const manage = request as { operation?: { op: string; input: object } };
  if (manage.operation?.op !== "send") return request;
  const { instruction: _omitted, ...input } = manage.operation.input as { instruction?: unknown };
  return { ...manage, operation: { ...manage.operation, input } };
};

/** The request with another origin than the manager's machine really reported. */
const claimOrigin = (request: unknown, origin: object | undefined) => {
  const manage = request as { operation?: { op: string; input: { instruction?: object } } };
  if (!origin || manage.operation?.op !== "send") return request;
  const { input } = manage.operation;
  const instruction = { ...input.instruction, ...origin };
  return { ...manage, operation: { ...manage.operation, input: { ...input, instruction } } };
};

const connect = Effect.fn("connect")(function* (
  dir: string,
  options?: {
    readonly peer: Context.Context<Layer.Success<ReturnType<typeof server>>>;
    readonly requestPrefix: string;
    readonly beforeReceive?: Effect.Effect<void>;
  },
  /** The manager's machine keeps and looks up its messages as a real one does. */
  real = false,
) {
  const peer = options?.peer ?? (yield* Layer.build(Layer.fresh(server(dir, "peer"))));
  const peerEngine = Context.get(peer, OrchestrationEngineService);
  const peerQuery = Context.get(peer, ProjectionSnapshotQuery);
  // Both command queues and projections are real. Simulate the link and its capability check.
  const capabilities = { remoteManagerV1: true, returnLink: true, shellExtras: true };
  const dispatched: string[] = [];
  const refusals: PeerError[] = [];
  // Runs once on the peer, after the home's checks and before the peer admits the next turn.
  // With `loseReply`, the peer admits that turn and its answer never comes back, or an error does.
  // With `drop`, a manager's answer never reaches the home.
  const race: {
    next?: Effect.Effect<void, PeerError>;
    loseReply?: boolean | PeerError;
    drop?: boolean;
  } = {};
  // Reads that get no answer. "worker" fails only after the manager itself was checked.
  // "old" is a machine from before archived threads could be read. "missing" answers without the
  // threads in `hidden`, for example while its Project moves. "no evidence" predates turn evidence.
  const silent: {
    read?:
      | "manager"
      | "worker"
      | "history"
      | "home"
      | "answer"
      | "peer answer"
      | "old"
      | "missing"
      | "no evidence";
    hidden?: ThreadId;
    /** A thread whose session and latest turn are gone, as after a reset. */
    reset?: ThreadId;
    /** Reads of the machine's threads wait for this, as when this server is killed then. */
    hang?: Effect.Effect<never>;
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
        silent.hang
          ? silent.hang
          : silent.read === "manager" || (silent.read === "worker" && ++silent.shells > 1)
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
                  agentTurns: silent.read !== "no evidence",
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
          const failure = race.loseReply === true ? timeout : race.loseReply;
          race.loseReply = false;
          // Nothing else gets through until the test brings the link back.
          silent.read = "manager";
          return yield* failure;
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
  // "older": the home never learns that a send is a new instruction, as when one of the two
  // machines predates it. "twice": each request to the home runs a second time.
  // "loseSend": the home finishes the next message, but its answer never comes back.
  const wire: {
    older?: boolean;
    twice?: boolean;
    loseSend?: boolean;
    /** The home refuses the next send with this text, as an older version words it. */
    refusal?: string;
    /** With a real `Reach`: a message waits for this before or after the home runs it. */
    before?: Effect.Effect<void>;
    after?: Effect.Effect<void>;
    /** With a real `Reach`: the home cannot be reached. */
    down?: boolean;
    /** With a real `Reach`: whatever the home is asked waits for this. */
    asked?: Effect.Effect<void>;
    /** With a real `Reach`: the home cannot say what became of a message. */
    noOutcome?: boolean;
    /** What the manager's machine says about the turn that sends. */
    origin?: { readonly turnId?: string; readonly userMessageId?: string | null };
  } = {};
  const reach: ReachShape = {
    ...unlinkedReach,
    managerInstructionsFor: () => !wire.older,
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
        const { refusal } = wire;
        if (refusal && (input as { operation?: { op: string } }).operation?.op === "send") {
          delete wire.refusal;
          return yield* new ReachError({
            kind: "refused",
            machineId: machine.id,
            machineLabel: machine.label,
            detail: refusal,
            unsent: true,
          });
        }
        if (race.drop && (input as { action?: string }).action === "answer")
          return yield* new ReachError({
            kind: "offline",
            machineId: machine.id,
            machineLabel: machine.label,
            detail: "The connection dropped. It is unknown whether the message arrived.",
          });
        const receive = supportsManage ? host : legacyHost;
        if (options?.beforeReceive) yield* options.beforeReceive;
        const request = {
          op,
          requestId: `${options?.requestPrefix ?? "manager"}-${++calls}`,
          caller: { ...caller, environmentId: "peer", label: "Peer" },
          input: wire.older ? withoutInstruction(input) : claimOrigin(input, wire.origin),
        };
        const response = yield* receive(request).pipe(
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
        if (wire.twice) expect(yield* Effect.isFailure(receive(request))).toBe(true);
        const asked = input as { action?: string; operation?: { op: string } };
        const lose =
          wire.loseSend && (asked.action === "message" || asked.operation?.op === "send");
        if (lose) wire.loseSend = false;
        // The home finished the request, but its answer never came back.
        if (
          silent.read === "answer" ||
          lose ||
          (silent.read === "peer answer" && asked.action === "answer")
        )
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
  const receipts = makeReachReceipts(yield* SqlClient.SqlClient);
  const answer = (request: ReachRequest): Effect.Effect<ReachResponse> =>
    host(request).pipe(
      Effect.match({
        onSuccess: (result) => ({ ok: true as const, result }),
        onFailure: (error) => ({
          ok: false as const,
          error: error.message,
          ...("unsent" in error && error.unsent === true ? { unsent: true as const } : {}),
        }),
      }),
    );
  const realReach = makeReach.pipe(
    Effect.provide(
      Layer.merge(Layer.succeedContext(peer), ServerConfig.layerTest(dir, `${dir}/peer`)).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Effect.provideService(AgentMachines, {
      ...makeFakePeer({ machineId: "home" }).service,
      linked: Effect.succeed([{ id: "home", label: "Home" }]),
      healthOf: () => Effect.succeed({ status: "connected", detail: null, lastSeenAt: null }),
      reach: (_machine, body) =>
        Effect.gen(function* () {
          const request = body as ReachRequest;
          if (wire.asked) yield* wire.asked;
          if (wire.down) return yield* new PeerError({ kind: "unreachable", detail: "No answer." });
          if (request.op === "outcome") {
            if (wire.noOutcome)
              return yield* new PeerError({
                kind: "rejected",
                code: REACH_REFUSED,
                detail: "Unknown operation.",
              });
            const result = yield* receipts
              .outcome("peer", request.input as OutcomeInput)
              .pipe(Effect.orDie);
            return { ok: true, result };
          }
          if (reachRepeat(request.op, request.input) === "read") return yield* answer(request);
          if (wire.before) yield* wire.before;
          const response = yield* receipts.once(request, answer(request));
          if (wire.after) yield* wire.after;
          return response;
        }),
    }),
  );
  const destination = yield* Layer.build(
    Layer.mergeAll(
      Layer.succeedContext(peer),
      RemoteAgentsLocalOnly,
      Layer.succeed(Reach, real ? yield* realReach : reach),
    ),
  );
  return {
    peer,
    peerEngine,
    peerQuery,
    capabilities,
    dispatched,
    refusals,
    race,
    silent,
    wire,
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
            ? outcome(link.destination(client.send({ threadId: child, message, as: "answer" })))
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
                    ? { threadId: child, message: "Correct the total", as: "answer" }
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
          const again = outcome(
            reboot.destination(
              relay || state === "settled" || state === "busy"
                ? restarted.send({
                    threadId: workerId,
                    message: "Correct the total",
                    as: "answer",
                  })
                : restarted.send({
                    threadId: workerId,
                    message: resumeAssignment,
                    followUp: "review-ready",
                  }),
            ),
          );
          expect(yield* again).not.toBe("sent");
          // Other work is a new step for the same worker.
          const next = outcome(
            reboot.destination(
              restarted.send({ threadId: workerId, message: "Check the sources" }),
            ),
          );
          expect(yield* next).toBe("sent");
          expect(yield* next).not.toBe("sent");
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
    status: "ready" | "stopped" | "running" | "error",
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
  const checkpoint = (thread: ThreadId, turn: string, count: number) =>
    dispatch(thread, (createdAt) => ({
      type: "thread.turn.diff.complete",
      commandId: id("diff"),
      threadId: thread,
      turnId: TurnId.make(turn),
      completedAt: createdAt,
      checkpointRef: CheckpointRef.make(`refs/test/${turn}`),
      status: "ready",
      files: [],
      checkpointTurnCount: count,
      createdAt,
    }));
  /** Undoes every turn after the first `count`, as a rewind does. */
  const rewind = (thread: ThreadId, count: number) =>
    dispatch(thread, (createdAt) => ({
      type: "thread.revert.complete",
      commandId: id("rewind"),
      threadId: thread,
      turnCount: count,
      createdAt,
    }));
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
    asCoordinator: link.home,
    poll,
    react,
    begin,
    finish,
    human,
    stop,
    checkpoint,
    rewind,
    sleep: (thread: ThreadId) => session(thread, "stopped"),
    /** The provider failed, which ends the turn. */
    fail: (thread: ThreadId) => session(thread, "error"),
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
      const send = (message: string, as?: "answer") =>
        team.asManager(team.managerTools.send({ threadId: team.worker, message, as }));
      yield* team.finish(team.worker, "draft", "Draft corrected");
      yield* team.poll;
      yield* team.begin(team.manager, "review");
      yield* team.human(team.worker, "Later work");
      yield* team.begin(team.worker, "later");
      yield* send("Old answer", "answer");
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
  it.effect(`only an answer reaches the running turn that asked (${asked})`, () =>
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
        const next = tools.send({ threadId: worker, message: "Then check the sources" });
        expect(yield* link.home(next)).toMatchObject({ queued: true, deliveredAs: "instruction" });
        expect(yield* team.received(worker, "Then check the sources")).toBe(0);
        const answer = tools.send({ threadId: worker, message: "The second total", as: "answer" });
        expect(yield* link.home(answer)).toMatchObject({ queued: false, deliveredAs: "answer" });
        expect(yield* team.received(worker, "The second total")).toBe(1);
        const turn = asked === "coordinator" ? "check" : "draft";
        yield* team.finish(worker, turn, "Done");
        yield* team.poll;
        expect(yield* team.received(worker, "Then check the sources")).toBe(1);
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

it.effect("a cancelled instruction that was refused can be sent again", () =>
  withTeam({ manager: "home", worker: "peer" }, (team, link) =>
    Effect.gen(function* () {
      yield* reviewTurn(team);
      const instruct = team.asManager(
        team.managerTools.message({ to: team.worker, message: "Check the sources" }),
      );
      const sending = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      link.race.next = Deferred.succeed(sending, undefined).pipe(
        Effect.andThen(Deferred.await(cancelled)),
        Effect.andThen(new PeerError({ kind: "turn-refused", detail: "Not accepted." })),
      );
      const call = yield* Effect.forkChild(instruct);
      yield* Deferred.await(sending);
      yield* Fiber.interrupt(call);
      yield* Deferred.succeed(cancelled, undefined);
      while ((yield* team.received(team.manager, "Delivery report")) === 0) yield* Effect.yieldNow;
      expect(yield* team.received(team.worker, "Check the sources")).toBe(0);
      expect(yield* outcome(instruct)).toBe("sent");
      expect(yield* team.received(team.worker, "Check the sources")).toBe(1);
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

// A manager and a worker it created. Only who woke the manager changes.
const TEAMS = [
  { manager: "home", worker: "home" },
  { manager: "home", worker: "peer" },
  { manager: "peer", worker: "home" },
  { manager: "peer", worker: "peer" },
] as const;
type Team = Effect.Success<ReturnType<typeof makeTeam>>;

const tell = (team: Team, message: string, as?: "answer") =>
  outcome(team.asManager(team.managerTools.send({ threadId: team.worker, message, as })));

/** The worker works through whatever waits for it. */
let workTurns = 0;
const workOff = (team: Team) =>
  Effect.gen(function* () {
    for (let i = 0; i < 4; i++) {
      const turn = `rest-${++workTurns}`;
      yield* team.poll;
      yield* team.begin(team.worker, turn);
      yield* team.finish(team.worker, turn, "Done");
    }
  });

/** Opens a manager turn that the worker's finished report started. */
const reviewTurn = (team: Team) =>
  Effect.gen(function* () {
    yield* team.finish(team.worker, "draft", "Draft corrected");
    yield* team.poll;
    yield* team.begin(team.manager, "review");
  });

const ownWork = (team: Team) =>
  Effect.gen(function* () {
    yield* team.human(team.worker, "Own work");
    yield* team.begin(team.worker, "own");
  });

/** Opens a manager turn that the worker's question started, while the worker still works. */
const questionTurn = (
  team: Team,
  link: Link,
  on: { readonly manager: Side; readonly worker: Side },
) =>
  Effect.gen(function* () {
    const asker =
      on.worker === "peer"
        ? yield* link.destination(toolsFor("peer", team.worker))
        : yield* link.home(toolsFor("home", team.worker));
    const ask = asker.message({ to: team.manager, message: "Which total is right?" });
    yield* on.worker === "peer" ? link.destination(ask) : link.home(ask);
    yield* team.poll;
    yield* team.begin(team.manager, "question");
  });

for (const on of TEAMS) {
  const where = `${on.manager} manager, ${on.worker} worker`;
  for (const running of [true, false]) {
    const state = running ? "running" : "finished";

    it.effect(`two different steps follow a worker's report (${where}, ${state})`, () =>
      withTeam(on, (team) =>
        Effect.gen(function* () {
          yield* reviewTurn(team);
          if (running) yield* ownWork(team);
          expect(yield* tell(team, "Correct the total")).toBe("sent");
          expect(yield* tell(team, "Then check the sources")).toBe("sent");
          if (running) yield* team.finish(team.worker, "own", "Done");
          yield* workOff(team);
          expect(yield* team.received(team.worker, "Correct the total")).toBe(1);
          expect(yield* team.received(team.worker, "Then check the sources")).toBe(1);
        }),
      ),
    );

    it.effect(`two different steps follow a worker's question (${where}, ${state})`, () =>
      withTeam(on, (team, link) =>
        Effect.gen(function* () {
          yield* questionTurn(team, link, on);
          if (running)
            yield* outcome(
              team.asManager(
                team.managerTools.message({ to: team.worker, message: "The second total" }),
              ),
            );
          else {
            yield* team.finish(team.worker, "draft", "Draft corrected");
            yield* team.poll;
          }
          expect(yield* tell(team, "Correct the total")).toBe("sent");
          expect(yield* tell(team, "Then check the sources")).toBe("sent");
        }),
      ),
    );

    for (const from of ["user", "report"] as const)
      it.effect(
        `two different steps follow an instruction the coordinator sent from a ${from} turn (${where}, ${state})`,
        () =>
          withTeam(on, (team, link) =>
            Effect.gen(function* () {
              if (from === "report") yield* team.finish(coordinator, "plan", "Planned");
              if (from === "report" || !running) {
                yield* reviewTurn(team);
                yield* team.finish(team.manager, "review", "Reviewed");
                yield* team.poll;
              }
              if (from === "report") {
                yield* team.begin(coordinator, "report");
                if (running) yield* ownWork(team);
              }
              yield* link.home(team.owner.send({ threadId: team.manager, message: "Go on" }));
              yield* team.poll;
              yield* team.begin(team.manager, "next");
              expect(yield* tell(team, "Correct the total")).toBe("sent");
              expect(yield* tell(team, "Then check the sources")).toBe("sent");
            }),
          ),
      );
  }

  for (const tool of ["cp_agent_message", "cp_thread_send"] as const)
    it.effect(`a manager answers its running worker's question once (${where}, ${tool})`, () =>
      withTeam(on, (team, link) =>
        Effect.gen(function* () {
          yield* questionTurn(team, link, on);
          const viaPeer = (message: string) =>
            outcome(team.asManager(team.managerTools.message({ to: team.worker, message })));
          const viaSend = (message: string) => tell(team, message, "answer");
          const answer = tool === "cp_agent_message" ? viaPeer : viaSend;
          const other = tool === "cp_agent_message" ? viaSend : viaPeer;
          expect(yield* answer("The second total")).toBe("sent");
          // The same words again, with either tool, are not a second answer.
          expect(yield* answer("The second total")).not.toBe("sent");
          expect(yield* other("The second total")).not.toBe("sent");
          yield* team.finish(team.worker, "draft", "Draft corrected");
          yield* workOff(team);
          expect(yield* team.received(team.worker, "The second total")).toBe(1);
        }),
      ),
    );

  for (const woke of ["report", "instruction"] as const)
    it.effect(`the same step is delivered once per turn (${where}, ${woke})`, () =>
      withTeam(on, (team, link) =>
        Effect.gen(function* () {
          if (woke === "report") yield* reviewTurn(team);
          else {
            yield* link.home(team.owner.send({ threadId: team.manager, message: "Go on" }));
            yield* team.poll;
            yield* team.begin(team.manager, "next");
          }
          expect(yield* tell(team, "Correct the total")).toBe("sent");
          yield* tell(team, "Correct the total");
          if (woke === "instruction") yield* team.finish(team.worker, "draft", "Draft corrected");
          yield* workOff(team);
          expect(yield* team.received(team.worker, "Correct the total")).toBe(1);
        }),
      ),
    );
}

for (const on of TEAMS)
  for (const woke of ["the failure report", "the coordinator"] as const)
    for (const stopped of [false, true])
      it.effect(
        `a worker whose turn failed ${stopped ? "and that was stopped refuses" : "takes"} new work (${on.manager} manager, ${on.worker} worker, woken by ${woke})`,
        () =>
          withTeam(on, (team, link) =>
            Effect.gen(function* () {
              yield* team.fail(team.worker);
              yield* team.poll;
              expect(yield* team.received(team.manager, "): failed")).toBe(1);
              yield* team.begin(team.manager, "review");
              if (stopped) {
                yield* team.stop(team.worker);
                yield* team.sleep(team.worker);
              }
              if (woke === "the coordinator") {
                yield* team.finish(team.manager, "review", "Reviewed");
                yield* team.poll;
                yield* link.home(team.owner.send({ threadId: team.manager, message: "Go on" }));
                yield* team.poll;
                yield* team.begin(team.manager, "next");
              }
              const before = yield* team.starts(team.worker);
              const said = yield* tell(team, "Try it again");
              if (stopped) expect(said).toContain("was stopped");
              else expect(said).toBe("sent");
              yield* workOff(team);
              const times = stopped ? 0 : 1;
              expect(yield* team.received(team.worker, "Try it again")).toBe(times);
              expect((yield* team.starts(team.worker)) - before).toBe(times);
            }),
          ),
      );

// The coordinator's own message started the worker's last turn, so its report went to the
// coordinator and the manager has no report left to answer.
for (const on of TEAMS)
  for (const running of [false, true]) {
    const where = `${on.manager} manager, ${on.worker} worker, ${running ? "running" : "idle"}`;
    /** The worker does its first work and then what the coordinator asked, and tells it. */
    const relayed = (team: Team, link: Link) =>
      Effect.gen(function* () {
        yield* link.home(team.owner.message({ to: team.worker, message: "Look at the footer" }));
        yield* team.poll;
        yield* team.begin(team.worker, "relayed");
        if (on.worker === "home") {
          const tools = yield* link.home(toolsFor("home", team.worker));
          yield* link.home(tools.message({ to: coordinator, message: "The footer is fine" }));
        }
        yield* team.finish(team.worker, "relayed", "The footer is fine");
        yield* team.finish(coordinator, "plan", "Planned");
        yield* team.poll;
        if (running) yield* ownWork(team);
      });

    for (const woke of ["reviewer", "coordinator", "peer", "worker"] as const)
      it.effect(
        `a manager gives a worker new work after the coordinator used it (${where}, woken by the ${woke})`,
        () =>
          withTeam(on, (team, link) =>
            Effect.gen(function* () {
              let outsider: ThreadId | undefined;
              if (woke === "peer") {
                const created = yield* link.home(
                  team.owner.create({ title: "Outsider", message: "Look", machine: "local" }),
                );
                outsider = created.threadId;
                yield* team.begin(outsider, "look");
              }
              yield* reviewTurn(team);
              let reviewer: ThreadId | undefined;
              if (woke === "reviewer") {
                const created = yield* team.asManager(
                  team.managerTools.create({
                    title: "Reviewer",
                    message: "Review the draft",
                    machine: on.worker === "peer" ? "peer" : "local",
                  }),
                );
                reviewer = created.threadId;
                team.place(reviewer, on.worker);
                yield* team.begin(reviewer, "reviewing");
              }
              if (woke === "coordinator")
                yield* link.home(team.owner.send({ threadId: team.manager, message: "Go on" }));
              if (woke !== "worker") yield* team.finish(team.manager, "review", "Reviewed");
              yield* relayed(team, link);
              if (reviewer) yield* team.finish(reviewer, "reviewing", "Two corrections");
              if (outsider) {
                const tools = yield* link.home(toolsFor("home", outsider));
                yield* link.home(tools.message({ to: team.manager, message: "Totals changed" }));
              }
              yield* team.poll;
              if (woke !== "worker") yield* team.begin(team.manager, "next");

              expect(yield* tell(team, "Correct the total")).toBe("sent");
              expect(yield* tell(team, "Then check the sources")).toBe("sent");
              if (running) yield* team.finish(team.worker, "own", "Done");
              yield* workOff(team);
              expect(yield* team.received(team.worker, "Correct the total")).toBe(1);
              expect(yield* team.received(team.worker, "Then check the sources")).toBe(1);
            }),
          ),
      );

    it.effect(`the coordinator gives a managed worker new work in any turn (${where})`, () =>
      withTeam(on, (team, link) =>
        Effect.gen(function* () {
          yield* reviewTurn(team);
          yield* team.finish(team.manager, "review", "Reviewed");
          yield* relayed(team, link);
          const ask = (message: string) =>
            link.home(team.owner.send({ threadId: team.worker, message }));
          // The report of the worker started this turn, then the one of its manager.
          for (const [turn, one, two] of [
            ["worker-report", "Correct the total", "Then check the sources"],
            ["manager-report", "Correct the title", "Then check the spelling"],
          ] as const) {
            yield* team.begin(coordinator, turn);
            for (const text of [one, two]) {
              const sent = yield* ask(text);
              expect(sent).toMatchObject({ threadId: team.manager, deliveredAs: "instruction" });
              expect(yield* outcome(ask(text))).not.toBe("sent");
            }
            yield* team.finish(coordinator, turn, "Asked");
            for (const text of [one, two]) {
              yield* team.poll;
              yield* team.begin(team.manager, "handle " + text);
              expect(yield* tell(team, text)).toBe("sent");
              yield* team.finish(team.manager, "handle " + text, "Passed on");
              expect(yield* team.received(team.manager, text)).toBe(1);
            }
            yield* team.poll;
          }
          if (running) yield* team.finish(team.worker, "own", "Done");
          yield* workOff(team);
          yield* workOff(team);
          for (const text of ["Correct the total", "Then check the spelling"])
            expect(yield* team.received(team.worker, text)).toBe(1);
        }),
      ),
    );
  }

/** What the coordinator was told about a limit its manager reached. */
const limitNotices = (team: Team) => team.received(coordinator, "Automatic notice");

/** The worker works off its messages, and the manager takes up the report they led to. */
const nextReport = (team: Team, round: number, messages: number) =>
  Effect.gen(function* () {
    yield* team.finish(team.manager, `turn-${round}`, "Sent");
    for (let i = 0; i < messages; i++) {
      yield* team.poll;
      yield* team.begin(team.worker, `work-${round}-${i}`);
      yield* team.finish(team.worker, `work-${round}-${i}`, `Reply ${round}-${i}`);
    }
    yield* team.poll;
    yield* team.begin(team.manager, `turn-${round + 1}`);
  });

for (const on of TEAMS) {
  const where = `${on.manager} manager, ${on.worker} worker`;

  it.effect(
    `a manager and worker that only answer each other stop at the hourly limit (${where})`,
    () =>
      withTeam(on, (team) =>
        Effect.gen(function* () {
          yield* team.finish(team.worker, "draft", "Draft corrected");
          yield* team.poll;
          yield* team.begin(team.manager, "turn-0");
          const rounds = INSTRUCTION_RATE_LIMIT / 2;
          let sent = 0;
          for (let round = 0; round < rounds; round++) {
            for (const part of ["a", "b"]) {
              expect(yield* tell(team, `Point ${round}${part}`), `${round}${part}`).toBe("sent");
              sent++;
            }
            yield* nextReport(team, round, 2);
          }
          expect(sent).toBe(INSTRUCTION_RATE_LIMIT);
          expect(yield* limitNotices(team)).toBe(0);
          // Each try has new text, and a report between them starts a new turn.
          for (const text of ["One more", "And another", "Please"]) {
            const refused = yield* tell(team, text);
            expect(refused).toContain(
              `Hourly limit: its manager sent ${INSTRUCTION_RATE_LIMIT} instructions`,
            );
            expect(refused).toMatch(/The next send is allowed at \d{4}-/);
            expect(refused).toContain("Nothing was sent");
            expect(yield* team.received(team.worker, text)).toBe(0);
          }
          expect(yield* limitNotices(team)).toBe(1);

          // The coordinator answers the notice. That is no message from the user.
          yield* team.finish(coordinator, "plan", "Planned");
          yield* team.poll;
          yield* team.begin(coordinator, "notice");
          yield* outcome(
            team.asCoordinator(team.owner.send({ threadId: team.manager, message: "Go on" })),
          );
          yield* team.finish(coordinator, "notice", "Told it");
          yield* team.finish(team.manager, `turn-${rounds}`, "Waiting");
          yield* team.poll;
          yield* team.begin(team.manager, "told");
          expect(yield* tell(team, "Going on")).toContain("Hourly limit");
          yield* team.poll;
          expect(yield* limitNotices(team)).toBe(1);

          yield* team.finish(team.manager, "told", "Waiting");
          yield* team.human(team.manager, "The work is fine, go on");
          yield* team.begin(team.manager, "user");
          expect(yield* tell(team, "Going on")).toBe("sent");
        }),
      ),
  );

  it.effect(`a long assignment of steps, corrections and reports goes on (${where})`, () =>
    withTeam(on, (team) =>
      Effect.gen(function* () {
        yield* team.finish(team.worker, "draft", "Draft corrected");
        yield* team.poll;
        yield* team.begin(team.manager, "turn-0");
        // Eight hours without a word from the user.
        for (let round = 0; round < 24; round++) {
          expect(yield* tell(team, `Correct part ${round}`)).toBe("sent");
          expect(yield* tell(team, `Then write part ${round + 1}`)).toBe("sent");
          yield* TestClock.adjust("20 minutes");
          yield* nextReport(team, round, 2);
        }
        for (const round of [0, 11, 23])
          expect(yield* team.received(team.worker, `Correct part ${round}`)).toBeGreaterThan(0);
        expect(yield* team.received(team.worker, "Then write part")).toBe(24);
        expect(yield* limitNotices(team)).toBe(0);
      }),
    ),
  );

  it.effect(
    `steps beyond the unfinished limit wait for one to finish, also when sent at once (${where})`,
    () =>
      withTeam(on, (team) =>
        Effect.gen(function* () {
          yield* team.human(team.manager, "Plan the parts");
          yield* team.begin(team.manager, "parts");
          for (let i = 0; i < INSTRUCTION_LIMIT - 4; i++)
            expect(yield* tell(team, `Part ${i}`)).toBe("sent");
          yield* TestClock.adjust("61 minutes");
          const results = yield* Effect.all(
            ["w", "x", "y", "z", "y", "s", "t", "u", "v"].map((part) => tell(team, `Part ${part}`)),
            { concurrency: "unbounded" },
          );
          expect(results.filter((result) => result === "sent")).toHaveLength(4);
          const refused = yield* tell(team, "Part last");
          expect(refused).toContain(
            `${INSTRUCTION_LIMIT} unfinished instructions from its manager`,
          );
          expect(refused).toContain("A slot opens when one of them finishes");
          expect(refused).toContain("Nothing was sent");
          expect(yield* limitNotices(team)).toBe(1);
          yield* team.finish(team.worker, "draft", "Draft corrected");
          yield* team.poll;
          yield* team.begin(team.worker, "part-0");
          expect(yield* tell(team, "Part last")).toContain(`${INSTRUCTION_LIMIT} unfinished`);
          yield* team.finish(team.worker, "part-0", "Part done");
          yield* team.poll;
          expect(yield* tell(team, "Part last")).toBe("sent");
          // Held back again right away: still the same episode.
          expect(yield* tell(team, "Part after")).toContain(`${INSTRUCTION_LIMIT} unfinished`);
          expect(yield* limitNotices(team)).toBe(1);
        }),
      ),
  );

  it.effect(`limits, repeats and the notice survive a restart (${where})`, () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "limit-restart-" });
      const count = Effect.gen(function* () {
        const query = yield* ProjectionSnapshotQuery;
        const detail = Option.getOrThrow(yield* query.getThreadDetailSnapshot(coordinator));
        return detail.thread.messages.filter((m) => m.text.includes("Automatic notice")).length;
      });
      const ids = yield* Effect.gen(function* () {
        const link = yield* connect(dir);
        const team = yield* makeTeam(link, yield* initializeHome(dir), on);
        yield* team.human(team.manager, "Plan the parts");
        yield* team.begin(team.manager, "parts");
        for (let i = 0; i < 20; i++) expect(yield* tell(team, `Part ${i}`)).toBe("sent");
        return { manager: team.manager, worker: team.worker };
      }).pipe(Effect.scoped, Effect.provide(Layer.fresh(server(dir, "home"))));
      const reopened = Effect.gen(function* () {
        const link = yield* connect(dir);
        const side = on.manager === "peer" ? link.destination : link.home;
        const tools = yield* side(toolsFor(on.manager, ids.manager));
        return (message: string) => outcome(side(tools.send({ threadId: ids.worker, message })));
      });
      yield* Effect.gen(function* () {
        const tell = yield* reopened;
        expect(yield* tell("Part 3")).toContain("already claimed");
        for (let i = 20; i < INSTRUCTION_LIMIT; i++) expect(yield* tell(`Part ${i}`)).toBe("sent");
        expect(yield* tell("Part next")).toContain(`${INSTRUCTION_LIMIT} unfinished`);
        expect(yield* count).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(Layer.fresh(server(dir, "home"))));
      yield* Effect.gen(function* () {
        yield* TestClock.adjust("3 hours");
        const tell = yield* reopened;
        expect(yield* tell("Part later")).toContain(`${INSTRUCTION_LIMIT} unfinished`);
        expect(yield* count).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(Layer.fresh(server(dir, "home"))));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
}

/** A machine that did answer, but not in a way that says what became of the message. */
const unexplained = new PeerError({ kind: "rejected", detail: "No answer" });

/** Fills the manager's unfinished limit with sends that never come to an end. */
const LOST = {
  "never arrived": (team: Team, link: Link) =>
    Effect.gen(function* () {
      for (let i = 0; i < INSTRUCTION_LIMIT; i++) {
        link.refusals.push(unexplained);
        expect(yield* tell(team, `Part ${i}`)).not.toBe("sent");
      }
      expect(link.refusals).toEqual([]);
    }),
  "arrived, but the home never heard so": (team: Team, link: Link) =>
    Effect.gen(function* () {
      for (let i = 0; i < INSTRUCTION_LIMIT; i++) {
        link.race.loseReply = unexplained;
        expect(yield* tell(team, `Part ${i}`)).not.toBe("sent");
        delete link.silent.read;
        yield* team.begin(team.worker, `part-${i}`);
        yield* team.finish(team.worker, `part-${i}`, "Done");
      }
    }),
  "run, but reported as unverified": (team: Team, link: Link) =>
    Effect.gen(function* () {
      const store = yield* RemoteAgentStore;
      const sql = yield* SqlClient.SqlClient;
      for (let i = 0; i < INSTRUCTION_LIMIT; i++) {
        expect(yield* tell(team, `Part ${i}`)).toBe("sent");
        yield* team.poll;
        yield* team.begin(team.worker, `part-${i}`);
        yield* store.update(team.worker, (record) => ({
          ...record,
          inFlight: record.inFlight && { ...record.inFlight, quarantined: true as const },
        }));
        yield* team.finish(team.worker, `part-${i}`, "Done");
        yield* team.poll;
      }
      const reported = yield* sql`SELECT 1 FROM orchestration_command_receipts
        WHERE instr(command_id,${team.worker}) AND command_id GLOB '*:unverified'`;
      expect(reported.length).toBeGreaterThanOrEqual(INSTRUCTION_LIMIT);
      // An unverified result proves nothing, so without the machine's answer all of them count.
      link.silent.read = "history";
      expect(yield* tell(team, "Part early")).toContain(`${INSTRUCTION_LIMIT} unfinished`);
      delete link.silent.read;
    }),
  "cleared by a Stop": (team: Team) =>
    Effect.gen(function* () {
      yield* ownWork(team);
      for (let i = 0; i < INSTRUCTION_LIMIT; i++)
        expect(yield* tell(team, `Part ${i}`)).toBe("sent");
      yield* team.asManager(team.managerTools.stop(team.worker));
      yield* team.sleep(team.worker);
      yield* team.poll;
      yield* team.human(team.worker, "Carry on");
      yield* team.begin(team.worker, "resumed");
      yield* team.finish(team.worker, "resumed", "Back");
    }),
  "running when the worker was stopped": (team: Team, link: Link) =>
    Effect.gen(function* () {
      for (let i = 0; i < INSTRUCTION_LIMIT; i++) {
        expect(yield* tell(team, `Part ${i}`)).toBe("sent");
        yield* team.poll;
        yield* team.begin(team.worker, `part-${i}`);
        yield* team.asManager(team.managerTools.stop(team.worker));
        yield* team.sleep(team.worker);
        yield* team.poll;
        yield* team.human(team.worker, "Carry on");
        yield* team.begin(team.worker, `resumed-${i}`);
        yield* team.finish(team.worker, `resumed-${i}`, "Back");
        yield* team.poll;
      }
      link.silent.read = "history";
      expect(yield* tell(team, "Part early")).toContain(`${INSTRUCTION_LIMIT} unfinished`);
      delete link.silent.read;
      // They arrived, so none of them may count as refused, and their words stay taken.
      const sql = yield* SqlClient.SqlClient;
      expect(
        yield* sql`SELECT 1 FROM orchestration_command_receipts
          WHERE command_id GLOB 'cp-instruction-refused:*'`,
      ).toEqual([]);
      expect(yield* tell(team, "Part 0")).toContain("already claimed");
    }),
};

for (const on of TEAMS.filter(({ worker }) => worker === "peer")) {
  const where = `${on.manager} manager, ${on.worker} worker`;

  for (const [how, lose] of Object.entries(LOST))
    it.effect(`instructions that were lost give their slots back (${where}, ${how})`, () =>
      withTeam(on, (team, link) =>
        Effect.gen(function* () {
          yield* reviewTurn(team);
          yield* lose(team, link);
          yield* TestClock.adjust("3 minutes");
          expect(yield* tell(team, "Part next")).toBe("sent");
          expect(yield* limitNotices(team)).toBe(/unverified|stopped/.test(how) ? 1 : 0);
          // All of them were cleared at once, so the machine is not asked again.
          link.silent.read = "history";
          expect(yield* tell(team, "Part later")).toBe("sent");
          delete link.silent.read;
          yield* workOff(team);
          expect(yield* team.received(team.worker, "Part next")).toBe(1);
          expect(yield* team.received(team.worker, "Part later")).toBe(1);
        }),
      ),
    );

  for (const [state, says] of [
    ["history", "Peer did not answer"],
    ["no evidence", "Update Control Plane on Peer"],
  ] as const)
    it.effect(`lost instructions keep counting while nobody can tell (${where}, ${state})`, () =>
      withTeam(on, (team, link) =>
        Effect.gen(function* () {
          yield* reviewTurn(team);
          yield* LOST["never arrived"](team, link);
          yield* TestClock.adjust("3 minutes");
          link.silent.read = state;
          const refused = yield* tell(team, "Part next");
          expect(refused).toContain(`${INSTRUCTION_LIMIT} unfinished instructions`);
          expect(refused).toContain(says);
          expect(refused).toContain("Nothing was sent");
          expect(yield* team.received(team.worker, "Part next")).toBe(0);
          expect(yield* limitNotices(team)).toBe(1);
          delete link.silent.read;
          expect(yield* tell(team, "Part next")).toBe("sent");
        }),
      ),
    );

  it.effect(`instructions that wait or run are never given back (${where})`, () =>
    withTeam(on, (team, link) =>
      Effect.gen(function* () {
        yield* reviewTurn(team);
        expect(yield* tell(team, "Part 0")).toBe("sent");
        yield* team.begin(team.worker, "part-0");
        for (let i = 1; i < INSTRUCTION_LIMIT; i++)
          expect(yield* tell(team, `Part ${i}`)).toBe("sent");
        yield* TestClock.adjust("3 minutes");
        expect(yield* tell(team, "Part next")).toContain(`${INSTRUCTION_LIMIT} unfinished`);
        // Its end is known, but the home has not heard of it.
        yield* team.finish(team.worker, "part-0", "Done");
        expect(yield* tell(team, "Part next")).toContain(`${INSTRUCTION_LIMIT} unfinished`);
        yield* team.poll;
        expect(yield* tell(team, "Part next")).toBe("sent");
        expect(link.silent.read).toBeUndefined();
      }),
    ),
  );

  for (const arrived of [true, false])
    it.effect(
      `an instruction without a response waits, runs once and then frees its slot (${where}, ${arrived ? "arrived" : "never arrived"})`,
      () =>
        withTeam(on, (team, link) =>
          Effect.gen(function* () {
            yield* reviewTurn(team);
            if (arrived) link.race.loseReply = true;
            else link.refusals.push(new PeerError({ kind: "timeout", detail: "No answer" }));
            expect(yield* tell(team, "Part 0")).toBe("sent");
            delete link.silent.read;
            for (let i = 1; i < INSTRUCTION_LIMIT; i++)
              expect(yield* tell(team, `Part ${i}`)).toBe("sent");
            expect(yield* tell(team, "Part next")).toContain(`${INSTRUCTION_LIMIT} unfinished`);
            for (let i = 0; i < 3; i++) yield* team.poll;
            expect(yield* team.received(team.worker, "Part 0")).toBe(1);
            expect(yield* team.received(team.worker, "Part ")).toBe(1);
            yield* team.begin(team.worker, "part-0");
            yield* team.finish(team.worker, "part-0", "Done");
            yield* team.poll;
            expect(yield* tell(team, "Part next")).toBe("sent");
            expect(yield* tell(team, "Part 0")).toContain("already claimed");
            yield* team.poll;
            expect(yield* team.received(team.worker, "Part 0")).toBe(1);
          }),
        ),
    );

  it.effect(`a send that may still be on its way keeps its slot (${where})`, () =>
    withTeam(on, (team, link) =>
      Effect.gen(function* () {
        yield* reviewTurn(team);
        yield* LOST["never arrived"](team, link);
        expect(yield* tell(team, "Part next")).toContain(`${INSTRUCTION_LIMIT} unfinished`);
      }),
    ),
  );
}

it.effect("claims whose send was cut off before it left give their slots back (home worker)", () =>
  withTeam({ manager: "home", worker: "home" }, (team, link) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const engine = yield* OrchestrationEngineService;
      yield* reviewTurn(team);
      for (let i = 0; i < INSTRUCTION_LIMIT; i++)
        yield* claimInstruction(sql, engine, {
          sender: team.manager,
          target: team.worker,
          active: TurnId.make("review"),
          parent: null,
          text: `Part ${i}`,
        });
      expect(yield* tell(team, "Part next")).toContain(`${INSTRUCTION_LIMIT} unfinished`);
      yield* TestClock.adjust("3 minutes");
      expect(yield* tell(team, "Part next")).toBe("sent");
      expect(yield* tell(team, "Part later")).toBe("sent");
      expect(link.silent.read).toBeUndefined();
    }),
  ),
);

for (const worker of ["home", "peer"] as const) {
  const on = { manager: "peer", worker } as const;

  const viaPeer = (team: Team, to: ThreadId, message: string) =>
    outcome(team.asManager(team.managerTools.message({ to, message })));

  for (const tool of ["cp_agent_message", "cp_thread_send"] as const)
    it.effect(
      `a message waiting for a linked manager does not block its answer (${worker} worker, ${tool})`,
      () =>
        withTeam(on, (team, link) =>
          Effect.gen(function* () {
            yield* reviewTurn(team);
            yield* link.home(team.owner.send({ threadId: team.manager, message: "Unrelated" }));
            yield* team.poll;
            const answer =
              tool === "cp_thread_send"
                ? tell(team, "The second total", "answer")
                : viaPeer(team, team.worker, "The second total");
            expect(yield* answer).toBe("sent");
            yield* workOff(team);
            expect(yield* team.received(team.worker, "The second total")).toBe(1);
          }),
        ),
    );

  for (const waits of [false, true])
    for (const tool of ["cp_agent_message", "cp_thread_send"] as const)
      it.effect(
        `an older linked manager answers a report once (${worker} worker, ${tool}, a message waits: ${waits})`,
        () =>
          withTeam(on, (team, link) =>
            Effect.gen(function* () {
              link.wire.older = true;
              yield* reviewTurn(team);
              if (waits) {
                yield* link.home(team.owner.send({ threadId: team.manager, message: "Unrelated" }));
                yield* link.home(team.owner.send({ threadId: team.manager, message: "Later" }));
                yield* team.poll;
              }
              const answer = (text: string) =>
                tool === "cp_thread_send"
                  ? tell(team, text, "answer")
                  : viaPeer(team, team.worker, text);
              expect(yield* answer("The second total")).toBe("sent");
              // Neither a repeat nor another answer to the same report goes out.
              expect(yield* answer("The second total")).not.toBe("sent");
              expect(yield* answer("The first total")).not.toBe("sent");
              yield* workOff(team);
              expect(yield* team.received(team.worker, "The second total")).toBe(1);
              expect(yield* team.received(team.worker, "The first total")).toBe(0);
              yield* team.finish(team.manager, "review", "Reviewed");
              yield* team.poll;
              if (!waits) return;
              // Both waiting messages arrive once, in their order.
              expect(yield* team.received(team.manager, "Unrelated")).toBe(1);
              expect(yield* team.received(team.manager, "Later")).toBe(0);
              yield* team.begin(team.manager, "unrelated");
              yield* team.finish(team.manager, "unrelated", "Done");
              yield* team.poll;
              expect(yield* team.received(team.manager, "Unrelated")).toBe(1);
              expect(yield* team.received(team.manager, "Later")).toBe(1);
            }),
          ),
      );

  it.effect(
    `a queued answer outlasts its manager's outage and arrives once (${worker} worker)`,
    () =>
      withTeam(on, (team, link) =>
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          yield* questionTurn(team, link, on);
          expect(yield* tell(team, "The second total", "answer")).toBe("sent");
          expect(yield* tell(team, "Then check the sources")).toBe("sent");
          link.silent.read = "manager";
          yield* store.update(team.manager, (record) => ({
            ...record,
            unreachableSince: TEST_NOW,
            lastPhase: "stale" as const,
          }));
          yield* team.poll;
          delete link.silent.read;
          yield* team.finish(team.worker, "draft", "Drafted");
          yield* workOff(team);
          expect(yield* team.received(team.worker, "The second total")).toBe(1);
          expect(yield* team.received(team.worker, "Then check the sources")).toBe(1);
        }),
      ),
  );

  // Each of these refuses for itself, so a waiting message changes neither the outcome nor its text.
  for (const [state, text] of [
    ["manager on hold", "on hold"],
    ["manager stopping", "stopped or settled"],
    ["manager stopped", "already closed"],
    ["manager turn suppressed", "stopped or settled"],
    ["manager ended", "stopped or settled"],
    ["manager unconfirmed", "still confirming"],
    ["manager moving", "moving to another machine"],
    ["manager unknown", "No active placement"],
    ["Project moving", "Project is moving"],
    ["worker stopped", "was stopped"],
    ["worker awaits approval", "awaits approval"],
  ] as const)
    it.effect(
      `an older linked manager's answer is refused with and without a waiting message (${worker} worker, ${state})`,
      () =>
        Effect.gen(function* () {
          const refusals: string[] = [];
          for (const waits of [false, true])
            yield* withTeam(on, (team, link) =>
              Effect.gen(function* () {
                link.wire.older = true;
                yield* reviewTurn(team);
                if (waits) {
                  yield* link.home(
                    team.owner.send({ threadId: team.manager, message: "Unrelated" }),
                  );
                  yield* team.poll;
                }
                const store = yield* RemoteAgentStore;
                const set = (patch: (record: RemoteAgentRecord) => Partial<RemoteAgentRecord>) =>
                  store.update(team.manager, (record) => ({ ...record, ...patch(record) }));
                const kept = Option.getOrThrow(yield* store.get(team.manager));
                expect(kept.queuedSends).toHaveLength(waits ? 1 : 0);
                if (state === "manager on hold") yield* set(() => ({ waitId: "hold" }));
                if (state === "manager stopping") yield* set(() => ({ stoppingAt: TEST_NOW }));
                if (state === "manager stopped") yield* link.home(team.owner.stop(team.manager));
                if (state === "manager turn suppressed")
                  yield* set(({ inFlight }) => ({
                    inFlight: inFlight && { ...inFlight, suppressed: true },
                  }));
                if (state === "manager ended") yield* set(() => ({ endedAt: TEST_NOW }));
                if (state === "manager unconfirmed")
                  yield* set(() => ({ unreachableSince: TEST_NOW, lastPhase: "stale" }));
                if (state === "manager moving")
                  yield* set(() => ({
                    handoff: {
                      waitId: "move",
                      destinationId: "office",
                      projectId: "peer-project",
                      sourceRoot: "/work/acme",
                      targetRoot: "/office/acme",
                      branch: "main",
                      commit: "c".repeat(40),
                      digest: "d",
                      createdAt: TEST_NOW,
                    },
                  }));
                if (state === "manager unknown") yield* store.remove(team.manager);
                if (state === "Project moving") {
                  const sql = yield* SqlClient.SqlClient;
                  yield* sql`INSERT INTO project_move_fences (project_id, move_id) VALUES (${kept.homeProjectId}, 'move')`;
                }
                if (state === "worker stopped") yield* team.enter(team.worker, "stopped");
                if (state === "worker awaits approval") yield* team.enter(team.worker, "approval");
                const refused = yield* tell(team, "The second total", "answer");
                expect(refused).not.toBe("sent");
                expect(refused).toContain(text);
                refusals.push(refused);
                expect(yield* team.received(team.worker, "The second total")).toBe(0);
              }),
            );
          expect(refusals[1]).toBe(refusals[0]);
        }),
    );

  // The home has not confirmed the manager since an outage, so only its state can refuse new work.
  for (const [state, text] of [
    ["unconfirmed", null],
    ["Stop pending", "stopped or settled"],
    ["Stop unconfirmed", "stopped or settled"],
    ["on hold", "on hold"],
    ["moving", "moving to another machine"],
    ["lost", "no longer tracks"],
    ["ended", "stopped or settled"],
    ["record removed", "No active placement"],
    ["Project moving", "Project is moving"],
  ] as const)
    it.effect(`an unconfirmed linked manager gives new work (${worker} worker, ${state})`, () =>
      withTeam(on, (team) =>
        Effect.gen(function* () {
          yield* reviewTurn(team);
          const store = yield* RemoteAgentStore;
          const kept = Option.getOrThrow(yield* store.get(team.manager));
          const changes: Partial<Record<typeof state, Partial<RemoteAgentRecord>>> = {
            "Stop pending": { stoppingAt: TEST_NOW },
            "Stop unconfirmed": {
              inFlight: {
                messageId: "review",
                replyTo: "peer-coordinator",
                sentAt: TEST_NOW,
                baselineTurnId: null,
                ...kept.inFlight,
                suppressed: true,
              },
            },
            "on hold": { waitId: "hold" },
            moving: {
              handoff: {
                waitId: "move",
                destinationId: "office",
                projectId: "peer-project",
                sourceRoot: "/work/acme",
                targetRoot: "/office/acme",
                branch: "main",
                commit: "c".repeat(40),
                digest: "d",
                createdAt: TEST_NOW,
              },
            },
            lost: { state: "lost" },
            ended: { endedAt: TEST_NOW },
          };
          yield* store.put({
            ...kept,
            unreachableSince: TEST_NOW,
            lastPhase: "stale",
            ...changes[state],
          });
          if (state === "record removed") yield* store.remove(team.manager);
          if (state === "Project moving") {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`INSERT INTO project_move_fences (project_id, move_id) VALUES (${kept.homeProjectId}, 'move')`;
          }
          const result = yield* tell(team, "Redo part two");
          if (text === null) expect(result).toBe("sent");
          else expect(result).toContain(text);
          expect(yield* team.received(team.worker, "Redo part two")).toBe(text === null ? 1 : 0);
        }),
      ),
    );

  it.effect(
    `a linked manager's answers to questions count toward the limit (${worker} worker)`,
    () =>
      withTeam(on, (team, link) =>
        Effect.gen(function* () {
          yield* questionTurn(team, link, on);
          for (let i = 0; i < INSTRUCTION_LIMIT; i++)
            expect(
              yield* i % 2 ? viaPeer(team, team.worker, `Part ${i}`) : tell(team, `Part ${i}`),
            ).toBe("sent");
          for (const refused of [
            yield* viaPeer(team, team.worker, "Part next"),
            yield* tell(team, "Part later"),
          ]) {
            expect(refused).toContain(
              `${INSTRUCTION_LIMIT} unfinished instructions from its manager`,
            );
            expect(refused).toContain("Nothing was sent");
          }
          expect(yield* limitNotices(team)).toBe(1);
        }),
      ),
  );

  it.effect(`a question between other agents gets at most one answer (${worker})`, () =>
    withTeam(on, (team, link) =>
      Effect.gen(function* () {
        const { threadId: outsider } = yield* link.home(
          team.owner.create({ title: "Outsider", message: "Look around", machine: "local" }),
        );
        yield* team.begin(outsider, "look");
        const tools = yield* link.home(toolsFor("home", outsider));
        yield* link.home(team.owner.send({ threadId: team.manager, message: "Go on" }));
        yield* team.poll;
        yield* team.begin(team.manager, "next");
        expect(yield* viaPeer(team, outsider, "Which total is right?")).toBe("sent");
        yield* team.finish(team.manager, "next", "Asked");
        yield* team.finish(outsider, "look", "Looked");
        yield* team.poll;
        yield* team.begin(outsider, "question");
        yield* link.home(tools.message({ to: team.manager, message: "Which one do you mean?" }));
        yield* team.poll;
        yield* team.begin(team.manager, "answered");
        const answered = (yield* viaPeer(team, outsider, "The second")) === "sent";
        for (const more of ["Or the third", "And the fourth?"])
          expect(yield* viaPeer(team, outsider, more)).not.toBe("sent");
        yield* team.finish(outsider, "question", "Asked back");
        yield* team.poll;
        expect(yield* team.received(outsider, "The second")).toBe(answered ? 1 : 0);
        if (!answered) return;
        // An answer cannot be answered, so the exchange ends here.
        yield* team.begin(outsider, "read");
        for (const more of ["And now?", "Anything else?"])
          expect(
            yield* outcome(link.home(tools.message({ to: team.manager, message: more }))),
          ).not.toBe("sent");
      }),
    ),
  );

  it.effect(
    `an older home refuses an answer to a question without sending it (${worker} worker)`,
    () =>
      withTeam(on, (team, link) =>
        Effect.gen(function* () {
          link.wire.older = true;
          yield* questionTurn(team, link, on);
          for (const answer of [
            viaPeer(team, team.worker, "The second total"),
            tell(team, "The second total"),
          ]) {
            const refused = yield* answer;
            expect(refused).toContain("Nothing was sent");
            expect(refused).toContain("Update Control Plane on Home");
          }
          // Nothing left, so the same words may go once the home is updated.
          link.wire.older = false;
          expect(yield* viaPeer(team, team.worker, "The second total")).toBe("sent");
          yield* team.finish(team.worker, "draft", "Draft corrected");
          yield* workOff(team);
          expect(yield* team.received(team.worker, "The second total")).toBe(1);
        }),
      ),
  );

  it.effect(`only a refusal that an update prevents asks for one (${worker} worker)`, () =>
    withTeam(on, (team, link) =>
      Effect.gen(function* () {
        link.wire.older = true;
        yield* reviewTurn(team);
        for (const [refusal, update] of [
          ["Only a one-off agent you manage can receive this request.", true],
          ['"Worker" is archived. Create a new agent for this work. Nothing was sent.', false],
          ["Your own thread is on hold. This is temporary. Nothing was sent.", false],
        ] as const) {
          link.wire.refusal = refusal;
          const refused = yield* tell(team, "Correct the total");
          expect(link.wire.refusal).toBeUndefined();
          expect(refused).toContain(refusal);
          expect(refused.split("Nothing was sent.")).toHaveLength(2);
          expect(refused.includes("Update Control Plane on Home")).toBe(update);
        }
        // A real refusal about the report, from a home that names its reasons.
        const refused = yield* tell(team, "Correct the total");
        expect(refused.split("Nothing was sent.")).toHaveLength(2);
        expect(refused).toContain("Update Control Plane on Home");
      }),
    ),
  );

  it.effect(`the home runs a repeated request once (${worker} worker)`, () =>
    withTeam(on, (team, link) =>
      Effect.gen(function* () {
        yield* reviewTurn(team);
        expect(yield* tell(team, "Correct the total")).toBe("sent");
        link.wire.twice = true;
        expect(yield* tell(team, "Then check the sources")).toBe("sent");
        yield* workOff(team);
        expect(yield* team.received(team.worker, "Then check the sources")).toBe(1);
      }),
    ),
  );

  it.effect(
    `without new instructions on both machines the older rule holds (${worker} worker)`,
    () =>
      withTeam(on, (team, link) =>
        Effect.gen(function* () {
          link.wire.older = true;
          yield* reviewTurn(team);
          // New work never goes out as an answer without the manager's say.
          const work = yield* tell(team, "Correct the total");
          expect(work).toContain("Nothing was sent");
          expect(work).toContain("Update Control Plane on Home");
          expect(yield* tell(team, "Correct the total", "answer")).toBe("sent");
          const repeat = yield* tell(team, "Correct the total");
          expect(repeat).toContain("already claimed");
          expect(repeat).toContain("may have arrived");
          for (const as of [undefined, "answer"] as const) {
            const refused = yield* tell(team, "Then check the sources", as);
            expect(refused).toContain("Nothing was sent");
            expect(refused).toContain("Update Control Plane on Home");
          }
          expect(yield* viaPeer(team, team.worker, "Then check the sources")).not.toBe("sent");
          yield* workOff(team);
          expect(yield* team.received(team.worker, "Correct the total")).toBe(1);
          expect(yield* team.received(team.worker, "Then check the sources")).toBe(0);
          // Reports go first, so the manager takes those up before the next request.
          yield* team.finish(team.manager, "review", "Reviewed");
          for (const turn of ["read-1", "read-2", "read-3"]) {
            yield* team.poll;
            yield* team.begin(team.manager, turn);
            yield* team.finish(team.manager, turn, "Read");
          }
          yield* link.home(team.owner.send({ threadId: team.manager, message: "Go on" }));
          yield* team.poll;
          yield* team.begin(team.manager, "next");
          expect(yield* tell(team, "Write the summary")).toBe("sent");
          expect(yield* tell(team, "Write the summary")).toContain("already claimed");
          yield* workOff(team);
          expect(yield* team.received(team.worker, "Write the summary")).toBe(1);
          // The next send after the update works.
          link.wire.older = false;
          expect(yield* tell(team, "Then check the sources")).toBe("sent");
        }),
      ),
  );
}

for (const on of TEAMS) {
  const where = `${on.manager} manager, ${on.worker} worker`;
  const manage = (team: Team, threadId: ThreadId, message: string, as?: "instruction" | "answer") =>
    team.asManager(team.managerTools.send({ threadId, message, as }));

  it.effect(`new work sent in a report's turn goes all the way (${where})`, () =>
    withTeam(on, (team, link) =>
      Effect.gen(function* () {
        // The manager reports, and that report starts the coordinator's turn.
        yield* reviewTurn(team);
        yield* team.finish(team.manager, "review", "First part done");
        yield* team.finish(coordinator, "plan", "Planned");
        yield* team.poll;
        yield* team.begin(coordinator, "read");
        const order = team.owner.send({ threadId: team.manager, message: "Install the update" });
        expect(yield* link.home(order)).toMatchObject({ deliveredAs: "instruction" });
        expect(yield* outcome(link.home(order))).toContain("already claimed");
        yield* team.finish(coordinator, "read", "Sent");
        yield* team.poll;
        const reports = yield* team.received(coordinator, "First part done");
        expect(yield* team.received(team.manager, "Install the update")).toBe(1);
        expect(yield* team.received(team.manager, "Answer for your existing assignment")).toBe(0);

        // It may ask about that work, and instruct its worker and a new one.
        yield* team.begin(team.manager, "install");
        expect(
          yield* team.asManager(
            team.managerTools.message({ to: coordinator, message: "Which channel?" }),
          ),
        ).toMatchObject({ deliveredAs: "message" });
        expect(yield* manage(team, team.worker, "Install it")).toMatchObject({
          deliveredAs: "instruction",
        });
        const { threadId: second } = yield* team.asManager(
          team.managerTools.create({
            title: "Checker",
            message: "Check the install",
            machine: on.worker === "peer" ? "peer" : "local",
          }),
        );
        team.place(second, on.worker);
        yield* team.finish(team.manager, "install", "Handed out");
        yield* team.poll;
        yield* team.begin(team.worker, "work");
        const asker =
          on.worker === "peer"
            ? yield* link.destination(toolsFor("peer", team.worker))
            : yield* link.home(toolsFor("home", team.worker));
        const ask = asker.message({ to: team.manager, message: "Which folder?" });
        yield* on.worker === "peer" ? link.destination(ask) : link.home(ask);
        yield* team.finish(team.worker, "work", "Installed");
        yield* team.poll;

        // Whichever of the two woke it, the manager sends both their next step.
        yield* team.begin(team.manager, "next");
        for (const [worker, text] of [
          [team.worker, "Then restart it"],
          [second, "Then check the restart"],
        ] as const)
          expect(yield* manage(team, worker, text)).toMatchObject({ deliveredAs: "instruction" });
        yield* team.finish(team.manager, "next", "Sent");
        yield* workOff(team);
        yield* team.begin(second, "check");
        yield* team.finish(second, "check", "Checked");
        yield* team.poll;
        for (const text of ["Install it", "Then restart it"])
          expect(yield* team.received(team.worker, text)).toBe(1);
        expect(yield* team.received(second, "Then check the restart")).toBe(1);
        expect(yield* team.received(coordinator, "First part done")).toBe(reports);
      }),
    ),
  );

  it.effect(`an answer stays an answer, however often it is sent (${where})`, () =>
    withTeam(on, (team) =>
      Effect.gen(function* () {
        yield* reviewTurn(team);
        for (const text of ["Use the second total", "And the third"])
          expect(yield* manage(team, team.worker, text, "answer")).toMatchObject({
            deliveredAs: "answer",
          });
        const more = team.managerTools.message({ to: team.worker, message: "And the fourth" });
        expect(yield* team.asManager(more)).toMatchObject({ deliveredAs: "answer" });
        expect(yield* outcome(team.asManager(more))).not.toBe("sent");
        expect(yield* tell(team, "And the third")).toContain("already claimed");
        yield* workOff(team);
        for (const text of ["Use the second total", "And the third", "And the fourth"])
          expect(yield* team.received(team.worker, text)).toBe(1);
        expect(yield* team.received(team.worker, "no new work or permissions")).toBe(3);
      }),
    ),
  );

  it.effect(`a coordinator and manager that answer each other stop at the limit (${where})`, () =>
    withTeam(on, (team, link) =>
      Effect.gen(function* () {
        yield* reviewTurn(team);
        yield* team.finish(team.manager, "review", "Reviewed");
        yield* team.finish(coordinator, "plan", "Planned");
        yield* team.poll;
        const order = (message: string, as?: "answer") =>
          outcome(link.home(team.owner.send({ threadId: team.manager, message, as })));
        let sent = 0;
        let refused = "";
        for (let round = 0; round <= INSTRUCTION_RATE_LIMIT && !refused; round++) {
          yield* team.begin(coordinator, `ping-${round}`);
          const told = yield* order(`Thought ${round}`, round % 2 ? "answer" : undefined);
          if (told === "sent") sent++;
          else refused = told;
          yield* team.finish(coordinator, `ping-${round}`, "Sent");
          yield* team.poll;
          yield* team.begin(team.manager, `pong-${round}`);
          if (told === "sent")
            yield* outcome(
              team.asManager(
                team.managerTools.message({ to: coordinator, message: `Reply ${round}` }),
              ),
            );
          yield* team.finish(team.manager, `pong-${round}`, `Report ${round}`);
          yield* team.poll;
        }
        expect(sent).toBe(INSTRUCTION_RATE_LIMIT);
        expect(refused).toContain("Hourly limit");
      }),
    ),
  );
}

it.effect("an older manager's machine is told when its message went out as an answer", () =>
  withTeam({ manager: "peer", worker: "home" }, (team, link) =>
    Effect.gen(function* () {
      yield* reviewTurn(team);
      // That machine sends no instruction field, and any reply to a report is an answer to it.
      link.wire.older = true;
      const sent = team.managerTools.send({
        threadId: team.worker,
        message: "Correct the total",
        as: "answer",
      });
      expect((yield* team.asManager(sent)).threadTitle).toContain(
        "delivered as an answer about its last report, not as new work. Update Control Plane on Peer",
      );
    }),
  ),
);

/** A fake provider on the worker's machine. Returns what the worker's agent really gets to read. */
const workerProvider = Effect.fn("workerProvider")(function* (team: Team, link: Link, side: Side) {
  const query = side === "peer" ? link.peerQuery : yield* ProjectionSnapshotQuery;
  // A session in another folder would be restarted, which ends the running turn.
  const cwd = (yield* query.getShellSnapshot()).projects[0]!.workspaceRoot;
  const prompts: string[] = [];
  /** The turn the agent is working on. Only an answer to that turn may join it. */
  const live: { activeTurnId?: TurnId } = {};
  const driverKind = ProviderDriverKind.make("codex");
  const session = {
    threadId: team.worker,
    provider: driverKind,
    providerInstanceId: codex,
    status: "ready" as const,
    runtimeMode: "approval-required" as const,
    resumeCursor: { threadId: "synthetic" },
    createdAt: TEST_NOW,
    updatedAt: TEST_NOW,
    cwd,
    model: "gpt-5.4",
  };
  const provider = Layer.mock(ProviderService)({
    getInstanceInfo: (instanceId) =>
      Effect.succeed({
        instanceId,
        driverKind,
        displayName: undefined,
        enabled: true,
        continuationIdentity: { driverKind, continuationKey: "codex:home:/synthetic" },
      }),
    getCapabilities: () => Effect.succeed({ sessionModelSwitch: "in-session" as const }),
    listSessions: () => Effect.sync(() => [{ ...session, ...live }]),
    startSession: () => Effect.succeed(session),
    sendTurn: (input) =>
      Effect.sync(() => {
        prompts.push(input.input ?? "");
        return { threadId: input.threadId, turnId: TurnId.make(`provider-${prompts.length}`) };
      }),
  });
  const commands = ProviderCommandReactorLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        provider,
        ProviderSessionDirectoryLive.pipe(Layer.provide(ProviderSessionRuntime.layer)),
        Layer.mock(ProviderAuthService, { tryHandlePromptCommand: () => Effect.succeed(false) }),
        makeProviderRegistryLayer(),
        Layer.mock(GitWorkflowService.GitWorkflowService)({}),
        Layer.mock(TextGeneration)({}),
        Layer.mock(VcsStatusBroadcaster)({}),
        ServerSettings.ServerSettingsService.layerTest({}),
      ),
    ),
    Layer.provide(ServerConfig.layerTest(cwd, { prefix: "worker-provider-" })),
  );
  const start = Effect.gen(function* () {
    const reactor = Context.get(yield* Layer.build(commands), ProviderCommandReactor);
    yield* reactor.start();
    return reactor.drain;
  });
  const drain = yield* side === "peer" ? start.pipe(Effect.provide(link.peer)) : start;
  return { prompts, live, drain };
});

const ANSWERS = [
  { by: "manager", manager: "peer", worker: "home" },
  { by: "manager", manager: "peer", worker: "peer" },
  { by: "manager", manager: "home", worker: "home" },
  { by: "manager", manager: "home", worker: "peer" },
  { by: "coordinator", manager: "home", worker: "home" },
  { by: "coordinator", manager: "home", worker: "peer" },
] as const;

// "answer lost": the home sends the message, but the manager's machine never hears so.
// "worker lost": the same between the home and the worker's machine.
for (const on of ANSWERS)
  for (const first of ["cp_agent_message", "cp_thread_send"] as const)
    for (const state of [
      "works",
      "answer lost",
      "worker lost",
      "home silent",
      "old home",
    ] as const) {
      if (on.manager === "home" && state !== "works" && state !== "worker lost") continue;
      if (on.worker === "home" && state === "worker lost") continue;
      it.effect(
        `a retried answer never hides that it arrived (${on.by}, ${on.manager} to ${on.worker}, ${first}, ${state})`,
        () =>
          withTeam(on, (team, link) =>
            Effect.gen(function* () {
              const coordinates = on.by === "coordinator";
              const asker = coordinates ? coordinator : team.manager;
              const tools = coordinates ? team.owner : team.managerTools;
              const act = coordinates ? team.asCoordinator : team.asManager;
              const turn = coordinates ? "check" : "draft";
              let worker = team.worker;
              if (coordinates) {
                const task = { title: "Checker", message: "Check the totals" };
                const machine = on.worker === "peer" ? "peer" : "local";
                worker = (yield* link.home(team.owner.create({ ...task, machine }))).threadId;
                team.place(worker, on.worker);
                yield* team.begin(worker, turn);
                yield* team.finish(coordinator, "plan", "Planned");
                yield* team.poll;
                yield* team.begin(coordinator, "report");
                yield* team.finish(coordinator, "report", "Read");
                const side = on.worker === "peer" ? link.destination : link.home;
                const question = yield* side(toolsFor(on.worker, worker));
                yield* side(
                  question.message({ to: coordinator, message: "Which total is right?" }),
                );
                yield* team.poll;
                yield* team.begin(coordinator, "question");
              } else yield* questionTurn(team, link, on);
              const { prompts, live, drain } = yield* workerProvider(
                { ...team, worker },
                link,
                on.worker,
              );
              live.activeTurnId = TurnId.make(turn);
              const text = "The second total";
              const viaPeer = outcome(act(tools.message({ to: worker, message: text })));
              const viaSend = outcome(
                act(tools.send({ threadId: worker, message: text, as: "answer" })),
              );
              link.wire.older = state === "old home";
              link.wire.loseSend = state === "answer lost";
              link.race.loseReply = state === "worker lost";
              if (state === "home silent") link.silent.read = "home";
              let left = false;
              for (const send of first === "cp_agent_message"
                ? [viaPeer, viaPeer, viaSend]
                : [viaSend, viaSend, viaPeer]) {
                const said = yield* overTime(send);
                delete link.silent.read;
                yield* TestClock.adjust("1 second");
                yield* drain;
                if (left) {
                  expect(said).toContain("may have arrived");
                  expect(said).not.toMatch(/nothing was sent|wasn't sent/i);
                }
                left ||= !/nothing was sent|wasn't sent/i.test(said);
              }
              yield* team.finish(asker, "question", "Answered");
              yield* team.finish(worker, turn, "Checked");
              delete live.activeTurnId;
              for (let i = 0; i < 4; i++) {
                yield* team.poll;
                delete link.silent.read;
                yield* TestClock.adjust("1 second");
                yield* drain;
                yield* team.begin(worker, `later-${i}`);
                yield* team.finish(worker, `later-${i}`, "Done");
              }
              expect(left).toBe(state !== "old home");
              // A home that never answered may still have taken the message, so no retry is sent.
              const absent =
                state === "old home" || (state === "home silent" && first === "cp_thread_send");
              expect(yield* team.received(worker, text)).toBe(absent ? 0 : 1);
              expect(prompts.filter((prompt) => prompt.includes(text))).toHaveLength(
                absent ? 0 : 1,
              );
            }),
          ),
      );
    }

const peerTo = (team: Team, to: ThreadId, message: string) =>
  outcome(team.asManager(team.managerTools.message({ to, message })));

for (const on of TEAMS) {
  const where = `${on.manager} manager, ${on.worker} worker`;

  for (const before of [3, 4])
    it.effect(
      `a limit notice and the manager's own messages do not cost each other (${where}, ${before} before it)`,
      () =>
        withTeam(on, (team) =>
          Effect.gen(function* () {
            yield* team.human(team.manager, "Plan the parts");
            yield* team.begin(team.manager, "parts");
            for (let i = 0; i < before; i++)
              expect(yield* peerTo(team, coordinator, `Progress ${i}`)).toBe("sent");
            for (let i = 0; i < INSTRUCTION_LIMIT; i++)
              expect(yield* tell(team, `Part ${i}`)).toBe("sent");
            expect(yield* tell(team, "Part next")).toContain("The coordinator has been told");
            expect(yield* limitNotices(team)).toBe(1);
            // The notice took none of the four messages, and did not start them again either.
            for (let i = before; i < 4; i++)
              expect(yield* peerTo(team, coordinator, `Progress ${i}`)).toBe("sent");
            expect(yield* peerTo(team, coordinator, "Progress 4")).not.toBe("sent");

            yield* team.finish(team.manager, "parts", "Sent");
            yield* team.human(team.manager, "More parts");
            yield* team.begin(team.manager, "more");
            for (let i = 0; i < INSTRUCTION_LIMIT; i++)
              expect(yield* tell(team, `More ${i}`)).toBe("sent");
            expect(yield* tell(team, "More next")).toContain("The coordinator has been told");
            expect(yield* limitNotices(team)).toBe(2);
          }),
        ),
    );

  it.effect(`a later limit episode gets a notice of its own (${where})`, () =>
    withTeam(on, (team) =>
      Effect.gen(function* () {
        yield* team.human(team.manager, "Plan the parts");
        yield* team.begin(team.manager, "parts");
        for (let i = 0; i < INSTRUCTION_LIMIT; i++)
          expect(yield* tell(team, `Part ${i}`)).toBe("sent");
        expect(yield* tell(team, "Part next")).toContain("The coordinator has been told");
        yield* TestClock.adjust("61 minutes");
        expect(yield* tell(team, "Part next")).toContain("The coordinator has been told");
        expect(yield* limitNotices(team)).toBe(1);
        yield* team.finish(team.worker, "draft", "Draft corrected");
        yield* workOff(team);
        let sent = 0;
        let refused = "";
        for (; sent < 8 && !refused; sent++) {
          const result = yield* tell(team, `Later ${sent}`);
          if (result !== "sent") refused = result;
        }
        expect(sent).toBeGreaterThan(1);
        expect(refused).toContain("The coordinator has been told");
        expect(yield* limitNotices(team)).toBe(2);
      }),
    ),
  );

  for (const tool of ["cp_agent_message", "cp_thread_send"] as const)
    it.effect(
      `an answer to an open question goes out beyond the unfinished limit (${where}, ${tool})`,
      () =>
        withTeam(on, (team, link) =>
          Effect.gen(function* () {
            yield* questionTurn(team, link, on);
            for (let i = 0; i < INSTRUCTION_LIMIT; i++)
              expect(yield* tell(team, `Part ${i}`)).toBe("sent");
            expect(yield* tell(team, "Part next")).toContain(`${INSTRUCTION_LIMIT} unfinished`);
            const answer = (text: string) =>
              tool === "cp_thread_send"
                ? tell(team, text, "answer")
                : peerTo(team, team.worker, text);
            expect(yield* answer("The second total")).toBe("sent");
            // It opened no way around the limit.
            expect(yield* tell(team, "Part next")).toContain("unfinished");
            expect(yield* tell(team, "The third total", "answer")).not.toBe("sent");
            yield* team.finish(team.worker, "draft", "Draft corrected");
            for (let i = 0; i < INSTRUCTION_LIMIT / 4 + 1; i++) yield* workOff(team);
            expect(yield* team.received(team.worker, "The second total")).toBe(1);
            expect(yield* team.received(team.worker, "The third total")).toBe(0);
          }),
        ),
    );

  it.effect(`an answer to an open question still counts per hour (${where})`, () =>
    withTeam(on, (team, link) =>
      Effect.gen(function* () {
        yield* team.finish(team.worker, "draft", "Draft corrected");
        yield* team.poll;
        yield* team.begin(team.manager, "turn-0");
        const rounds = INSTRUCTION_RATE_LIMIT / 2 - 1;
        for (let round = 0; round < rounds; round++) {
          for (const part of ["a", "b"])
            expect(yield* tell(team, `Point ${round}${part}`)).toBe("sent");
          yield* nextReport(team, round, 2);
        }
        for (const part of ["a", "b"]) expect(yield* tell(team, `Last ${part}`)).toBe("sent");
        yield* team.finish(team.manager, `turn-${rounds}`, "Sent");
        yield* team.poll;
        yield* team.begin(team.worker, "last");
        yield* questionTurn(team, link, on);
        expect(yield* tell(team, "The second total", "answer")).toContain(
          `Hourly limit: its manager sent ${INSTRUCTION_RATE_LIMIT} instructions`,
        );
        yield* TestClock.adjust("61 minutes");
        expect(yield* tell(team, "The second total", "answer")).toBe("sent");
      }),
    ),
  );

  it.effect(`cp_agent_message answers a question after the asking turn has ended (${where})`, () =>
    withTeam(on, (team, link) =>
      Effect.gen(function* () {
        yield* questionTurn(team, link, on);
        yield* team.finish(team.worker, "draft", "Draft corrected");
        yield* team.poll;
        expect(yield* peerTo(team, team.worker, "The second total")).toBe("sent");
        yield* workOff(team);
        expect(yield* team.received(team.worker, "The second total")).toBe(1);
      }),
    ),
  );

  it.effect(`a send cut off after its claim never goes out twice (${where})`, () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "claim-crash-" });
      const ids = yield* Effect.gen(function* () {
        const engine = yield* OrchestrationEngineService;
        let crash = false;
        const cut = OrchestrationEngineService.of({
          ...engine,
          dispatch: (command, options) =>
            engine
              .dispatch(command, options)
              .pipe(
                Effect.tap(() =>
                  crash &&
                  command.type === "thread.activity.append" &&
                  ["agent-instruction.claim", PLACED_CLAIM_KIND].includes(command.activity.kind)
                    ? Effect.interrupt
                    : Effect.void,
                ),
              ),
        });
        return yield* Effect.gen(function* () {
          const link = yield* connect(dir);
          const team = yield* makeTeam(link, yield* initializeHome(dir), on);
          yield* reviewTurn(team);
          crash = true;
          const cutOff = yield* Effect.exit(tell(team, "Part 0"));
          expect(Exit.isFailure(cutOff) && Cause.hasInterrupts(cutOff.cause)).toBe(true);
          return { manager: team.manager, worker: team.worker };
        }).pipe(Effect.provideService(OrchestrationEngineService, cut));
      }).pipe(Effect.scoped, Effect.provide(Layer.fresh(server(dir, "home"))));
      yield* Effect.gen(function* () {
        const peer = yield* Layer.build(Layer.fresh(server(dir, "peer")));
        const link = yield* connect(dir, { peer, requestPrefix: "reopened" });
        const side = on.manager === "peer" ? link.destination : link.home;
        const tools = yield* side(toolsFor(on.manager, ids.manager));
        const send = (message: string) =>
          outcome(side(tools.send({ threadId: ids.worker, message })));
        const query = on.worker === "peer" ? link.peerQuery : yield* ProjectionSnapshotQuery;
        // Nobody can prove that it never left, so the same words are not sent again.
        expect(yield* send("Part 0")).toContain("already claimed");
        for (let i = 1; i < INSTRUCTION_LIMIT; i++) expect(yield* send(`Part ${i}`)).toBe("sent");
        expect(yield* send("Part next")).toContain(`${INSTRUCTION_LIMIT} unfinished`);
        yield* TestClock.adjust("3 minutes");
        // A new attempt has its slot, because the message is not where the worker runs.
        expect(yield* send("Part next")).toBe("sent");
        const { thread } = Option.getOrThrow(yield* query.getThreadDetailSnapshot(ids.worker));
        expect(thread.messages.filter(({ text }) => text.includes("Part 0"))).toHaveLength(0);
      }).pipe(Effect.scoped, Effect.provide(Layer.fresh(server(dir, "home"))));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  for (const state of ["idle", "settled"] as const)
    it.effect(`steps sent at once to an ${state} worker each arrive once (${where})`, () =>
      withTeam(on, (team) =>
        Effect.gen(function* () {
          yield* reviewTurn(team);
          if (state === "settled") yield* team.settle(team.worker);
          const parts = ["Part 0", "Part 1", "Part 2"];
          expect(
            yield* Effect.forEach(parts, (part) => tell(team, part), { concurrency: "unbounded" }),
          ).toEqual(["sent", "sent", "sent"]);
          // The first one started a turn, so nobody can settle the worker under the others.
          expect(Exit.isFailure(yield* Effect.exit(team.settle(team.worker)))).toBe(true);
          yield* workOff(team);
          for (const part of parts) expect(yield* team.received(team.worker, part), part).toBe(1);
        }),
      ),
    );

  for (const cut of on.worker === "peer" ? (["thread", "first message"] as const) : [])
    it.effect(`sends to a worker whose creation was cut off cost no slot (${where}, ${cut})`, () =>
      withTeam(on, (team, link) =>
        Effect.gen(function* () {
          yield* reviewTurn(team);
          const create = team.asManager(
            team.managerTools.create({
              title: "Checker",
              message: "Check the draft",
              machine: "peer",
              clientRequestId: "checker",
            }),
          );
          if (cut === "thread")
            for (let i = 0; i < 4; i++)
              link.refusals.push(new PeerError({ kind: "timeout", detail: "No answer" }));
          else link.race.loseReply = true;
          expect(yield* outcome(create)).not.toBe("sent");
          link.refusals.length = 0;
          delete link.silent.read;
          const send = (message: string) =>
            outcome(team.asManager(team.managerTools.send({ threadTitle: "Checker", message })));
          const early = yield* send("Part 0");
          // The same request finishes the creation instead of starting a second one.
          expect(yield* outcome(create)).toBe("sent");
          const later = yield* send("Part 0");
          // Refused before it left, so the same words go now. Sent, so they do not go again.
          if (early === "sent") expect(later).toContain("already claimed");
          else expect(later).toBe("sent");
          for (let i = 1; i < INSTRUCTION_LIMIT; i++) expect(yield* send(`Part ${i}`)).toBe("sent");
          expect(yield* send("Part next")).toContain(`${INSTRUCTION_LIMIT} unfinished`);
          const { agents } = yield* team.asManager(team.managerTools.list());
          const made = agents.filter(({ title }) => title === "Checker");
          expect(made).toHaveLength(1);
          const checker = made[0]!.threadId;
          team.place(checker, "peer");
          yield* team.poll;
          yield* team.begin(checker, "check");
          yield* team.finish(checker, "check", "Checked");
          yield* team.poll;
          yield* team.poll;
          expect(yield* team.received(checker, "Check the draft")).toBe(1);
          expect(yield* team.received(checker, "Part 0")).toBe(1);
        }),
      ),
    );

  for (const woke of ["user", "report", "question"] as const)
    it.effect(`the same words with both send tools at once arrive once (${where}, ${woke})`, () =>
      withTeam(on, (team, link) =>
        Effect.gen(function* () {
          if (woke === "report") yield* reviewTurn(team);
          else if (woke === "question") yield* questionTurn(team, link, on);
          else {
            yield* team.human(team.manager, "Go on");
            yield* team.begin(team.manager, "next");
          }
          const message = peerTo(team, team.worker, "Correct the total");
          const send = tell(team, "Correct the total");
          const said = yield* Effect.all([message, send, message, send], {
            concurrency: "unbounded",
          });
          expect(said.filter((result) => result === "sent")).toHaveLength(1);
          for (const again of [message, send])
            expect(yield* again).toContain("already claimed in this turn");
          if (woke !== "report") yield* team.finish(team.worker, "draft", "Draft corrected");
          yield* workOff(team);
          expect(yield* team.received(team.worker, "Correct the total")).toBe(1);
        }),
      ),
    );

  it.effect(`a refused message leaves its words free for the other send tool (${where})`, () =>
    withTeam(on, (team) =>
      Effect.gen(function* () {
        yield* team.human(team.manager, "Go on");
        yield* team.begin(team.manager, "next");
        let refused = "sent";
        let text = "";
        for (let i = 0; refused === "sent"; i++) {
          expect(i).toBeLessThan(6);
          text = `Detail ${i}`;
          refused = yield* peerTo(team, team.worker, text);
        }
        expect(refused).toMatch(/budget exhausted|You already sent/);
        expect(yield* tell(team, text)).toBe("sent");
        yield* team.finish(team.worker, "draft", "Draft corrected");
        yield* workOff(team);
        yield* workOff(team);
        expect(yield* team.received(team.worker, text)).toBe(1);
      }),
    ),
  );
}

it.effect("a limit refusal does not claim that the coordinator was told when it was not", () =>
  withTeam({ manager: "home", worker: "home" }, (team) =>
    Effect.gen(function* () {
      yield* team.human(team.manager, "Plan the parts");
      yield* team.begin(team.manager, "parts");
      for (let i = 0; i < INSTRUCTION_LIMIT; i++)
        expect(yield* tell(team, `Part ${i}`)).toBe("sent");
      const engine = yield* OrchestrationEngineService;
      const refused = yield* claimInstruction(
        yield* SqlClient.SqlClient,
        {
          ...engine,
          dispatch: (command, options) =>
            engine.dispatch(
              // The engine rejects this one, and keeps the rejection under the command's id.
              command.type === "thread.message.user.append"
                ? { ...command, threadId: ThreadId.make("missing") }
                : command,
              options,
            ),
        },
        {
          sender: team.manager,
          target: team.worker,
          active: TurnId.make("parts"),
          parent: null,
          text: "Part next",
          manager: { title: "Manager", targetTitle: "Worker", coordinator },
        },
      ).pipe(Effect.flip);
      if (!("detail" in refused)) return yield* Effect.die(refused);
      expect(refused.detail).toContain(`${INSTRUCTION_LIMIT} unfinished`);
      expect(refused.detail).not.toContain("has been told");
      expect(refused.detail).toContain("The coordinator could not be told");
      // The next refusal tries again.
      expect(yield* tell(team, "Part next")).toContain("The coordinator has been told");
      expect(yield* limitNotices(team)).toBe(1);
    }),
  ),
);

for (const worker of ["home", "peer"] as const) {
  const on = { manager: "peer", worker } as const;

  it.effect(`a linked manager sends only from the turn it runs (${worker} worker)`, () =>
    withTeam(on, (team, link) =>
      Effect.gen(function* () {
        yield* team.human(team.manager, "Go on");
        yield* team.begin(team.manager, "next");
        link.wire.origin = { turnId: "earlier" };
        const refused = yield* tell(team, "Correct the total");
        expect(refused).toContain("The turn that sends this has ended. Nothing was sent");
        expect(yield* team.received(team.worker, "Correct the total")).toBe(0);
        delete link.wire.origin;
        expect(yield* tell(team, "Correct the total")).toBe("sent");
      }),
    ),
  );

  for (const reported of ["older than the last one", "dated in the future"] as const)
    it.effect(
      `a linked manager's limits never restart from a message that is out of order (${worker} worker, ${reported})`,
      () =>
        withTeam(on, (team, link) =>
          Effect.gen(function* () {
            const idOf = (text: string) =>
              link.peerQuery
                .getThreadDetailSnapshot(team.manager)
                .pipe(
                  Effect.map(
                    (detail) =>
                      Option.getOrThrow(detail).thread.messages.find((m) => m.text === text)!.id,
                  ),
                );
            const fill = (part: string) =>
              Effect.gen(function* () {
                for (let i = 0; i < INSTRUCTION_LIMIT; i++)
                  expect(yield* tell(team, `${part} ${i}`)).toBe("sent");
              });
            yield* team.human(team.manager, "First request");
            yield* team.begin(team.manager, "first");
            yield* tell(team, "Outline");
            yield* team.finish(team.manager, "first", "Sent");
            yield* team.human(team.manager, "Second request");
            yield* team.begin(team.manager, "second");
            yield* fill("Part");
            if (reported === "older than the last one")
              link.wire.origin = { userMessageId: yield* idOf("First request") };
            else {
              yield* team.finish(team.manager, "second", "Sent");
              const ahead = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }));
              yield* link.peerEngine.dispatch({
                type: "thread.turn.start",
                threadId: team.manager,
                commandId: CommandId.make("ahead"),
                message: {
                  messageId: MessageId.make("ahead"),
                  role: "user",
                  text: "Third request",
                  attachments: [],
                },
                runtimeMode: "approval-required",
                interactionMode: "default",
                createdAt: ahead,
              });
              yield* team.begin(team.manager, "third");
            }
            expect(yield* tell(team, "Next")).toContain(`${INSTRUCTION_LIMIT} unfinished`);
            if (reported === "older than the last one") return;
            // The home's own clock decides when that moment has come.
            yield* TestClock.adjust("61 minutes");
            expect(yield* tell(team, "Next")).toBe("sent");
          }),
        ),
    );

  for (const reported of ["unknown", "none", "from an agent"] as const)
    it.effect(
      `a linked manager's limits restart only for a real user message (${worker} worker, ${reported})`,
      () =>
        withTeam(on, (team, link) =>
          Effect.gen(function* () {
            yield* team.human(team.manager, "Plan the parts");
            yield* team.begin(team.manager, "parts");
            for (let i = 0; i < INSTRUCTION_LIMIT; i++)
              expect(yield* tell(team, `Part ${i}`)).toBe("sent");
            yield* team.finish(team.manager, "parts", "Sent");
            yield* link.home(team.owner.send({ threadId: team.manager, message: "Go on" }));
            yield* team.poll;
            yield* team.begin(team.manager, "told");
            const { thread } = Option.getOrThrow(
              yield* link.peerQuery.getThreadDetailSnapshot(team.manager),
            );
            const request = thread.messages.findLast(({ text }) => text.includes("Go on"))!;
            link.wire.origin = {
              userMessageId:
                reported === "none" ? null : reported === "unknown" ? "made-up" : request.id,
            };
            expect(yield* tell(team, "Part next")).toContain(`${INSTRUCTION_LIMIT} unfinished`);
            delete link.wire.origin;
            yield* team.finish(team.manager, "told", "Waiting");
            yield* team.human(team.manager, "The work is fine, go on");
            yield* team.begin(team.manager, "user");
            // While its machine cannot show the message, the limits go on as before.
            link.silent.read = "history";
            expect(yield* tell(team, "Part next")).toContain(`${INSTRUCTION_LIMIT} unfinished`);
            delete link.silent.read;
            expect(yield* tell(team, "Part next")).toBe("sent");
          }),
        ),
    );
}

for (const worker of ["home", "peer"] as const)
  for (const cause of [
    "another worker's report waits",
    "a coordinator message waits",
    "the report is unconfirmed",
    "the report is closed",
  ] as const)
    it.effect(
      `an answer is refused only for its own report, and new work never (${worker} worker, ${cause})`,
      () =>
        withTeam({ manager: "peer", worker }, (team, link) =>
          Effect.gen(function* () {
            const send = tell(team, "Redo part two", "answer");
            yield* team.poll;
            yield* team.finish(team.worker, "draft", "Draft corrected");
            if (cause === "the report is unconfirmed") link.race.loseReply = true;
            yield* team.poll;
            yield* team.begin(team.manager, "review");
            if (cause === "another worker's report waits") {
              const { threadId: other } = yield* team.asManager(
                team.managerTools.create({
                  title: "Checker",
                  message: "Check the draft",
                  machine: worker === "peer" ? "peer" : "local",
                }),
              );
              team.place(other, worker);
              yield* team.begin(other, "check");
              yield* team.finish(other, "check", "Checked");
              yield* team.poll;
            } else if (cause === "a coordinator message waits") {
              expect(
                yield* outcome(
                  link.home(team.owner.send({ threadId: team.manager, message: "One more thing" })),
                ),
              ).toBe("sent");
            } else if (cause === "the report is closed") {
              yield* team.finish(team.manager, "review", "Reviewed");
              yield* team.poll;
              // The provider went on by itself, for example after background work.
              yield* team.begin(team.manager, "background");
            }
            delete link.silent.read;
            const listed = yield* team.asManager(team.managerTools.list());
            expect(listed.agents.map((agent) => agent.threadId)).toContain(team.worker);
            // New work has a claim of its own, so none of this holds it back.
            expect(yield* tell(team, "Check part three")).toBe("sent");
            const told = yield* send;
            if (cause.endsWith("waits")) {
              expect(told).toBe("sent");
              yield* workOff(team);
              expect(yield* team.received(team.worker, "Redo part two")).toBe(1);
              return;
            }
            expect(told).toMatch(/"Writer" is still yours, but .* Nothing was sent\.$/);
            expect(told).toContain(
              cause === "the report is closed" ? "already closed" : "has not confirmed yet",
            );
            // The refusal's advice works, and the refused message never arrives by itself.
            yield* team.finish(
              team.manager,
              cause === "the report is closed" ? "background" : "review",
              "Reviewed",
            );
            yield* TestClock.adjust("2 minutes");
            yield* team.poll;
            yield* team.human(team.manager, "Go on");
            yield* team.begin(team.manager, "next");
            expect(yield* team.received(team.worker, "Redo part two")).toBe(0);
            expect(yield* send).toBe("sent");
            yield* workOff(team);
            expect(yield* team.received(team.worker, "Redo part two")).toBe(1);
          }),
        ),
    );

for (const worker of ["home", "peer"] as const)
  for (const state of ["confirmed", "unconfirmed"] as const) {
    it.effect(
      `a linked manager gives new work after a home restart while reports wait for it (${worker} worker, ${state})`,
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "waiting-restart-" });
          const ids = yield* Effect.gen(function* () {
            const link = yield* connect(dir);
            const team = yield* makeTeam(link, yield* initializeHome(dir), {
              manager: "peer",
              worker,
            });
            yield* reviewTurn(team);
            for (const title of ["Checker", "Reader"]) {
              const { threadId } = yield* team.asManager(
                team.managerTools.create({
                  title,
                  message: "Check the draft",
                  machine: worker === "peer" ? "peer" : "local",
                }),
              );
              team.place(threadId, worker);
              yield* team.begin(threadId, title);
              yield* team.finish(threadId, title, "Checked");
              yield* team.poll;
            }
            return { manager: team.manager, worker: team.worker };
          }).pipe(Effect.scoped, Effect.provide(Layer.fresh(server(dir, "home"))));

          yield* Effect.gen(function* () {
            const link = yield* connect(dir);
            const store = yield* RemoteAgentStore;
            const tools = yield* link.destination(toolsFor("peer", ids.manager));
            const send = (message: string, as?: "answer") =>
              outcome(link.destination(tools.send({ threadId: ids.worker, message, as })));
            const kept = Option.getOrThrow(yield* store.get(ids.manager));
            expect(kept.queuedSends).toHaveLength(2);
            const set = (patch: Partial<typeof kept>) =>
              store.update(ids.manager, () => ({ ...kept, ...patch }));
            const mark =
              state === "unconfirmed"
                ? { unreachableSince: TEST_NOW, lastPhase: "stale" as const }
                : {};
            // Whatever really stops the manager still does.
            yield* set({ ...mark, waitId: "hold" });
            expect(yield* send("Correct the total")).toContain("on hold");
            yield* set({ ...mark, stoppingAt: TEST_NOW });
            expect(yield* send("Correct the total")).toContain("stopped or settled");
            yield* set(mark);
            if (state === "unconfirmed")
              expect(yield* send("The second total", "answer")).toContain("still confirming");

            expect(yield* send("Correct the total")).toBe("sent");
            expect(yield* send("Then check the sources")).toBe("sent");
            expect(yield* send("Correct the total")).toContain("already claimed");
            const query = worker === "peer" ? link.peerQuery : yield* ProjectionSnapshotQuery;
            const { thread } = Option.getOrThrow(yield* query.getThreadDetailSnapshot(ids.worker));
            expect(
              thread.messages.filter(({ text }) => text.includes("Correct the total")),
            ).toHaveLength(1);
          }).pipe(Effect.scoped, Effect.provide(Layer.fresh(server(dir, "home"))));
        }).pipe(Effect.provide(NodeServices.layer)),
    );
  }

for (const on of TEAMS)
  it.effect(
    `a rewind of a manager does not lower its hourly count (${on.manager} manager, ${on.worker} worker)`,
    () =>
      withTeam(on, (team) =>
        Effect.gen(function* () {
          const send = (from: number, to: number) =>
            Effect.gen(function* () {
              for (let i = from; i < to; i++) expect(yield* tell(team, `Step ${i}.`)).toBe("sent");
            });
          yield* team.checkpoint(team.manager, "delegate", 1);
          yield* reviewTurn(team);
          yield* send(0, 4);
          yield* workOff(team);
          yield* team.checkpoint(team.manager, "review", 2);
          yield* team.begin(team.manager, "undone");
          yield* send(4, 16);
          for (let i = 0; i < 3; i++) yield* workOff(team);
          yield* team.finish(team.manager, "undone", "Sent");
          yield* team.checkpoint(team.manager, "undone", 3);
          yield* team.rewind(team.manager, 2);
          yield* team.begin(team.manager, "after");
          yield* send(16, 46);
          for (let i = 0; i < 2; i++) yield* workOff(team);
          yield* send(46, INSTRUCTION_RATE_LIMIT);
          expect(yield* tell(team, "One too many")).toContain("Hourly limit");
        }),
      ),
  );

for (const on of TEAMS.filter(({ manager }) => manager === "home"))
  it.effect(
    `instructions of an undone manager turn never run and block nothing (${on.worker} worker)`,
    () =>
      withTeam(on, (team) =>
        Effect.gen(function* () {
          yield* team.checkpoint(team.manager, "delegate", 1);
          yield* reviewTurn(team);
          yield* ownWork(team);
          expect(yield* tell(team, "Kept step")).toBe("sent");
          yield* team.finish(team.manager, "review", "Sent");
          yield* team.checkpoint(team.manager, "review", 2);
          yield* team.begin(team.manager, "undone");
          for (let i = 0; i < 14; i++) expect(yield* tell(team, `Undone step ${i}.`)).toBe("sent");
          yield* team.finish(team.manager, "undone", "Sent");
          yield* team.checkpoint(team.manager, "undone", 3);
          yield* team.rewind(team.manager, 2);
          yield* team.begin(team.manager, "after");
          expect(yield* tell(team, "Later step")).toBe("sent");
          yield* team.finish(team.worker, "own", "Done");
          const before = yield* team.starts(team.worker);
          yield* workOff(team);
          expect(yield* team.starts(team.worker)).toBe(before + 2);
          expect(yield* team.received(team.worker, "Kept step")).toBe(1);
          expect(yield* team.received(team.worker, "Later step")).toBe(1);
          yield* team.finish(team.manager, "after", "Sent");
          yield* team.poll;
          expect(yield* team.received(team.manager, "was undone")).toBe(1);
          expect(yield* team.received(coordinator, "was undone")).toBe(0);
          // Every slot is free again, and the hourly limit still counts the undone ones.
          yield* team.begin(team.manager, "last");
          yield* ownWork(team);
          for (let i = 0; i < INSTRUCTION_LIMIT; i++)
            expect(yield* tell(team, `New step ${i}.`)).toBe("sent");
          expect(yield* tell(team, "One too many")).toContain("Hourly limit");
        }),
      ),
  );

for (const manager of ["home", "peer"] as const)
  for (const reported of ["words", "slots"] as const)
    it.effect(
      `an uncertain send counts until its failure is reported (${manager} manager, ${reported})`,
      () =>
        withTeam({ manager, worker: "peer" }, (team) =>
          Effect.gen(function* () {
            const store = yield* RemoteAgentStore;
            yield* reviewTurn(team);
            yield* ownWork(team);
            for (let i = 0; i < INSTRUCTION_LIMIT; i++)
              expect(yield* tell(team, `Part ${i}`)).toBe("sent");
            // Each was tried once, and nobody heard whether it arrived.
            yield* store.update(team.worker, (record) => ({
              ...record,
              queuedSends: record.queuedSends.map((send) => ({ ...send, baselineTurnId: null })),
            }));
            yield* TestClock.adjust("3 minutes");
            expect(yield* tell(team, "Part next")).toContain(`${INSTRUCTION_LIMIT} unfinished`);
            yield* store.update(team.worker, (record) =>
              markFailed(
                record,
                record.queuedSends[0]!.messageId,
                new Map(
                  record.queuedSends.map((send) => [
                    send.messageId,
                    { reason: "No answer", uncertain: true as const },
                  ]),
                ),
              ),
            );
            expect(yield* tell(team, "Part next")).toContain(`${INSTRUCTION_LIMIT} unfinished`);
            yield* team.poll;
            // It may have arrived, so its words stay taken in this turn.
            if (reported === "words")
              expect(yield* tell(team, "Part 0")).toContain("already claimed");
            else expect(yield* tell(team, "Part next")).toBe("sent");
          }),
        ),
    );

for (const manager of ["home", "peer"] as const)
  it.effect(`a Stop records the end of each queued message (${manager} manager)`, () =>
    withTeam({ manager, worker: "peer" }, (team, link) =>
      Effect.gen(function* () {
        yield* reviewTurn(team);
        yield* LOST["cleared by a Stop"](team);
        yield* TestClock.adjust("3 minutes");
        // No lookup can help here, so only the records of failed sends do.
        link.silent.read = "history";
        expect(yield* tell(team, "Part next")).toBe("sent");
        delete link.silent.read;
      }),
    ),
  );

for (const uncertain of [true, false])
  it.effect(
    `a coordinator's given up instructions free their slots (uncertain: ${uncertain})`,
    () =>
      withTeam({ manager: "home", worker: "peer" }, (team, link) =>
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const { threadId: agent } = yield* link.home(
            team.owner.create({ title: "Checker", message: "Check the totals", machine: "peer" }),
          );
          team.place(agent, "peer");
          yield* team.begin(agent, "check");
          const say = (message: string) =>
            outcome(team.asCoordinator(team.owner.send({ threadId: agent, message })));
          for (let i = 0; i < INSTRUCTION_LIMIT; i++) expect(yield* say(`Part ${i}`)).toBe("sent");
          yield* TestClock.adjust("3 minutes");
          expect(yield* say("Part next")).toContain(`${INSTRUCTION_LIMIT} unfinished`);
          yield* store.update(agent, (record) => {
            const queuedSends = record.queuedSends.map((send) =>
              uncertain ? { ...send, baselineTurnId: null } : send,
            );
            return markFailed(
              { ...record, queuedSends },
              queuedSends[0]!.messageId,
              new Map(
                queuedSends.map((send) => [
                  send.messageId,
                  { reason: "No answer", ...(uncertain ? { uncertain: true as const } : {}) },
                ]),
              ),
            );
          });
          expect(yield* say("Part next")).toContain(`${INSTRUCTION_LIMIT} unfinished`);
          yield* team.poll;
          link.silent.read = "history";
          expect(yield* say("Part next")).toBe("sent");
          // Only a message that provably never arrived may go again in the same turn.
          const again = yield* say("Part 0");
          if (uncertain) expect(again).toContain("already claimed");
          else expect(again).toBe("sent");
        }),
      ),
  );

// The words of a message count once only for the manager's own agents.
for (const lost of ["the home got it", "the home never got it", "nothing"] as const)
  it.effect(
    `a linked manager can repeat its answer to an agent it did not create (lost: ${lost})`,
    () =>
      withTeam({ manager: "peer", worker: "home" }, (team, link) =>
        Effect.gen(function* () {
          const asked = (yield* link.home(
            team.owner.create({ title: "Asked", message: "Asked", machine: "peer" }),
          )).threadId;
          team.place(asked, "peer");
          yield* team.begin(asked, "asked");
          yield* team.finish(asked, "asked", "Ready");
          yield* team.poll;
          yield* team.finish(coordinator, "plan", "Planned");
          yield* reviewTurn(team);
          yield* team.finish(team.manager, "review", "Reviewed");
          yield* team.poll;
          yield* team.human(team.manager, "Go on");
          yield* team.begin(team.manager, "ask");
          expect(yield* peerTo(team, asked, "Can you take the review?")).toBe("sent");
          yield* team.finish(team.manager, "ask", "Asked");
          yield* team.poll;
          yield* team.begin(asked, "ask-back");
          const tools = yield* link.destination(toolsFor("peer", asked));
          yield* link.destination(
            tools.message({ to: team.manager, message: "Which branch should I review?" }),
          );
          yield* team.finish(asked, "ask-back", "Asked back");
          yield* team.poll;
          yield* team.poll;
          yield* team.begin(team.manager, "answer");
          const answer = peerTo(team, asked, "The release branch.");
          if (lost === "the home got it") link.silent.read = "peer answer";
          if (lost === "the home never got it") link.race.drop = true;
          const first = yield* answer;
          if (lost === "nothing") expect(first).toBe("sent");
          else expect(first).toContain("unknown whether the message arrived");
          delete link.silent.read;
          link.race.drop = false;
          if (lost === "the home never got it")
            expect(yield* peerTo(team, asked, "No, main.")).toContain(
              "send exactly this text again",
            );
          const again = yield* answer;
          for (let i = 0; i < 3; i++) yield* team.poll;
          expect(yield* team.received(asked, "The release branch.")).toBe(1);
          expect(again).toBe("sent");
          // The question has its answer now, however often another one is tried.
          for (let i = 0; i < 2; i++)
            expect(yield* peerTo(team, asked, "No, main.")).toContain("already answered");
          expect(yield* team.received(asked, "No, main.")).toBe(0);
        }),
      ),
  );

/** One start of the home and its linked machine on the data in `dir`. */
const startHome = Effect.fn("startHome")(function* (dir: string, run: string) {
  const engine = yield* OrchestrationEngineService;
  const sql = yield* SqlClient.SqlClient;
  const store = yield* RemoteAgentStore;
  const query = yield* ProjectionSnapshotQuery;
  const link = yield* connect(dir);
  // As at a real start: before anything polls or sends.
  yield* recoverOpenSends(sql, engine, store);
  let step = 0;
  const tick = TestClock.adjust("1 second").pipe(
    Effect.andThen(DateTime.now),
    Effect.map(DateTime.formatIso),
  );
  const at = (side: Side) => (side === "peer" ? link.peerEngine : engine);
  const session = (
    thread: ThreadId,
    side: Side,
    turn: string | null,
    status: "running" | "ready" | "starting" | "stopped" | "interrupted" | "error" = turn
      ? "running"
      : "ready",
    lastError: string | null = null,
  ) =>
    Effect.gen(function* () {
      const createdAt = yield* tick;
      yield* at(side).dispatch({
        type: "thread.session.set",
        threadId: thread,
        commandId: CommandId.make(`${run}:session:${++step}`),
        createdAt,
        session: {
          threadId: thread,
          status,
          providerName: "codex",
          providerInstanceId: codex,
          runtimeMode: "approval-required",
          activeTurnId: turn ? TurnId.make(turn) : null,
          lastError,
          updatedAt: createdAt,
        },
      });
    });
  const human = (thread: ThreadId, text: string) =>
    Effect.gen(function* () {
      const createdAt = yield* tick;
      const id = `${run}:human:${++step}`;
      yield* engine.dispatch({
        type: "thread.turn.start",
        threadId: thread,
        commandId: CommandId.make(id),
        message: { messageId: MessageId.make(id), role: "user", text, attachments: [] },
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdAt,
      });
    });
  const { poll, reported, recoverStarts } = yield* link.home(
    Effect.gen(function* () {
      const reactor = yield* AgentCompletionReactor.AgentCompletionReactor;
      const bridge = yield* makeRemoteAgentBridge;
      yield* reactor.start();
      const poll = Effect.gen(function* () {
        for (let pass = 0; pass < 4; pass++) {
          yield* reactor.drain;
          yield* bridge.pollOnce;
        }
        yield* reactor.drain;
      });
      return {
        poll,
        reported: reactor.drain,
        recoverStarts: reactor.recoverWaitingStarts(new Set()),
      };
    }).pipe(Effect.provide(yield* link.home(Layer.build(AgentCompletionReactor.layer)))),
  );
  const tools = yield* link.home(toolsFor("home", coordinator));
  const messages = (thread: ThreadId, side: Side, text: string) =>
    (side === "peer" ? link.peerQuery : query)
      .getThreadDetailSnapshot(thread)
      .pipe(
        Effect.map((detail) =>
          Option.getOrThrow(detail).thread.messages.filter(
            (m) => m.role === "user" && m.text.includes(text),
          ),
        ),
      );
  return {
    engine,
    sql,
    store,
    query,
    link,
    tick,
    session,
    human,
    poll,
    reported,
    /** What the server does at a start with the messages no provider got. */
    recoverStarts,
    tools,
    messages,
  };
});
type Home = Effect.Success<ReturnType<typeof startHome>>;
type HomeServices = Layer.Success<ReturnType<typeof server>> | Crypto.Crypto | Scope.Scope;

const WORDS = "Correct the total in part two";
const tellWorker = (home: Home, worker: ThreadId, tool: "send" | "message") =>
  tool === "send"
    ? outcome(home.link.home(home.tools.send({ threadId: worker, message: WORDS })))
    : outcome(home.link.home(home.tools.message({ to: worker, message: WORDS })));

/** What a start does with the turn it cut off: a new one goes on without a prompt, or it failed. */
const goOn = (home: Home, turn: string | null) =>
  home
    .session(coordinator, "home", null, turn ? "starting" : "error")
    .pipe(Effect.andThen(turn ? home.session(coordinator, "home", turn) : Effect.void));

/** Runs `before` with an idle worker and a working coordinator, kills the home, then `after`. */
const acrossKill = (
  side: Side,
  /** `dead` ends whatever waits for it, once the killed server can write nothing any more. */
  before: (
    home: Home,
    worker: ThreadId,
    dead: Effect.Effect<never>,
  ) => Effect.Effect<void, never, HomeServices>,
  ...after: ReadonlyArray<
    (home: Home, worker: ThreadId) => Effect.Effect<void, never, HomeServices>
  >
) =>
  Effect.gen(function* () {
    const dead = yield* Deferred.make<never>();
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "cut-send-" });
    const start = <A, E2, R2>(body: Effect.Effect<A, E2, R2>) =>
      Effect.suspend(() =>
        body.pipe(
          Effect.scoped,
          Effect.provide(Layer.fresh(server(dir, "home"))),
          Effect.provideService(ServerShutdown, { begun: false }),
        ),
      );
    const worker = yield* start(
      Effect.gen(function* () {
        const createProject = yield* initializeHome(dir);
        const home = yield* startHome(dir, "first");
        yield* home.link.peerEngine.dispatch(createProject(peerId));
        yield* home.human(coordinator, "Plan the work");
        yield* home.session(coordinator, "home", "plan");
        const { threadId } = yield* home.link.home(
          home.tools.create({
            title: "Writer",
            message: "Write the draft",
            machine: side === "peer" ? "peer" : "local",
          }),
        );
        yield* home.session(threadId, side, "draft");
        yield* home.session(threadId, side, null);
        yield* home.poll;
        yield* before(home, threadId, Deferred.await(dead));
        return threadId;
      }),
    );
    yield* Deferred.die(dead, "killed");
    yield* TestClock.adjust("1 second");
    let run = 0;
    for (const body of after)
      yield* start(
        Effect.gen(function* () {
          yield* body(yield* startHome(dir, `again-${++run}`), worker);
        }),
      );
  }).pipe(Effect.provide(NodeServices.layer));

/** Starts the send and leaves it where `home` hangs, so the server dies with it. */
const cutSend = (home: Home, worker: ThreadId, tool: "send" | "message") =>
  Effect.gen(function* () {
    const left = home.sql<{ id: string | null }>`SELECT message_id AS id FROM open_sends`;
    yield* Effect.forkDetach(tellWorker(home, worker, tool));
    // The row precedes the claim, and the hook of the hanging step follows it.
    for (let i = 0; i < 200; i++) yield* Effect.yieldNow;
    yield* TestClock.adjust("1 second");
    return yield* left;
  });

const openRows = (home: Home) => home.sql`SELECT * FROM open_sends`;
const reports = (home: Home) =>
  home
    .messages(coordinator, "home", WORDS)
    .pipe(Effect.map((all) => all.filter((m) => !m.text.startsWith("Agent "))));

for (const tool of ["send", "message"] as const)
  it.effect(`a send killed before it left is reported once and can be repeated (${tool})`, () =>
    acrossKill(
      "peer",
      Effect.fnUntraced(function* (home: Home, worker: ThreadId, dead: Effect.Effect<never>) {
        home.link.silent.hang = dead;
        expect(yield* cutSend(home, worker, tool)).toEqual([{ id: null }]);
      }, Effect.orDie),
      Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
        yield* goOn(home, "continued");
        yield* home.poll;
        // It may still say the same again in this turn.
        expect(yield* reports(home)).toHaveLength(0);
        yield* home.session(coordinator, "home", null);
        yield* home.poll;
        const told = yield* reports(home);
        expect(told).toHaveLength(1);
        yield* home.session(coordinator, "home", "next");
        expect(told[0]!.text).toContain("it did not arrive");
        expect(told[0]!.text).toContain("Send it again only if it still applies");
        expect(yield* home.messages(worker, "peer", WORDS)).toHaveLength(0);
        expect(yield* tellWorker(home, worker, tool)).toBe("sent");
        expect(yield* openRows(home)).toEqual([]);
      }, Effect.orDie),
      Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
        yield* home.poll;
        expect(yield* reports(home)).toHaveLength(1);
        expect(yield* home.messages(worker, "peer", WORDS)).toHaveLength(1);
      }, Effect.orDie),
    ),
  );

for (const turn of ["continued", null])
  it.effect(
    `an instruction killed on its way to the machine is ${turn ? "sent" : "reported"} once`,
    () =>
      acrossKill(
        "peer",
        Effect.fnUntraced(function* (home: Home, worker: ThreadId, dead: Effect.Effect<never>) {
          home.link.race.next = dead;
          const [row] = yield* cutSend(home, worker, "send");
          expect(row?.id).toContain(":instruction-");
          expect(home.link.race.next).toBeUndefined();
        }, Effect.orDie),
        Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
          yield* goOn(home, turn);
          if (turn)
            for (let i = 0; i < 2; i++)
              expect(yield* tellWorker(home, worker, "send")).toBe("sent");
          yield* home.poll;
          // A failed turn may still turn out to have completed for a while.
          yield* TestClock.adjust("6 minutes");
          yield* home.poll;
          const told = yield* reports(home);
          expect(told).toHaveLength(turn ? 0 : 1);
          expect(yield* home.messages(worker, "peer", WORDS)).toHaveLength(turn ? 1 : 0);
          if (turn) return;
          // The machine had no trace of it when asked, but the start may still have been under way.
          expect(told[0]!.text).toContain("may have arrived");
          expect(told[0]!.text).not.toContain("did not run");
          // The report starts the next turn, which may say the same again.
          yield* home.session(coordinator, "home", "next");
          expect(yield* tellWorker(home, worker, "send")).toBe("sent");
        }, Effect.orDie),
        Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
          yield* home.poll;
          expect(yield* reports(home)).toHaveLength(turn ? 0 : 1);
          expect(yield* home.messages(worker, "peer", WORDS)).toHaveLength(1);
        }, Effect.orDie),
      ),
  );

for (const block of ["Stop", "open approval"] as const)
  it.effect(`an instruction killed on its way respects the ${block} of its coordinator`, () =>
    acrossKill(
      "peer",
      Effect.fnUntraced(function* (home: Home, worker: ThreadId, dead: Effect.Effect<never>) {
        home.link.race.next = dead;
        yield* cutSend(home, worker, "send");
        if (block === "open approval") return;
        yield* home.engine.dispatch({
          type: "thread.session.stop",
          threadId: coordinator,
          commandId: CommandId.make("user-stop"),
          createdAt: yield* home.tick,
        });
        yield* home.session(coordinator, "home", null, "stopped");
      }, Effect.orDie),
      Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
        const approval = (kind: "approval.requested" | "approval.resolved") =>
          Effect.gen(function* () {
            const createdAt = yield* home.tick;
            yield* home.engine.dispatch({
              type: "thread.activity.append",
              threadId: coordinator,
              commandId: CommandId.make(kind),
              createdAt,
              activity: {
                id: EventId.make(kind),
                tone: "approval",
                kind,
                summary: "Run it",
                payload: { requestId: "ask", requestKind: "command", decision: "accept" },
                turnId: TurnId.make("continued"),
                createdAt,
              },
            });
          });
        if (block === "open approval") {
          yield* goOn(home, "continued");
          yield* approval("approval.requested");
        }
        yield* home.poll;
        yield* TestClock.adjust("6 minutes");
        yield* home.poll;
        expect(yield* home.messages(worker, "peer", WORDS)).toHaveLength(0);
        if (block === "open approval") {
          yield* approval("approval.resolved");
          yield* home.poll;
        }
        const detail = Option.getOrThrow(yield* home.query.getThreadDetailSnapshot(coordinator));
        const shown = detail.thread.activities.filter((a) => a.kind === "agent.send.report");
        expect(shown.length + (yield* reports(home)).length).toBe(block === "Stop" ? 1 : 0);
        expect(yield* home.messages(worker, "peer", WORDS)).toHaveLength(block === "Stop" ? 0 : 1);
      }, Effect.orDie),
    ),
  );

it.effect("an instruction that arrived before the kill runs once and its result comes back", () =>
  acrossKill(
    "peer",
    Effect.fnUntraced(function* (home: Home, worker: ThreadId, dead: Effect.Effect<never>) {
      const { dispatch } = home.link.peerEngine;
      // The machine takes it, and this server is gone before it hears so.
      const engine = home.link.peerEngine as { dispatch: typeof dispatch };
      engine.dispatch = (...args) => dispatch(...args).pipe(Effect.andThen(dead));
      yield* cutSend(home, worker, "send");
      engine.dispatch = dispatch;
      expect(yield* home.messages(worker, "peer", WORDS)).toHaveLength(1);
    }, Effect.orDie),
    Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
      yield* goOn(home, "continued");
      yield* home.poll;
      yield* home.session(worker, "peer", "fix");
      yield* home.poll;
      yield* home.session(worker, "peer", null);
      yield* home.poll;
      // The result waits for this turn to end, so its sender does not know yet.
      expect(yield* tellWorker(home, worker, "send")).toContain("already delivered");
      expect(yield* reports(home)).toHaveLength(0);
      expect(yield* home.messages(worker, "peer", WORDS)).toHaveLength(1);
      expect(yield* home.messages(coordinator, "home", `(threadId ${worker})`)).toHaveLength(2);
      // Refused once, so the sender is never stuck.
      expect(yield* tellWorker(home, worker, "send")).toBe("sent");
    }, Effect.orDie),
  ),
);

for (const tool of ["send", "message"] as const)
  it.effect(`a refused repeat says how to have it done twice (${tool})`, () =>
    acrossKill(
      "home",
      Effect.fnUntraced(function* (home: Home, worker: ThreadId, dead: Effect.Effect<never>) {
        const { dispatch } = home.engine;
        const engine = home.engine as { dispatch: typeof dispatch };
        engine.dispatch = (command, ...rest) => {
          const stores =
            command.type === "thread.turn.start" || command.type === "thread.message.user.append";
          const done = dispatch(command, ...rest);
          return stores ? done.pipe(Effect.andThen(dead)) : done;
        };
        yield* cutSend(home, worker, tool);
        engine.dispatch = dispatch;
        expect(yield* home.messages(worker, "home", WORDS)).toHaveLength(1);
      }, Effect.orDie),
      Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
        yield* goOn(home, "continued");
        const refused = yield* tellWorker(home, worker, tool);
        expect(refused).toContain("already delivered");
        expect(refused).toContain(
          tool === "message" ? "the same words are not sent again" : "Send them again only if",
        );
        const count = Effect.map(home.messages(worker, "home", WORDS), (all) => all.length);
        yield* tellWorker(home, worker, tool);
        expect(yield* count).toBe(tool === "message" ? 1 : 2);
        if (tool === "send") return;
        yield* outcome(
          home.link.home(home.tools.message({ to: worker, message: `${WORDS}, a second time` })),
        );
        expect(yield* count).toBe(2);
      }, Effect.orDie),
    ),
  );

for (const order of ["before", "during", "after"] as const)
  for (const fate of ["arrived", "absent", "absent, turn over", "unknown", "unsent"] as const)
    it.effect(`a repeat ${order} the startup lookup leaves one outcome, killed (${fate})`, () =>
      acrossKill(
        "peer",
        Effect.fnUntraced(function* (home: Home, worker: ThreadId, dead: Effect.Effect<never>) {
          const { dispatch } = home.link.peerEngine;
          const engine = home.link.peerEngine as { dispatch: typeof dispatch };
          if (fate === "arrived")
            engine.dispatch = (...args) => dispatch(...args).pipe(Effect.andThen(dead));
          else if (fate === "unsent") home.link.silent.hang = dead;
          else home.link.race.next = dead;
          yield* cutSend(home, worker, "send");
          engine.dispatch = dispatch;
        }, Effect.orDie),
        Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
          if (fate === "absent, turn over") yield* goOn(home, null);
          yield* goOn(home, "continued");
          if (fate === "unknown") home.link.silent.read = "no evidence";
          if (order === "after") yield* home.poll;
          const [answer] = yield* Effect.all(
            [tellWorker(home, worker, "send"), order === "during" ? home.poll : Effect.void],
            { concurrency: 2 },
          );
          // By then the lookup had sent what never arrived.
          if (fate === "arrived" || (fate === "absent" && order === "after"))
            expect(answer).toContain("already delivered");
          else if (fate === "unknown") expect(answer).toContain("may have arrived");
          else if (fate !== "absent" || order === "before") expect(answer).toBe("sent");
          delete home.link.silent.read;
          yield* home.poll;
          yield* home.session(worker, "peer", "fix");
          yield* home.session(worker, "peer", null);
          yield* home.poll;
          // Different words were never in question.
          expect(
            yield* outcome(
              home.link.home(home.tools.send({ threadId: worker, message: "Check part three" })),
            ),
          ).toBe("sent");
          yield* home.session(coordinator, "home", null);
          yield* home.poll;
          yield* TestClock.adjust("6 minutes");
          yield* home.poll;
          expect(yield* home.messages(worker, "peer", WORDS)).toHaveLength(1);
          expect(yield* reports(home)).toHaveLength(0);
        }, Effect.orDie),
        Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
          yield* home.poll;
          expect(yield* home.messages(worker, "peer", WORDS)).toHaveLength(1);
          expect(yield* reports(home)).toHaveLength(0);
        }, Effect.orDie),
      ),
    );

it.effect("the same words go out again once their sender has read the result, killed before", () =>
  acrossKill(
    "peer",
    Effect.fnUntraced(function* (home: Home, worker: ThreadId, dead: Effect.Effect<never>) {
      const { dispatch } = home.link.peerEngine;
      const engine = home.link.peerEngine as { dispatch: typeof dispatch };
      engine.dispatch = (...args) => dispatch(...args).pipe(Effect.andThen(dead));
      yield* cutSend(home, worker, "send");
      engine.dispatch = dispatch;
    }, Effect.orDie),
    Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
      yield* goOn(home, "continued");
      yield* home.session(worker, "peer", "fix");
      yield* home.session(worker, "peer", null);
      yield* home.session(coordinator, "home", null);
      for (let turn = 0; turn < 3; turn++) {
        yield* home.poll;
        yield* home.session(coordinator, "home", `read-${turn}`);
        if (turn < 2) yield* home.session(coordinator, "home", null);
      }
      expect(yield* tellWorker(home, worker, "send")).toBe("sent");
      expect(yield* home.messages(worker, "peer", WORDS)).toHaveLength(2);
    }, Effect.orDie),
  ),
);

it.effect("an unreachable machine gives one notice that the message may have arrived", () =>
  acrossKill(
    "peer",
    Effect.fnUntraced(function* (home: Home, worker: ThreadId, dead: Effect.Effect<never>) {
      home.link.race.next = dead;
      yield* cutSend(home, worker, "send");
    }, Effect.orDie),
    Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
      yield* goOn(home, "continued");
      home.link.silent.read = "no evidence";
      for (let i = 0; i < 8; i++) {
        yield* home.poll;
        yield* TestClock.adjust("1 minute");
      }
      yield* home.poll;
      for (let i = 0; i < 2; i++)
        expect(yield* tellWorker(home, worker, "send")).toContain("may have arrived");
      expect(yield* reports(home)).toHaveLength(0);
      yield* home.session(coordinator, "home", null);
      yield* home.poll;
      const told = yield* reports(home);
      expect(told).toHaveLength(1);
      expect(told[0]!.text).toContain("may have arrived");
      expect(yield* home.messages(worker, "peer", WORDS)).toHaveLength(0);
    }, Effect.orDie),
  ),
);

/** A local send up to its claim, before its message is stored. */
const claimLocal = (home: Home, worker: ThreadId, shutdown = { begun: false }) =>
  openSend(
    home.sql,
    home.engine,
    { get: home.store.get, settleCut: () => Effect.succeed("gone") },
    unlinkedReach,
    (detail) => new PeerError({ kind: "rejected", detail }),
    shutdown,
    {
      sender: coordinator,
      turnId: TurnId.make("plan"),
      target: worker,
      label: "Writer",
      text: WORDS,
    },
  ).pipe(
    Effect.andThen(
      claimInstruction(home.sql, home.engine, {
        sender: coordinator,
        target: worker,
        active: TurnId.make("plan"),
        parent: MessageId.make("first:human:1"),
        text: WORDS,
      }),
    ),
  );

/** Leaves it there as a kill does: nothing closes its row. */
const cutLocal = (home: Home, worker: ThreadId) =>
  Effect.gen(function* () {
    yield* home.tick;
    return yield* Scope.provide(claimLocal(home, worker), yield* Scope.make());
  });

for (const state of ["working", "stopped"] as const)
  it.effect(`a claim for a worker on this server is settled too (${state} coordinator)`, () =>
    acrossKill(
      "home",
      Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
        yield* cutLocal(home, worker);
        if (state === "stopped")
          yield* home.engine.dispatch({
            type: "thread.session.stop",
            threadId: coordinator,
            commandId: CommandId.make("user-stop"),
            createdAt: yield* home.tick,
          });
      }, Effect.orDie),
      Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
        yield* home.session(
          coordinator,
          "home",
          null,
          state === "stopped" ? "stopped" : "interrupted",
        );
        yield* home.poll;
        const told = yield* reports(home);
        const detail = Option.getOrThrow(yield* home.query.getThreadDetailSnapshot(coordinator));
        const shown = detail.thread.activities.filter((a) => a.kind === "agent.send.report");
        // A stopped coordinator only sees it. Nothing wakes it.
        expect([told.length, shown.length]).toEqual(state === "stopped" ? [0, 1] : [1, 0]);
        expect(yield* home.messages(worker, "home", WORDS)).toHaveLength(0);
        if (state === "stopped") return;
        // Even in the same turn, which a session can take back.
        yield* home.session(coordinator, "home", "plan");
        expect(yield* tellWorker(home, worker, "send")).toBe("sent");
        expect(yield* home.messages(worker, "home", WORDS)).toHaveLength(1);
      }, Effect.orDie),
    ),
  );

it.effect("a claim from before this version is never reported", () =>
  acrossKill(
    "home",
    Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
      yield* cutLocal(home, worker);
      yield* home.sql`DELETE FROM open_sends`;
    }, Effect.orDie),
    Effect.fnUntraced(function* (home: Home) {
      yield* home.poll;
      expect(yield* reports(home)).toHaveLength(0);
    }, Effect.orDie),
  ),
);

const settledOnce = Effect.fnUntraced(function* (home: Home, worker: ThreadId, told: number) {
  yield* home.poll;
  yield* home.session(worker, "peer", "fix");
  yield* home.session(worker, "peer", null);
  yield* home.session(coordinator, "home", null);
  yield* home.poll;
  expect(yield* reports(home)).toHaveLength(told);
  expect(yield* home.messages(worker, "peer", WORDS)).toHaveLength(1 - told);
}, Effect.orDie);

for (const cut of ["before it left", "on its way"] as const)
  it.effect(`a normal shutdown leaves a send for the next start (${cut})`, () =>
    acrossKill(
      "peer",
      Effect.fnUntraced(function* (home: Home, worker: ThreadId, dead: Effect.Effect<never>) {
        const shutdown = yield* ServerShutdown;
        if (cut === "on its way") home.link.race.next = dead;
        else home.link.silent.hang = Effect.never;
        yield* Effect.forkScoped(tellWorker(home, worker, "send"));
        for (let i = 0; i < 200; i++) yield* Effect.yieldNow;
        expect(yield* openRows(home)).toHaveLength(1);
        shutdown.begun = true;
        yield* TestClock.adjust("3 seconds");
      }, Effect.orDie),
      Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
        yield* goOn(home, "continued");
        yield* settledOnce(home, worker, cut === "on its way" ? 0 : 1);
      }, Effect.orDie),
      (home, worker) => settledOnce(home, worker, cut === "on its way" ? 0 : 1),
    ),
  );

for (const end of ["answered", "refused"] as const)
  it.effect(`a call that was ${end} leaves nothing for the start after a shutdown`, () =>
    acrossKill(
      "peer",
      Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
        const shutdown = yield* ServerShutdown;
        if (end === "refused")
          home.link.refusals.push(new PeerError({ kind: "turn-refused", detail: "Not accepted." }));
        const answer = yield* tellWorker(home, worker, "send");
        expect(answer === "sent").toBe(end === "answered");
        expect(yield* openRows(home)).toEqual([]);
        shutdown.begun = true;
      }, Effect.orDie),
      Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
        yield* goOn(home, "continued");
        yield* home.poll;
        yield* home.session(coordinator, "home", null);
        yield* home.poll;
        expect(yield* reports(home)).toHaveLength(0);
        expect(yield* home.messages(worker, "peer", WORDS)).toHaveLength(
          end === "answered" ? 1 : 0,
        );
      }, Effect.orDie),
    ),
  );

for (const tool of ["send", "message"] as const)
  it.effect(
    `a message to a worker that was starting at a kill runs once and is not called failed (${tool})`,
    () =>
      acrossKill(
        "home",
        Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
          // What ran before is over. No provider here records that.
          yield* home.sql`DELETE FROM waiting_turn_starts`;
          expect(yield* tellWorker(home, worker, tool)).toBe("sent");
          yield* home.session(worker, "home", null, "starting");
          // The start will continue the sender's turn.
          yield* home.sql`INSERT INTO provider_session_runtime (thread_id, provider_name,
              adapter_key, runtime_mode, status, last_seen_at, runtime_payload_json)
            VALUES (${coordinator}, 'codex', 'codex', 'full-access', 'starting', 'now',
              '{"continueAfterServerUpdate":"plan","continueAfterServerUpdatePrepared":true}')`;
        }, Effect.orDie),
        Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
          const results = home
            .messages(coordinator, "home", `(threadId ${worker})`)
            .pipe(Effect.map((all) => all.slice(1).map(({ text }) => text)));
          const starts = home.sql`SELECT 1 FROM orchestration_events
            WHERE stream_id = ${worker} AND command_id LIKE 'cp-resend:%'`;
          yield* home.session(coordinator, "home", null, "starting");
          yield* home.session(worker, "home", null, "error");
          yield* home.recoverStarts;
          yield* home.sql`INSERT INTO provider_restart_attempts
              (thread_id, thread_created_at, previous_turn)
            SELECT thread_id, created_at, 'plan' FROM projection_threads
            WHERE thread_id = ${coordinator}`;
          yield* home.session(coordinator, "home", null);
          yield* home.poll;
          // It can still run, so nothing is said about it.
          // Only an instruction waits for its sender's turn.
          expect(yield* starts).toHaveLength(tool === "send" ? 0 : 1);
          expect(yield* results).toEqual([]);
          yield* home.session(coordinator, "home", "continued");
          yield* home.poll;
          expect(yield* starts).toHaveLength(1);
          yield* home.session(worker, "home", "fix");
          yield* home.session(worker, "home", null);
          yield* home.session(coordinator, "home", null);
          yield* home.poll;
          const told = yield* results;
          // Nothing goes back by itself for `cp_agent_message`.
          expect(told.map((text) => text.includes("finished"))).toEqual(
            tool === "send" ? [true] : [],
          );
          expect(yield* reports(home)).toHaveLength(0);
        }, Effect.orDie),
      ),
  );

for (const [failure, tool] of [
  ["before it was stored here", "send"],
  ["refused by the other machine", "send"],
  ["refused by the other machine", "message"],
] as const)
  it.effect(
    `a send that fails during a shutdown is settled once after it (${failure}, ${tool})`,
    () => {
      const machine = failure === "before it was stored here" ? "home" : "peer";
      const once = Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
        yield* goOn(home, "continued");
        yield* home.poll;
        yield* home.session(coordinator, "home", null);
        yield* home.poll;
        expect(yield* home.messages(worker, machine, WORDS)).toHaveLength(0);
        expect(yield* reports(home)).toHaveLength(1);
      }, Effect.orDie);
      return acrossKill(
        machine,
        Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
          const shutdown = yield* ServerShutdown;
          shutdown.begun = true;
          if (machine === "home")
            yield* claimLocal(home, worker, shutdown).pipe(
              Effect.andThen(Effect.fail("The database is closed.")),
              Effect.scoped,
              Effect.flip,
            );
          else {
            home.link.refusals.push(
              new PeerError({ kind: "turn-refused", detail: "Not accepted." }),
            );
            expect(yield* tellWorker(home, worker, tool)).toContain("Not accepted.");
          }
          expect(yield* openRows(home)).toHaveLength(1);
        }, Effect.orDie),
        once,
        once,
      );
    },
  );

for (const [end, told] of [
  ["a shutdown ended", 1],
  // The stop signal can reach the agent first. Its call then ends like a cancelled one.
  ["its agent's end cut off just before a shutdown", 1],
  ["was cancelled while the server ran", 0],
] as const)
  it.effect(`a call that ${end} between claim and hand-over is reported ${told} times`, () =>
    acrossKill(
      "home",
      Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
        const shutdown = yield* ServerShutdown;
        const claimed = yield* Deferred.make<void>();
        const call = yield* Effect.forkScoped(
          claimLocal(home, worker, shutdown).pipe(
            Effect.andThen(Deferred.succeed(claimed, undefined)),
            Effect.andThen(Effect.never),
            Effect.scoped,
          ),
        );
        yield* Deferred.await(claimed);
        if (end === "a shutdown ended") shutdown.begun = true;
        yield* Fiber.interrupt(call);
        if (!told) {
          yield* TestClock.adjust("3 seconds");
          for (let i = 0; i < 200; i++) yield* Effect.yieldNow;
        }
        expect(yield* openRows(home)).toHaveLength(told);
        shutdown.begun = true;
        yield* TestClock.adjust("3 seconds");
        for (let i = 0; i < 200; i++) yield* Effect.yieldNow;
        expect(yield* openRows(home)).toHaveLength(told);
      }, Effect.orDie),
      ...[1, 2].map(() =>
        Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
          yield* goOn(home, "continued");
          yield* home.poll;
          yield* home.session(coordinator, "home", null);
          yield* home.poll;
          expect(yield* reports(home)).toHaveLength(told);
          expect(yield* home.messages(worker, "home", WORDS)).toHaveLength(0);
        }, Effect.orDie),
      ),
    ),
  );

/** An older release runs on the same data in between: it neither reads nor keeps these rows. */
const olderRelease = {
  starts: (home: Home) =>
    home.sql`CREATE TABLE kept_open_sends AS SELECT * FROM open_sends`.pipe(
      Effect.andThen(home.sql`DELETE FROM open_sends`),
    ),
  ends: (home: Home) =>
    home.sql`INSERT INTO open_sends SELECT * FROM kept_open_sends`.pipe(
      Effect.andThen(home.sql`DROP TABLE kept_open_sends`),
    ),
};

for (const cut of ["before it left", "before it left, known", "on its way", "arrived"] as const)
  for (const repeated of [true, false])
    it.effect(
      `a send cut off before an older release ran is never sent (${cut}, repeated there: ${repeated})`,
      () => {
        const known = cut === "before it left, known";
        return acrossKill(
          "peer",
          Effect.fnUntraced(function* (home: Home, worker: ThreadId, dead: Effect.Effect<never>) {
            const { dispatch } = home.link.peerEngine;
            const engine = home.link.peerEngine as { dispatch: typeof dispatch };
            if (cut === "on its way") home.link.race.next = dead;
            else if (cut !== "arrived") home.link.silent.hang = dead;
            else engine.dispatch = (...args) => dispatch(...args).pipe(Effect.andThen(dead));
            yield* cutSend(home, worker, "send");
            engine.dispatch = dispatch;
            if (!known) yield* olderRelease.starts(home);
          }, Effect.orDie),
          // This release started once more and knows what it owes, but could not report it yet.
          ...(known ? [(home: Home) => olderRelease.starts(home).pipe(Effect.orDie)] : []),
          Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
            yield* goOn(home, "older");
            if (repeated) expect(yield* tellWorker(home, worker, "send")).toBe("sent");
            yield* home.poll;
            yield* home.session(worker, "peer", "fix");
            yield* home.session(worker, "peer", null);
            yield* home.session(coordinator, "home", null);
            yield* home.poll;
            yield* olderRelease.ends(home);
          }, Effect.orDie),
          Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
            const before = (cut === "arrived" ? 1 : 0) + (repeated ? 1 : 0);
            expect(yield* home.messages(worker, "peer", WORDS)).toHaveLength(before);
            yield* goOn(home, null);
            for (let i = 0; i < 4; i++) {
              yield* home.poll;
              yield* TestClock.adjust("3 minutes");
            }
            yield* home.poll;
            expect(yield* home.messages(worker, "peer", WORDS)).toHaveLength(before);
            const told = yield* reports(home);
            expect(told).toHaveLength(1);
            expect(told[0]!.text).toContain("it may have arrived");
            expect(yield* openRows(home)).toEqual([]);
          }, Effect.orDie),
        );
      },
    );

for (const lastError of [...Object.values(ENDED_BY_RESTART), "The provider failed."])
  it.effect(`an instruction on its way is reported once its turn cannot go on (${lastError})`, () =>
    acrossKill(
      "peer",
      Effect.fnUntraced(function* (home: Home, worker: ThreadId, dead: Effect.Effect<never>) {
        home.link.race.next = dead;
        yield* cutSend(home, worker, "send");
      }, Effect.orDie),
      Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
        yield* home.session(coordinator, "home", null, "error", lastError);
        const told = Effect.map(home.messages(coordinator, "home", WORDS), (all) => all.length);
        for (let i = 0; i < 3; i++) {
          yield* home.poll;
          yield* TestClock.adjust("3 seconds");
        }
        // A turn that failed in a running server may still turn out to have completed.
        expect(yield* told).toBe(lastError === "The provider failed." ? 0 : 1);
        for (let i = 0; i < 4; i++) {
          yield* TestClock.adjust("2 minutes");
          yield* home.poll;
        }
        expect(yield* told).toBe(1);
        expect(yield* home.messages(worker, "peer", WORDS)).toHaveLength(0);
      }, Effect.orDie),
    ),
  );

it.effect("a send that was cut off more than a day ago is reported and not sent", () =>
  acrossKill(
    "peer",
    Effect.fnUntraced(function* (home: Home, worker: ThreadId, dead: Effect.Effect<never>) {
      home.link.race.next = dead;
      yield* cutSend(home, worker, "send");
      yield* TestClock.adjust("25 hours");
    }, Effect.orDie),
    Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
      yield* goOn(home, null);
      yield* home.poll;
      const told = yield* reports(home);
      expect(told).toHaveLength(1);
      expect(told[0]!.text).toContain("it may have arrived");
      expect(yield* home.messages(worker, "peer", WORDS)).toHaveLength(0);
    }, Effect.orDie),
  ),
);

/** Repeats the words and returns once that call looks up the first attempt. */
const repeatWaits = Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
  const [cut] = yield* home.sql<{ id: string }>`SELECT send_id AS id FROM open_sends`;
  const repeat = yield* Effect.forkScoped(tellWorker(home, worker, "send"));
  while (!isRemoteAgentLocked(`open-send:${cut!.id}`)) yield* Effect.yieldNow;
  return repeat;
});

it.effect("a repeat that waits for its agent's machine holds up nothing else", () =>
  acrossKill(
    "peer",
    Effect.fnUntraced(function* (home: Home, worker: ThreadId, dead: Effect.Effect<never>) {
      home.link.race.next = dead;
      yield* cutSend(home, worker, "send");
    }, Effect.orDie),
    Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
      yield* goOn(home, "continued");
      const { threadId: other } = yield* home.link.home(
        home.tools.create({ title: "Other", message: "Write", machine: "local" }),
      );
      const busy = yield* Deferred.make<void>();
      yield* Effect.forkScoped(withRemoteAgentLock(worker, Deferred.await(busy)));
      yield* Effect.yieldNow;
      const repeat = yield* repeatWaits(home, worker);
      // It would never end here if it waited for that machine.
      expect(
        yield* outcome(
          home.link.home(home.tools.send({ threadId: other, message: "Check part three" })),
        ),
      ).toBe("sent");
      expect(repeat.pollUnsafe()).toBeUndefined();
      yield* Deferred.succeed(busy, undefined);
      expect(yield* Fiber.join(repeat)).toBe("sent");
      yield* home.poll;
      expect(yield* home.messages(worker, "peer", WORDS)).toHaveLength(1);
      expect(yield* reports(home)).toHaveLength(0);
    }, Effect.orDie),
  ),
);

it.effect("a failure is still reported when the repeat that held it back ends without one", () =>
  acrossKill(
    "peer",
    Effect.fnUntraced(function* (home: Home, worker: ThreadId, dead: Effect.Effect<never>) {
      home.link.silent.hang = dead;
      yield* cutSend(home, worker, "send");
    }, Effect.orDie),
    Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
      yield* home.sql`UPDATE open_sends SET message_id='cp-send:maybe', queue_entry=''`;
      yield* goOn(home, "continued");
      const busy = yield* Deferred.make<void>();
      yield* Effect.forkScoped(withRemoteAgentLock(worker, Deferred.await(busy)));
      yield* Effect.yieldNow;
      const repeat = yield* repeatWaits(home, worker);
      yield* home.session(coordinator, "home", null);
      yield* home.reported;
      home.link.silent.read = "no evidence";
      yield* Deferred.succeed(busy, undefined);
      expect(yield* Fiber.join(repeat)).toContain("may have arrived");
      expect(yield* reports(home)).toHaveLength(0);
      // No event follows, so the timer has to find it.
      yield* TestClock.adjust("6 seconds");
      yield* home.reported;
      expect(yield* reports(home)).toHaveLength(1);
      expect(yield* home.messages(worker, "peer", WORDS)).toHaveLength(0);
    }, Effect.orDie),
  ),
);

it.effect(
  "the text of a cut off send that arrived is dropped at once, and its record in time",
  () =>
    acrossKill(
      "peer",
      Effect.fnUntraced(function* (home: Home, worker: ThreadId, dead: Effect.Effect<never>) {
        const { dispatch } = home.link.peerEngine;
        const engine = home.link.peerEngine as { dispatch: typeof dispatch };
        engine.dispatch = (...args) => dispatch(...args).pipe(Effect.andThen(dead));
        yield* cutSend(home, worker, "send");
        engine.dispatch = dispatch;
      }, Effect.orDie),
      Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
        expect(yield* openRows(home)).toMatchObject([{ text: null, queue_entry: null }]);
        yield* goOn(home, "continued");
        yield* home.session(worker, "peer", "fix");
        yield* home.session(worker, "peer", null);
        yield* home.poll;
        yield* TestClock.adjust("50 minutes");
        yield* home.poll;
        expect(yield* openRows(home)).toHaveLength(1);
        yield* TestClock.adjust("11 minutes");
        yield* home.poll;
        expect(yield* openRows(home)).toEqual([]);
      }, Effect.orDie),
    ),
);

it.effect("a repeat hours later still finds a cut off send that waits in its queue", () =>
  acrossKill(
    "peer",
    Effect.fnUntraced(function* (home: Home, worker: ThreadId, dead: Effect.Effect<never>) {
      home.link.race.next = dead;
      yield* cutSend(home, worker, "send");
    }, Effect.orDie),
    ...[1, 2].map((start) =>
      Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
        yield* goOn(home, "continued");
        yield* TestClock.adjust("2 hours");
        expect(yield* openRows(home)).toMatchObject([{ text: null }]);
        if (start === 1) return;
        expect(yield* tellWorker(home, worker, "send")).toBe("sent");
        yield* home.poll;
        expect(yield* home.messages(worker, "peer", WORDS)).toHaveLength(1);
      }, Effect.orDie),
    ),
  ),
);

for (const cut of ["before it left", "arrived"] as const)
  it.effect(`a deleted sender leaves nothing of a cut off send (${cut})`, () =>
    acrossKill(
      "peer",
      Effect.fnUntraced(function* (home: Home, worker: ThreadId, dead: Effect.Effect<never>) {
        const { dispatch } = home.link.peerEngine;
        const engine = home.link.peerEngine as { dispatch: typeof dispatch };
        if (cut === "arrived")
          engine.dispatch = (...args) => dispatch(...args).pipe(Effect.andThen(dead));
        else home.link.silent.hang = dead;
        yield* cutSend(home, worker, "send");
        engine.dispatch = dispatch;
      }, Effect.orDie),
      Effect.fnUntraced(function* (home: Home) {
        // It goes on, so nothing can be reported before it is deleted.
        yield* goOn(home, "continued");
        yield* home.poll;
        expect(yield* openRows(home)).toHaveLength(1);
        // The coordinator itself cannot be deleted, only its Project as a whole.
        yield* home.sql`UPDATE projection_threads SET deleted_at=${yield* home.tick}
          WHERE thread_id=${coordinator}`;
        yield* TestClock.adjust("6 seconds");
        yield* home.reported;
        expect(yield* openRows(home)).toEqual([]);
      }, Effect.orDie),
    ),
  );

/** What a start leaves of a turn it resumes: the session is ready before the turn goes on. */
const resuming = Effect.fnUntraced(function* (home: Home) {
  yield* home.session(coordinator, "home", null, "starting");
  yield* home.sql`INSERT INTO provider_restart_attempts (thread_id,thread_created_at,previous_turn)
    SELECT t.thread_id, t.created_at, (SELECT turn_id FROM projection_turns
      WHERE thread_id=t.thread_id AND turn_id IS NOT NULL ORDER BY row_id DESC LIMIT 1)
    FROM projection_threads t WHERE t.thread_id=${coordinator}`;
  yield* home.session(coordinator, "home", null);
  yield* TestClock.adjust("6 seconds");
  yield* home.poll;
  expect(yield* reports(home)).toHaveLength(0);
  expect(yield* openRows(home)).toHaveLength(1);
});

for (const cut of ["before it left", "refused later"] as const)
  for (const end of ["repeated", "finished", "error", "stopped", "another restart"] as const)
    it.effect(`a report waits while the turn of its sender is being resumed (${cut}, ${end})`, () =>
      acrossKill(
        "peer",
        Effect.fnUntraced(function* (home: Home, worker: ThreadId, dead: Effect.Effect<never>) {
          if (cut === "before it left") home.link.silent.hang = dead;
          else home.link.race.next = dead;
          yield* cutSend(home, worker, "send");
        }, Effect.orDie),
        Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
          if (cut === "refused later")
            home.link.refusals.push(
              new PeerError({ kind: "turn-refused", detail: "Not accepted." }),
            );
          yield* resuming(home);
          if (end === "another restart") return;
          if (end === "error" || end === "stopped")
            yield* home.session(coordinator, "home", null, end);
          else {
            yield* home.session(coordinator, "home", "continued");
            yield* home.poll;
            expect(yield* reports(home)).toHaveLength(0);
            if (end === "repeated") expect(yield* tellWorker(home, worker, "send")).toBe("sent");
            yield* home.session(coordinator, "home", null);
          }
          yield* TestClock.adjust("6 seconds");
          yield* home.poll;
          const again = end === "repeated" ? 1 : 0;
          expect(yield* reports(home)).toHaveLength(1 - again);
          expect(yield* home.messages(worker, "peer", WORDS)).toHaveLength(again);
        }, Effect.orDie),
        ...(end === "another restart"
          ? [
              // The session still says ready, and nothing resumes the turn a second time.
              Effect.fnUntraced(function* (home: Home) {
                yield* TestClock.adjust("6 seconds");
                yield* home.poll;
                yield* home.poll;
                expect(yield* reports(home)).toHaveLength(1);
              }, Effect.orDie),
            ]
          : []),
      ),
    );

type Placed = Effect.Success<ReturnType<typeof connect>>;

/** Starts a placed manager's machine again on what the last one left, up to its reports. */
const restartPlaced = Effect.fn("restartPlaced")(function* (dir: string, manager: ThreadId) {
  const link: Placed = yield* connect(dir, undefined, true);
  const sql = Context.get(link.peer, SqlClient.SqlClient);
  yield* recoverOpenSends(sql, link.peerEngine, Context.get(link.peer, RemoteAgentStore));
  const session = Effect.fnUntraced(function* (turn: string | null) {
    yield* TestClock.adjust("1 second");
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    yield* link.peerEngine.dispatch({
      type: "thread.session.set",
      threadId: manager,
      commandId: CommandId.make(`placed-cut:${createdAt}`),
      createdAt,
      session: {
        threadId: manager,
        status: turn ? "running" : "ready",
        providerName: "codex",
        providerInstanceId: codex,
        runtimeMode: "approval-required",
        activeTurnId: turn ? TurnId.make(turn) : null,
        lastError: null,
        updatedAt: createdAt,
      },
    });
  });
  yield* session("continued");
  const { reactor, bridge } = yield* link.destination(
    Effect.gen(function* () {
      const reactor = yield* AgentCompletionReactor.AgentCompletionReactor;
      yield* reactor.start();
      return { reactor, bridge: yield* makeReachBridge };
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          yield* link
            .destination(Layer.build(AgentCompletionReactor.layer))
            .pipe(Effect.map(Layer.succeedContext)),
          ServerConfig.layerTest(dir, `${dir}/peer`).pipe(Layer.provide(NodeServices.layer)),
        ),
      ),
    ),
  );
  const settle = Effect.gen(function* () {
    for (let pass = 0; pass < 3; pass++) {
      yield* TestClock.adjust("20 seconds");
      yield* bridge.pollOnce;
      yield* reactor.drain;
    }
  });
  const reported = link.peerQuery
    .getThreadDetailSnapshot(manager)
    .pipe(
      Effect.map((detail) =>
        Option.getOrThrow(detail).thread.messages.filter(
          (m) => m.role === "user" && m.text.includes(WORDS),
        ),
      ),
    );
  return { link, sql, session, settle, reported };
});

/** What the exited server left of a manager's message that went through its home. */
const PLACED_CUTS = {
  "not on record yet": "did not arrive",
  "on its way": "did not arrive",
  "finished there": "it arrived",
  "finished there, old home": "unknown whether it arrived",
  "answered, not handed on": "may have arrived",
  "finished there, an older release ran since": "may have arrived",
} as const;

for (const to of ["worker at home", "worker on its machine", "coordinator"] as const)
  for (const [cut, told] of Object.entries(PLACED_CUTS))
    for (const repeated of [true, false])
      it.effect(
        `a placed manager's cut off message has one outcome (${to}, ${cut}, ${repeated ? "repeated" : "not repeated"})`,
        () =>
          Effect.gen(function* () {
            const side = to === "worker on its machine" ? "peer" : "home";
            const done = cut.startsWith("finished") || cut.startsWith("answered");
            const fs = yield* FileSystem.FileSystem;
            const dir = yield* fs.makeTempDirectoryScoped({ prefix: "placed-cut-" });
            const dead = yield* Deferred.make<never>();
            const ids = yield* Effect.gen(function* () {
              const link = yield* connect(dir, undefined, true);
              const team = yield* makeTeam(link, yield* initializeHome(dir), {
                manager: "peer",
                worker: side,
              });
              yield* team.human(team.manager, "Plan the parts");
              yield* team.begin(team.manager, "parts");
              link.wire[done ? "after" : "before"] = Deferred.await(dead);
              yield* Effect.forkDetach(
                to === "coordinator"
                  ? outcome(
                      team.asManager(
                        team.managerTools.message({ to: coordinator, message: WORDS }),
                      ),
                    )
                  : tell(team, WORDS),
              );
              for (let i = 0; i < 400; i++) yield* Effect.yieldNow;
              yield* TestClock.adjust("1 second");
              const sql = Context.get(link.peer, SqlClient.SqlClient);
              expect(yield* sql`SELECT text FROM open_sends`).toEqual([{ text: WORDS }]);
              if (cut === "not on record yet") yield* sql`UPDATE open_sends SET message_id=NULL`;
              if (cut === "not on record yet" || cut.startsWith("answered"))
                yield* sql`DELETE FROM orchestration_command_receipts
                  WHERE aggregate_kind='reach-sent'`;
              if (cut.endsWith("ran since")) yield* sql`UPDATE open_sends SET last_sequence=0`;
              return { manager: team.manager, worker: team.worker };
            }).pipe(Effect.scoped, Effect.provide(Layer.fresh(server(dir, "home"))));
            yield* Deferred.die(dead, "killed");
            yield* TestClock.adjust("1 second");

            yield* Effect.gen(function* () {
              const { link, sql, session, settle, reported } = yield* restartPlaced(
                dir,
                ids.manager,
              );
              link.wire.noOutcome = cut.endsWith("old home");
              yield* settle;
              // It may still say the same again in this turn.
              expect(yield* reported).toHaveLength(0);
              const sent = !done && repeated;
              if (repeated) {
                const tools = yield* link.destination(toolsFor("peer", ids.manager));
                const repeat = (message: string) =>
                  to === "coordinator"
                    ? outcome(link.destination(tools.message({ to: coordinator, message })))
                    : outcome(link.destination(tools.send({ threadId: ids.worker, message })));
                if (to === "coordinator") {
                  // The link may still be down, and the answer to that must not deny the first copy.
                  const whileDown = (message: string) =>
                    Effect.gen(function* () {
                      const call = yield* Effect.forkChild(repeat(message));
                      yield* TestClock.adjust("1 minute");
                      return yield* Fiber.join(call);
                    });
                  link.wire.down = true;
                  const offline = yield* whileDown(WORDS);
                  expect(offline).toContain("so nothing was sent");
                  expect(offline.includes("may have arrived before a restart")).toBe(
                    cut !== "not on record yet",
                  );
                  expect(yield* whileDown("Something else")).not.toContain("may have arrived");
                  link.wire.down = false;
                }
                const again = yield* repeat(WORDS);
                if (sent) expect(again).toBe("sent");
                else
                  expect(again).toContain(
                    cut === "finished there" ? "already delivered" : "may have arrived",
                  );
              }
              const target = to === "coordinator" ? coordinator : ids.worker;
              const query = side === "peer" ? link.peerQuery : yield* ProjectionSnapshotQuery;
              const detail = Option.getOrThrow(yield* query.getThreadDetailSnapshot(target));
              const record = Option.getOrUndefined(yield* (yield* RemoteAgentStore).get(target));
              expect(
                detail.thread.messages.filter((m) => m.role === "user" && m.text.includes(WORDS))
                  .length + (record?.queuedSends.filter((q) => q.text.includes(WORDS)).length ?? 0),
              ).toBe(done || sent ? 1 : 0);
              yield* session(null);
              yield* settle;
              const reports = yield* reported;
              const known = repeated && (sent || cut === "finished there");
              expect(reports).toHaveLength(known ? 0 : 1);
              if (!known) expect(reports[0]!.text).toContain(told);
              expect(
                yield* sql`SELECT 1 FROM orchestration_command_receipts
                  WHERE aggregate_kind='reach-sent'`,
              ).toEqual([]);
              expect(yield* sql`SELECT 1 FROM open_sends`).toEqual([]);
            }).pipe(Effect.scoped, Effect.provide(Layer.fresh(server(dir, "home"))));
          }).pipe(Effect.provide(NodeServices.layer)),
      );

// While the server stops nobody may read what a call answers. The same words twice in one
// turn are still one message: it arrives without a report, or gets exactly one.
for (const machine of ["peer", "home"] as const)
  for (const tool of ["send", "message"] as const)
    for (const [twice, arrives, told] of [
      ["the first one arrived", 1, 0],
      ["the first one waits", 1, 0],
      ["the first one is refused", 1, 0],
      ["both are refused", 0, 1],
      ["the first one arrived without an answer", 1, 0],
      // Only a message between agents may say the same again once the first one has started.
      ["the first one ran and the second one is refused", 1, 1],
    ] as const) {
      if (twice === "the first one waits" && machine === "home") continue;
      // Its refusal of a message between agents also holds for the same words.
      const delivered =
        machine === "peer" && tool === "message" && twice === "the first one is refused"
          ? 0
          : arrives;
      if (twice === "the first one ran and the second one is refused" && tool === "send") continue;
      it.effect(`the same words twice around a shutdown, ${machine}, ${tool}: ${twice}`, () => {
        const once = Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
          yield* goOn(home, "continued");
          yield* home.poll;
          yield* home.session(coordinator, "home", null);
          yield* home.poll;
          expect(yield* home.messages(worker, machine, WORDS)).toHaveLength(delivered);
          expect(yield* reports(home)).toHaveLength(delivered === arrives ? told : 1);
          // One that is known to have arrived stays for a while to recognize a repeat.
          if (twice !== "the first one arrived without an answer")
            expect(yield* openRows(home)).toEqual([]);
        }, Effect.orDie);
        return acrossKill(
          machine,
          Effect.fnUntraced(function* (home: Home, worker: ThreadId) {
            const shutdown = yield* ServerShutdown;
            const engine = (machine === "peer" ? home.link.peerEngine : home.engine) as {
              dispatch: typeof home.engine.dispatch;
            };
            const { dispatch } = engine;
            const isWords = (command: OrchestrationCommand) =>
              (command.type === "thread.turn.start" ||
                command.type === "thread.message.user.append") &&
              command.threadId === worker;
            const refuse = Effect.sync(() => {
              if (machine === "peer")
                home.link.refusals.push(
                  new PeerError({ kind: "turn-refused", detail: "Not accepted." }),
                );
              else
                engine.dispatch = (command, ...rest) => {
                  if (!isWords(command)) return dispatch(command, ...rest);
                  engine.dispatch = dispatch;
                  return Effect.fail(
                    new OrchestrationCommandInvariantError({
                      commandType: command.type,
                      detail: "Not accepted.",
                    }),
                  );
                };
            });
            const say = home.tick.pipe(Effect.andThen(tellWorker(home, worker, tool)));

            if (twice === "the first one arrived") expect(yield* say).toBe("sent");
            if (twice === "the first one waits") {
              home.link.refusals.push(new PeerError({ kind: "unreachable", detail: "No answer." }));
              expect(yield* say).toBe("sent");
            }
            if (twice === "the first one ran and the second one is refused") {
              expect(yield* say).toBe("sent");
              yield* home.poll;
              yield* home.session(worker, machine, "words");
              yield* home.session(worker, machine, null);
              yield* home.poll;
              // Other work in between makes the same words a new message.
              expect(
                yield* outcome(
                  home.link.home(
                    home.tools.send({ threadId: worker, message: "Check part three" }),
                  ),
                ),
              ).toBe("sent");
              yield* home.poll;
              yield* home.session(worker, machine, "other");
              yield* home.session(worker, machine, null);
              yield* home.poll;
            }
            shutdown.begun = true;
            if (twice === "the first one is refused" || twice === "both are refused") {
              yield* refuse;
              expect(yield* say).not.toBe("sent");
            }
            if (twice === "the first one arrived without an answer" && machine === "peer") {
              home.link.race.loseReply = true;
              yield* say;
              delete home.link.silent.read;
            } else if (twice === "the first one arrived without an answer") {
              engine.dispatch = (command, ...rest) =>
                isWords(command)
                  ? dispatch(command, ...rest).pipe(
                      Effect.andThen(Effect.fail(new Error("The answer is lost.") as never)),
                    )
                  : dispatch(command, ...rest);
              yield* say;
              engine.dispatch = dispatch;
            }
            if (twice === "both are refused" || twice.endsWith("second one is refused"))
              yield* refuse;
            const answer = yield* say;
            if (told) expect(answer).toMatch(/Not accepted|Could not send/);
          }, Effect.orDie),
          once,
          once,
        );
      });
    }

for (const [to, twice, arrives, told] of [
  ["worker", "the first one arrived", 1, 0],
  ["worker", "the first one is refused", 1, 0],
  ["worker", "both are refused", 0, 1],
  ["coordinator", "the first one arrived", 1, 0],
  ["coordinator", "the first one is refused", 1, 0],
  ["coordinator", "both are refused", 0, 1],
  ["coordinator", "the first one ran and the second one is refused", 1, 1],
] as const)
  for (const tool of ["send", "message"] as const) {
    if (to === "coordinator" && tool === "send") continue;
    // The home keeps the claim of a refused message to its worker, so a repeat is refused too.
    const claimed = to === "worker" && tool === "message" && twice !== "the first one arrived";
    it.effect(
      `a placed manager says the same twice around a shutdown, ${to}, ${tool}: ${twice}`,
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "placed-shut-" });
          const shutdown = { begun: false };
          const ids = yield* Effect.gen(function* () {
            const link = yield* connect(dir, undefined, true);
            const team = yield* makeTeam(link, yield* initializeHome(dir), {
              manager: "peer",
              worker: "home",
            });
            yield* team.human(team.manager, "Plan the parts");
            yield* team.begin(team.manager, "parts");
            const engine = (yield* OrchestrationEngineService) as {
              dispatch: OrchestrationEngineService["Service"]["dispatch"];
            };
            const { dispatch } = engine;
            const target = to === "worker" ? team.worker : coordinator;
            const say = (refused: boolean) =>
              Effect.gen(function* () {
                yield* TestClock.adjust("1 second");
                engine.dispatch = (command, ...rest) =>
                  refused &&
                  (command.type === "thread.turn.start" ||
                    command.type === "thread.message.user.append") &&
                  command.threadId === target
                    ? Effect.fail(
                        new OrchestrationCommandInvariantError({
                          commandType: command.type,
                          detail: "Not accepted.",
                        }),
                      )
                    : dispatch(command, ...rest);
                const call = yield* Effect.forkChild(
                  tool === "send"
                    ? tell(team, WORDS)
                    : outcome(
                        team.asManager(
                          team.managerTools.message({
                            to: target,
                            message: WORDS,
                          }),
                        ),
                      ),
                );
                yield* TestClock.adjust("1 minute");
                return yield* Fiber.join(call);
              });
            if (twice === "the first one arrived" || twice.startsWith("the first one ran"))
              expect(yield* say(false)).toBe("sent");
            if (twice.startsWith("the first one ran")) {
              yield* team.begin(coordinator, "words");
              yield* team.finish(coordinator, "words", "Seen");
              // Other work in between makes the same words a new message.
              yield* team.human(coordinator, "Check part three");
              yield* team.begin(coordinator, "other");
              yield* team.finish(coordinator, "other", "Checked");
            }
            shutdown.begun = true;
            if (twice === "the first one is refused" || twice === "both are refused")
              expect(yield* say(true)).toContain("Not accepted.");
            const answer = yield* say(told > 0);
            if (told) expect(answer).toContain(claimed ? "already claimed" : "Not accepted.");
            return { manager: team.manager, worker: team.worker };
          }).pipe(
            Effect.scoped,
            Effect.provide(Layer.fresh(server(dir, "home"))),
            Effect.provideService(ServerShutdown, shutdown),
          );
          yield* TestClock.adjust("1 second");
          yield* Effect.gen(function* () {
            const { sql, session, settle, reported } = yield* restartPlaced(dir, ids.manager);
            yield* session("continued");
            yield* settle;
            yield* session(null);
            yield* settle;
            expect(yield* reported).toHaveLength(claimed ? 1 : told);
            const target = to === "worker" ? ids.worker : coordinator;
            const detail = Option.getOrThrow(
              yield* (yield* ProjectionSnapshotQuery).getThreadDetailSnapshot(target),
            );
            expect(
              detail.thread.messages.filter((m) => m.role === "user" && m.text.includes(WORDS)),
            ).toHaveLength(claimed ? 0 : arrives);
            expect(yield* sql`SELECT 1 FROM open_sends`).toEqual([]);
          }).pipe(Effect.scoped, Effect.provide(Layer.fresh(server(dir, "home"))));
        }).pipe(Effect.provide(NodeServices.layer)),
    );
  }

// A kill can hit any moment. Between the question who the recipient is and the send itself
// the message must be on record too, or nobody ever hears of it.
for (const by of [
  "message, by id",
  "message, by title",
  "send, by title",
  "send of a worker",
] as const)
  it.effect(`a placed agent's message is on record without a gap until it is sent (${by})`, () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "placed-home-" });
      yield* Effect.gen(function* () {
        const link = yield* connect(dir, undefined, true);
        const team = yield* makeTeam(link, yield* initializeHome(dir), {
          manager: "peer",
          worker: by === "send of a worker" ? "peer" : "home",
        });
        const sender = by === "send of a worker" ? team.worker : team.manager;
        yield* team.human(sender, "Plan the parts");
        yield* team.begin(sender, "parts");
        const { peers } = yield* link.destination(team.managerTools.peers());
        const { title } = peers.find((peer) => peer.threadId === coordinator)!;
        const tools = yield* link.destination(toolsFor("peer", sender));
        const sql = Context.get(link.peer, SqlClient.SqlClient);
        yield* sql`CREATE TEMP TABLE closed (open INTEGER)`;
        yield* sql`CREATE TEMP TRIGGER on_close AFTER DELETE ON main.open_sends
          BEGIN INSERT INTO closed SELECT COUNT(*) FROM open_sends; END`;
        const said = yield* by === "message, by id" || by === "message, by title"
          ? outcome(
              link.destination(
                tools.message({
                  to: by === "message, by id" ? coordinator : title,
                  message: WORDS,
                }),
              ),
            )
          : outcome(
              link.destination(
                tools.send(
                  by === "send, by title"
                    ? { threadTitle: "Writer", message: WORDS }
                    : { threadId: coordinator, message: WORDS },
                ),
              ),
            );
        expect(said).toBe("sent");
        // The question's row goes while the send's is there, and that one goes at the end.
        expect(yield* sql`SELECT open FROM closed ORDER BY rowid`).toEqual([
          { open: 1 },
          { open: 0 },
        ]);
      }).pipe(Effect.scoped, Effect.provide(Layer.fresh(server(dir, "home"))));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

// The home says who an agent is, so a message can fail before anything is on its way. Nobody
// reads that failure once the server stops.
for (const by of [
  "message, by id",
  "message, by title",
  "send, by title",
  "send of a worker",
] as const)
  for (const [end, told] of [
    ["answers in the call", 0],
    ["fails while the server stops", 1],
    ["fails twice while the server stops", 1],
    ["is cancelled by the shutdown", 1],
    ["is cut off by a kill", 1],
    ["fails while the server stops, then is repeated", 0],
    ["fails while the server stops, then is repeated in vain", 0],
  ] as const)
    it.effect(`a placed agent's message whose home does not answer ${end} (${by})`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "placed-home-" });
        const shutdown = { begun: false };
        const dead = yield* Deferred.make<never>();
        let title = "";
        const sayWith = (link: Placed, tools: Effect.Success<ReturnType<typeof toolsFor>>) =>
          by === "message, by id" || by === "message, by title"
            ? outcome(
                link.destination(
                  tools.message({
                    to: by === "message, by id" ? coordinator : title,
                    message: WORDS,
                  }),
                ),
              )
            : outcome(
                link.destination(
                  tools.send(
                    by === "send, by title"
                      ? { threadTitle: "Writer", message: WORDS }
                      : { threadId: coordinator, message: WORDS },
                  ),
                ),
              );
        const ended = <A>(call: Fiber.Fiber<A>) =>
          TestClock.adjust("1 minute").pipe(Effect.andThen(Fiber.join(call)));
        const ids = yield* Effect.gen(function* () {
          const link = yield* connect(dir, undefined, true);
          const team = yield* makeTeam(link, yield* initializeHome(dir), {
            manager: "peer",
            worker: by === "send of a worker" ? "peer" : "home",
          });
          const sender = by === "send of a worker" ? team.worker : team.manager;
          yield* team.human(sender, "Plan the parts");
          yield* team.begin(sender, "parts");
          const { peers } = yield* link.destination(team.managerTools.peers());
          title = peers.find((peer) => peer.threadId === coordinator)!.title;
          const say = sayWith(link, yield* link.destination(toolsFor("peer", sender)));
          const sql = Context.get(link.peer, SqlClient.SqlClient);
          if (end === "is cancelled by the shutdown" || end === "is cut off by a kill") {
            link.wire.asked = Deferred.await(dead);
            const call = yield* Effect.forkDetach(say);
            for (let i = 0; i < 400; i++) yield* Effect.yieldNow;
            yield* TestClock.adjust("1 second");
            if (end === "is cancelled by the shutdown") {
              yield* Fiber.interrupt(call);
              shutdown.begun = true;
              yield* TestClock.adjust("3 seconds");
            }
          } else {
            link.wire.down = true;
            shutdown.begun = end !== "answers in the call";
            for (let i = 0; i < (end.startsWith("fails twice") ? 2 : 1); i++)
              expect(yield* ended(yield* Effect.forkChild(say))).not.toBe("sent");
          }
          if (end === "answers in the call")
            expect(yield* sql`SELECT 1 FROM open_sends`).toEqual([]);
          return { sender, worker: team.worker };
        }).pipe(
          Effect.scoped,
          Effect.provide(Layer.fresh(server(dir, "home"))),
          Effect.provideService(ServerShutdown, shutdown),
        );
        yield* Deferred.die(dead, "killed");
        yield* TestClock.adjust("1 second");
        yield* Effect.gen(function* () {
          const { link, sql, session, settle, reported } = yield* restartPlaced(dir, ids.sender);
          yield* settle;
          // It may still say the same again in this turn.
          expect(yield* reported).toHaveLength(0);
          const arrives = end.endsWith("repeated") ? 1 : 0;
          if (end.includes("repeated")) {
            const say = sayWith(link, yield* link.destination(toolsFor("peer", ids.sender)));
            link.wire.down = arrives === 0;
            // With the link up it needs no time, and moving the clock could end its deadline.
            const answer = arrives ? yield* say : yield* ended(yield* Effect.forkChild(say));
            if (arrives) expect(answer).toBe("sent");
            else expect(answer).not.toBe("sent");
            link.wire.down = false;
          }
          yield* session(null);
          yield* settle;
          yield* settle;
          const reports = yield* reported;
          expect(reports).toHaveLength(told);
          if (told) expect(reports[0]!.text).toContain("did not arrive");
          const target = by === "send, by title" ? ids.worker : coordinator;
          const detail = Option.getOrThrow(
            yield* (yield* ProjectionSnapshotQuery).getThreadDetailSnapshot(target),
          );
          expect(
            detail.thread.messages.filter((m) => m.role === "user" && m.text.includes(WORDS)),
          ).toHaveLength(arrives);
          expect(yield* sql`SELECT 1 FROM open_sends`).toEqual([]);
        }).pipe(Effect.scoped, Effect.provide(Layer.fresh(server(dir, "home"))));
      }).pipe(Effect.provide(NodeServices.layer)),
    );
