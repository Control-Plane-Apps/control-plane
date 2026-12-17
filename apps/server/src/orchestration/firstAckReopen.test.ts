import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type ProviderSession,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { AgentAdmission } from "../agentMachines/admission.ts";
import { AgentMachines } from "../agentMachines/AgentMachines.ts";
import { makeRemoteAgentBridge } from "../agentMachines/RemoteAgentBridge.ts";
import { RemoteAgentsLive } from "../agentMachines/RemoteAgents.ts";
import { RemoteAgentStore, RemoteAgentStoreLive } from "../agentMachines/RemoteAgentStore.ts";
import { makeFakePeer, makePeerThread, makeRecord } from "../agentMachines/testFixtures.ts";
import { ServerConfig } from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { layerConfig } from "../persistence/Layers/Sqlite.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { clearAssistantRuntime, prepareAssistantRuntime } from "../provider/assistantRuntime.ts";
import { ProviderSessionDirectoryLive } from "../provider/Layers/ProviderSessionDirectory.ts";
import { ProviderAuthService } from "../provider/Services/ProviderAuthService.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { ProviderSessionDirectory } from "../provider/Services/ProviderSessionDirectory.ts";
import { makeProviderRegistryLayer } from "../provider/testUtils/providerRegistryMock.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { TextGeneration } from "../textGeneration/TextGeneration.ts";
import { VcsStatusBroadcaster } from "../vcs/VcsStatusBroadcaster.ts";
import * as Completion from "./AgentCompletionReactor.ts";
import { AgentLineage } from "./agentLineage.ts";
import { agentDeliveryRetryId, agentDeliveryStartId, agentPushId } from "./agentProtocol.ts";
import { makeAgentPushQueries } from "./agentPushes.ts";
import { OrchestrationEngineLive } from "./Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./Layers/ProjectionSnapshotQuery.ts";
import { ProviderCommandReactorLive } from "./Layers/ProviderCommandReactor.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";
import { ProviderCommandReactor } from "./Services/ProviderCommandReactor.ts";
import * as ThreadBackgroundLiveness from "./ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "./ThreadPlanProgress.ts";

const engineLayer = OrchestrationEngineLive.pipe(
  Layer.provideMerge(OrchestrationProjectionSnapshotQueryLive),
  Layer.provideMerge(ThreadBackgroundLiveness.layer),
  Layer.provide(ThreadPlanProgress.layer),
  Layer.provideMerge(OrchestrationProjectionPipelineLive),
  Layer.provide(OrchestrationEventStoreLive),
  Layer.provide(OrchestrationCommandReceiptRepositoryLive),
  Layer.provide(RepositoryIdentityResolver.layer),
  Layer.provideMerge(
    Layer.mock(AgentAdmission)({
      refill: { notify: Effect.void, retry: (attempt) => attempt },
      reserve: () => Effect.succeed(() => Effect.succeed(null)),
      reconcile: () => Effect.succeed(false),
    }),
  ),
);
const directory = ProviderSessionDirectoryLive.pipe(Layer.provide(ProviderSessionRuntime.layer));
const completion = Completion.layerWithoutLineage.pipe(
  Layer.provide(Layer.mock(AgentLineage)({ creatorOf: () => Effect.succeed(null) })),
);
const createdAt = "2026-12-17T00:00:00.000Z";
const projectId = ProjectId.make("first-ack-reopen");
const threadId = ThreadId.make("coordinator");
const provider = ProviderDriverKind.make("codex");
const providerInstanceId = ProviderInstanceId.make("codex");
const runtimeMode = "full-access";
const session: ProviderSession = {
  threadId,
  provider,
  providerInstanceId,
  runtimeMode,
  status: "ready",
  createdAt,
  updatedAt: createdAt,
  cwd: "/tmp/first-ack-reopen",
  model: "gpt-5-codex",
  resumeCursor: { threadId: "review-session" },
};

const prepareRecipient = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  yield* engine.dispatch({
    type: "project.create",
    commandId: CommandId.make("project"),
    createdAt,
    projectId,
    title: "Review",
    workspaceRoot: "/tmp/first-ack-reopen",
  });
  yield* engine.dispatch({
    type: "thread.create",
    commandId: CommandId.make("recipient"),
    createdAt,
    projectId,
    threadId,
    title: "Coordinator",
    runtimeMode,
    interactionMode: "default",
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5-codex" },
    branch: null,
    worktreePath: null,
  });
  yield* engine.dispatch({
    type: "project.meta.update",
    commandId: CommandId.make("owner"),
    projectId,
    assistant: { coordinatorThreadId: threadId },
  });
  yield* engine.dispatch({
    type: "thread.session.set",
    commandId: CommandId.make("ready"),
    createdAt,
    threadId,
    session: {
      threadId,
      providerName: "codex",
      providerInstanceId,
      runtimeMode,
      status: "ready",
      activeTurnId: null,
      lastError: null,
      updatedAt: createdAt,
    },
  });
  yield* (yield* ProviderSessionDirectory).upsert({
    threadId,
    provider,
    providerInstanceId,
    runtimeMode,
    resumeCursor: session.resumeCursor,
  });
  yield* prepareAssistantRuntime({
    threadId,
    projection: yield* ProjectionSnapshotQuery,
    readFile: () => Effect.succeed(""),
  });
});

type Call = { recipient: ThreadId; prompt: string };

