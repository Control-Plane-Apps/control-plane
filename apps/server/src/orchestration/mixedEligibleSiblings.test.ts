import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ThreadId,
  TurnId,
  type ProviderSession,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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
import { agentDeliveryStartId, agentPushId } from "./agentProtocol.ts";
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
const projectId = ProjectId.make("sibling-review");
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
  cwd: "/tmp/sibling-review",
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
    workspaceRoot: "/tmp/sibling-review",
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

const siblings = ["north", "south", "west"].map((name) => {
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
          questions: [{ id: "region", question }],
        },
      },
    ],
  });
}

for (const { name, removed, oversized } of [
  {
    name: "keeps the head and last result when the middle worker stops",
    removed: [1],
    oversized: false,
  },
  {
    name: "fits both surviving followers and their refreshed questions when the head stops",
    removed: [0],
    oversized: true,
  },
  {
    name: "makes no provider call when every worker stops during refresh",
    removed: [0, 1, 2],
    oversized: false,
  },
]) {
  it.effect(name, () => {
    const peer = makeFakePeer({ agentTurns: true });
    const calls: Call[] = [];
    const sent = Deferred.makeUnsafe<void>();
    let duringRefresh: Effect.Effect<void> = Effect.void;
    const machines = Layer.succeed(AgentMachines, {
      ...peer.service,
      thread: (...args) =>
        peer.service.thread(...args).pipe(
          Effect.tap(() => {
            const stop = duringRefresh;
            duringRefresh = Effect.void;
            return stop;
          }),
        ),
    });
    const released = Deferred.makeUnsafe<Fiber.Fiber<unknown, unknown>>();
    const providerCommands = providerLayer(calls, sent).pipe(
      Layer.updateService(OrchestrationEngineService, (engine) => ({
        ...engine,
        dispatch: (command, options) => {
          const dispatch = engine.dispatch(command, options);
          if (options?.canceledPushSequence === undefined) return dispatch;
          return dispatch.pipe(
            Effect.tap(() => Effect.withFiber((fiber) => Deferred.succeed(released, fiber))),
          );
        },
      })),
    );
    const runtime = Layer.mergeAll(providerCommands, completion, RemoteAgentsLive).pipe(
      Layer.provideMerge(machines),
      Layer.provideMerge(RemoteAgentStoreLive),
      Layer.provideMerge(Layer.merge(engineLayer, directory)),
      Layer.provideMerge(SqlitePersistenceMemory),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "eligible-siblings-" })),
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
      for (const item of siblings) {
        const padding = oversized ? "x".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS) : "";
        setReply(peer, item, item.question + padding);
      }
      // Commit Stop while the first final peer snapshot is returning. Other
      // snapshots may already be available when the writer checks eligibility.
      duringRefresh = Effect.gen(function* () {
        for (const index of removed) {
          const record = Option.getOrThrow(yield* store.get(siblings[index]!.worker));
          yield* remote.stop(record, { archive: true });
        }
      }).pipe(Effect.orDie);
      const commands = yield* ProviderCommandReactor;
      const results = yield* Completion.AgentCompletionReactor;
      yield* commands.start();
      yield* results.start();
      yield* results.drain;
      yield* commands.drain;
      yield* results.enqueueProject(projectId);
      yield* results.drain;
      yield* commands.drain;
      if (removed.length === siblings.length) {
        // The command drain stops at the fork. Join the send that released
        // the canceled startup before checking that it never called the provider.
        const delivery = yield* Deferred.await(released);
        assert.strictEqual((yield* Fiber.await(delivery))._tag, "Success");
      } else {
        yield* Deferred.await(sent);
      }
      const sequences = new Set<number>();
      for (const [index, item] of siblings.entries()) {
        const record = Option.getOrThrow(yield* store.get(item.worker));
        assert.strictEqual(record.state, removed.includes(index) ? "settled" : "open");
        const receipts = yield* sql<{
          seq: number;
        }>`SELECT result_sequence AS seq FROM orchestration_command_receipts
          WHERE command_id = ${agentDeliveryStartId(item.push)} AND status = 'accepted'`;
        assert.lengthOf(receipts, 1);
        sequences.add(receipts[0]!.seq);
      }
      assert.strictEqual(sequences.size, 1);
      assert.lengthOf(calls, removed.length === siblings.length ? 0 : 1);
      for (const { recipient, prompt } of calls) {
        assert.strictEqual(recipient, threadId);
        assert.isAtMost(prompt.length, PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
        for (const [index, item] of siblings.entries()) {
          const expected = removed.includes(index) ? 0 : 1;
          assert.strictEqual(prompt.split(item.body).length - 1, expected, item.body);
          assert.strictEqual(prompt.split(item.question).length - 1, expected, item.question);
          assert.notInclude(prompt, item.stale);
        }
      }
    }).pipe(
      Effect.ensuring(Effect.sync(() => clearAssistantRuntime(threadId))),
      Effect.provide(runtime),
    );
  });
}
