import {
  CheckpointRef,
  CommandId,
  EnvironmentId,
  EventId,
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
import { assert, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { replaceDecision } from "../../scripts/publish-agent-capacity.ts";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { TestClock } from "effect/testing";

import { admissionLayer } from "../agentMachines/admission.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { RemoteAgentsLocalOnly } from "../agentMachines/testFixtures.ts";
import { McpInvocationContext } from "../mcp/McpInvocationContext.ts";
import { ThreadsToolkitHandlersLive } from "../mcp/toolkits/threads/handlers.ts";
import { ThreadsToolkit } from "../mcp/toolkits/threads/tools.ts";
import { ServerConfig } from "../config.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as AgentCompletionReactor from "./AgentCompletionReactor.ts";
import { AgentLineage } from "./agentLineage.ts";
import { agentContinuationId, agentPushId } from "./agentProtocol.ts";
import { OrchestrationEngineLive } from "./Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./Layers/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import * as ThreadBackgroundLiveness from "./ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "./ThreadPlanProgress.ts";

const encodeCapacityDecision = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

// Publish a synthetic decision for the clock used by makeFixture. The real
// admission layer reads it and records claims in each test's own database.
const environmentId = EnvironmentId.make("reactor-test");
const capacityFixture = Layer.effectDiscard(
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig;
    const sampledAt = Date.parse(NOW);
    replaceDecision(
      path.join(stateDir, "agent-capacity.json"),
      yield* encodeCapacityDecision({
        environmentId,
        machine: "fixture",
        boot: "fixture",
        generation: "test",
        execution: { worker: true, manager: true, standing: true },
        sampledAt,
        expiresAt: sampledAt + 15_000,
        state: "admit",
        available: { bytes: 1024 ** 3, millicores: 2_000 },
        projects: { [PROJECT]: { bytes: 256 * 1024 ** 2, millicores: 500 } },
        accounted: {},
      }).pipe(Effect.orDie),
    );
  }),
);

// A fresh in-memory database per test.
const withEngineDependencies = <A, E, R>(layer: Layer.Layer<A, E, R>) =>
  layer.pipe(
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
const EngineLayer = withEngineDependencies(
  OrchestrationEngineLive.pipe(
    Layer.provide(
      admissionLayer.pipe(
        Layer.provide(
          Layer.mock(ServerEnvironment)({ getEnvironmentId: Effect.succeed(environmentId) }),
        ),
        Layer.provide(capacityFixture),
      ),
    ),
  ),
);

const NOW = "2026-09-28T12:00:00.000Z";
const PROJECT = ProjectId.make("project-personal");
const COORDINATOR = ThreadId.make("coordinator");
const CODEX = ProviderInstanceId.make("codex");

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

  const appendActivity = (
    threadId: ThreadId,
    kind: string,
    payload: Record<string, unknown>,
    turnId: TurnId | null = null,
  ) =>
    Effect.gen(function* () {
      const id = nextId("activity");
      yield* dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make(id),
        threadId,
        activity: {
          id: EventId.make(id),
          tone: "info",
          kind,
          summary: kind,
          payload,
          turnId,
          createdAt: yield* now,
        },
        createdAt: yield* now,
      });
    });

  const userMessages = (threadId: ThreadId) =>
    sql<{ readonly id: string; readonly text: string }>`
      SELECT message_id AS id, text
      FROM projection_thread_messages
      WHERE thread_id = ${threadId} AND role = 'user'
      ORDER BY rowid
    `;
  const toolkit = yield* ThreadsToolkit.pipe(Effect.provide(ThreadsToolkitHandlersLive));
  const send = (from: ThreadId, to: ThreadId, message: string) =>
    toolkit.handle("cp_thread_send", { threadId: to, message }).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.provideService(McpInvocationContext, {
        environmentId: EnvironmentId.make("test"),
        threadId: from,
        providerSessionId: "fixture",
        providerInstanceId: CODEX,
        capabilities: new Set<never>(),
        issuedAt: 1,
      }),
    );
  const peer = (from: ThreadId, to: ThreadId, message: string) =>
    toolkit.handle("cp_agent_message", { to, message, notifyCoordinator: false }).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.provideService(McpInvocationContext, {
        environmentId: EnvironmentId.make("test"),
        threadId: from,
        providerSessionId: "fixture",
        providerInstanceId: CODEX,
        capabilities: new Set<never>(),
        issuedAt: 1,
      }),
    );
  const manager = ThreadId.make("manager");
  const worker = ThreadId.make("worker");
  yield* createProject;
  yield* createThread(manager, "Manager", { createdBy: COORDINATOR, pinned: true });
  yield* createThread(worker, "Worker", { createdBy: manager });
  const parent = (id: string) =>
    startTurn(manager, MessageId.make(id), {
      kind: "agent",
      threadId: COORDINATOR,
      threadTitle: "Personal",
      replyTo: COORDINATOR,
      replyPath: [COORDINATOR],
    });
  const pending = (id: ThreadId) =>
    sql<{ id: string }>`
    SELECT pending_message_id AS id FROM projection_turns WHERE thread_id=${id} AND turn_id IS NULL
  `.pipe(Effect.map((rows) => rows.map((row) => row.id)));
  const cycles = sql<{ id: string; turn: string; detail: string }>`
    SELECT activity_id AS id, turn_id AS turn,json_extract(payload_json,'$.detail') AS detail
    FROM projection_thread_activities WHERE thread_id=${manager} AND kind='agent-reply.cycle' ORDER BY rowid
  `;
  return {
    manager,
    worker,
    parent,
    send,
    peer,
    pending,
    cycles,
    beginTurn,
    endTurn,
    finishTurn,
    startTurn,
    userMessages,
    dispatch,
    appendActivity,
    drain: withReactor(() => Effect.void),
  };
});

