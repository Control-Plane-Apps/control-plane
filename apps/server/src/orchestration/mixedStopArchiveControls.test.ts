import { AgentMachines } from "../agentMachines/AgentMachines.ts";
import { makeRemoteAgentBridge } from "../agentMachines/RemoteAgentBridge.ts";
import * as Option from "effect/Option";
import { RemoteAgents, RemoteAgentsLive } from "../agentMachines/RemoteAgents.ts";
import {
  MemoryRemoteAgentStore,
  makeFakePeer,
  makePeerThread,
  makeRecord,
} from "../agentMachines/testFixtures.ts";

import {
  CommandId,
  EventId,
  ProviderDriverKind,
  type ProviderSession,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationCommand,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";

import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import { ProviderSessionDirectoryLive } from "../provider/Layers/ProviderSessionDirectory.ts";
import { ProviderSessionDirectory } from "../provider/Services/ProviderSessionDirectory.ts";
import { ProviderAuthService } from "../provider/Services/ProviderAuthService.ts";
import { makeProviderRegistryLayer } from "../provider/testUtils/providerRegistryMock.ts";
import { TextGeneration } from "../textGeneration/TextGeneration.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { VcsStatusBroadcaster } from "../vcs/VcsStatusBroadcaster.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";

import { clearAssistantRuntime, prepareAssistantRuntime } from "../provider/assistantRuntime.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { ProviderCommandReactorLive } from "./Layers/ProviderCommandReactor.ts";
import { ProviderCommandReactor } from "./Services/ProviderCommandReactor.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";

import { RemoteAgentStore } from "../agentMachines/RemoteAgentStore.ts";
import { AgentAdmission } from "../agentMachines/admission.ts";
import { ServerConfig } from "../config.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as AgentCompletionReactor from "./AgentCompletionReactor.ts";
import { AgentLineage } from "./agentLineage.ts";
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
);
const Database = SqlitePersistenceMemory.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-follower-controls-" })),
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

const turn = TurnId.make("recipient");
const directoryLayer = ProviderSessionDirectoryLive.pipe(
  Layer.provide(ProviderSessionRuntime.layer),
);
const driverKind = ProviderDriverKind.make("codex");
const old: ProviderSession = {
  threadId: COORDINATOR,
  provider: driverKind,
  providerInstanceId: CODEX,
  status: "ready",
  runtimeMode: "full-access",
  resumeCursor: { threadId: "old" },
  createdAt: NOW,
  updatedAt: NOW,
  cwd: "/tmp/project-personal",
  model: "gpt-5-codex",
};
const bind = (session: ProviderSession) =>
  Effect.gen(function* () {
    const directory = yield* ProviderSessionDirectory;
    yield* directory.upsert({
      threadId: COORDINATOR,
      provider: driverKind,
      providerInstanceId: CODEX,
      runtimeMode: old.runtimeMode,
      resumeCursor: session.resumeCursor,
    });
  });

const turnId = TurnId.make("review");
const stale = "Use the July figures?";
const head = ThreadId.make("remote-1");
const follower = ThreadId.make("remote-2");
const workers = [head, follower];
const result = (id: ThreadId) => "Review complete from " + id;
const pending = (id: ThreadId) => "Include regional totals for " + id + "?";

const busyRecipient = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  const dispatch = (command: OrchestrationCommand) => engine.dispatch(command);
  const base = { createdAt: NOW };
  const recipient = { ...base, threadId: COORDINATOR };
  const mode = { runtimeMode: "full-access", interactionMode: "default" } as const;
  yield* dispatch({
    ...base,
    type: "project.create",
    commandId: CommandId.make("project"),
    projectId: PROJECT,
    title: "Review",
    workspaceRoot: "/tmp/project-personal",
  });
  yield* dispatch({
    ...recipient,
    ...mode,
    type: "thread.create",
    commandId: CommandId.make("create"),
    projectId: PROJECT,
    title: "Coordinator",
    modelSelection: { instanceId: CODEX, model: "gpt-5-codex" },
    branch: null,
    worktreePath: null,
  });
  yield* dispatch({
    ...base,
    type: "project.meta.update",
    commandId: CommandId.make("meta"),
    projectId: PROJECT,
    assistant: { coordinatorThreadId: COORDINATOR },
  });
  const session = (state: "ready" | "running", id: string) =>
    dispatch({
      ...recipient,
      type: "thread.session.set",
      commandId: CommandId.make(id),
      session: {
        threadId: COORDINATOR,
        status: state,
        providerName: "codex",
        providerInstanceId: CODEX,
        runtimeMode: "full-access",
        activeTurnId: state === "running" ? TurnId.make("busy") : null,
        lastError: null,
        updatedAt: NOW,
      },
    });
  yield* session("ready", "ready");
  yield* bind(old);
  yield* dispatch({
    ...recipient,
    ...mode,
    type: "thread.turn.start",
    commandId: CommandId.make("start"),
    message: {
      messageId: MessageId.make("busy"),
      role: "user",
      text: "Earlier task",
      attachments: [],
    },
  });
  yield* session("running", "busy");
  return session("ready", "release");
});

