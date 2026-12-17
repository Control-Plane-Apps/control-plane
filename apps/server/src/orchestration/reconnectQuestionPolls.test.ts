import { AgentMachines } from "../agentMachines/AgentMachines.ts";
import { makeRemoteAgentBridge } from "../agentMachines/RemoteAgentBridge.ts";
import { RemoteAgentsLive } from "../agentMachines/RemoteAgents.ts";
import { RemoteAgentStore } from "../agentMachines/RemoteAgentStore.ts";
import {
  MemoryRemoteAgentStore,
  makeFakePeer,
  makePeerThread,
  makeRecord,
} from "../agentMachines/testFixtures.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import { clearAssistantRuntime, prepareAssistantRuntime } from "../provider/assistantRuntime.ts";
import { ProviderSessionDirectoryLive } from "../provider/Layers/ProviderSessionDirectory.ts";
import { ProviderSessionDirectory } from "../provider/Services/ProviderSessionDirectory.ts";
import { ProviderAuthService } from "../provider/Services/ProviderAuthService.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { makeProviderRegistryLayer } from "../provider/testUtils/providerRegistryMock.ts";
import { TextGeneration } from "../textGeneration/TextGeneration.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { VcsStatusBroadcaster } from "../vcs/VcsStatusBroadcaster.ts";
import { ProviderCommandReactorLive } from "./Layers/ProviderCommandReactor.ts";
import { ProviderCommandReactor } from "./Services/ProviderCommandReactor.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";
import * as Option from "effect/Option";
import { AgentAdmission } from "../agentMachines/admission.ts";
import {
  EventId,
  ProviderDriverKind,
  type ProviderSession,
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationAgentMessageSource,
  type OrchestrationCommand,
  type OrchestrationSessionStatus,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { TestClock } from "effect/testing";

import { ServerConfig } from "../config.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as AgentCompletionReactor from "./AgentCompletionReactor.ts";
import { AgentLineage } from "./agentLineage.ts";
import { agentPushId } from "./agentProtocol.ts";
import { OrchestrationEngineLive } from "./Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./Layers/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import * as ThreadBackgroundLiveness from "./ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "./ThreadPlanProgress.ts";

// A fresh in-memory database per test.
const BaseEngineLayer = OrchestrationEngineLive.pipe(
  Layer.provideMerge(OrchestrationProjectionSnapshotQueryLive),
  Layer.provideMerge(ThreadBackgroundLiveness.layer),
  Layer.provide(ThreadPlanProgress.layer),
  Layer.provideMerge(OrchestrationProjectionPipelineLive),
  Layer.provide(OrchestrationEventStoreLive),
  Layer.provide(OrchestrationCommandReceiptRepositoryLive),
  Layer.provide(RepositoryIdentityResolver.layer),
  Layer.provideMerge(SqlitePersistenceMemory),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-completion-reactor-" }),
  ),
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

const NOW = "2026-09-28T12:00:00.000Z";
const PROJECT = ProjectId.make("project-personal");
const COORDINATOR = ThreadId.make("coordinator");
const CODEX = ProviderInstanceId.make("codex");

const pushIdOf = (agent: ThreadId, request: MessageId) =>
  MessageId.make(agentPushId(agent, request));

const makeFixture = Effect.gen(function* () {
  yield* TestClock.setTime(Date.parse(NOW));
  const engine = yield* OrchestrationEngineService;
  const sql = yield* SqlClient.SqlClient;
  const creators = new Map<ThreadId, ThreadId>();
  let counter = 0;
  const nextId = (label: string) => `test:${label}:${++counter}`;
  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const dispatch = (command: OrchestrationCommand) => engine.dispatch(command).pipe(Effect.asVoid);

  const reactorLayer = AgentCompletionReactor.layerWithoutLineage.pipe(
    Layer.provide(
      Layer.mock(AgentLineage)({
        creatorOf: (threadId) => Effect.succeed(creators.get(threadId) ?? null),
      }),
    ),
  );

  const createThread = (
    threadId: ThreadId,
    title: string,
    options: { readonly createdBy?: ThreadId; readonly pinned?: boolean } = {},
  ) =>
    Effect.gen(function* () {
      yield* dispatch({
        type: "thread.create",
        commandId: CommandId.make(nextId("create")),
        threadId,
        projectId: PROJECT,
        title,
        modelSelection: { instanceId: CODEX, model: "gpt-5-codex" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdAt: yield* now,
        ...(options.createdBy !== undefined ? { createdByThreadId: options.createdBy } : {}),
      });
      if (options.createdBy !== undefined) creators.set(threadId, options.createdBy);
      if (options.pinned === true) {
        yield* dispatch({ type: "thread.pin", commandId: CommandId.make(nextId("pin")), threadId });
      }
    });

  const createProject = Effect.gen(function* () {
    yield* dispatch({
      type: "project.create",
      commandId: CommandId.make(nextId("project")),
      projectId: PROJECT,
      title: "Personal",
      workspaceRoot: "/tmp/project-personal",
      createdAt: yield* now,
    });
    yield* createThread(COORDINATOR, "Personal");
    yield* dispatch({
      type: "project.meta.update",
      commandId: CommandId.make(nextId("marker")),
      projectId: PROJECT,
      assistant: { coordinatorThreadId: COORDINATOR },
    });
  });

  const startTurn = (
    threadId: ThreadId,
    messageId: MessageId,
    source?: OrchestrationAgentMessageSource,
  ) =>
    Effect.gen(function* () {
      yield* dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make(nextId("turn-start")),
        threadId,
        message: {
          messageId,
          role: "user",
          text: "Compare the options",
          attachments: [],
          ...(source !== undefined ? { source } : {}),
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        createdAt: yield* now,
      });
    });

  const setSession = (
    threadId: ThreadId,
    status: OrchestrationSessionStatus,
    activeTurnId: TurnId | null,
    lastError: string | null = null,
  ) =>
    Effect.gen(function* () {
      const createdAt = yield* now;
      yield* dispatch({
        type: "thread.session.set",
        commandId: CommandId.make(nextId("session")),
        threadId,
        session: {
          threadId,
          status,
          providerName: "codex",
          providerInstanceId: CODEX,
          runtimeMode: "full-access",
          activeTurnId,
          lastError,
          updatedAt: createdAt,
        },
        createdAt,
      });
    });

  return { createProject, createThread, startTurn, setSession, reactorLayer, sql };
});

const driverKind = ProviderDriverKind.make("codex");
const session: ProviderSession = {
  threadId: COORDINATOR,
  provider: driverKind,
  providerInstanceId: CODEX,
  status: "ready",
  runtimeMode: "full-access",
  resumeCursor: { threadId: "home" },
  createdAt: NOW,
  updatedAt: NOW,
  cwd: "/tmp/project-personal",
  model: "gpt-5-codex",
};

it.effect("repeated reconnects deliver one pending question only to the requesting thread", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture;
    yield* f.createProject;
    yield* f.createThread(ThreadId.make("other"), "Other", { pinned: true });
    yield* f.setSession(COORDINATOR, "ready", null);
    const directory = yield* ProviderSessionDirectory;
    yield* directory.upsert({
      threadId: COORDINATOR,
      provider: driverKind,
      providerInstanceId: CODEX,
      runtimeMode: session.runtimeMode,
      resumeCursor: session.resumeCursor,
    });
    yield* f.startTurn(COORDINATOR, MessageId.make("busy"));
    yield* f.setSession(COORDINATOR, "running", TurnId.make("busy"));
    const peer = makeFakePeer({ agentTurns: true });
    const worker = ThreadId.make("remote-1");
    const request = MessageId.make("cp-agent-message:coordinator:polls");
    const push = pushIdOf(worker, request);
    const question = "Approve the staging build?";
    const result = "Staging review finished";
    const turnId = TurnId.make("review");
    const reply = MessageId.make("reply");
    const delivery = TurnId.make("delivery");
    const prompts: Array<{ threadId: ThreadId; text: string }> = [];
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
      listSessions: () => Effect.succeed([session]),
      sendTurn: (input) =>
        Effect.sync(() => {
          prompts.push({ threadId: input.threadId, text: input.input ?? "" });
          return { threadId: input.threadId, turnId: delivery };
        }),
    });
    const commands = ProviderCommandReactorLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          provider,
          Layer.mock(ProviderAuthService, { tryHandlePromptCommand: () => Effect.succeed(false) }),
          makeProviderRegistryLayer(),
          Layer.mock(GitWorkflowService.GitWorkflowService)({}),
          Layer.mock(TextGeneration)({}),
          Layer.mock(VcsStatusBroadcaster)({}),
          ServerSettingsService.layerTest({}),
        ),
      ),
    );
    const services = Layer.mergeAll(RemoteAgentsLive, f.reactorLayer, commands).pipe(
      Layer.provideMerge(Layer.succeed(AgentMachines, peer.service)),
      Layer.provideMerge(MemoryRemoteAgentStore),
    );
    yield* Effect.gen(function* () {
      const store = yield* RemoteAgentStore;
      const bridge = yield* makeRemoteAgentBridge;
      const completion = yield* AgentCompletionReactor.AgentCompletionReactor;
      const reactor = yield* ProviderCommandReactor;
      yield* completion.start();
      yield* store.put(
        makeRecord({
          homeProjectId: PROJECT,
          lastPhase: "running",
          inFlight: {
            messageId: request,
            replyTo: COORDINATOR,
            sentAt: NOW,
            baselineTurnId: null,
            suppressed: false,
          },
        }),
      );
      const record = store.get(worker).pipe(Effect.map(Option.getOrThrow));
      const messages = f.sql<{ recipient: string; id: string; text: string }>`
        SELECT thread_id AS recipient, message_id AS id, text FROM projection_thread_messages
        WHERE role = 'user' AND message_id <> 'busy'`;
      const poll = (reachable: boolean) =>
        Effect.gen(function* () {
          peer.state.reachable = reachable;
          yield* TestClock.adjust("15 seconds");
          yield* bridge.pollOnce;
          yield* completion.drain;
          const current = yield* record;
          assert.strictEqual(current.unreachableSince !== undefined, !reachable);
        });
      yield* poll(false);
      const common = { turnId, createdAt: NOW, updatedAt: NOW, streaming: false };
      peer.threads.set(
        worker,
        makePeerThread(worker, {
          latestTurn: {
            turnId,
            state: "completed",
            requestedAt: NOW,
            startedAt: NOW,
            completedAt: NOW,
            assistantMessageId: reply,
          },
        }),
      );
      peer.details.set(worker, {
        messages: [
          {
            ...common,
            id: request,
            source: { kind: "agent" as const, threadId: COORDINATOR },
            role: "user",
            text: "Review staging",
          },
          { ...common, id: reply, role: "assistant", text: result },
        ],
        activities: [
          {
            turnId,
            createdAt: NOW,
            summary: "Approval",
            tone: "info",
            id: EventId.make("asked"),
            kind: "user-input.requested",
            payload: { requestId: "staging", responseMode: "message", questions: [{ question }] },
          },
        ],
      });
      const pending = structuredClone(peer.details.get(worker)?.activities);
      yield* poll(false);
      assert.strictEqual((yield* record).inFlight?.messageId, request);
      assert.deepStrictEqual(yield* messages, []);
      for (const reachable of [true, true, false, true]) {
        yield* poll(reachable);
        assert.isNull((yield* record).inFlight);
        assert.lengthOf(yield* messages, 1);
      }
      const projection = yield* ProjectionSnapshotQuery;
      yield* prepareAssistantRuntime({
        threadId: COORDINATOR,
        projection,
        readFile: () => Effect.succeed(""),
      });
      yield* reactor.start();
      yield* f.setSession(COORDINATOR, "ready", null);
      yield* completion.drain;
      yield* reactor.drain;
      yield* f.setSession(COORDINATOR, "running", delivery);
      yield* f.setSession(COORDINATOR, "ready", null);
      for (const reachable of [false, false, true, true]) {
        yield* poll(reachable);
        yield* reactor.drain;
      }
      const rows = yield* messages;
      assert.deepStrictEqual(
        rows.map(({ recipient, id }) => ({ recipient, id })),
        [{ recipient: COORDINATOR, id: push }],
      );
      assert.deepStrictEqual(
        prompts.map((p) => p.threadId),
        [COORDINATOR],
      );
      for (const text of [rows[0]!.text, prompts[0]!.text]) {
        assert.lengthOf(text.split(result), 2);
        assert.lengthOf(text.split(question), 2);
      }
      assert.deepStrictEqual(peer.commands, []);
      assert.deepStrictEqual(peer.details.get(worker)?.activities, pending);
    }).pipe(Effect.scoped, Effect.provide(services));
  }).pipe(
    Effect.ensuring(Effect.sync(() => clearAssistantRuntime(COORDINATOR))),
    Effect.provide(ProviderSessionDirectoryLive.pipe(Layer.provide(ProviderSessionRuntime.layer))),
    Effect.provide(EngineLayer),
  ),
);
