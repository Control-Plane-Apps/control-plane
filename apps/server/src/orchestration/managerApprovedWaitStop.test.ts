import { managerPhases } from "./managerPhases.ts";
import { AgentAdmission } from "../agentMachines/admission.ts";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationCommand,
  type OrchestrationSessionStatus,
  type OrchestrationAgentMessageSource,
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
import { OrchestrationEngineLive } from "./Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./Layers/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import * as ThreadBackgroundLiveness from "./ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "./ThreadPlanProgress.ts";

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
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-wait-stop-" })),
    Layer.provideMerge(NodeServices.layer),
  );

const BaseEngineLayer = withEngineDependencies(OrchestrationEngineLive);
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

  const turnStartsOf = (messageId: string) =>
    sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM orchestration_events
      WHERE event_type = 'thread.turn-start-requested'
        AND json_extract(payload_json, '$.messageId') = ${messageId}
    `.pipe(Effect.map((rows) => rows[0]?.count ?? 0));

  return {
    engine,
    createProject,
    createThread,
    request,
    finishTurn,
    setSession,
    withReactor,
    turnStartsOf,
    now,
  };
});

it.effect(
  "preserves a scoped Stop issued during a capacity wait across late completion and reactor recovery",
  () => {
    let available = false;
    const admission = Layer.mock(AgentAdmission)({
      refill: { notify: Effect.void, retry: (attempt) => attempt },
      inspect: () =>
        Effect.sync(() =>
          available
            ? {
                offer: { environmentId: "local", expiresAt: 9999999999999, headroom: 1 },
                peak: { bytes: 1, millicores: 1 },
              }
            : { reason: "Capacity held" },
        ),
      reserve: () => Effect.succeed(() => Effect.succeed(null)),
      reconcile: () => Effect.succeed(false),
    });
    return Effect.gen(function* () {
      const f = yield* makeFixture;
      const sql = yield* SqlClient.SqlClient;
      const phases = managerPhases(sql);
      const manager = ThreadId.make("manager");
      const worker = ThreadId.make("worker");
      const requestId = MessageId.make("predecessor");
      yield* f.createProject;
      yield* f.createThread(manager, "Manager", { pinned: true, createdBy: COORDINATOR });
      yield* f.createThread(worker, "Worker", { createdBy: manager });
      yield* f.request(worker, requestId, manager);
      const grant = {
        projectId: PROJECT,
        managerId: manager,
        destinationId: "local",
        assignmentId: "assignment",
        phaseId: "verify",
        action: "Verify",
        results: [{ workerId: worker, requestId }],
      };
      const decision = {
        type: "thread.turn.start",
        commandId: CommandId.make("decision"),
        threadId: COORDINATOR,
        message: {
          messageId: MessageId.make("approval"),
          role: "user",
          text: "Continue",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        createdAt: yield* f.now,
      } as const;
      const receipt = yield* f.engine.dispatch(decision, { managerPhaseApproval: grant });
      yield* f.finishTurn(COORDINATOR, TurnId.make("approval-turn"), "Approved");
      const [entry] = yield* phases.evidence(PROJECT, COORDINATOR);
      assert.ok(entry);
      const id = entry.requestId;
      assert.isTrue(
        yield* phases.bind(id, PROJECT, manager, grant.action, {
          kind: "agent",
          threadId: COORDINATOR,
          threadTitle: "Personal",
          replyPath: [COORDINATOR],
          replyTo: COORDINATOR,
        }),
      );

      // A separate decision remains available for its own guarded request.
      const other = { ...grant, assignmentId: "unrelated" };
      yield* f.engine.dispatch(
        {
          ...decision,
          commandId: CommandId.make("other"),
          message: { ...decision.message, messageId: MessageId.make("other-approval") },
        },
        { managerPhaseApproval: other },
      );
      yield* f.finishTurn(COORDINATOR, TurnId.make("other-turn"), "Approved");
      const unrelated = sql`SELECT * FROM manager_phases WHERE decision_id='other'`;
      const before = yield* unrelated;
      assert.lengthOf(before, 1);
      yield* f.withReactor((drain) =>
        Effect.gen(function* () {
          yield* f.finishTurn(worker, TurnId.make("worker-turn"), "Finished");
          yield* drain;
          yield* f.finishTurn(manager, TurnId.make("manager-turn"), "Result received");
          yield* drain;
          assert.deepStrictEqual(
            (yield* phases.waiting(PROJECT)).map((row) => [row.request_id, row.blocker]),
            [[id, "Capacity held"]],
          );
          yield* phases.stop(id, "Operator stopped verification");
          assert.deepStrictEqual(yield* phases.waiting(PROJECT), []);
          available = true;
          // Re-deliver the terminal session with a fresh command ID so the reactor sees it again.
          yield* f.setSession(worker, "ready", null);
          yield* drain;
        }),
      );
      yield* f.withReactor((drain) => drain);
      assert.strictEqual(yield* phases.reason(id), "Operator stopped verification");
      assert.strictEqual(yield* f.turnStartsOf(id), 0);
      assert.deepStrictEqual(yield* sql`SELECT * FROM manager_phase_claims`, []);
      assert.deepStrictEqual(
        yield* f.engine.dispatch(decision, { managerPhaseApproval: grant }),
        receipt,
      );
      const conflict = yield* Effect.flip(
        f.engine.dispatch(decision, { managerPhaseApproval: other }),
      );
      assert.strictEqual(conflict._tag, "OrchestrationCommandIdConflictError");
      assert.deepStrictEqual(yield* unrelated, before);
      assert.deepStrictEqual(
        yield* sql`SELECT accepted,attempt,stopped FROM manager_phases WHERE request_id=${id}`,
        [{ accepted: 0, attempt: null, stopped: "Operator stopped verification" }],
      );
    }).pipe(Effect.provide(BaseEngineLayer.pipe(Layer.provideMerge(admission))));
  },
);
