import { GitWorkflowService } from "./git/GitWorkflowService.ts";
import { ProviderCommandReactorLive } from "./orchestration/Layers/ProviderCommandReactor.ts";
import { ProviderCommandReactor } from "./orchestration/Services/ProviderCommandReactor.ts";
import { ProviderAuthService } from "./provider/Services/ProviderAuthService.ts";
import { ProviderService, type ProviderServiceShape } from "./provider/Services/ProviderService.ts";
import { ProviderSessionDirectoryLive } from "./provider/Layers/ProviderSessionDirectory.ts";
import * as ProviderSessionRuntime from "./persistence/ProviderSessionRuntime.ts";
import { makeProviderRegistryLayer } from "./provider/testUtils/providerRegistryMock.ts";
import { ServerActivation } from "./serverActivation.ts";
import { ServerSettingsService } from "./serverSettings.ts";
import { TextGeneration } from "./textGeneration/TextGeneration.ts";
import { VcsStatusBroadcaster } from "./vcs/VcsStatusBroadcaster.ts";
import { derivePendingRequests } from "../../../packages/client-runtime/src/pendingRequests.ts";

import { AgentAdmission } from "./agentMachines/admission.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ServerConfig } from "./config.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "./persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "./persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "./persistence/Layers/Sqlite.ts";
import * as RepositoryIdentityResolver from "./project/RepositoryIdentityResolver.ts";
import { OrchestrationEngineLive } from "./orchestration/Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./orchestration/Layers/ProjectionSnapshotQuery.ts";
import * as ThreadBackgroundLiveness from "./orchestration/ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "./orchestration/ThreadPlanProgress.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";

import {
  ApprovalRequestId,
  EnvironmentId,
  ThreadId,
  CommandId,
  EventId,
  ProjectId,
  ProviderInstanceId,
} from "@t3tools/contracts";
import {
  Effect,
  Fiber,
  Exit,
  Cause,
  Context,
  Stream,
  Layer,
  Option,
  Queue,
  Schedule,
  Schema,
  SubscriptionRef,
} from "effect";
import { Atom, AtomRegistry } from "effect/unstable/reactivity";
import { RpcClient, RpcSerialization } from "effect/unstable/rpc";
import * as Socket from "effect/unstable/socket/Socket";
import { EnvironmentRegistry } from "../../../packages/client-runtime/src/connection/registry.ts";
import { EnvironmentSupervisor } from "../../../packages/client-runtime/src/connection/supervisor.ts";
import { makeWsRpcProtocolClient } from "../../../packages/client-runtime/src/rpc/protocol.ts";
import {
  BearerConnectionTarget,
  type SupervisorConnectionState,
  type PreparedConnection,
  type NetworkStatus,
} from "../../../packages/client-runtime/src/connection/model.ts";
import type { ConnectionCatalogEntry } from "../../../packages/client-runtime/src/connection/catalog.ts";
import type { RpcSession } from "../../../packages/client-runtime/src/rpc/session.ts";
import { createThreadEnvironmentAtoms } from "../../../packages/client-runtime/src/state/threadCommands.ts";
import { dispatchLinkedFrame } from "./linkedManagerRpc.testHelper.ts";
import { ProjectionSnapshotQuery } from "./orchestration/Services/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "./orchestration/Services/OrchestrationEngine.ts";

const BaseEngineLayer = OrchestrationEngineLive.pipe(
  Layer.provideMerge(OrchestrationProjectionSnapshotQueryLive),
  Layer.provideMerge(ThreadBackgroundLiveness.layer),
  Layer.provide(ThreadPlanProgress.layer),
  Layer.provideMerge(OrchestrationProjectionPipelineLive),
  Layer.provide(OrchestrationEventStoreLive),
  Layer.provide(OrchestrationCommandReceiptRepositoryLive),
  Layer.provide(RepositoryIdentityResolver.layer),
  Layer.provideMerge(SqlitePersistenceMemory),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "s4-journey-" })),
  Layer.provideMerge(NodeServices.layer),
);

// The real engine requires admission even for a synthetic managed first turn.

