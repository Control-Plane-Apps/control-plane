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
import { Effect, Context, Stream, Layer, Option, Queue, Schedule, SubscriptionRef } from "effect";
import { Atom, AtomRegistry } from "effect/unstable/reactivity";
import { RpcClient, RpcSerialization } from "effect/unstable/rpc";
import * as Socket from "effect/unstable/socket/Socket";
import { EnvironmentRegistry } from "../../../packages/client-runtime/src/connection/registry.ts";
import { EnvironmentSupervisor } from "../../../packages/client-runtime/src/connection/supervisor.ts";
import { makeWsRpcProtocolClient } from "../../../packages/client-runtime/src/rpc/protocol.ts";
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

const destination = Effect.fn("destination")(function* (
  environmentId: EnvironmentId,
  threadId: ThreadId,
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
  const prompt = {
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
      ? Effect.sync(() => frames.push(JSON.parse(frame))).pipe(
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
    target: { environmentId, label: environmentId },
    state: yield* SubscriptionRef.make({ phase: "connected" }),
    session: yield* SubscriptionRef.make(Option.some({ client } as RpcSession)),
  } as EnvironmentSupervisor["Service"]);

  return {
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
const journeyConnections = Effect.gen(function* () {
  const home = yield* destination(EnvironmentId.make("home"), ThreadId.make("coordinator"));
  const peer = yield* destination(EnvironmentId.make("peer"), ThreadId.make("manager"));
  const peers = new Map(
    [home, peer].map((site) => [site.supervisor.target.environmentId, site] as const),
  );
  const runtime = Atom.runtime(
    Layer.merge(
      NodeCrypto.layer,
      Layer.mock(EnvironmentRegistry)({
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
    lookup: (id: string) => peers.get(EnvironmentId.make(id)),
    command,
    registry,
  };
});

export type Connections = Effect.Success<typeof journeyConnections>;

// Keep both in-memory engines and socket clients scoped to the React journey.
export const withJourneyConnections = <A>(render: (connections: Connections) => Promise<A>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(journeyConnections, (connections) =>
        Effect.promise(() => render(connections)),
      ),
    ),
  );