const correction = "Complete the missing correction";
const output = "Partial commit abc1234. Correction pending.";
const original = MessageId.make("cp-send:worker:original");
const partial = TurnId.make("partial");
const prepare = (report = output) =>
  Effect.gen(function* () {
    const f = yield* makeFixture;
    yield* f.startTurn(f.worker, original, {
      kind: "agent",
      threadId: f.manager,
      threadTitle: "Manager",
      replyTo: f.manager,
      replyPath: [COORDINATOR, f.manager],
    });
    yield* f.finishTurn(f.worker, partial, report);
    yield* f.appendActivity(
      f.worker,
      "tool.completed",
      {
        itemType: "file_change",
        status: "completed",
        data: {
          item: { type: "fileChange", status: "completed", changes: [{ path: "partial.ts" }] },
        },
      },
      partial,
    );
    yield* f.dispatch({
      type: "thread.turn.diff.complete",
      commandId: CommandId.make("checkpoint"),
      threadId: f.worker,
      turnId: partial,
      checkpointRef: CheckpointRef.make("refs/test/abc1234"),
      checkpointTurnCount: 1,
      status: "ready",
      files: [{ path: "partial.ts", kind: "modified", additions: 1, deletions: 0 }],
      completedAt: NOW,
      createdAt: NOW,
    });
    yield* f.drain;
    assert.deepStrictEqual(yield* f.pending(f.manager), [agentPushId(f.worker, original)]);
    return f;
  });