const activity = { turnId, createdAt: NOW, summary: "Review", tone: "info" as const };
const ask = (id: string, requestId: string, question: string) => ({
  ...activity,
  id: EventId.make(id),
  kind: "user-input.requested",
  payload: { requestId, responseMode: "message", questions: [{ id: requestId, question }] },
});
for (const action of ["Stop", "Archive"] as const) {
  it.effect(
    `delivers the eligible head when the completed follower receives only ${action} during final refresh`,
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const release = yield* busyRecipient;
        const peer = makeFakePeer({ agentTurns: true });
        const reactorLayer = AgentCompletionReactor.layerWithoutLineage.pipe(
          Layer.provide(Layer.mock(AgentLineage)({ creatorOf: () => Effect.succeed(null) })),
        );
        let beforeFollowerSnapshot: Effect.Effect<void> = Effect.void;
        const services = Layer.mergeAll(RemoteAgentsLive, reactorLayer).pipe(
          Layer.provideMerge(
            Layer.succeed(AgentMachines, {
              ...peer.service,
              thread: (...args) =>
                Effect.suspend(() =>
                  args[1] === follower
                    ? beforeFollowerSnapshot.pipe(Effect.andThen(peer.service.thread(...args)))
                    : peer.service.thread(...args),
                ),
            }),
          ),
          Layer.provideMerge(MemoryRemoteAgentStore),
        );
        yield* Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const bridge = yield* makeRemoteAgentBridge;
          const completion = yield* AgentCompletionReactor.AgentCompletionReactor;
          yield* completion.start();
          const replies = workers.map((worker) => {
            const request = MessageId.make("cp-agent-message:coordinator:" + worker);
            const reply = MessageId.make("reply-" + worker);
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
            const common = { turnId, createdAt: NOW, updatedAt: NOW, streaming: false };
            const messages = [
              {
                ...common,
                id: request,
                source: { kind: "agent" as const, threadId: COORDINATOR },
                role: "user" as const,
                text: "Review totals",
              },
              { ...common, id: reply, role: "assistant" as const, text: result(worker) },
            ];
            peer.details.set(worker, { messages, activities: [ask("1", "month", stale)] });
            return { worker, request, messages };
          });
          for (const { worker, request } of replies) {
            yield* store.put(
              makeRecord({
                threadId: worker,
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
          }
          yield* bridge.pollOnce;
          yield* completion.drain;

          for (const { worker, messages } of replies) {
            peer.details.set(worker, {
              messages,
              activities: [ask("2", "month", pending(worker))],
            });
          }
          const remote = yield* RemoteAgents;
          const placement = store.get(follower).pipe(Effect.map(Option.getOrThrow));
          let stopped: boolean | undefined;
          // The bridge has already cleared the completed assignment. Stop only
          // closes the idle session. Archive changes the peer snapshot itself.
          const control = Effect.gen(function* () {
            beforeFollowerSnapshot = Effect.void;
            const record = yield* placement;
            assert.isNull(record.inFlight);
            if (action === "Stop") {
              stopped = (yield* remote.stop(record, { archive: false })).stopped;
            } else {
              yield* peer.service.dispatch(record.machineId, {
                type: "thread.archive",
                commandId: CommandId.make("archive-follower"),
                threadId: follower,
              });
              peer.threads.set(follower, { ...peer.threads.get(follower)!, archivedAt: NOW });
            }
          }).pipe(Effect.orDie);
          yield* TestClock.adjust("1 second");
          const sent = yield* Deferred.make<void>();
          const prompts: string[] = [];
          const sessions = [old];
          const projection = yield* ProjectionSnapshotQuery;
          const prepare = prepareAssistantRuntime({
            threadId: COORDINATOR,
            projection,
            readFile: () => Effect.succeed(""),
          });
          yield* prepare;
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
            listSessions: () => Effect.sync(() => sessions),
            sendTurn: (input) =>
              Effect.sync(() => {
                assert.strictEqual(input.threadId, COORDINATOR);
                prompts.push(input.input ?? "");
                return { threadId: input.threadId, turnId: turn };
              }).pipe(Effect.tap(() => Deferred.succeed(sent, undefined))),
          });
          const commands = ProviderCommandReactorLive.pipe(
            Layer.provide(
              Layer.mergeAll(
                provider,
                Layer.mock(ProviderAuthService, {
                  tryHandlePromptCommand: () => Effect.succeed(false),
                }),
                makeProviderRegistryLayer(),
                Layer.mock(GitWorkflowService.GitWorkflowService)({}),
                Layer.mock(TextGeneration)({}),
                Layer.mock(VcsStatusBroadcaster)({}),
                ServerSettingsService.layerTest({}),
              ),
            ),
          );
          yield* Effect.gen(function* () {
            const reactor = yield* ProviderCommandReactor;
            yield* reactor.start();
            beforeFollowerSnapshot = control;
            yield* release;
            yield* completion.drain;
            yield* reactor.drain;
            yield* Deferred.await(sent);
            assert.lengthOf(prompts, 1);
            const prompt = prompts[0]!;
            assert.deepStrictEqual(
              peer.commands.map((command) => command.type),
              [action === "Stop" ? "thread.session.stop" : "thread.archive"],
            );
            if (action === "Stop") assert.strictEqual(stopped, false);
            assert.strictEqual((yield* placement).state, "open");
            assert.notInclude(prompt, stale);
            assert.lengthOf(prompt.split(result(head)), 2);
            assert.lengthOf(prompt.split(pending(head)), 2);
            assert.lengthOf(prompt.split(result(follower)), 2);
            if (action === "Stop") assert.lengthOf(prompt.split(pending(follower)), 2);
            else assert.notInclude(prompt, pending(follower));
          }).pipe(Effect.scoped, Effect.provide(commands));
        }).pipe(Effect.scoped, Effect.provide(services));
      }).pipe(
        Effect.ensuring(Effect.sync(() => clearAssistantRuntime(COORDINATOR))),
        Effect.provide(Layer.merge(EngineLayer, directoryLayer)),
        Effect.provide(Database),
      ),
  );
}