const EngineLayer = BaseEngineLayer.pipe(
  Layer.provideMerge(
    Layer.mock(AgentAdmission)({
      refill: { notify: Effect.void, retry: (attempt) => attempt },
      reserve: () => Effect.succeed(() => Effect.succeed(null)),
      reconcile: () => Effect.succeed(false),
    }),
  ),
);

const decodeFrame = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
type Fork = Fiber.Fiber<unknown, unknown>;
export const JourneyForks = Context.Reference<{ active: boolean; fibers: Fork[] } | undefined>(
  "test/Sidebar/JourneyForks",
  { defaultValue: () => undefined },
);

type Recorder = {
  release: Effect.Effect<void>;
  completed: Fork[];
  service: ProviderServiceShape;
  assertEmpty(): void;
  assertAnswer(answer: { threadId: ThreadId; requestId: string; text: string }): void;
};
type RecordProvider = (input: { threadId: ThreadId; sessionId: string }) => Recorder;

const startRecording = Effect.fn("startRecording")(function* (
  engine: OrchestrationEngineService["Service"],
  recorder: Recorder,
  baseline: number,
) {
  const observed = yield* SubscriptionRef.make(baseline);
  const layer = ProviderCommandReactorLive.pipe(
    Layer.provide(
      Layer.succeed(OrchestrationEngineService, {
        ...engine,
        // Acknowledge each sequence only after the reactor has consumed it.
        subscribeDomainEvents: engine.subscribeDomainEvents.pipe(
          Effect.map((events) =>
            events.pipe(
              Stream.flatMap((event) =>
                Stream.concat(
                  Stream.succeed(event),
                  Stream.fromEffect(SubscriptionRef.set(observed, event.sequence)).pipe(
                    Stream.drain,
                  ),
                ),
              ),
            ),
          ),
        ),
      }),
    ),
    Layer.provide(Layer.succeed(ProviderService, recorder.service)),
    Layer.provide(
      Layer.mock(ProviderAuthService, { tryHandlePromptCommand: () => Effect.succeed(false) }),
    ),
    Layer.provide(makeProviderRegistryLayer()),
    Layer.provide(ProviderSessionDirectoryLive.pipe(Layer.provide(ProviderSessionRuntime.layer))),
    Layer.provide(Layer.mock(GitWorkflowService, {})),
    Layer.provide(Layer.mock(VcsStatusBroadcaster, {})),
    Layer.provide(Layer.mock(TextGeneration, {})),
    Layer.provide(ServerSettingsService.layerTest({})),
  );
  const forks = { active: false, fibers: [] as Fork[] };
  const context = yield* Layer.build(layer).pipe(Effect.provideService(JourneyForks, forks));
  const reactor = Context.get(context, ProviderCommandReactor);
  yield* reactor.start().pipe(Effect.provideService(ServerActivation, undefined));
  // Exclude the long-lived queue consumers created during layer startup.
  forks.active = true;
  const progress = engine.latestSequence.pipe(
    Effect.map((sequence) => ({ sequence, forks: forks.fibers.length })),
  );
  const drain = Effect.fn("drainRecording")(function* (sequence: number) {
    yield* SubscriptionRef.changes(observed).pipe(
      Stream.filter((value) => value >= sequence),
      Stream.runHead,
    );
    yield* reactor.drain;
    yield* recorder.release;
    // A finite batch keeps a chain of new forks from extending one pass forever.
    for (const fiber of forks.fibers.slice()) {
      const exit = yield* Fiber.await(fiber);
      if (Exit.isFailure(exit)) return yield* Effect.die(Cause.squash(exit.cause));
    }
    for (const fiber of recorder.completed) {
      if (!forks.fibers.includes(fiber)) return yield* Effect.die("Untracked provider send");
    }
  });
  return { ...recorder, progress, drain };
});

