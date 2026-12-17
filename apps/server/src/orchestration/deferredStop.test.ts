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
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { AgentAdmission } from "../agentMachines/admission.ts";
import { AgentMachines } from "../agentMachines/AgentMachines.ts";
import { makeRemoteAgentBridge } from "../agentMachines/RemoteAgentBridge.ts";
import { RemoteAgents, RemoteAgentsLive } from "../agentMachines/RemoteAgents.ts";
import {
  RemoteAgentStore,
  RemoteAgentStoreError,
  RemoteAgentStoreLive,
} from "../agentMachines/RemoteAgentStore.ts";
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
import { agentDeliveryRetryId, agentPushId } from "./agentProtocol.ts";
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
const projectId = ProjectId.make("deferred-stop");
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
  cwd: "/tmp/deferred-stop",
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
    workspaceRoot: "/tmp/deferred-stop",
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

function providerLayer(calls: string[], sent: Deferred.Deferred<void>) {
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
              calls.push(input.input ?? "");
              yield* Deferred.succeed(sent, undefined);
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
function setReply(peer: ReturnType<typeof makeFakePeer>) {
  const question = "Confirm totals for north?";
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

for (const archive of [false, true]) {
  const outcome = archive ? "withdraws the result on archive" : "keeps the result after idle Stop";
  it.effect(`registry recovery ${outcome}`, () => {
    const peer = makeFakePeer({ agentTurns: true });
    const calls: string[] = [];
    const failed = Deferred.makeUnsafe<void>();
    const recovered = Deferred.makeUnsafe<void>();
    let refreshed = false;
    let injected = false;
    const machines = Layer.succeed(AgentMachines, {
      ...peer.service,
      thread: (...args) =>
        peer.service.thread(...args).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              refreshed = true;
            }),
          ),
        ),
    });
    // Only the provider sees the fault, after refreshing the linked question.
    const checkedStore = Layer.effect(
      RemoteAgentStore,
      Effect.gen(function* () {
        const store = yield* RemoteAgentStore;
        return {
          ...store,
          listForStatus: Effect.suspend(() => {
            if (!refreshed) return store.listForStatus;
            if (injected)
              return store.listForStatus.pipe(
                Effect.tap(() => Deferred.succeed(recovered, undefined)),
              );
            injected = true;
            return Deferred.succeed(failed, undefined).pipe(
              Effect.andThen(
                Effect.fail(new RemoteAgentStoreError({ detail: "Registry read failed" })),
              ),
            );
          }),
        };
      }),
    );
    const committed = Deferred.makeUnsafe<void>();
    const released = Deferred.makeUnsafe<Fiber.Fiber<unknown, unknown>>();
    const sent = Deferred.makeUnsafe<void>();
    const commandsLayer = providerLayer(calls, sent).pipe(
      Layer.provide(checkedStore),
      Layer.updateService(OrchestrationEngineService, (engine) => ({
        ...engine,
        dispatch: (command, options) =>
          engine.dispatch(command, options).pipe(
            Effect.tap(() => {
              if (
                command.type === "thread.activity.append" &&
                command.activity.kind === "provider.turn.start.failed"
              )
                return Deferred.succeed(committed, undefined).pipe(Effect.asVoid);
              if (options?.canceledPushSequence !== undefined)
                return Effect.withFiber((fiber) => Deferred.succeed(released, fiber)).pipe(
                  Effect.asVoid,
                );
              return Effect.void;
            }),
          ),
      })),
    );
    const runtime = Layer.mergeAll(commandsLayer, completion, RemoteAgentsLive).pipe(
      Layer.provideMerge(machines),
      Layer.provideMerge(RemoteAgentStoreLive),
      Layer.provideMerge(Layer.merge(engineLayer, directory)),
      Layer.provideMerge(SqlitePersistenceMemory),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "deferred-stop-" })),
      Layer.provideMerge(NodeServices.layer),
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(createdAt));
      yield* prepareRecipient;
      const store = yield* RemoteAgentStore;
      const remote = yield* RemoteAgents;
      const sql = yield* SqlClient.SqlClient;
      // Drive the first pass explicitly. Subscribe to automatic retries only
      // after the failed start and the remote lifecycle change have committed.
      const bridge = yield* makeRemoteAgentBridge.pipe(
        Effect.provide(
          Layer.mock(Completion.AgentCompletionReactor)({
            enqueueProject: () => Effect.void,
          }),
        ),
      );
      setReply(peer);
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
      yield* bridge.pollOnce;
      refreshed = false;
      const commands = yield* ProviderCommandReactor;
      const results = yield* Completion.AgentCompletionReactor;
      const pending = makeAgentPushQueries(sql).listDeliveries(projectId);
      yield* commands.start();
      yield* results.enqueueProject(projectId);
      yield* Deferred.await(failed);
      yield* Deferred.await(committed);
      yield* commands.drain;
      assert.isEmpty(calls);
      assert.deepStrictEqual(
        (yield* pending).map((row) => [row.messageId, row.started]),
        [[push, true]],
      );
      const idle = Option.getOrThrow(yield* store.get(worker));
      assert.isNull(idle.inFlight);
      assert.deepStrictEqual(yield* remote.stop(idle, { archive }), {
        stopped: false,
        archived: archive,
      });
      yield* results.start();
      yield* Deferred.await(recovered);
      if (archive)
        assert.strictEqual((yield* Fiber.await(yield* Deferred.await(released)))._tag, "Success");
      else yield* Deferred.await(sent);
      yield* commands.drain;
      yield* results.drain;
      yield* bridge.pollOnce;
      yield* results.enqueueProject(projectId);
      yield* results.drain;
      yield* commands.drain;
      assert.isEmpty(yield* pending);
      assert.lengthOf(
        yield* sql`SELECT 1 FROM orchestration_command_receipts
        WHERE command_id = ${agentDeliveryRetryId(push)} AND status = 'accepted'`,
        1,
      );
      const final = Option.getOrThrow(yield* store.get(worker));
      assert.strictEqual(final.state, archive ? "settled" : "open");
      assert.strictEqual(final.archiveConfirmed === true, archive);
      assert.isNull(final.inFlight);
      assert.lengthOf(calls, archive ? 0 : 1);
      if (!archive) assert.include(calls[0]!, body);
    }).pipe(
      Effect.ensuring(Effect.sync(() => clearAssistantRuntime(threadId))),
      Effect.provide(runtime),
    );
  });
}
