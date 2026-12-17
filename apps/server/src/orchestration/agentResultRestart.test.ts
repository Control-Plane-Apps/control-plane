import { makeAgentPushQueries } from "./agentPushes.ts";
import { AgentAdmission } from "../agentMachines/admission.ts";
import {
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
import { agentPushId, agentStopId, agentDeliveryStartId } from "./agentProtocol.ts";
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
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-result-restart-" })),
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

const fixture = (phase: string, recipient: ThreadId) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(NOW));
    const engine = yield* OrchestrationEngineService;
    const sql = yield* SqlClient.SqlClient;
    const creators = new Map<ThreadId, ThreadId>([
      [worker, recipient],
      [peer, recipient],
      [manager, COORDINATOR],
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

    /** Runs `body` with a started reactor, then stops it. */
    const restartReactor = Effect.gen(function* () {
      const reactor = yield* AgentCompletionReactor.AgentCompletionReactor;
      yield* reactor.start();
      yield* reactor.drain;
    }).pipe(Effect.scoped, Effect.provide(reactorLayer));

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
          yield* dispatch({
            type: "thread.pin",
            commandId: CommandId.make(nextId("pin")),
            threadId,
          });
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

const manager = ThreadId.make("manager");
const worker = ThreadId.make("worker");
const peer = ThreadId.make("peer");
const a = MessageId.make("request-a");
const b = MessageId.make("request-b");
const other = MessageId.make("other");
const push = pushIdOf(worker, a);
const sibling = pushIdOf(peer, other);
const busy = TurnId.make("busy");

for (const fence of ["revision", "stop", "settle"] as const) {
  it.effect(`restarts with held evidence before reassignment and ${fence}`, () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const board = sql<{
        board: string;
      }>`SELECT json_extract(assistant_json, '$.statuses') AS board FROM projection_projects WHERE project_id = ${PROJECT}`;
      const status = (title: string): OrchestrationCommand => ({
        type: "project.status.set",
        commandId: CommandId.make(title),
        projectId: PROJECT,
        actorThreadId: COORDINATOR,
        createdAt: NOW,
        change: {
          kind: "upsert",
          id: "work",
          title,
          summary: title,
          statusKind: "in-progress",
          state: "working",
          agents: [worker],
        },
      });
      const recipient = fence === "settle" ? manager : COORDINATOR;
      const evidence = sql`SELECT message_id,text,source_json FROM projection_thread_messages WHERE thread_id=${recipient} AND message_id=${push}`;
      // Keep only the database alive across the two scoped engine instances.
      const held = yield* Effect.gen(function* () {
        const f = yield* fixture("before", recipient);
        yield* f.createProject;
        if (fence === "settle")
          yield* f.createThread(manager, "Manager", { createdBy: COORDINATOR, pinned: true });
        yield* f.createThread(worker, "Worker", { createdBy: recipient });
        yield* f.createThread(peer, "Peer", { createdBy: recipient });
        yield* f.dispatch(status("Assignment A"));
        yield* f.startTurn(recipient, MessageId.make("busy"));
        yield* f.beginTurn(recipient, busy);
        if (fence !== "revision") {
          yield* f.request(peer, other, recipient);
          yield* f.finishTurn(peer, TurnId.make("peer-turn"), "Other evidence");
          yield* f.restartReactor;
        }
        yield* f.request(worker, a, recipient);
        yield* f.finishTurn(worker, TurnId.make("a"), "Evidence A");
        yield* f.restartReactor;
        assert.strictEqual(yield* f.turnStartsOf(push), 0);
        const rows = yield* evidence;
        assert.lengthOf(rows, 1);
        assert.include(String(rows[0]?.text), "Evidence A");
        return rows;
      }).pipe(Effect.provide(EngineLayer));

      yield* Effect.gen(function* () {
        const f = yield* fixture("after", recipient);
        const engine = yield* OrchestrationEngineService;
        yield* f.restartReactor;
        yield* f.dispatch(status("Assignment B"));
        yield* f.request(worker, b, recipient);
        yield* f.beginTurn(worker, TurnId.make("b"));
        yield* f.endTurn(recipient, busy, "");
        const session = sql`SELECT status,active_turn_id FROM projection_thread_sessions WHERE thread_id=${worker}`;
        const running = yield* session;
        assert.strictEqual(running[0]?.active_turn_id, "b");
        const before = yield* board;
        assert.include(before[0]!.board, "Assignment B");
        const pending = yield* makeAgentPushQueries(sql).listDeliveries(PROJECT);
        assert.deepStrictEqual(
          pending.map((d) => d.messageId),
          fence === "revision" ? [push] : [sibling, push],
        );
        const head = pending[0]!;
        if (fence === "stop") {
          yield* f.dispatch({
            type: "thread.turn.interrupt",
            commandId: CommandId.make(agentStopId(recipient, worker, a)),
            threadId: worker,
            createdAt: NOW,
          });
        } else if (fence === "settle") {
          yield* f.dispatch({
            type: "thread.settle",
            commandId: CommandId.make("settle"),
            threadId: recipient,
          });
          yield* f.dispatch({
            type: "thread.unsettle",
            reason: "user",
            commandId: CommandId.make("reopen"),
            threadId: recipient,
          });
        }
        if (fence === "revision") {
          yield* f.restartReactor;
          assert.strictEqual(yield* f.turnStartsOf(push), 1);
          const write = yield* Effect.exit(
            f.dispatch({
              type: "project.status.set",
              commandId: CommandId.make("late"),
              projectId: PROJECT,
              actorThreadId: COORDINATOR,
              createdAt: NOW,
              change: { kind: "remove", id: "work" },
            }),
          );
          yield* f.restartReactor;
          assert.deepStrictEqual(yield* evidence, held);
          assert.deepStrictEqual(yield* session, running);
          assert.strictEqual(yield* f.turnStartsOf(push), 1);
          assert.deepStrictEqual(yield* board, before);
          assert.strictEqual(write._tag, "Failure");
        } else {
          // Replay the reactor selection after the closing event commits.
          yield* Effect.result(
            engine.dispatch(
              {
                type: "thread.turn.start",
                commandId: CommandId.make(agentDeliveryStartId(head.messageId)),
                threadId: head.threadId,
                message: {
                  messageId: head.messageId,
                  role: "user",
                  text: head.text,
                  attachments: [],
                  ...(head.source ? { source: head.source } : {}),
                },
                runtimeMode: head.runtimeMode,
                interactionMode: head.interactionMode,
                createdAt: NOW,
              },
              { additionalAgentResults: [push] },
            ),
          );
          assert.deepStrictEqual(yield* evidence, held);
          assert.deepStrictEqual(yield* board, before);
          const prematureStarts = yield* f.turnStartsOf(sibling);
          if (fence === "settle") {
            yield* f.request(peer, MessageId.make("fresh"), recipient);
            yield* f.finishTurn(peer, TurnId.make("fresh"), "Fresh evidence");
          }
          yield* f.restartReactor;
          yield* f.restartReactor;
          assert.deepStrictEqual(yield* evidence, held);
          assert.deepStrictEqual(yield* session, running);
          assert.deepStrictEqual(yield* board, before);
          const eligible = fence === "stop" ? sibling : pushIdOf(peer, MessageId.make("fresh"));
          const claims =
            yield* sql`SELECT command_id FROM orchestration_command_receipts WHERE command_id=${agentDeliveryStartId(push)} AND status='accepted'`;
          assert.deepStrictEqual(
            {
              prematureStarts,
              staleClaims: claims.length,
              staleStarts: yield* f.turnStartsOf(push),
              eligibleStarts: yield* f.turnStartsOf(eligible),
            },
            { prematureStarts: 0, staleClaims: 0, staleStarts: 0, eligibleStarts: 1 },
          );
        }
      }).pipe(Effect.provide(EngineLayer));
    }).pipe(Effect.provide(Database)),
  );
}