const destination = Effect.fn("destination")(function* (
  environmentId: EnvironmentId,
  threadId: ThreadId,
  record?: RecordProvider,
) {
  const services = yield* Layer.build(EngineLayer);
  const engine = Context.get(services, OrchestrationEngineService);
  const projection = Context.get(services, ProjectionSnapshotQuery);
  const commands: string[] = [];
  const linkedEngine: typeof engine = {
    ...engine,
    dispatch(command, options) {
      if (command.type === "thread.user-input.respond") commands.push(command.requestId);
      return engine.dispatch(command, options);
    },
  };
  const projectId = ProjectId.make("reports");
  const createdAt = "2026-12-17T00:00:00.000Z";
  yield* engine.dispatch({
    type: "project.create",
    commandId: CommandId.make("project"),
    projectId,
    title: "Reports",
    workspaceRoot: "/reports",
    createdAt,
  });
  yield* engine.dispatch({
    type: "thread.create",
    commandId: CommandId.make("thread"),
    threadId,
    projectId,
    title: threadId,
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdAt,
  });
  if (record) {
    yield* engine.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("session"),
      threadId,
      createdAt,
      session: {
        threadId,
        status: "running",
        providerName: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        runtimeMode: "full-access",
        activeTurnId: null,
        lastError: null,
        updatedAt: createdAt,
      },
    });
  }
  const prompt = {
    ...(record ? { responseMode: "message" } : {}),
    requestId: ApprovalRequestId.make(environmentId + "-request"),
    createdAt,
    dismissible: true,
    questions: [
      {
        id: "direction",
        header: "Direction",
        question: "Which direction?",
        multiSelect: false,
        options: [
          { label: "Left", value: "west", description: "Left side" },
          { label: "Right", value: "east", description: "Right side" },
        ],
      },
    ],
  };
  const baseline = yield* engine.dispatch({
    type: "thread.activity.append",
    commandId: CommandId.make("ask"),
    threadId,
    createdAt,
    activity: {
      id: EventId.make("question"),
      tone: "info",
      kind: "user-input.requested",
      summary: "Choose direction",
      createdAt,
      turnId: null,
      payload: prompt,
    },
  });
  const recording = record
    ? yield* startRecording(
        engine,
        record({ threadId, sessionId: environmentId + "-session" }),
        baseline.sequence,
      ).pipe(Effect.provide(services))
    : undefined;
  const readPending = projection
    .getThreadDetailById(threadId)
    .pipe(
      Effect.map(
        (detail) => derivePendingRequests(Option.getOrThrow(detail).activities).userInputs,
      ),
    );
  const pendingUserInputs = yield* readPending;
  const change = (kind: "user-input.resolved" | "user-input.requested") => {
    const replacement = kind === "user-input.requested";
    const at = replacement ? "2026-12-17T00:00:02.000Z" : "2026-12-17T00:00:01.000Z";
    return Effect.runPromise(
      engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make(kind),
        threadId,
        createdAt: at,
        activity: {
          id: EventId.make(kind),
          tone: "info",
          kind,
          summary: replacement ? "Choose direction" : "Direction resolved",
          createdAt: at,
          turnId: null,
          payload: replacement
            ? { ...prompt, createdAt: at, requestId: ApprovalRequestId.make("peer-replacement") }
            : { requestId: prompt.requestId },
        },
      }),
    );
  };
  const frames: unknown[] = [];
  const replies = yield* Queue.unbounded<string>();
  const write: Socket.Writer["write"] = (frame) =>
    typeof frame === "string"
      ? Effect.sync(() => frames.push(decodeFrame(frame))).pipe(
          Effect.andThen(dispatchLinkedFrame(linkedEngine, frame)),
          Effect.orDie,
          Effect.flatMap((reply) => Queue.offer(replies, reply)),
          Effect.asVoid,
        )
      : Effect.die("Expected a JSON request");
  const socket = Socket.make({
    reader: Effect.succeed({
      pull: Queue.take(replies).pipe(Effect.map((frame) => [frame] as const)),
      upgrade: () => Effect.die("No TLS"),
    }),
    writer: Effect.succeed({
      write,
      writeAll: (chunks) => Effect.forEach(chunks, write, { discard: true }),
    }),
  });
  const protocol = yield* Layer.build(
    Layer.effect(
      RpcClient.Protocol,
      RpcClient.makeProtocolSocket({
        retryTransientErrors: false,
        retryPolicy: Schedule.recurs(0),
      }),
    ).pipe(Layer.provide([Layer.succeed(Socket.Socket, socket), RpcSerialization.layerJson])),
  );
  const client = yield* makeWsRpcProtocolClient.pipe(Effect.provide(protocol));
  const supervisor = EnvironmentSupervisor.of({
    target: new BearerConnectionTarget({
      environmentId,
      label: environmentId,
      connectionId: environmentId,
    }),
    state: yield* SubscriptionRef.make<SupervisorConnectionState>({
      phase: "connected",
      desired: true,
      network: "online",
      stage: null,
      attempt: 1,
      generation: 1,
      lastFailure: null,
      retryAt: null,
    }),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
    session: yield* SubscriptionRef.make(Option.some({ client } as RpcSession)),
  });

  return {
    recording,
    supervisor,
    frames,
    pendingUserInputs,
    commands,
    refresh: () => Effect.runPromise(readPending),
    resolve: () => change("user-input.resolved"),
    replace: () => change("user-input.requested"),
    reconnect: () =>
      Effect.runPromise(
        SubscriptionRef.set(supervisor.session, Option.some({ client } as RpcSession)).pipe(
          Effect.andThen(
            SubscriptionRef.update(supervisor.state, (state) => ({
              ...state,
              phase: "connected" as const,
            })),
          ),
        ),
      ),
    disconnect: () =>
      Effect.runPromise(
        Effect.gen(function* () {
          yield* SubscriptionRef.set(supervisor.session, Option.none());
          yield* SubscriptionRef.update(supervisor.state, (state) => ({
            ...state,
            phase: "offline" as const,
          }));
        }),
      ),
    disconnected: () => Option.isNone(SubscriptionRef.getUnsafe(supervisor.session)),
    threadId,
    events: () => Effect.runPromise(Stream.runCollect(engine.readEvents(baseline.sequence))),
  };
});
const journeyConnections = Effect.fn("journeyConnections")(function* (record?: RecordProvider) {
  const home = yield* destination(EnvironmentId.make("home"), ThreadId.make("coordinator"), record);
  const peer = yield* destination(EnvironmentId.make("peer"), ThreadId.make("manager"), record);
  const drainRecordings = Effect.gen(function* () {
    if (!home.recording || !peer.recording) return yield* Effect.die("Missing journey recorder");
    const sites = [home.recording, peer.recording];
    const snapshot = Effect.all(sites.map((site) => site.progress));
    let before = yield* snapshot;
    // Either destination can schedule work on the other during a join. Require
    // one complete pass with no new engine events or scoped forks on either.
    for (let pass = 0; pass < 8; pass++) {
      yield* Effect.forEach(sites, (site, i) => site.drain(before[i]!.sequence), {
        concurrency: 2,
        discard: true,
      });
      const after = yield* snapshot;
      if (
        after.every(
          (site, i) => site.sequence === before[i]!.sequence && site.forks === before[i]!.forks,
        )
      )
        return;
      before = after;
    }
    return yield* Effect.die("Journey reactors kept scheduling work after eight passes");
  });
  const peers = new Map(
    [home, peer].map((site) => [site.supervisor.target.environmentId, site] as const),
  );
  const runtime = Atom.runtime(
    Layer.merge(
      NodeCrypto.layer,
      Layer.mock(EnvironmentRegistry)({
        entries: yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
          new Map(),
        ),
        networkStatus: yield* SubscriptionRef.make<NetworkStatus>("online"),
        run: (id, effect) => {
          const peer = peers.get(id);
          if (!peer) return Effect.die("Unexpected destination");
          return Effect.provideService(effect, EnvironmentSupervisor, peer.supervisor);
        },
      }),
    ),
  );
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  const commands = createThreadEnvironmentAtoms(runtime, () => Atom.make(null));

  const command = commands.respondToUserInput;
  return {
    home,
    peer,
    drainRecordings: () => Effect.runPromise(drainRecordings),
    lookup: (id: string) => peers.get(EnvironmentId.make(id)),
    command,
    registry,
  };
});

export type Connections = Effect.Success<ReturnType<typeof journeyConnections>>;

// Keep both in-memory engines and socket clients scoped to the React journey.
export const withJourneyConnections =
  (record?: RecordProvider) =>
  <A>(render: (connections: Connections) => Promise<A>) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(journeyConnections(record), (connections) =>
          Effect.promise(() => render(connections)),
        ),
      ),
    );