function providerLayer(calls: Call[], sent: Deferred.Deferred<void>) {
  return ProviderCommandReactorLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProviderService)({
          getInstanceInfo: (instanceId) =>
            Effect.succeed({
              instanceId,
              driverKind: provider,
              enabled: true,
              displayName: undefined,
              continuationIdentity: {
                driverKind: provider,
                continuationKey: "codex:home:/synthetic",
              },
            }),
          getCapabilities: () => Effect.succeed({ sessionModelSwitch: "in-session" as const }),
          listSessions: () => Effect.succeed([session]),
          sendTurn: (input) =>
            Effect.gen(function* () {
              calls.push({
                recipient: input.threadId,
                prompt: input.input ?? "",
              });
              yield* Deferred.succeed(sent, undefined);
              // Record acceptance, then lose the acknowledgement before returning a turn ID.
              return yield* Effect.interrupt;
            }),
        }),
        Layer.mock(ProviderAuthService, { tryHandlePromptCommand: () => Effect.succeed(false) }),
        makeProviderRegistryLayer(),
        Layer.mock(GitWorkflowService.GitWorkflowService)({}),
        Layer.mock(TextGeneration)({}),
        Layer.mock(VcsStatusBroadcaster)({}),
        ServerSettingsService.layerTest({}),
      ),
    ),
  );
}

const worker = ThreadId.make("north");
const request = MessageId.make(`cp-agent-message:${threadId}:${worker}`);
const push = agentPushId(worker, request);
const body = "Reviewed region north.";

it.effect(
  "does not resend a first accepted result after losing the acknowledgement and reopening SQLite",
  () => {
    const calls: Call[] = [];
    const sent = Deferred.makeUnsafe<void>();
    const open = (first: boolean) => {
      const peer = makeFakePeer({ agentTurns: true });
      const turnId = TurnId.make("worker-turn");
      const answer = MessageId.make("answer");
      const common = { turnId, createdAt, updatedAt: createdAt, streaming: false };
      peer.threads.set(
        worker,
        makePeerThread(worker, {
          latestTurn: {
            turnId,
            state: "completed",
            requestedAt: createdAt,
            startedAt: createdAt,
            completedAt: createdAt,
            assistantMessageId: answer,
          },
        }),
      );
      peer.details.set(worker, {
        messages: [
          {
            ...common,
            id: request,
            role: "user",
            source: { kind: "agent", threadId },
            text: "Review forecast",
          },
          { ...common, id: answer, role: "assistant", text: body },
        ],
        activities: [],
      });
      const runtime = Layer.mergeAll(providerLayer(calls, sent), completion, RemoteAgentsLive).pipe(
        Layer.provideMerge(Layer.succeed(AgentMachines, peer.service)),
        Layer.provideMerge(RemoteAgentStoreLive),
        Layer.provideMerge(Layer.merge(engineLayer, directory)),
        Layer.provideMerge(layerConfig),
      );
      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const deliveries = makeAgentPushQueries(sql);
        if (first) {
          yield* prepareRecipient;
          const store = yield* RemoteAgentStore;
          yield* store.put(
            makeRecord({
              threadId: worker,
              homeProjectId: projectId,
              lastPhase: "running",
              inFlight: {
                messageId: request,
                replyTo: threadId,
                sentAt: createdAt,
                baselineTurnId: null,
                suppressed: false,
              },
            }),
          );
          const bridge = yield* makeRemoteAgentBridge.pipe(
            Effect.provide(
              Layer.mock(Completion.AgentCompletionReactor)({ enqueueProject: () => Effect.void }),
            ),
          );
          yield* bridge.pollOnce;
          assert.deepStrictEqual(
            (yield* deliveries.listDeliveries(projectId)).map((row) => row.messageId),
            [push],
          );
        }
        if (!first) yield* Completion.recoverUnadoptedAsks(new Set());
        const commands = yield* ProviderCommandReactor;
        const results = yield* Completion.AgentCompletionReactor;
        yield* commands.start();
        yield* results.start();
        yield* results.drain;
        yield* commands.drain;
        if (first) {
          yield* Deferred.await(sent);
        } else {
          yield* results.enqueueProject(projectId);
          yield* results.drain;
          yield* commands.drain;
        }
        assert.lengthOf(calls, 1);
        assert.strictEqual(calls[0]!.recipient, threadId);
        assert.strictEqual(calls[0]!.prompt.split(body).length - 1, 1);
        assert.isEmpty(yield* deliveries.listDeliveries(projectId));
        const starts = yield* sql<{ sequence: number }>`SELECT sequence FROM orchestration_events
        WHERE stream_id = ${threadId} AND event_type = 'thread.turn-start-requested'`;
        assert.lengthOf(starts, 1);
        const receipts =
          yield* sql`SELECT command_id, status, result_sequence FROM orchestration_command_receipts
        WHERE command_id IN (${agentDeliveryStartId(push)}, ${agentDeliveryRetryId(push)})`;
        assert.deepStrictEqual(receipts, [
          {
            command_id: agentDeliveryStartId(push),
            status: "accepted",
            result_sequence: starts[0]!.sequence,
          },
        ]);
        return starts[0]!.sequence;
      }).pipe(
        Effect.ensuring(Effect.sync(() => clearAssistantRuntime(threadId))),
        Effect.provide(runtime, { local: true }),
      );
    };
    // Only the disposable state directory survives closing the first runtime.
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(createdAt));
      const sequence = yield* open(true);
      assert.strictEqual(yield* open(false), sequence);
    }).pipe(
      Effect.provide(ServerConfig.layerTest(process.cwd(), { prefix: "first-ack-reopen-" })),
      Effect.provide(NodeServices.layer),
    );
  },
);