it.effect("keeps repeated output tied to the continuation until a new parent is adopted", () =>
  Effect.gen(function* () {
    const f = yield* prepare("");
    const { manager, worker } = f;
    yield* f.finishTurn(manager, TurnId.make("review-partial"), "Partial");
    const repeat = TurnId.make("repeat");
    yield* f.finishTurn(worker, repeat, output);
    yield* f.drain;
    const result = agentPushId(worker, agentContinuationId(repeat));
    assert.deepStrictEqual(yield* f.pending(manager), [result]);
    const review = TurnId.make("review-repeat");
    yield* f.beginTurn(manager, review);
    yield* f.finishTurn(worker, TurnId.make("repeat-again"), output);
    yield* f.drain;
    assert.lengthOf(yield* f.userMessages(manager), 2);
    const queuedParent = MessageId.make("cp-send:manager:fresh");
    for (const attempt of [1, 2]) {
      if (attempt === 2) {
        yield* f.dispatch({
          type: "thread.message.user.append",
          commandId: CommandId.make(queuedParent),
          threadId: manager,
          message: {
            messageId: queuedParent,
            text: "Continue the pending correction",
            attachments: [],
            source: {
              kind: "agent",
              threadId: COORDINATOR,
              threadTitle: "Personal",
              replyTo: COORDINATOR,
              replyPath: [COORDINATOR],
            },
          },
          createdAt: NOW,
        });
        yield* f.drain;
        assert.equal((yield* f.userMessages(manager)).at(-1)?.id, queuedParent);
        assert.deepStrictEqual(yield* f.pending(manager), []);
      }
      const error = yield* f.send(manager, worker, correction).pipe(Effect.flip);
      assert.equal(error._tag, "ThreadSendFailedError");
      assert.deepStrictEqual(yield* f.pending(worker), []);
    }
    const notices = yield* f.cycles;
    assert.lengthOf(notices, 1);
    assert.equal(notices[0]?.id, `cp-reply-cycle:${result}:${worker}`);
    assert.equal(notices[0]?.turn, review);
    assert.include(notices[0]?.detail ?? "", "couldn't verify a new edit");
    yield* f.endTurn(manager, review, "Waiting");
    yield* f.drain;
    assert.deepStrictEqual(yield* f.pending(manager), [queuedParent]);
    yield* f.send(manager, worker, correction).pipe(Effect.flip);
    assert.include((yield* f.cycles)[1]?.detail ?? "", "which request started this turn");
    assert.deepStrictEqual(yield* f.pending(worker), []);
    yield* f.beginTurn(manager, TurnId.make("fresh"));
    yield* f.send(manager, worker, correction);
    assert.lengthOf(yield* f.pending(worker), 1);
    assert.lengthOf(yield* f.userMessages(worker), 2);
    yield* f.drain;
    const replay = yield* f.send(manager, worker, correction);
    expect(replay.at(-1)?.result).toMatchObject({ queued: false });
    const requests = yield* f.userMessages(worker);
    assert.lengthOf(requests, 2);
    assert.deepStrictEqual(yield* f.pending(worker), [requests[1]?.id]);
    yield* f.finishTurn(worker, TurnId.make("corrected"), "Done");
    yield* f.drain;
    assert.isEmpty(yield* f.pending(worker));
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

it.effect(
  "claims a checkpoint once and keeps a delayed result separate from the active parent",
  () =>
    Effect.gen(function* () {
      const f = yield* prepare();
      const { manager, worker } = f;
      yield* f.beginTurn(manager, TurnId.make("review-partial"));
      yield* f.send(manager, worker, correction);
      yield* f.send(manager, worker, correction).pipe(Effect.flip);
      assert.lengthOf(yield* f.pending(worker), 1);
      assert.lengthOf(yield* f.userMessages(worker), 2);
      assert.include((yield* f.cycles)[0]?.detail ?? "", "couldn't verify a new edit");
      yield* f.endTurn(manager, TurnId.make("review-partial"), "Waiting");
      yield* f.finishTurn(worker, TurnId.make("old-revision"), output);
      yield* f.parent("cp-send:manager:fresh");
      yield* f.beginTurn(manager, TurnId.make("fresh"));
      yield* f.drain;
      const previous = (yield* f.userMessages(worker))[1]!;
      const stale = agentPushId(worker, previous.id);
      const reports = yield* f.userMessages(manager);
      assert.lengthOf(reports, 3);
      assert.equal(reports[2]?.id, stale);
      assert.deepStrictEqual(yield* f.pending(manager), []);
      yield* f.send(manager, worker, correction);
      assert.lengthOf(yield* f.pending(worker), 1);
      yield* f.endTurn(manager, TurnId.make("fresh"), "Sent");
      yield* f.drain;
      assert.deepStrictEqual(yield* f.pending(manager), [stale]);
      yield* f.beginTurn(manager, TurnId.make("review-stale"));
      yield* f.send(manager, worker, correction).pipe(Effect.flip);
      assert.equal((yield* f.cycles)[1]?.turn, "review-stale");
      assert.lengthOf(yield* f.userMessages(worker), 3);
    }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

it.effect("suppresses identical peer text within one parent generation", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture;
    yield* f.parent("cp-send:manager:first");
    yield* f.beginTurn(f.manager, TurnId.make("first"));
    const post = () =>
      f.peer(f.manager, f.worker, correction).pipe(Effect.map((rows) => rows.at(-1)?.result));
    expect(yield* post()).toMatchObject({ duplicate: false });
    expect(yield* post()).toMatchObject({ duplicate: true, queued: false });
    assert.lengthOf(yield* f.userMessages(f.worker), 1);
    assert.isEmpty(yield* f.cycles);
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

it.effect("deduplicates held managed sends only within the adopted parent", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture;
    const { manager, worker } = f;
    yield* f.parent("cp-send:manager:first");
    yield* f.beginTurn(manager, TurnId.make("first"));
    yield* f.send(manager, worker, "Start");
    const post = () => f.send(manager, worker, correction);
    const replies = yield* Effect.all([post(), post()], { concurrency: 2 });
    for (const reply of replies) expect(reply.at(-1)?.result).toMatchObject({ queued: true });
    assert.lengthOf(yield* f.userMessages(worker), 2);
    yield* f.endTurn(manager, TurnId.make("first"), "Sent");
    yield* f.parent("cp-send:manager:second");
    yield* f.beginTurn(manager, TurnId.make("second"));
    yield* post();
    assert.lengthOf(yield* f.userMessages(worker), 3);
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);
