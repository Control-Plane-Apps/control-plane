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
  type OrchestrationAgentMessageSource,
  type OrchestrationCommand,
  type OrchestrationSessionStatus,
} from "@cp/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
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
import { resultBatch } from "../persistence/Layers/ProjectionThreadMessages.ts";

import { RemoteAgentStore } from "../agentMachines/RemoteAgentStore.ts";
import { makeAgentPushQueries } from "./agentPushes.ts";
import { allowAllAdmission } from "../agentMachines/admission.testHelper.ts";
import { ServerConfig } from "../config.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as AgentCompletionReactor from "./AgentCompletionReactor.ts";
import { AgentLineage } from "./agentLineage.ts";
import { agentPushId, agentPeerFyiId } from "./agentProtocol.ts";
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
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "cp-urgent-rotation-" })),
  Layer.provideMerge(NodeServices.layer),
);

// The real engine requires admission even for a synthetic managed first turn.
const EngineLayer = BaseEngineLayer.pipe(Layer.provideMerge(allowAllAdmission()));

const NOW = "2026-09-28T12:00:00.000Z";
const PROJECT = ProjectId.make("project-personal");
const COORDINATOR = ThreadId.make("coordinator");
const CODEX = ProviderInstanceId.make("codex");

const pushIdOf = (agent: ThreadId, request: MessageId) =>
  MessageId.make(agentPushId(agent, request));

