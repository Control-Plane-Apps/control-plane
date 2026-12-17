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
import { assert, describe, it } from "@effect/vitest";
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

  /** Runs `body` with a started reactor, then stops it. */
  const withReactor = <A, E, R>(body: (drain: Effect.Effect<void>) => Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const reactor = yield* AgentCompletionReactor.AgentCompletionReactor;
      yield* reactor.start();
      yield* reactor.drain;
      return yield* body(reactor.drain);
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
  const beginTurn = (threadId: ThreadId, turnId: TurnId) => setSession(threadId, "running", turnId);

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
  const userMessages = (threadId: ThreadId) =>
    sql<{ readonly id: string; readonly text: string }>`
      SELECT message_id AS id, text
      FROM projection_thread_messages
      WHERE thread_id = ${threadId} AND role = 'user'
      ORDER BY rowid
    `;
  const turnStartsOf = (messageId: string) =>
    sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM orchestration_events
      WHERE event_type = 'thread.turn-start-requested'
        AND json_extract(payload_json, '$.messageId') = ${messageId}
    `.pipe(Effect.map((rows) => rows[0]?.count ?? 0));

  return {
    dispatch,
    nextId,
    now,
    withReactor,
    createProject,
    createThread,
    startTurn,
    request,
    beginTurn,
    endTurn,
    finishTurn,
    userMessages,
    turnStartsOf,
  };
});

const test = <A, E>(
  name: string,
  body: Effect.Effect<A, E, OrchestrationEngineService | SqlClient.SqlClient>,
) => it.effect(name, () => body.pipe(Effect.provide(EngineLayer)));

const T = (id: string) => TurnId.make(id);
const M = (id: string) => MessageId.make(id);
const A = (id: string) => ThreadId.make(id);

describe("delayed result and Status", () => {
  for (const variant of [
    "current",
    "ambiguous",
    "reuse",
    "reuse completed",
    "failure",
    "approval",
    "unlink",
    "rename",
    "done",
    "unlink before append",
    "rename before append",
    "done before append",
    "rename then restore",
  ] as const) {
    test(
      variant,
      Effect.gen(function* () {
        const f = yield* makeFixture;
        const sql = yield* SqlClient.SqlClient;
        const worker = A("worker");
        const push = pushIdOf(worker, M("request-a"));
        const board = sql<{ board: string }>`
        SELECT json_extract(assistant_json, '$.statuses') AS board
        FROM projection_projects WHERE project_id = ${PROJECT}`;
        const status = (title: string, linked = true, done = false, id = "work") =>
          Effect.gen(function* () {
            yield* f.dispatch({
              type: "project.status.set",
              commandId: CommandId.make(f.nextId("status")),
              projectId: PROJECT,
              actorThreadId: COORDINATOR,
              createdAt: yield* f.now,
              change: {
                kind: "upsert",
                id,
                title,
                summary: title,
                statusKind: done ? "done" : "in-progress",
                state: done ? "done" : "working",
                agents: linked ? [worker] : [],
              },
            });
          });
        yield* f.createProject;
        const recipient = COORDINATOR;
        yield* f.createThread(worker, "Worker", { createdBy: recipient });
        yield* status("Assignment A");
        if (variant === "ambiguous") yield* status("Other", true, false, "other");
        yield* f.startTurn(recipient, M("busy"));
        yield* f.beginTurn(recipient, T("busy"));
        yield* f.request(worker, M("request-a"), recipient);
        if (variant === "failure")
          yield* f.finishTurn(worker, T("a"), "Evidence A", "error", "Urgent failure");
        else yield* f.finishTurn(worker, T("a"), "Evidence A");
        const revise = () =>
          status("Assignment B", !variant.startsWith("unlink"), variant.startsWith("done"));
        if (variant.endsWith("before append")) yield* revise();
        yield* f.withReactor((drain) => drain);
        const results = f
          .userMessages(recipient)
          .pipe(Effect.map((rows) => rows.filter((row) => row.id === push)));
        const held = yield* results;
        assert.strictEqual(held.length, 1);
        const text = held[0]!.text;
        if (variant === "failure") assert.include(text, "Urgent failure");
        else assert.include(text, "Evidence A");
        assert.notInclude(text, "cp_status_set now");
        assert.notInclude(text, "[status:work]");
        assert.notInclude(text, "Assignment B");
        assert.strictEqual(yield* f.turnStartsOf(push), 0);
        if (variant === "approval") {
          yield* f.dispatch({
            type: "project.status.set",
            commandId: CommandId.make("approval"),
            projectId: PROJECT,
            actorThreadId: COORDINATOR,
            createdAt: yield* f.now,
            change: {
              kind: "upsert",
              id: "work",
              statusKind: "decide",
              state: "needs-you",
              question: "Ship?",
              recommendation: "Wait",
              answer: "Wait",
            },
          });
        } else if (variant === "reuse" || variant === "reuse completed") {
          yield* f.request(worker, M("request-b"), recipient);
          yield* f.beginTurn(worker, T("b"));
          if (variant === "reuse completed") yield* f.endTurn(worker, T("b"), "Evidence B");
        } else if (
          variant !== "current" &&
          variant !== "ambiguous" &&
          variant !== "failure" &&
          !variant.endsWith("before append")
        ) {
          yield* revise();
          if (variant === "rename then restore") yield* status("Assignment A");
        }
        yield* f.endTurn(recipient, T("busy"), "");
        const before = yield* board;
        yield* f.withReactor((drain) => drain);
        yield* f.withReactor((drain) => drain);
        assert.deepStrictEqual(yield* results, held);
        assert.strictEqual(yield* f.turnStartsOf(push), 1);
        assert.deepStrictEqual(yield* board, before);
        const write = (id: string) =>
          Effect.gen(function* () {
            yield* f.dispatch({
              type: "project.status.set",
              commandId: CommandId.make(id),
              actorThreadId: COORDINATOR,
              projectId: PROJECT,
              createdAt: yield* f.now,
              change: { kind: "upsert", id: "work", state: "done", statusKind: "done" },
            });
          });
        if (variant === "current") {
          yield* write("current");
          assert.include((yield* board)[0]!.board, '"state":"done"');
        }
        const err = yield* Effect.flip(write("stale"));
        assert.include(String(err), "Cannot verify this result");
        const remove = f.dispatch({
          type: "project.status.set",
          commandId: CommandId.make("remove"),
          actorThreadId: COORDINATOR,
          projectId: PROJECT,
          createdAt: yield* f.now,
          change: { kind: "remove", id: "work" },
        });
        assert.include(String(yield* Effect.flip(remove)), "Cannot verify this result");
        if (variant !== "current") assert.deepStrictEqual(yield* board, before);
      }),
    );
  }
});
