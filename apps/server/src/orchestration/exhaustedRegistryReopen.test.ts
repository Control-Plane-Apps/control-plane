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
const projectId = ProjectId.make("exhausted-registry-reopen");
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
  cwd: "/tmp/exhausted-registry-reopen",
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
    workspaceRoot: "/tmp/exhausted-registry-reopen",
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

type Call = { recipient: ThreadId; prompt: string; verified: boolean };

function providerLayer(calls: Call[], sent: Deferred.Deferred<void>, verified: () => boolean) {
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
                verified: verified(),
              });
              yield* Deferred.succeed(sent, undefined);
              // The provider may have accepted the turn. Lose the acknowledgement.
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

for (const fault of ["failure", "timeout", "live", "withdrawal"] as const) {
  it.effect(
    fault === "live"
      ? "recovers in the same process after the deferred check"
      : fault === "withdrawal"
        ? "respects recipient Stop after both registry failures"
        : `reopens an exhausted registry ${fault} batch and sends only eligible results once`,
    () => {
      const peer = makeFakePeer({ agentTurns: true });
      const calls: Call[] = [];
      const sent = Deferred.makeUnsafe<void>();
      const archived = siblings[1]!;
      let armed = false;
      let restored = false;
      let verified = false;
      const reads = [Deferred.makeUnsafe<void>(), Deferred.makeUnsafe<void>()];
      let attempts = 0;
      const exhaustedFailure = Deferred.makeUnsafe<void>();
      let duringRefresh: Effect.Effect<void> = Effect.void;
      const machines = Layer.succeed(AgentMachines, {
        ...peer.service,
        thread: (...args) =>
          peer.service.thread(...args).pipe(
            Effect.tap(() => {
              armed = true;
              const stop = duringRefresh;
              duringRefresh = Effect.void;
              return stop;
            }),
          ),
      });
      // Each attempt reads the registry for context before refreshing questions.
      // Fault only the final snapshot following that refresh.
      const checkedStore = Layer.effect(
        RemoteAgentStore,
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          return {
            ...store,
            listForStatus: Effect.suspend(() => {
              if (!armed) return store.listForStatus;
              armed = false;
              if (restored)
                return store.listForStatus.pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      verified = true;
                    }),
                  ),
                );
              const read = reads[attempts++];
              // Bound a regression so an unexpected third attempt fails the assertion.
              if (!read) return Effect.interrupt;
              return Deferred.succeed(read, undefined).pipe(
                Effect.andThen(
                  fault === "timeout"
                    ? Effect.never
                    : Effect.fail(new RemoteAgentStoreError({ detail: "Registry read failed" })),
                ),
              );
            }),
          };
        }),
      );
      const commandsLayer = providerLayer(calls, sent, () => verified).pipe(
        Layer.provide(checkedStore),
        Layer.updateService(OrchestrationEngineService, (engine) => ({
          ...engine,
          dispatch: (command, options) =>
            engine
              .dispatch(command, options)
              .pipe(
                Effect.tap(() =>
                  command.type === "thread.activity.append" &&
                  command.activity.kind === "provider.turn.start.failed" &&
                  attempts === 2
                    ? Deferred.succeed(exhaustedFailure, undefined)
                    : Effect.void,
                ),
              ),
        })),
      );
      const runtime = Layer.mergeAll(commandsLayer, completion, RemoteAgentsLive).pipe(
        Layer.provideMerge(machines),
        Layer.provideMerge(RemoteAgentStoreLive),
        Layer.provideMerge(Layer.merge(engineLayer, directory)),
        Layer.provideMerge(layerConfig),
      );
      const starts = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql`SELECT sequence FROM orchestration_events
        WHERE stream_id = ${threadId} AND event_type = 'thread.turn-start-requested' ORDER BY sequence`;
      });
      const scan = Effect.gen(function* () {
        const results = yield* Completion.AgentCompletionReactor;
        yield* results.enqueueProject(projectId);
        yield* results.drain;
        yield* (yield* ProviderCommandReactor).drain;
      });
      const exhaust = Effect.gen(function* () {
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
        armed = false;
        const queued = yield* makeAgentPushQueries(sql).listDeliveries(projectId);
        assert.deepStrictEqual(
          queued.map((row) => row.messageId),
          siblings.map((item) => item.push),
        );
        for (const item of siblings) setReply(peer, item, item.question);
        duringRefresh = Effect.gen(function* () {
          const record = Option.getOrThrow(yield* store.get(archived.worker));
          yield* remote.stop(record, { archive: true });
        }).pipe(Effect.orDie);
        const commands = yield* ProviderCommandReactor;
        const results = yield* Completion.AgentCompletionReactor;
        yield* commands.start();
        yield* results.start();
        for (const read of reads) {
          yield* Deferred.await(read);
          if (fault === "timeout") yield* TestClock.adjust("2 seconds");
        }
        yield* Deferred.await(exhaustedFailure);
        yield* commands.drain;
        yield* results.drain;
        const exhausted = yield* starts;
        assert.lengthOf(exhausted, 2);
        yield* scan;
        yield* scan;
        assert.strictEqual(attempts, 2);
        assert.deepStrictEqual(yield* starts, exhausted);
        assert.isEmpty(calls);
        if (fault === "live" || fault === "withdrawal") {
          if (fault === "withdrawal") {
            yield* (yield* OrchestrationEngineService).dispatch({
              type: "thread.turn.interrupt",
              commandId: CommandId.make("withdraw"),
              threadId,
              createdAt,
            });
          }
          restored = true;
          yield* TestClock.adjust("5 seconds");
          yield* results.drain;
          yield* commands.drain;
          if (fault === "live") {
            yield* Deferred.await(sent);
            assert.lengthOf(calls, 1);
            assert.notInclude(calls[0]!.prompt, archived.body);
            assert.lengthOf(yield* starts, 3);
          } else {
            assert.isEmpty(calls);
            assert.deepStrictEqual(yield* starts, exhausted);
          }
          assert.isEmpty(yield* makeAgentPushQueries(sql).listDeliveries(projectId));
        }
      });
      const reopen = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* RemoteAgentStore;
        assert.lengthOf(yield* starts, 2);
        yield* prepareAssistantRuntime({
          threadId,
          projection: yield* ProjectionSnapshotQuery,
          readFile: () => Effect.succeed(""),
        });
        yield* (yield* ProviderCommandReactor).start();
        yield* (yield* Completion.AgentCompletionReactor).start();
        yield* scan;
        yield* Deferred.await(sent);
        const before = yield* starts;
        yield* scan;
        assert.isEmpty(yield* makeAgentPushQueries(sql).listDeliveries(projectId));
        assert.isTrue(Option.getOrThrow(yield* store.get(archived.worker)).archiveConfirmed);
        assert.deepStrictEqual(yield* starts, before);
        const sequences = new Set<number>();
        for (const item of siblings) {
          const record = Option.getOrThrow(yield* store.get(item.worker));
          assert.strictEqual(record.state, item === archived ? "settled" : "open");
          const receipts = yield* sql<{
            seq: number;
          }>`SELECT result_sequence AS seq FROM orchestration_command_receipts
          WHERE command_id = ${agentDeliveryStartId(item.push)} AND status = 'accepted'`;
          assert.lengthOf(receipts, 1);
          sequences.add(receipts[0]!.seq);
        }
        assert.strictEqual(sequences.size, 1);
        assert.lengthOf(calls, 1);
        for (const { recipient, prompt } of calls) {
          assert.isTrue(calls[0]!.verified);
          assert.strictEqual(recipient, threadId);
          assert.isAtMost(prompt.length, PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
          for (const item of siblings) {
            const expected = item === archived ? 0 : 1;
            assert.strictEqual(prompt.split(item.body).length - 1, expected, item.body);
            assert.strictEqual(prompt.split(item.question).length - 1, expected, item.question);
            assert.notInclude(prompt, item.stale);
          }
        }
      });
      const clear = Effect.sync(() => clearAssistantRuntime(threadId));
      return Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(createdAt));
        // Only the disposable directory survives. Close SQLite and all workers
        // before opening a new connection and rebuilding the projections.
        yield* exhaust.pipe(Effect.provide(runtime), Effect.scoped, Effect.ensuring(clear));
        if (fault === "live" || fault === "withdrawal") return;
        restored = true;
        yield* reopen.pipe(Effect.provide(runtime), Effect.scoped, Effect.ensuring(clear));
      }).pipe(
        Effect.provide(ServerConfig.layerTest(process.cwd(), { prefix: "exhausted-registry-" })),
        Effect.provide(NodeServices.layer),
      );
    },
  );
}
