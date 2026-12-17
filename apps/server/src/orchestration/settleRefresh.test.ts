import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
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
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { AgentAdmission } from "../agentMachines/admission.ts";
import { AgentMachines } from "../agentMachines/AgentMachines.ts";
import { makeRemoteAgentBridge } from "../agentMachines/RemoteAgentBridge.ts";
import { RemoteAgents, RemoteAgentsLive } from "../agentMachines/RemoteAgents.ts";
import { RemoteAgentStore, RemoteAgentStoreLive } from "../agentMachines/RemoteAgentStore.ts";
import { makeFakePeer, makePeerThread, makeRecord } from "../agentMachines/testFixtures.ts";
import { ServerConfig } from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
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
import { agentPushId } from "./agentProtocol.ts";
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
const projectId = ProjectId.make("settle-review");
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
  cwd: "/tmp/settle-review",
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
    workspaceRoot: "/tmp/settle-review",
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
            Effect.sync(() => {
              calls.push({ recipient: input.threadId, prompt: input.input ?? "" });
              return { threadId, turnId: TurnId.make("review-results") };
            }).pipe(Effect.tap(() => Deferred.succeed(sent, undefined))),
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

const siblings = ["north", "south"].map((name) => {
  const worker = ThreadId.make(name);
  const request = MessageId.make(`cp-agent-message:${threadId}:${worker}`);
  return {
    worker,
    request,
    push: agentPushId(worker, request),
    body: `Reviewed region ${name}.`,
    question: `Confirm totals for ${name}?`,
    stale: `Old forecast for ${name}?`,
  };
});

function setReply(
  peer: ReturnType<typeof makeFakePeer>,
  item: (typeof siblings)[number],
  question: string,
  onRead?: () => void,
) {
  const { worker, request, body } = item;
  const turnId = TurnId.make("turn-" + worker);
  const answer = MessageId.make("answer-" + worker);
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
    activities: [
      {
        turnId,
        createdAt,
        id: EventId.make("ask-" + worker),
        tone: "info",
        summary: "Forecast",
        kind: "user-input.requested",
        payload: {
          requestId: "forecast",
          responseMode: "message",
          questions: [
            {
              id: "region",
              get question() {
                onRead?.();
                return question;
              },
            },
          ],
        },
      },
    ],
  });
}

it.effect(
  "settlement during a sibling refresh keeps both results but drops the settled question",
  () => {
    const first = siblings[0]!;
    const sibling = siblings[1]!;
    const firstRead = Deferred.makeUnsafe<void>();
    const peer = makeFakePeer({ agentTurns: true });
    const calls: Call[] = [];
    const sent = Deferred.makeUnsafe<void>();
    let beforeSiblingReply: Effect.Effect<void> = Effect.void;
    const machines = Layer.succeed(AgentMachines, {
      ...peer.service,
      thread: (...args) =>
        peer.service
          .thread(...args)
          .pipe(Effect.tap(() => (args[1] === sibling.worker ? beforeSiblingReply : Effect.void))),
    });
    const runtime = Layer.mergeAll(providerLayer(calls, sent), completion, RemoteAgentsLive).pipe(
      Layer.provideMerge(machines),
      Layer.provideMerge(RemoteAgentStoreLive),
      Layer.provideMerge(Layer.merge(engineLayer, directory)),
      Layer.provideMerge(SqlitePersistenceMemory),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "settle-refresh-" })),
      Layer.provideMerge(NodeServices.layer),
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(createdAt));
      yield* prepareRecipient;
      const store = yield* RemoteAgentStore;
      const remote = yield* RemoteAgents;
      const sql = yield* SqlClient.SqlClient;
      // Suppress the bridge's per-append wake so the real startup scan sees
      // a single persisted batch, regardless of worker scheduling.
      const bridge = yield* makeRemoteAgentBridge.pipe(
        Effect.provide(
          Layer.mock(Completion.AgentCompletionReactor)({
            enqueueProject: () => Effect.void,
          }),
        ),
      );
      for (const item of siblings) {
        setReply(peer, item, item.stale);
        yield* store.put(
          makeRecord({
            threadId: item.worker,
            homeProjectId: projectId,
            lastPhase: "running",
            inFlight: {
              messageId: item.request,
              replyTo: threadId,
              sentAt: createdAt,
              baselineTurnId: null,
              suppressed: false,
            },
          }),
        );
      }
      yield* bridge.pollOnce;
      const queued = yield* makeAgentPushQueries(sql).listDeliveries(projectId);
      assert.deepStrictEqual(
        queued.map((row) => row.messageId),
        siblings.map((item) => item.push),
      );
      // The question is read only after the post-RPC placement check. Waiting
      // for the RPC alone would let settlement win that check and mask the race.
      setReply(peer, first, first.question, () => Deferred.doneUnsafe(firstRead, Effect.void));
      setReply(peer, sibling, sibling.question);
      beforeSiblingReply = Effect.gen(function* () {
        beforeSiblingReply = Effect.void;
        yield* Deferred.await(firstRead);
        const record = Option.getOrThrow(yield* store.get(first.worker));
        yield* remote.settle(record, { archive: false });
      }).pipe(Effect.orDie);
      const commands = yield* ProviderCommandReactor;
      const results = yield* Completion.AgentCompletionReactor;
      yield* commands.start();
      yield* results.start();
      yield* results.drain;
      yield* commands.drain;
      yield* Deferred.await(sent);
      const settled = Option.getOrThrow(yield* store.get(first.worker));
      assert.strictEqual(settled.state, "settled");
      assert.isNotTrue(settled.archiveConfirmed);
      assert.deepStrictEqual(
        peer.commands.map((command) => command.type),
        ["thread.settle"],
      );
      assert.strictEqual(Option.getOrThrow(yield* store.get(sibling.worker)).state, "open");
      assert.lengthOf(calls, 1);
      const { recipient, prompt } = calls[0]!;
      assert.strictEqual(recipient, threadId);
      for (const item of siblings) {
        assert.lengthOf(prompt.split(item.body), 2, item.body);
        assert.notInclude(prompt, item.stale);
      }
      assert.lengthOf(prompt.split(sibling.question), 2);
      assert.notInclude(prompt, first.question);
    }).pipe(
      Effect.ensuring(Effect.sync(() => clearAssistantRuntime(threadId))),
      Effect.provide(runtime),
    );
  },
);