const fixture = (phase: string) =>
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngineService;
    const sql = yield* SqlClient.SqlClient;
    const creators = new Map<ThreadId, ThreadId>([
      [worker, COORDINATOR],
      [peer, COORDINATOR],
    ]);
    let counter = 0;
    const nextId = (label: string) => `test:${phase}:${label}:${++counter}`;
    const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
    const dispatch = (command: OrchestrationCommand) =>
      engine.dispatch(command).pipe(Effect.asVoid);

    const reactorLayer = AgentCompletionReactor.layerWithoutLineage.pipe(
      Layer.provide(
        Layer.mock(AgentLineage)({
          creatorOf: (threadId) => Effect.succeed(creators.get(threadId) ?? null),
        }),
      ),
    );

    const restartReactor = Effect.gen(function* () {
      const reactor = yield* AgentCompletionReactor.AgentCompletionReactor;
      yield* reactor.start();
      yield* reactor.drain;
    }).pipe(Effect.scoped, Effect.provide(reactorLayer));

    const createThread = (
      threadId: ThreadId,
      title: string,
      options: { readonly createdBy?: ThreadId } = {},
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

    /** A manager's request: its result goes back to `from`. */
    const request = (agent: ThreadId, messageId: MessageId, from: ThreadId) =>
      startTurn(agent, messageId, {
        kind: "agent",
        threadId: from,
        threadTitle: "Manager",
        replyTo: from,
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

    /** The session adopts the thread's pending start as `turnId`. */
    const beginTurn = (threadId: ThreadId, turnId: TurnId) =>
      setSession(threadId, "running", turnId);

    /** The final assistant message lands before the turn-ending session-set. */
    const endTurn = (
      threadId: ThreadId,
      turnId: TurnId,
      text: string,
      status: OrchestrationSessionStatus = "ready",
      lastError: string | null = null,
    ) =>
      Effect.gen(function* () {
        if (text.length > 0) {
          const messageId = MessageId.make(`assistant:${turnId}`);
          yield* dispatch({
            type: "thread.message.assistant.delta",
            commandId: CommandId.make(nextId("delta")),
            threadId,
            messageId,
            delta: text,
            turnId,
            createdAt: yield* now,
          });
          yield* dispatch({
            type: "thread.message.assistant.complete",
            commandId: CommandId.make(nextId("complete")),
            threadId,
            messageId,
            turnId,
            createdAt: yield* now,
          });
        }
        yield* setSession(threadId, status, null, lastError);
      });

    const finishTurn = (
      threadId: ThreadId,
      turnId: TurnId,
      text: string,
      status: OrchestrationSessionStatus = "ready",
      lastError: string | null = null,
    ) =>
      beginTurn(threadId, turnId).pipe(
        Effect.andThen(endTurn(threadId, turnId, text, status, lastError)),
      );
    const turnStartsOf = (messageId: string) =>
      sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM orchestration_events
      WHERE event_type = 'thread.turn-start-requested'
        AND json_extract(payload_json, '$.messageId') = ${messageId}
    `.pipe(Effect.map((rows) => rows[0]?.count ?? 0));

    return {
      dispatch,
      now,
      setSession,

      restartReactor,
      createProject,
      createThread,
      startTurn,
      request,
      beginTurn,
      endTurn,
      finishTurn,

      turnStartsOf,
    };
  });

const worker = ThreadId.make("urgent");
const peer = ThreadId.make("routine");
const routineRequest = MessageId.make("routine-request");
const urgentRequest = MessageId.make("urgent-request");
const first = pushIdOf(peer, routineRequest);
const second = pushIdOf(worker, urgentRequest);
const turn = TurnId.make("recipient");
const asked = MessageId.make("user-request");
const asking = TurnId.make("asking");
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

for (const rotate of [true, false]) {
  it.effect(
    `delivers routine and failed results after rebuilding services (rotation ${rotate})`,
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const sql = yield* SqlClient.SqlClient;
        const fyi = agentPeerFyiId("routine");
        const approval = "Approve release?";
        const failure = "Urgent build failure";
        const routine = "Routine report";
        const board = sql<{
          question: string;
        }>`SELECT json_extract(assistant_json,'$.statuses[0].decision.question') AS question FROM projection_projects WHERE project_id=${PROJECT}`;
        yield* Effect.gen(function* () {
          const f = yield* fixture("before");
          yield* f.createProject;
          yield* f.createThread(peer, "Routine", { createdBy: COORDINATOR });
          yield* f.createThread(worker, "Urgent", { createdBy: COORDINATOR });
          // Only a turn gives the coordinator a session, so the question comes from one.
          yield* f.startTurn(COORDINATOR, asked);
          yield* f.beginTurn(COORDINATOR, asking);
          yield* bind(old);
          yield* f.dispatch({
            type: "project.status.set",
            commandId: CommandId.make("approval"),
            projectId: PROJECT,
            actorThreadId: COORDINATOR,
            createdAt: NOW,
            change: {
              kind: "upsert",
              id: "release",
              title: "Release",
              summary: "Waiting for approval",
              agents: [worker],
              statusKind: "decide",
              state: "needs-you",
              question: approval,
              recommendation: "Wait",
              answer: "Wait",
            },
          });
          yield* f.endTurn(COORDINATOR, asking, "Asked");
          yield* TestClock.adjust("13 hours");
          const createdAt = yield* f.now;
          yield* f.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make(fyi),
            threadId: COORDINATOR,
            activity: {
              id: EventId.make(fyi),
              kind: "agent-peer.fyi",
              tone: "info",
              summary: "Routine heads-up",
              payload: { detail: "FYI sentinel" },
              turnId: null,
              createdAt,
            },
            createdAt,
          });
          yield* f.request(peer, routineRequest, COORDINATOR);
          yield* f.finishTurn(peer, TurnId.make("ok"), routine);
          yield* TestClock.adjust("1 minute");
          yield* f.request(worker, urgentRequest, COORDINATOR);
          yield* f.finishTurn(worker, TurnId.make("failed"), "", "error", failure);
        }).pipe(Effect.provide(Layer.merge(EngineLayer, directoryLayer)));

        // Keep only SQLite. No completion reactor has observed either terminal event.
        yield* TestClock.adjust("2 minutes");
        const prompts: string[] = [];
        const stops: string[] = [];
        const recipients: unknown[] = [];
        let sessions = [
          rotate
            ? old
            : { ...old, createdAt: yield* DateTime.now.pipe(Effect.map(DateTime.formatIso)) },
        ];
        const followUp = TurnId.make("follow-up");
        for (const rebuilt of [false, true]) {
          yield* Effect.gen(function* () {
            const f = yield* fixture(rebuilt ? "final" : "after");
            const projection = yield* ProjectionSnapshotQuery;
            const directory = yield* ProviderSessionDirectory;
            const prepare = prepareAssistantRuntime({
              threadId: COORDINATOR,
              projection,
              readFile: () => Effect.succeed(""),
            });
            yield* prepare;
            const replacement = {
              ...old,
              resumeCursor: { threadId: "fresh" },
              createdAt: yield* f.now,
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
              listSessions: () => Effect.sync(() => sessions),
              stopSession: (_, reason) =>
                Effect.sync(() => {
                  stops.push(reason ?? "stop");
                  sessions = [];
                }),
              startSession: () =>
                Effect.gen(function* () {
                  yield* prepare;
                  yield* bind(replacement).pipe(
                    Effect.provideService(ProviderSessionDirectory, directory),
                  );
                  sessions = [replacement];
                  return replacement;
                }).pipe(Effect.orDie),
              sendTurn: (input) =>
                Effect.sync(() => {
                  recipients.push(sessions[0]?.resumeCursor);
                  prompts.push(input.input ?? "");
                  return { threadId: input.threadId, turnId: rebuilt ? followUp : turn };
                }),
            });
            const commands = ProviderCommandReactorLive.pipe(
              Layer.provide(
                Layer.mergeAll(
                  provider,
                  Layer.mock(RemoteAgentStore, { listForStatus: Effect.succeed([]) }),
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
              yield* f.restartReactor;
              yield* reactor.drain;

              if (rebuilt) {
                assert.lengthOf(prompts, 1);
                const turns = yield* sql<{
                  state: string;
                  requested_at: string;
                  completed_at: string;
                  pending_message_id: string;
                }>`SELECT state,requested_at,completed_at,pending_message_id FROM projection_turns WHERE thread_id=${COORDINATOR} ORDER BY requested_at`;
                assert.lengthOf(turns, 2);
                assert.deepStrictEqual(
                  { ...turns[0] },
                  {
                    state: "completed",
                    requested_at: NOW,
                    completed_at: NOW,
                    pending_message_id: asked,
                  },
                );
                assert.deepStrictEqual(
                  { ...turns[1] },
                  {
                    state: "completed",
                    requested_at: "2026-09-29T01:03:00.000Z",
                    completed_at: "2026-09-29T01:04:00.000Z",
                    pending_message_id: first,
                  },
                );
                assert.strictEqual(yield* f.turnStartsOf(first), 1);
                assert.strictEqual(yield* f.turnStartsOf(second), 0);
                assert.deepStrictEqual(
                  yield* makeAgentPushQueries(sql).listDeliveries(PROJECT),
                  [],
                );
                assert.strictEqual((yield* board)[0]?.question, approval);

                yield* TestClock.adjust("1 minute");
                yield* f.startTurn(COORDINATOR, MessageId.make("next-user-message"));
                yield* reactor.drain;
                assert.lengthOf(prompts, 2);
                assert.include(prompts[1]!, "Compare the options");
                for (const token of ["FYI sentinel", routine, failure]) {
                  assert.notInclude(prompts[1]!, token);
                }
                yield* f.finishTurn(COORDINATOR, followUp, "Done");
                yield* reactor.drain;
                assert.lengthOf(prompts, 2);
                return;
              }
              assert.deepStrictEqual(stops, rotate ? ["rotation"] : []);
              assert.deepStrictEqual(recipients, [
                rotate ? replacement.resumeCursor : old.resumeCursor,
              ]);
              assert.lengthOf(prompts, 1);
              const prompt = prompts[0]!;
              for (const token of [routine, failure, "FYI sentinel"]) {
                assert.lengthOf(prompt.split(token), 2, token);
              }
              assert.isBelow(prompt.indexOf(routine), prompt.indexOf(failure));
              assert.include(prompt, approval);
              assert.isBelow(prompt.indexOf(approval), prompt.indexOf("FYI sentinel"));
              assert.isBelow(prompt.indexOf("FYI sentinel"), prompt.indexOf(routine));
              assert.strictEqual((yield* board)[0]?.question, approval);
              assert.lengthOf(
                yield* sql`SELECT activity_id FROM projection_thread_activities WHERE activity_id=${fyi}`,
                1,
              );
              assert.deepStrictEqual(
                (yield* resultBatch(sql)({ messageId: first })).map((m) => m.messageId),
                [first, second],
              );
              yield* f.beginTurn(COORDINATOR, turn);
              yield* TestClock.adjust("1 minute");
              yield* f.endTurn(COORDINATOR, turn, "Acknowledged");
              yield* reactor.drain;
            }).pipe(Effect.scoped, Effect.provide(commands));
          }).pipe(Effect.provide(Layer.merge(EngineLayer, directoryLayer)));
        }
      }).pipe(
        Effect.ensuring(Effect.sync(() => clearAssistantRuntime(COORDINATOR))),
        Effect.provide(Database),
      ),
  );
}
