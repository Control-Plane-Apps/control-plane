import * as Schema from "effect/Schema";
import {
  CheckpointRef,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  statusLineMessageId,
  ThreadId,
  TurnId,
  type OrchestrationAgentMessageSource,
  type OrchestrationCommand,
  type OrchestrationSessionStatus,
  type ProjectAssistant,
} from "@cp/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { TestClock } from "effect/testing";

import { vi } from "vite-plus/test";
import { managerPhases } from "./managerPhases.ts";
import { handOverResults } from "./resultHandover.ts";
import { makeAgentPushQueries } from "./agentPushes.ts";
import { AgentAdmission, admissionLayer } from "../agentMachines/admission.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import * as Option from "effect/Option";
import { PeerError } from "../agentMachines/AgentMachineClient.ts";
import { AgentMachines } from "../agentMachines/AgentMachines.ts";
import { RemoteAgentStore } from "../agentMachines/RemoteAgentStore.ts";
import { makeRemoteAgentBridge } from "../agentMachines/RemoteAgentBridge.ts";
import { RemoteAgentError, RemoteAgents, RemoteAgentsLive } from "../agentMachines/RemoteAgents.ts";
import {
  fixtureHost,
  pressuredHost,
  roomyHost,
  makeFakePeer,
  makePeerThread,
  MemoryRemoteAgentStore,
  TEST_NOW,
  RemoteAgentsLocalOnly,
  localOnlyRemoteAgents,
  makeRecord,
} from "../agentMachines/testFixtures.ts";
import { McpInvocationContext } from "../mcp/McpInvocationContext.ts";
import {
  INSTRUCTION_LIMIT,
  instructionWindow,
  INSTRUCTION_RATE_LIMIT,
} from "../mcp/toolkits/threads/instructionWindow.ts";
import { ThreadsToolkitHandlersLive } from "../mcp/toolkits/threads/handlers.ts";
import { ThreadsToolkit } from "../mcp/toolkits/threads/tools.ts";
import { ServerConfig } from "../config.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as AgentCompletionReactor from "./AgentCompletionReactor.ts";
import { AgentLineage } from "./agentLineage.ts";
import {
  agentContinuationId,
  agentCreateIds,
  agentPushId,
  assignmentAnswer,
  resumeAssignment,
  agentDeliveryStartId,
} from "./agentProtocol.ts";
import { AgentCapacityDeferred } from "./Errors.ts";
import { OrchestrationEngineLive } from "./Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./Layers/ProjectionSnapshotQuery.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import * as ThreadBackgroundLiveness from "./ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "./ThreadPlanProgress.ts";

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

// The real admission layer reads this synthetic host instead of the machine.
const environmentId = EnvironmentId.make("reactor-test");
const host = fixtureHost();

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
      ServerConfig.layerTest(process.cwd(), { prefix: "cp-agent-completion-reactor-" }),
    ),
    Layer.provideMerge(NodeServices.layer),
  );
const EngineLayer = withEngineDependencies(
  OrchestrationEngineLive.pipe(
    Layer.provideMerge(
      admissionLayer.pipe(
        Layer.provide(host.layer),
        Layer.provide(
          Layer.mock(ServerEnvironment)({
            getEnvironmentId: Effect.succeed(environmentId),
            getDescriptor: Effect.succeed({ label: "Fixture" } as never),
          }),
        ),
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
    options: {
      readonly createdBy?: ThreadId;
      readonly pinned?: boolean;
      readonly commandId?: string;
    } = {},
  ) =>
    Effect.gen(function* () {
      yield* dispatch({
        type: "thread.create",
        commandId: CommandId.make(options.commandId ?? nextId("create")),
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
    commandId = nextId("turn-start"),
  ) =>
    Effect.gen(function* () {
      yield* dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make(commandId),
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
  const buildToolkit = ThreadsToolkit.pipe(Effect.provide(ThreadsToolkitHandlersLive));
  let toolkit = yield* buildToolkit;
  const send = (
    from: ThreadId,
    to: ThreadId,
    message: string,
    approvedPhaseId?: string,
    followUp?: string,
    as?: "instruction" | "answer",
  ) =>
    toolkit.handle("cp_thread_send", { threadId: to, message, approvedPhaseId, followUp, as }).pipe(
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
  const answer = (from: ThreadId, to: ThreadId, message: string) =>
    send(from, to, message, undefined, undefined, "answer");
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
    createThread,
    parent,
    send,
    answer,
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
    /** Drops what the tools keep in memory, as a server restart does. */
    rebuildToolkit: buildToolkit.pipe(
      Effect.map((next) => {
        toolkit = next;
      }),
    ),
    withReactor,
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

it.effect(
  "binds only the exact approved phase after a worker result without consuming an edit",
  () =>
    Effect.gen(function* () {
      const f = yield* makeFixture;
      const { manager, worker } = f;
      const phases = managerPhases(yield* SqlClient.SqlClient);
      const id = yield* phases.approve({
        projectId: PROJECT,
        coordinatorId: COORDINATOR,
        managerId: manager,
        nextWorkerId: worker,
        decisionId: "approved",
        assignmentId: "release",
        phaseId: "check",
        destinationId: "local",
        action: "Verify the release",
        results: [{ workerId: worker, requestId: original }],
      });
      if (!id) return yield* Effect.die("Expected grant");
      yield* f.startTurn(worker, original, {
        kind: "agent",
        threadId: manager,
        replyTo: manager,
        replyPath: [manager],
      });
      yield* f.finishTurn(worker, partial, "Ready");
      yield* f.drain;
      yield* f.beginTurn(manager, TurnId.make("review"));
      yield* f.send(manager, worker, "Change scope", id).pipe(Effect.flip);
      yield* f.send(manager, worker, "Verify the release", id);
      yield* f.send(manager, worker, "Verify the release", id).pipe(Effect.flip);
      assert.lengthOf(yield* phases.waiting(PROJECT), 1);
      assert.isEmpty(yield* f.pending(worker));
    }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

const recoverCapacity = <E, R>(drain: Effect.Effect<void, E, R>) =>
  Effect.gen(function* () {
    const admission = yield* AgentAdmission;
    const held = vi
      .spyOn(admission, "launch")
      .mockReturnValue(
        Effect.succeed("Not enough memory on Fixture: 1 GB available, 8 GB cushion"),
      );
    try {
      yield* drain;
      expect(held).toHaveBeenCalled();
    } finally {
      held.mockRestore();
    }
    yield* drain;
  });

it.effect("continues one read-only assignment across a reactor restart without cycling", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture;
    const { manager, worker } = f;
    const resume = "Continue the existing assignment within its original scope.";
    yield* f.parent("cp-send:manager:release");
    yield* f.beginTurn(manager, TurnId.make("assign"));
    yield* f.send(manager, worker, "Check capacity and finish verification when available");
    yield* f.endTurn(manager, TurnId.make("assign"), "Assigned");
    yield* f.finishTurn(worker, TurnId.make("wait"), "Waiting for capacity");
    yield* recoverCapacity(f.drain);
    yield* f.beginTurn(manager, TurnId.make("review"));
    const admission = yield* AgentAdmission;
    const deferred = vi
      .spyOn(admission, "launch")
      .mockReturnValueOnce(Effect.succeed("capacity held"));
    const sent = yield* f.send(manager, worker, resume);
    expect(sent.at(-1)?.result).toMatchObject({ queued: true });
    yield* f.drain;
    expect(deferred).toHaveBeenCalledOnce();
    deferred.mockRestore();
    assert.isEmpty(yield* f.pending(worker));
    yield* f.drain;
    yield* f.send(manager, worker, resume).pipe(Effect.flip);
    assert.lengthOf(yield* f.pending(worker), 1);
    yield* f.endTurn(manager, TurnId.make("review"), "Sent");
    yield* f.finishTurn(worker, TurnId.make("done"), "Verified");
    yield* f.drain;
    yield* f.beginTurn(manager, TurnId.make("review-done"));
    yield* f.send(manager, worker, resume).pipe(Effect.flip);
    assert.lengthOf(yield* f.userMessages(worker), 2);
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

it.effect("accepts bounded evidence and distinct capacity results across restarts", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture;
    const { manager, worker } = f;
    yield* f.parent("cp-send:manager:release");
    yield* f.beginTurn(manager, TurnId.make("assign"));
    yield* f.send(manager, worker, "Check legacy records and finish verification");
    yield* f.endTurn(manager, TurnId.make("assign"), "Assigned");
    for (const [index, action] of [
      "missing-field:firstMessageId",
      "capacity-ready",
      "capacity-ready",
      "verification-ready",
      "capacity-ready",
      "capacity-ready",
    ].entries()) {
      yield* f.finishTurn(worker, TurnId.make("wait-" + index), "Read-only result");
      yield* recoverCapacity(f.drain);
      const review = TurnId.make("review-" + index);
      yield* f.beginTurn(manager, review);
      yield* f
        .send(manager, worker, resumeAssignment, undefined, "missing-field:id\nPublish")
        .pipe(Effect.flip);
      yield* f.send(manager, worker, resumeAssignment, undefined, action);
      yield* f.send(manager, worker, "Change scope", undefined, action).pipe(Effect.flip);
      yield* f.drain;
      yield* f.send(manager, worker, resumeAssignment, undefined, "review-ready").pipe(Effect.flip);
      assert.lengthOf(yield* f.pending(worker), 1);
      yield* f.endTurn(manager, review, "Sent");
    }
    const messages = yield* f.userMessages(worker);
    assert.lengthOf(messages, 7);
    assert.include(messages[1]!.text, "firstMessageId");
    yield* f.finishTurn(worker, TurnId.make("done"), "Done");
    yield* f.drain;
    yield* f.beginTurn(manager, TurnId.make("final"));
    yield* f.send(manager, worker, resumeAssignment, undefined, "capacity-ready").pipe(Effect.flip);
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

for (const usePeer of [false, true]) {
  it.effect(`answers a completed child once across tools (peer: ${usePeer})`, () =>
    Effect.gen(function* () {
      const f = yield* makeFixture;
      const { manager, worker } = f;
      yield* f.parent("cp-send:manager:spec");
      yield* f.beginTurn(manager, TurnId.make("assign"));
      yield* f.send(manager, worker, "Check the spec");
      yield* f.endTurn(manager, TurnId.make("assign"), "Assigned");
      yield* f.finishTurn(worker, partial, "Waiting for the field name from Nick.");
      yield* f.drain;
      yield* f.beginTurn(manager, TurnId.make("review"));
      const answer = "Nick chose customApplianceBase.";
      yield* (usePeer ? f.peer : f.answer)(manager, worker, answer);
      yield* f.answer(manager, worker, answer).pipe(Effect.flip);
      yield* f.peer(manager, worker, answer).pipe(Effect.flip);
      const messages = yield* f.userMessages(worker);
      assert.lengthOf(messages, 2);
      assert.include(messages[1]!.text, answer);
      assert.include(messages[1]!.text, "no new work");
      const sql = yield* SqlClient.SqlClient;
      const [answerRow] = yield* sql<{ reply: string | null }>`
        SELECT json_extract(source_json,'$.replyTo') AS reply FROM projection_thread_messages
        WHERE message_id=${messages[1]!.id}`;
      assert.isNull(answerRow?.reply);
    }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
  );
}

it.effect(
  "accepts identical decisions for distinct completed manager questions, once per turn",
  () =>
    Effect.gen(function* () {
      const f = yield* makeFixture;
      for (const index of [1, 2]) {
        yield* f.startTurn(COORDINATOR, MessageId.make("human-" + index));
        const assign = TurnId.make("assign-" + index);
        yield* f.beginTurn(COORDINATOR, assign);
        yield* f.send(COORDINATOR, f.manager, "Review option " + index);
        yield* f.endTurn(COORDINATOR, assign, "Assigned");
        yield* f.finishTurn(f.manager, TurnId.make("question-" + index), "Which option?");
        yield* f.drain;
        const review = TurnId.make("review-" + index);
        yield* f.beginTurn(COORDINATOR, review);
        const answer = f.answer(COORDINATOR, f.manager, "Nick approved the first option.");
        yield* answer;
        yield* answer.pipe(Effect.flip);
        yield* f.endTurn(COORDINATOR, review, "Answered");
        yield* f.finishTurn(f.manager, TurnId.make("ack-" + index), "Received");
        yield* f.drain;
        assert.isEmpty(yield* f.pending(COORDINATOR));
      }
      assert.lengthOf(yield* f.userMessages(f.manager), 4);
    }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

for (const tool of ["cp_thread_send", "cp_agent_message", "mismatch"]) {
  it.effect(
    tool === "mismatch"
      ? "rejects a non-push manager question with a mismatched creation receipt"
      : `answers a non-push manager capacity question once via ${tool} after the creation brief`,
    () =>
      Effect.gen(function* () {
        const f = yield* makeFixture;
        const manager = ThreadId.make("capacity-manager");
        const ids = agentCreateIds(COORDINATOR, "capacity");
        yield* f.createThread(manager, "Capacity manager", {
          createdBy: COORDINATOR,
          pinned: true,
          commandId: ids.createCommandId,
        });
        yield* f.startTurn(
          manager,
          MessageId.make(ids.messageId),
          {
            kind: "agent",
            threadId: COORDINATOR,
            threadTitle: "Personal",
            replyTo: COORDINATOR,
          },
          ids.startCommandId,
        );
        yield* f.beginTurn(manager, TurnId.make("assignment"));
        yield* f.peer(manager, COORDINATOR, "Can you confirm capacity?");
        yield* f.beginTurn(COORDINATOR, TurnId.make("question"));
        const sql = yield* SqlClient.SqlClient;
        const [question] = yield* sql<{ path: string; brief: string }>`
          SELECT json_extract(source_json,'$.replyPath') AS path,
            json_extract(source_json,'$.clarificationOf') AS brief
          FROM projection_thread_messages WHERE thread_id=${COORDINATOR} AND role='user'`;
        assert.deepStrictEqual(decodeJson(question!.path), [COORDINATOR, manager]);
        assert.equal(question!.brief, ids.messageId);
        const answer = "Capacity confirmed for the existing work.";
        if (tool === "mismatch") {
          yield* sql`UPDATE orchestration_command_receipts SET aggregate_id=${f.worker}
            WHERE command_id=${ids.createCommandId}`;
          // Without proof of the live exchange it is an ordinary answer, never a reply in that turn.
          const sent = yield* f.answer(COORDINATOR, manager, answer);
          expect(sent.at(-1)?.result).toMatchObject({ queued: true, deliveredAs: "answer" });
          assert.isEmpty(
            yield* sql`SELECT 1 FROM orchestration_command_receipts
            WHERE command_id GLOB 'cp-clarification:*'`,
          );
          return;
        }
        yield* (tool === "cp_thread_send" ? f.answer : f.peer)(COORDINATOR, manager, answer);
        yield* f.answer(COORDINATOR, manager, answer).pipe(Effect.flip);
        yield* f.peer(COORDINATOR, manager, "Confirmed again").pipe(Effect.flip);
        const messages = yield* f.userMessages(manager);
        assert.lengthOf(messages, 2);
        assert.include(messages[1]!.text, answer);
        if (tool === "cp_thread_send") {
          const next = yield* f.send(COORDINATOR, manager, "Review the next item");
          expect(next.at(-1)?.result).toMatchObject({ queued: true });
        }
      }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
  );
}

it.effect("answers a running worker under the inherited coordinator and manager path once", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture;
    const { manager, worker } = f;
    yield* f.parent("cp-send:manager:review");
    yield* f.beginTurn(manager, TurnId.make("assign"));
    yield* f.send(manager, worker, "Review spec");
    yield* f.endTurn(manager, TurnId.make("assign"), "Assigned");
    yield* f.beginTurn(worker, TurnId.make("running"));
    yield* f.peer(worker, manager, "Please give me the approved spec");
    yield* f.beginTurn(manager, TurnId.make("question"));
    yield* f.answer(manager, worker, "Use the first option");
    yield* f.answer(manager, worker, "Use the first option").pipe(Effect.flip);
    yield* f.peer(manager, worker, "Use the first option").pipe(Effect.flip);
    assert.lengthOf(yield* f.userMessages(worker), 2);
    const second = yield* f.peer(manager, worker, "Another answer");
    expect(second.at(-1)?.result).toMatchObject({ queued: true, deliveredAs: "answer" });
    assert.lengthOf(yield* f.userMessages(worker), 3);
    // With the question answered, more work waits its turn.
    const next = yield* f.send(manager, worker, "Then check the sources");
    expect(next.at(-1)?.result).toMatchObject({ queued: true });
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

it.effect("a question between agents that do not manage each other gets at most one answer", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture;
    const first = f.worker;
    const second = ThreadId.make("second-worker");
    yield* f.createThread(second, "Second worker", { createdBy: f.manager });
    yield* f.startTurn(first, MessageId.make("human"));
    yield* f.beginTurn(first, TurnId.make("ask"));
    yield* f.peer(first, second, "Which total is right?");
    yield* f.endTurn(first, TurnId.make("ask"), "Asked");
    yield* f.beginTurn(second, TurnId.make("answer"));
    yield* f.peer(second, first, "Which one do you mean?");
    yield* f.endTurn(second, TurnId.make("answer"), "Asked back");
    yield* f.beginTurn(first, TurnId.make("reply"));
    const answered = yield* Effect.exit(f.peer(first, second, "The second"));
    for (const more of ["Or the third", "And the fourth?"])
      yield* f.peer(first, second, more).pipe(Effect.flip);
    yield* f.endTurn(first, TurnId.make("reply"), "Answered");
    yield* f.drain;
    const expected = answered._tag === "Success" ? 2 : 1;
    assert.lengthOf(yield* f.userMessages(second), expected);
    if (expected === 1) return;
    // An answer cannot be answered, so the exchange ends here.
    yield* f.beginTurn(second, TurnId.make("read"));
    for (const more of ["And now?", "Anything else?"])
      yield* f.peer(second, first, more).pipe(Effect.flip);
    yield* f.endTurn(second, TurnId.make("read"), "Done");
    yield* f.drain;
    assert.lengthOf(yield* f.userMessages(first), 2);
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

it.effect("stops two agents that answer each other", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture;
    const first = f.worker;
    const second = ThreadId.make("second-worker");
    yield* f.createThread(second, "Second worker", { createdBy: f.manager });
    yield* f.startTurn(first, MessageId.make("human"));
    yield* f.beginTurn(first, TurnId.make("ask"));
    yield* f.peer(first, second, "Which total is right?");
    yield* f.endTurn(first, TurnId.make("ask"), "Asked");
    yield* f.beginTurn(second, TurnId.make("answer"));
    yield* f.peer(second, first, "The second total");
    yield* f.endTurn(second, TurnId.make("answer"), "Answered");
    yield* f.drain;
    yield* f.beginTurn(first, TurnId.make("reply"));
    const answer = yield* f.peer(first, second, "Thanks, and the third?");
    expect(answer.at(-1)?.result).toMatchObject({ answer: true, deliveredAs: "answer" });
    yield* f.endTurn(first, TurnId.make("reply"), "Replied");
    yield* f.drain;
    yield* f.beginTurn(second, TurnId.make("read"));
    const refused = yield* f.peer(second, first, "The third is wrong").pipe(Effect.flip);
    assert.include(String(refused.message), "an answer cannot be answered");
    assert.lengthOf(yield* f.userMessages(first), 2);
    assert.lengthOf(yield* f.userMessages(second), 2);
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

it.effect("relays a decision to a worker once, before or after the user's steer lands", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture;
    const { manager, worker } = f;
    yield* f.parent("cp-send:manager:spec");
    yield* f.beginTurn(manager, TurnId.make("assign"));
    yield* f.send(manager, worker, "Check the spec");
    yield* f.endTurn(manager, TurnId.make("assign"), "Assigned");
    yield* f.finishTurn(worker, partial, "Waiting for a decision");
    yield* f.drain;
    const turn = TurnId.make("report");
    yield* f.beginTurn(manager, turn);
    yield* f.send(
      manager,
      worker,
      "The field name is customApplianceBase.",
      undefined,
      "missing-field:customApplianceBase",
    );
    yield* f.finishTurn(worker, TurnId.make("ack"), "Acknowledged");
    const steer = MessageId.make("user-decision");
    yield* f.startTurn(manager, steer);
    const relay = f.send(manager, worker, "Nick approved the new value.");
    yield* relay;
    yield* relay.pipe(Effect.flip);
    yield* f.appendActivity(manager, "provider.user-steer.accepted", { requestId: steer }, turn);
    yield* relay.pipe(Effect.flip);
    yield* f.peer(manager, worker, "Nick approved the new value.").pipe(Effect.flip);
    const messages = yield* f.userMessages(worker);
    assert.lengthOf(messages, 3);
    assert.include(messages[1]!.text, "customApplianceBase");
    assert.equal(messages[2]!.text, "Nick approved the new value.");
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

it.effect("rejects generic completions even with a fresh observation label", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture;
    yield* f.parent("cp-send:manager:release");
    yield* f.beginTurn(f.manager, TurnId.make("assign"));
    yield* f.send(f.manager, f.worker, "Check the release");
    yield* f.endTurn(f.manager, TurnId.make("assign"), "Assigned");
    yield* f.finishTurn(f.worker, partial, "Waiting for capacity");
    yield* f.drain;
    yield* f.beginTurn(f.manager, TurnId.make("review"));
    for (const label of [undefined, "capacity-ready", "missing-field:firstMessageId"])
      yield* f.send(f.manager, f.worker, resumeAssignment, undefined, label).pipe(Effect.flip);
    assert.lengthOf(yield* f.userMessages(f.worker), 1);
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

it.effect(
  "bridges a real child review to its manager while a sibling writes, then handles six recoveries",
  () => {
    const peer = makeFakePeer({ agentTurns: true });
    let pressure = false;
    const machine = Layer.succeed(AgentMachines, {
      ...peer.service,
      dispatch: (...args) =>
        pressure
          ? Effect.fail(new PeerError({ kind: "deferred", detail: "capacity controller: unsafe" }))
          : peer.service.dispatch(...args),
      shell: (...args) =>
        peer.service.shell(...args).pipe(
          Effect.map((shell) => ({
            ...shell,
            projects: shell.projects.map((project) => ({ ...project, assistant: null })),
          })),
        ),
    });
    const services = RemoteAgentsLive.pipe(
      Layer.provideMerge(machine),
      Layer.provideMerge(MemoryRemoteAgentStore),
      Layer.provideMerge(EngineLayer),
    );
    return Effect.gen(function* () {
      const f = yield* makeFixture;
      const store = yield* RemoteAgentStore;
      const manager = ThreadId.make("linked-manager");
      const reviewer = ThreadId.make("linked-reviewer");
      const writer = ThreadId.make("linked-writer");
      const root = MessageId.make("cp-agent-message:coordinator:root");
      const review = MessageId.make("cp-agent-message:linked-manager:review");
      const poll = makeRemoteAgentBridge.pipe(
        Effect.provideService(AgentCompletionReactor.AgentCompletionReactor, {
          recoverWaitingStarts: () => Effect.void,
          start: () => Effect.void,
          drain: Effect.void,
          enqueueProject: () => Effect.void,
        }),
        Effect.flatMap((bridge) => bridge.pollOnce),
      );
      const complete = (
        id: ThreadId,
        requestId: MessageId,
        sender: ThreadId,
        path: readonly ThreadId[],
        index: number,
      ) => {
        const turnId = TurnId.make("turn-" + index);
        peer.threads.set(
          id,
          makePeerThread(id, {
            pinnedAt: id === manager ? TEST_NOW : null,
            latestTurn: {
              turnId,
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: null,
            },
          }),
        );
        const common = { turnId, createdAt: NOW, updatedAt: NOW, streaming: false };
        peer.details.set(id, {
          messages: [
            {
              ...common,
              role: "user",
              id: requestId,
              text: "Review",
              source: { kind: "agent", threadId: sender, replyPath: path },
            },
            {
              ...common,
              role: "assistant",
              id: MessageId.make("response-" + index),
              text: "Read-only report",
            },
          ],
        });
      };
      yield* store.put(
        makeRecord({
          threadId: manager,
          homeProjectId: PROJECT,
          creatorThreadId: COORDINATOR,
          manager: true,
          firstMessageId: root,
          firstMessageAccepted: true,
        }),
      );
      peer.threads.set(manager, makePeerThread(manager, { pinnedAt: TEST_NOW }));
      for (const id of [reviewer, writer])
        yield* store.put(
          makeRecord({
            threadId: id,
            homeProjectId: PROJECT,
            creatorThreadId: manager,
            creatorPlacement: {
              createdAt: TEST_NOW,
              peerCreatedAt: TEST_NOW,
              machineId: "mini",
              peerProjectId: "peer-project",
            },
            inFlight: {
              messageId: id === reviewer ? review : "writing",
              replyTo: manager,
              replyPath: [COORDINATOR, manager],
              sentAt: NOW,
              baselineTurnId: null,
              suppressed: false,
            },
          }),
        );
      peer.threads.set(
        writer,
        makePeerThread(writer, {
          latestTurn: {
            turnId: TurnId.make("writing"),
            state: "running",
            requestedAt: NOW,
            startedAt: NOW,
            completedAt: null,
            assistantMessageId: null,
          },
        }),
      );
      complete(reviewer, review, manager, [COORDINATOR, manager], -1);
      yield* poll;
      yield* poll;
      for (let i = 0; i < 8; i++) {
        const command = peer.commands[i];
        if (command?.type !== "thread.turn.start")
          return yield* Effect.die("Missing manager request " + i);
        const source = command.message.source;
        assert.equal(command.threadId, manager);
        assert.equal(source?.threadId, i === 0 ? reviewer : COORDINATOR);
        assert.deepStrictEqual(source?.replyPath?.slice(0, 3), [COORDINATOR, manager, reviewer]);
        complete(manager, command.message.messageId, source!.threadId!, source!.replyPath!, i);
        yield* poll;
        yield* f.drain;
        const turn = TurnId.make("review-" + i);
        yield* f.beginTurn(COORDINATOR, turn);
        const send = f.send(
          COORDINATOR,
          manager,
          resumeAssignment,
          undefined,
          i === 0 ? "missing-field:firstMessageId" : "capacity-ready",
        );
        if (i === 0) {
          const original = Option.getOrThrow(yield* store.get(manager));
          const live = peer.threads.get(manager)!;
          for (const replacement of [
            { ...original, firstMessageId: "another" },
            { ...original, waitId: "manual" },
            { ...original, manager: false },
          ]) {
            yield* store.put(replacement);
            yield* send.pipe(Effect.flip);
          }
          yield* store.put(original);
          peer.threads.set(manager, { ...live, pinnedAt: null });
          yield* send.pipe(Effect.flip);
          peer.threads.set(manager, live);
        }
        if (i === 7) yield* send.pipe(Effect.flip);
        else {
          yield* send;
          yield* send.pipe(Effect.flip);
        }
        yield* f.endTurn(COORDINATOR, turn, "Reviewed");
        if (i < 6) {
          pressure = true;
          yield* poll;
          assert.lengthOf(peer.commands, i + 1);
          pressure = false;
        }
        yield* poll;
      }
      assert.lengthOf(peer.commands, 8);
      assert.equal(Option.getOrThrow(yield* store.get(writer)).inFlight?.messageId, "writing");
    }).pipe(Effect.provide(services));
  },
);

for (const usePeer of [false, true]) {
  it.effect(`relays a decision on a linked manager's child report once (peer: ${usePeer})`, () =>
    Effect.gen(function* () {
      const manager = ThreadId.make("linked-manager");
      const child = ThreadId.make("linked-worker");
      const receipt = agentPushId(child, "work");
      const requestId = MessageId.make(
        `cp-remote-send:${manager}:result:${encodeURIComponent(receipt)}`,
      );
      const turnId = TurnId.make("decision");
      const record = makeRecord({
        manager: true,
        threadId: manager,
        homeProjectId: PROJECT,
        creatorThreadId: COORDINATOR,
        firstMessageId: "root",
        firstMessageAccepted: true,
        resultReceipts: [receipt],
        resultAssignments: { [receipt]: { assignment: "root", child } },
      });
      const messages: string[] = [];
      const f = yield* makeFixture.pipe(
        Effect.provide(
          Layer.mock(RemoteAgents)({
            ...localOnlyRemoteAgents,
            find: () => Effect.succeed([record]),
            verifyRevision: (_, proof, resume) =>
              Effect.succeed(
                resume === true && proof.turnId === turnId && proof.requestId === requestId,
              ),
            send: (_, input) =>
              Effect.sync(() => {
                assert.isTrue(input.peer);
                assert.equal(input.receiptId, agentPushId(manager, requestId));
                assert.deepStrictEqual(input.replyPath, [
                  COORDINATOR,
                  manager,
                  child,
                  manager,
                  COORDINATOR,
                ]);
                messages.push(input.text);
                return { queued: false };
              }),
          }),
        ),
      );
      yield* f.startTurn(COORDINATOR, MessageId.make(agentPushId(manager, requestId)), {
        kind: "agent",
        threadId: manager,
        replyPath: [COORDINATOR, manager, child, manager],
        linkedResult: {
          requestId,
          turnId,
          machineId: record.machineId,
          projectId: ProjectId.make(record.peerProjectId),
          recipient: COORDINATOR,
          peerCreatedAt: record.createdAt,
        },
      });
      yield* f.beginTurn(COORDINATOR, TurnId.make("review"));
      yield* f
        .send(COORDINATOR, child, "Start an unrelated project", undefined, "review-ready")
        .pipe(Effect.flip);
      const decision = "Nick chose customApplianceBase.";
      yield* usePeer
        ? f.peer(COORDINATOR, manager, decision)
        : f.send(COORDINATOR, manager, decision, undefined, "missing-field:customApplianceBase");
      yield* f
        .send(
          COORDINATOR,
          manager,
          resumeAssignment,
          undefined,
          "missing-field:customApplianceBase",
        )
        .pipe(Effect.flip);
      yield* f.peer(COORDINATOR, manager, decision).pipe(Effect.flip);
      assert.lengthOf(messages, 1);
      assert.include(messages[0]!, decision);
    }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
  );
}

it.effect("does not replay a linked manager continuation after a lost acknowledgement", () =>
  Effect.gen(function* () {
    const manager = ThreadId.make("linked-manager");
    const requestId = MessageId.make("cp-agent-message:coordinator:release");
    const turnId = TurnId.make("manager-wait");
    const record = makeRecord({
      manager: true,
      threadId: manager,
      recoveredRequestId: requestId,
      homeProjectId: PROJECT,
      creatorThreadId: COORDINATOR,
    });
    let attempts = 0;
    const f = yield* makeFixture.pipe(
      Effect.provide(
        Layer.mock(RemoteAgents)({
          ...localOnlyRemoteAgents,
          find: () => Effect.succeed([record]),
          verifyRevision: (_, proof, resume) =>
            Effect.succeed(resume === true && proof.turnId === turnId),
          send: (_, input) =>
            Effect.gen(function* () {
              assert.deepStrictEqual(input.replyPath, [COORDINATOR, manager, COORDINATOR]);
              attempts++;
              return yield* new RemoteAgentError({ detail: "Acknowledgement lost" });
            }),
        }),
      ),
    );
    yield* f.startTurn(COORDINATOR, MessageId.make(agentPushId(manager, requestId)), {
      kind: "agent",
      threadId: manager,
      replyPath: [COORDINATOR, manager],
      linkedResult: {
        requestId,
        turnId,
        machineId: record.machineId,
        projectId: ProjectId.make(record.peerProjectId),
        recipient: COORDINATOR,
        peerCreatedAt: record.createdAt,
      },
    });
    yield* f.beginTurn(COORDINATOR, TurnId.make("review"));
    yield* f.send(COORDINATOR, manager, resumeAssignment).pipe(Effect.flip);
    yield* f.drain;
    yield* f.send(COORDINATOR, manager, resumeAssignment).pipe(Effect.flip);
    assert.equal(attempts, 1);
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

for (const queued of [false, true])
  it.effect(`a Stop after the worker result cancels continuation (queued: ${queued})`, () =>
    Effect.gen(function* () {
      const f = yield* makeFixture;
      yield* f.startTurn(f.worker, original, {
        kind: "agent",
        threadId: f.manager,
        replyTo: f.manager,
        replyPath: [f.manager],
      });
      yield* f.finishTurn(f.worker, partial, "Waiting");
      yield* recoverCapacity(f.drain);
      yield* f.beginTurn(f.manager, TurnId.make("review"));
      if (queued) yield* f.send(f.manager, f.worker, resumeAssignment);
      yield* f.dispatch({
        type: "thread.session.stop",
        threadId: f.worker,
        commandId: CommandId.make("stop"),
        createdAt: NOW,
      });
      yield* f.send(f.manager, f.worker, resumeAssignment).pipe(Effect.flip);
      yield* f.drain;
      assert.isEmpty(yield* f.pending(f.worker));
      assert.lengthOf(yield* f.userMessages(f.worker), queued ? 2 : 1);
    }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
  );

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
      // A message that still waits starts no new turn, so the text stays one instruction.
      if (attempt === 1) yield* f.send(manager, worker, correction);
      else yield* f.send(manager, worker, correction).pipe(Effect.flip);
      assert.lengthOf(yield* f.pending(worker), 1);
    }
    assert.isEmpty(yield* f.cycles);
    yield* f.finishTurn(worker, TurnId.make("first-correction"), "");
    yield* f.endTurn(manager, review, "Waiting");
    yield* f.drain;
    assert.deepStrictEqual(yield* f.pending(manager), [queuedParent]);
    yield* f.send(manager, worker, correction).pipe(Effect.flip);
    assert.include(String(yield* f.send(manager, worker, "Other").pipe(Effect.flip)), "has ended");
    assert.deepStrictEqual(yield* f.pending(worker), []);
    yield* f.beginTurn(manager, TurnId.make("fresh"));
    yield* f.send(manager, worker, correction);
    assert.lengthOf(yield* f.pending(worker), 1);
    yield* f.drain;
    yield* f.send(manager, worker, correction).pipe(Effect.flip);
    const requests = yield* f.userMessages(worker);
    assert.lengthOf(requests, 3);
    assert.deepStrictEqual(yield* f.pending(worker), [requests[2]?.id]);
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
      // A later report may call for the same correction again.
      yield* f.send(manager, worker, correction);
      yield* f.send(manager, worker, correction).pipe(Effect.flip);
      assert.lengthOf(yield* f.userMessages(worker), 4);
      assert.isEmpty(yield* f.cycles);
    }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

it.effect("suppresses identical peer text within one parent generation", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture;
    yield* f.parent("cp-send:manager:first");
    yield* f.beginTurn(f.manager, TurnId.make("first"));
    const post = f.peer(f.manager, f.worker, correction);
    const replies = yield* Effect.all([Effect.result(post), Effect.result(post)], {
      concurrency: 2,
    });
    expect(replies.map((reply) => reply._tag).sort()).toEqual(["Failure", "Success"]);
    expect((yield* Effect.flip(post)).message).toContain("already claimed in this turn");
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
    const replies = yield* Effect.all([Effect.result(post()), Effect.result(post())], {
      concurrency: 2,
    });
    expect(replies.map((reply) => reply._tag).sort()).toEqual(["Failure", "Success"]);
    assert.lengthOf(yield* f.userMessages(worker), 2);
    yield* f.endTurn(manager, TurnId.make("first"), "Sent");
    yield* f.parent("cp-send:manager:second");
    yield* f.beginTurn(manager, TurnId.make("second"));
    yield* post();
    assert.lengthOf(yield* f.userMessages(worker), 3);
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

const recoveryFixture = Effect.gen(function* () {
  const f = yield* makeFixture;
  const sql = yield* SqlClient.SqlClient;
  const shell = ThreadId.make("empty-worker");
  yield* f.parent("cp-send:manager:recover");
  yield* f.beginTurn(f.manager, TurnId.make("recover"));
  const ids = agentCreateIds(f.manager, "recover");
  yield* f.createThread(shell, "Awaiting first task", {
    createdBy: f.manager,
    commandId: ids.createCommandId,
  });
  const send = f.send(f.manager, shell, "First task");
  const check = (status: "accepted" | "deferred" | "rejected") =>
    Effect.gen(function* () {
      const accepted = status === "accepted";
      expect(
        yield* sql`SELECT json_extract(payload_json,'$.createdByThreadId') AS owner
        FROM orchestration_events WHERE stream_id=${shell} AND event_type='thread.created'`,
      ).toEqual([{ owner: f.manager }]);
      expect(
        yield* sql`SELECT command_id,status FROM orchestration_command_receipts
        WHERE command_id IN (${ids.createCommandId},${ids.startCommandId}) ORDER BY result_sequence`,
      ).toEqual([
        { command_id: ids.createCommandId, status: "accepted" },
        ...(status === "deferred" ? [] : [{ command_id: ids.startCommandId, status }]),
      ]);
      expect(
        yield* sql`SELECT command_id FROM orchestration_events WHERE stream_id=${shell}
        AND event_type='thread.turn-start-requested'`,
      ).toEqual(accepted ? [{ command_id: ids.startCommandId }] : []);
      expect(
        yield* sql`SELECT pending_message_id FROM projection_turns WHERE thread_id=${shell}`,
      ).toEqual(accepted ? [{ pending_message_id: ids.messageId }] : []);
      expect(
        yield* sql`SELECT message_id FROM projection_thread_messages WHERE thread_id=${shell}
        AND message_id=${ids.messageId}`,
      ).toEqual(accepted ? [{ message_id: ids.messageId }] : []);
    });

  return { ...f, shell, ids, sendFirst: send, check };
});

const recoveryLayer = Layer.merge(RemoteAgentsLocalOnly, EngineLayer);

it.effect("owner recovery serializes simultaneous first sends on the original receipt", () =>
  Effect.gen(function* () {
    const f = yield* recoveryFixture;
    const results = yield* Effect.all([Effect.result(f.sendFirst), Effect.result(f.sendFirst)], {
      concurrency: 2,
    });
    expect(results.some((result) => result._tag === "Success")).toBe(true);
    yield* f.check("accepted");
    expect(yield* f.userMessages(f.shell)).toEqual([{ id: f.ids.messageId, text: "First task" }]);
  }).pipe(Effect.provide(recoveryLayer)),
);

it.effect("owner recovery leaves an earlier held delivery intact", () =>
  Effect.gen(function* () {
    const f = yield* recoveryFixture;
    const id = "cp-send:empty-worker:held";
    yield* f.dispatch({
      type: "thread.message.user.append",
      threadId: f.shell,
      commandId: CommandId.make(id),
      message: {
        messageId: MessageId.make(id),
        text: "Held",
        attachments: [],
        source: { kind: "agent", threadId: f.manager, threadTitle: "Manager", replyTo: f.manager },
      },
      createdAt: NOW,
    });
    const sql = yield* SqlClient.SqlClient;
    const queries = makeAgentPushQueries(sql);
    const heldReceipt = sql`SELECT result_sequence, status FROM orchestration_command_receipts WHERE command_id=${id}`;
    const before = yield* heldReceipt;
    expect(before).toMatchObject([{ status: "accepted" }]);
    expect(yield* queries.hasHeldDelivery(f.shell)).toBe(true);
    yield* Effect.flip(f.sendFirst);
    yield* f.check("deferred");
    expect(yield* queries.hasHeldDelivery(f.shell)).toBe(true);
    expect(yield* heldReceipt).toEqual(before);
    expect(yield* f.userMessages(f.shell)).toEqual([{ id, text: "Held" }]);
  }).pipe(Effect.provide(recoveryLayer)),
);

it.effect("owner recovery runs the launch check before taking the write lock", () =>
  Effect.gen(function* () {
    const f = yield* recoveryFixture;
    const sql = yield* SqlClient.SqlClient;
    const held = yield* host.hold();
    const send = yield* f.sendFirst.pipe(
      Effect.ensuring(Effect.sync(held.release)),
      Effect.forkChild,
    );
    yield* Effect.promise(() => held.reached);
    // The reading is in flight. A write from outside the engine must not wait
    // on it, which it would if the check ran inside the engine's transaction.
    const outcome = yield* Effect.raceFirst(
      sql`UPDATE orchestration_command_receipts SET status = status WHERE 0`.pipe(
        Effect.as("written" as const),
      ),
      // A real timer: the test clock never advances on its own.
      // @effect-diagnostics-next-line globalTimers:off
      Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 1000))).pipe(
        Effect.as("blocked" as const),
      ),
    );
    held.release();
    yield* Fiber.join(send);
    expect(outcome).toBe("written");
    yield* f.check("accepted");
  }).pipe(Effect.provide(recoveryLayer)),
);

it.effect(
  "owner recovery defers a first send under memory pressure and launches once it clears",
  () =>
    Effect.gen(function* () {
      const f = yield* recoveryFixture;
      yield* host.set(pressuredHost);
      yield* Effect.flip(f.sendFirst).pipe(Effect.ensuring(host.set(roomyHost)));
      yield* f.check("deferred");
      yield* f.sendFirst;
      yield* f.check("accepted");
    }).pipe(Effect.provide(recoveryLayer)),
);

it.effect(
  "queues distinct coordinator instructions after another agent reports and bounds retries",
  () =>
    Effect.gen(function* () {
      const f = yield* makeFixture;
      const other = ThreadId.make("other");
      yield* f.createThread(other, "Other", { createdBy: COORDINATOR });
      yield* f.startTurn(
        COORDINATOR,
        MessageId.make(agentPushId(other, "report")),
        {
          kind: "agent",
          threadId: other,
          replyPath: [COORDINATOR, f.manager, COORDINATOR, other],
        },
        agentPushId(other, "report"),
      );
      const turn = TurnId.make("automatic");
      yield* f.beginTurn(COORDINATOR, turn);
      const send = (i: number) => f.send(COORDINATOR, f.manager, "Instruction " + i);
      const raced = yield* Effect.all([Effect.exit(send(0)), Effect.exit(send(0))], {
        concurrency: 2,
      });
      assert.lengthOf(
        raced.filter((result) => result._tag === "Success"),
        1,
      );
      yield* send(0).pipe(Effect.flip);
      yield* Effect.all([send(1), send(2)], { concurrency: 2 });
      for (let i = 3; i < INSTRUCTION_LIMIT; i++) yield* send(i);
      assert.lengthOf(yield* f.userMessages(f.manager), INSTRUCTION_LIMIT);
      assert.include(
        (yield* send(INSTRUCTION_LIMIT).pipe(Effect.flip)).message,
        `the limit is ${INSTRUCTION_LIMIT}.`,
      );
      yield* f.send(COORDINATOR, other, "Independent");
      yield* f.endTurn(COORDINATOR, turn, "Done");
      yield* f.startTurn(
        COORDINATOR,
        MessageId.make(agentPushId(f.manager, "report")),
        {
          kind: "agent",
          threadId: f.manager,
          replyPath: [COORDINATOR, f.manager],
        },
        agentPushId(f.manager, "report"),
      );
      const report = TurnId.make("another-report");
      yield* f.beginTurn(COORDINATOR, report);
      assert.include(
        (yield* send(INSTRUCTION_LIMIT + 1).pipe(Effect.flip)).message,
        `the limit is ${INSTRUCTION_LIMIT}.`,
      );
      yield* f.endTurn(COORDINATOR, report, "Reviewed");
      yield* f.startTurn(COORDINATOR, MessageId.make("human-reset"));
      yield* f.beginTurn(COORDINATOR, TurnId.make("reset"));
      yield* send(0);
    }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

it.effect("a user's reply on a Status line resets the instruction limit", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture;
    const send = (i: number) => f.send(COORDINATOR, f.manager, "Instruction " + i);
    const first = TurnId.make("first");
    yield* f.startTurn(COORDINATOR, MessageId.make("human"));
    yield* f.beginTurn(COORDINATOR, first);
    for (let i = 0; i < INSTRUCTION_LIMIT; i++) yield* send(i);
    assert.include(
      (yield* send(INSTRUCTION_LIMIT).pipe(Effect.flip)).message,
      `the limit is ${INSTRUCTION_LIMIT}.`,
    );
    yield* f.endTurn(COORDINATOR, first, "Done");
    const reply = statusLineMessageId(PROJECT, "export", "98ab3cee-99ac-47d9-b102-b8613b300cd2");
    yield* f.startTurn(COORDINATOR, MessageId.make(reply));
    yield* f.beginTurn(COORDINATOR, TurnId.make("replied"));
    yield* send(INSTRUCTION_LIMIT);
    assert.lengthOf(yield* f.userMessages(f.manager), INSTRUCTION_LIMIT + 1);
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

/** A coordinator turn that starts from a user message and stays open. */
const coordinating = Effect.gen(function* () {
  const f = yield* makeFixture;
  yield* f.startTurn(COORDINATOR, MessageId.make("human"));
  yield* f.beginTurn(COORDINATOR, TurnId.make("long"));
  const send = (label: string) => f.send(COORDINATOR, f.manager, "Instruction " + label);
  const work = (label: string) => f.finishTurn(f.manager, TurnId.make("work-" + label), "Done");
  const refusal = (label: string) => send(label).pipe(Effect.flip, Effect.map(String));
  return { ...f, send, work, refusal };
});
const instructionLayer = Layer.merge(RemoteAgentsLocalOnly, EngineLayer);

it.effect("a given-up linked instruction frees its slot, and its words stay refused", () => {
  const peer = makeFakePeer();
  const manager = ThreadId.make("linked-manager");
  let lost = "";
  const machines = Layer.succeed(AgentMachines, {
    ...peer.service,
    dispatch: (...args) =>
      args[1].type === "thread.turn.start" && args[1].message.messageId === lost
        ? Effect.fail(new PeerError({ kind: "timeout", detail: "No answer." }))
        : peer.service.dispatch(...args),
    shell: (...args) =>
      peer.service.shell(...args).pipe(
        Effect.map((shell) => ({
          ...shell,
          projects: shell.projects.map((project) => ({ ...project, assistant: null })),
        })),
      ),
  });
  const busy = (running: boolean) =>
    peer.threads.set(
      manager,
      makePeerThread(manager, {
        pinnedAt: TEST_NOW,
        latestTurn: {
          turnId: TurnId.make("work"),
          state: running ? "running" : "completed",
          requestedAt: TEST_NOW,
          startedAt: TEST_NOW,
          completedAt: running ? null : TEST_NOW,
          assistantMessageId: null,
        },
      }),
    );
  return Effect.gen(function* () {
    const f = yield* makeFixture;
    const store = yield* RemoteAgentStore;
    busy(true);
    peer.details.set(manager, { messages: [] });
    yield* store.put(
      makeRecord({
        manager: true,
        threadId: manager,
        homeProjectId: PROJECT,
        creatorThreadId: COORDINATOR,
        inFlight: {
          messageId: "earlier",
          replyTo: COORDINATOR,
          sentAt: NOW,
          baselineTurnId: null,
          suppressed: false,
        },
      }),
    );
    const bridge = yield* makeRemoteAgentBridge.pipe(
      Effect.provideService(AgentCompletionReactor.AgentCompletionReactor, {
        recoverWaitingStarts: () => Effect.void,
        start: () => Effect.void,
        drain: Effect.void,
        enqueueProject: () => Effect.void,
      }),
    );
    const queued = store
      .get(manager)
      .pipe(Effect.map((record) => Option.getOrThrow(record).queuedSends.map((m) => m.messageId)));
    const send = (i: number) => f.send(COORDINATOR, manager, "Instruction " + i);
    yield* f.startTurn(COORDINATOR, MessageId.make("human"));
    yield* f.beginTurn(COORDINATOR, TurnId.make("human"));
    for (let i = 0; i < INSTRUCTION_LIMIT; i++) yield* send(i);
    const refusal = (i: number) => send(i).pipe(Effect.flip, Effect.map(String));
    const sql = yield* SqlClient.SqlClient;
    const counts = instructionWindow(sql, COORDINATOR, manager, TurnId.make("human"), "", "").pipe(
      Effect.map(([row]) => ({ unfinished: row!.unfinished, thisHour: row!.recent })),
    );
    const givenUp = Effect.suspend(
      () => sql`SELECT 1 FROM orchestration_command_receipts
      WHERE command_id=${`cp-queued-failed:${lost}`} AND status='accepted'`,
    );
    const full = `${INSTRUCTION_LIMIT} unfinished instructions`;
    assert.include(yield* refusal(INSTRUCTION_LIMIT), full);
    assert.lengthOf(yield* queued, INSTRUCTION_LIMIT);
    lost = (yield* queued)[0]!;
    yield* store.update(manager, (record) => ({ ...record, inFlight: null }));
    busy(false);
    yield* bridge.pollOnce;
    // Its attempt may still arrive, so it is unfinished.
    busy(true);
    assert.include(yield* refusal(INSTRUCTION_LIMIT), full);
    busy(false);
    yield* bridge.pollOnce;
    yield* TestClock.adjust("6 minutes");
    yield* bridge.pollOnce;
    yield* bridge.pollOnce;
    busy(true);
    assert.notInclude(yield* queued, lost);
    assert.lengthOf(yield* givenUp, 1);
    assert.deepEqual(yield* counts, {
      unfinished: INSTRUCTION_LIMIT - 1,
      thisHour: INSTRUCTION_LIMIT,
    });
    // The words may have arrived, so they are not free again although a slot is.
    const repeated = yield* refusal(0);
    assert.notInclude(repeated, "unfinished instructions");
    assert.include(repeated, "already claimed");
    yield* send(INSTRUCTION_LIMIT);
    assert.include(yield* refusal(INSTRUCTION_LIMIT + 1), full);
  }).pipe(
    Effect.provide(
      RemoteAgentsLive.pipe(
        Layer.provideMerge(machines),
        Layer.provideMerge(MemoryRemoteAgentStore),
        Layer.provideMerge(EngineLayer),
      ),
    ),
  );
});

it.effect("finished instructions free their slots through a long day of work", () =>
  Effect.gen(function* () {
    const f = yield* coordinating;
    for (let i = 0; i < 100; i++) {
      yield* f.send("" + i);
      yield* f.work("" + i);
      yield* TestClock.adjust("10 minutes");
    }
    assert.lengthOf(yield* f.userMessages(f.manager), 100);
  }).pipe(Effect.provide(instructionLayer)),
);

it.effect("a fast loop of finished instructions stops at the hourly limit", () =>
  Effect.gen(function* () {
    const f = yield* coordinating;
    for (let i = 0; i < INSTRUCTION_RATE_LIMIT; i++) {
      yield* f.send("" + i);
      yield* f.work("" + i);
      yield* TestClock.adjust("1 minute");
    }
    const refused = yield* f.refusal("next");
    assert.include(refused, "Hourly limit");
    assert.include(
      refused,
      `${INSTRUCTION_RATE_LIMIT} instructions to this agent in the last 60 minutes`,
    );
    assert.include(refused, "The next send is allowed at 2026-09-28T13:00:00.000Z");
    assert.include(refused, "Nothing was sent");
    // A report starts another coordinator turn. It does not reset the count.
    yield* f.endTurn(COORDINATOR, TurnId.make("long"), "Done");
    const push = agentPushId(f.manager, "report");
    yield* f.startTurn(
      COORDINATOR,
      MessageId.make(push),
      { kind: "agent", threadId: f.manager, replyPath: [COORDINATOR, f.manager] },
      push,
    );
    yield* f.beginTurn(COORDINATOR, TurnId.make("report"));
    assert.include(yield* f.refusal("next"), "in the last 60 minutes");
    yield* TestClock.setTime(Date.parse("2026-09-28T12:59:59.999Z"));
    assert.include(yield* f.refusal("next"), "in the last 60 minutes");
    yield* TestClock.setTime(Date.parse("2026-09-28T13:00:00.000Z"));
    yield* f.send("next");
    assert.include(
      yield* f.refusal("later"),
      "The next send is allowed at 2026-09-28T13:01:00.000Z",
    );
    assert.lengthOf(yield* f.userMessages(f.manager), INSTRUCTION_RATE_LIMIT + 1);
    yield* f.endTurn(COORDINATOR, TurnId.make("report"), "Done");
    yield* f.startTurn(COORDINATOR, MessageId.make("human-again"));
    yield* f.beginTurn(COORDINATOR, TurnId.make("again"));
    yield* f.send("later");
  }).pipe(Effect.provide(instructionLayer)),
);

for (const rewound of [1, INSTRUCTION_LIMIT + 1])
  it.effect(`instructions go on after ${rewound} of them were rewound`, () =>
    Effect.gen(function* () {
      const f = yield* coordinating;
      const checkpoint = (turn: string, count: number) =>
        f.dispatch({
          type: "thread.turn.diff.complete",
          commandId: CommandId.make("checkpoint-" + turn),
          threadId: COORDINATOR,
          turnId: TurnId.make(turn),
          checkpointRef: CheckpointRef.make("refs/test/" + turn),
          checkpointTurnCount: count,
          status: "ready",
          files: [],
          completedAt: NOW,
          createdAt: NOW,
        });
      const report = Effect.fnUntraced(function* (name: string) {
        const push = agentPushId(f.manager, name);
        const source = { kind: "agent" as const, threadId: f.manager };
        const replyPath = [COORDINATOR, f.manager];
        yield* f.startTurn(COORDINATOR, MessageId.make(push), { ...source, replyPath }, push);
        yield* f.beginTurn(COORDINATOR, TurnId.make(name));
      });
      const deliver = Effect.fnUntraced(function* (label: string) {
        yield* f.send(label);
        yield* f.work(label);
      });
      yield* deliver("first");
      yield* f.endTurn(COORDINATOR, TurnId.make("long"), "Done");
      yield* checkpoint("long", 1);
      yield* report("report-1");
      for (let i = 0; i < rewound; i++) yield* deliver("rewound " + i);
      yield* f.endTurn(COORDINATOR, TurnId.make("report-1"), "Done");
      yield* checkpoint("report-1", 2);
      yield* f.dispatch({
        type: "thread.revert.complete",
        commandId: CommandId.make("rewind"),
        threadId: COORDINATOR,
        turnCount: 1,
        createdAt: NOW,
      });
      yield* TestClock.adjust("61 minutes");
      yield* report("report-2");
      const before = (yield* f.userMessages(f.manager)).length;
      // Concurrent senders all pass the slots that the rewind left taken.
      const results = yield* Effect.all(
        ["a", "b", "b", "c"].map((label) => Effect.exit(f.send(label))),
        { concurrency: "unbounded" },
      );
      assert.lengthOf(
        results.filter((result) => result._tag === "Success"),
        3,
      );
      for (let i = 3; i < INSTRUCTION_LIMIT; i++) yield* f.send("next " + i);
      assert.include(yield* f.refusal("last"), `${INSTRUCTION_LIMIT} unfinished instructions`);
      assert.lengthOf(yield* f.userMessages(f.manager), before + INSTRUCTION_LIMIT);
    }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
  );

for (const reason of ["refused for good", "left behind by a user's Stop"] as const)
  it.effect(`waiting instructions recorded as dropped free their slots (${reason})`, () =>
    Effect.gen(function* () {
      const f = yield* coordinating;
      const turn = TurnId.make("busy");
      yield* f.send("0");
      yield* f.beginTurn(f.manager, turn);
      for (let i = 1; i < INSTRUCTION_LIMIT; i++) yield* f.send("" + i);
      if (reason === "refused for good") {
        yield* f.endTurn(COORDINATOR, TurnId.make("long"), "", "interrupted");
      } else {
        yield* f.dispatch({
          type: "thread.turn.interrupt",
          commandId: CommandId.make("user-interrupt"),
          threadId: f.manager,
          turnId: turn,
          createdAt: NOW,
        });
        yield* f.endTurn(f.manager, turn, "", "interrupted");
        // The user writes to the agent, so it works again.
        yield* f.startTurn(f.manager, MessageId.make("human-to-agent"));
        yield* f.finishTurn(f.manager, TurnId.make("resumed"), "Back");
      }
      if (reason === "refused for good") {
        yield* f.endTurn(f.manager, turn, "Done");
        const push = agentPushId(f.manager, "report");
        const source = { kind: "agent" as const, threadId: f.manager };
        const replyPath = [COORDINATOR, f.manager];
        yield* f.startTurn(COORDINATOR, MessageId.make(push), { ...source, replyPath }, push);
        yield* f.beginTurn(COORDINATOR, TurnId.make("report"));
      }
      // Only the instruction whose turn ended has given its slot back.
      yield* f.send("next");
      assert.include(yield* f.refusal("later"), `${INSTRUCTION_LIMIT} unfinished instructions`);
      const waiting = (yield* f.userMessages(f.manager)).slice(1, INSTRUCTION_LIMIT);
      for (const { id } of waiting)
        yield* f.appendActivity(f.manager, "agent-send.dropped", { messageId: id });
      yield* TestClock.adjust("61 minutes");
      for (let i = 1; i < INSTRUCTION_LIMIT; i++) yield* f.send("later " + i);
      assert.include(yield* f.refusal("last"), `${INSTRUCTION_LIMIT} unfinished instructions`);
    }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
  );

for (const end of [
  "error",
  "interrupted",
  "a user's Stop",
  "a Stop before the update",
  "a rewind",
] as const)
  it.effect(`instructions that ${end} ended free their slots, and only new ends are reported`, () =>
    Effect.gen(function* () {
      const f = yield* coordinating;
      const busy = TurnId.make("busy");
      const checkpoint = (turn: string, count: number) =>
        f.dispatch({
          type: "thread.turn.diff.complete",
          commandId: CommandId.make("checkpoint-" + turn),
          threadId: COORDINATOR,
          turnId: TurnId.make(turn),
          checkpointRef: CheckpointRef.make("refs/test/" + turn),
          checkpointTurnCount: count,
          status: "ready",
          files: [],
          completedAt: NOW,
          createdAt: NOW,
        });
      // A report starts each later turn, so no user message resets the limits.
      const report = Effect.fnUntraced(function* (name: string) {
        const push = agentPushId(f.manager, name);
        const source = { kind: "agent" as const, threadId: f.manager };
        const replyPath = [COORDINATOR, f.manager];
        yield* f.startTurn(COORDINATOR, MessageId.make(push), { ...source, replyPath }, push);
        yield* f.beginTurn(COORDINATOR, TurnId.make(name));
      });
      const sql = yield* SqlClient.SqlClient;
      const dropped = sql<{ id: string }>`
        SELECT json_extract(payload_json,'$.messageId') AS id FROM projection_thread_activities
        WHERE thread_id=${f.manager} AND kind='agent-send.dropped' ORDER BY rowid
      `.pipe(Effect.map((rows) => rows.map((row) => row.id)));
      const notices = f
        .userMessages(COORDINATOR)
        .pipe(Effect.map((rows) => rows.filter((row) => row.id.includes(":undelivered"))));

      // A server start before the Stop, or it would count as one from before the update.
      const early = end === "a Stop before the update";
      const stopped = early || end === "a user's Stop";
      if (!early) yield* f.drain;
      yield* f.endTurn(COORDINATOR, TurnId.make("long"), "Done");
      yield* checkpoint("long", 1);
      yield* report("report-1");
      yield* f.send("running");
      yield* f.beginTurn(f.manager, busy);
      for (let i = 1; i < INSTRUCTION_LIMIT; i++) yield* f.send("old " + i);
      assert.include(yield* f.refusal("more"), `${INSTRUCTION_LIMIT} unfinished instructions`);
      const old = (yield* f.userMessages(f.manager)).slice(1).map((row) => row.id);
      assert.lengthOf(old, INSTRUCTION_LIMIT - 1);

      const failed = end === "error" || end === "interrupted";
      yield* f.endTurn(COORDINATOR, TurnId.make("report-1"), "", failed ? end : "ready");
      if (end === "a rewind") {
        yield* checkpoint("report-1", 2);
        yield* f.dispatch({
          type: "thread.revert.complete",
          commandId: CommandId.make("rewind"),
          threadId: COORDINATOR,
          turnCount: 1,
          createdAt: NOW,
        });
      }
      if (stopped)
        yield* f.dispatch({
          type: "thread.turn.interrupt",
          commandId: CommandId.make("user-interrupt"),
          threadId: f.manager,
          createdAt: NOW,
        });
      yield* TestClock.adjust("61 minutes");
      yield* report("report-2");
      if (stopped) {
        yield* f.endTurn(f.manager, busy, "", "interrupted");
        yield* f.drain;
        // The user writes to the agent, so it works again.
        yield* f.startTurn(f.manager, MessageId.make("human-to-agent"));
        yield* f.finishTurn(f.manager, TurnId.make("resumed"), "Back");
      } else yield* f.endTurn(f.manager, busy, "Done");
      yield* f.drain;
      yield* f.drain;

      assert.sameMembers(yield* dropped, old);
      const reported = yield* notices;
      assert.lengthOf(reported, early ? 0 : 1);
      for (let i = 1; i < INSTRUCTION_LIMIT; i++)
        for (const notice of reported)
          assert.lengthOf(notice.text.split(`Instruction old ${i}\n`), 2, `old ${i}`);

      // Every slot is free again, and the new instructions run in order.
      for (let i = 0; i < INSTRUCTION_LIMIT; i++) yield* f.send("new " + i);
      assert.include(yield* f.refusal("last"), `${INSTRUCTION_LIMIT} unfinished instructions`);
      const added = (yield* f.userMessages(f.manager)).slice(-INSTRUCTION_LIMIT);
      for (let i = 0; i < 3; i++) {
        assert.include(added[i]!.text, "Instruction new " + i);
        assert.deepStrictEqual(yield* f.pending(f.manager), [added[i]!.id]);
        yield* f.work("new " + i);
        yield* f.drain;
      }
      assert.lengthOf(yield* notices, reported.length);
      assert.sameMembers(yield* dropped, old);
    }).pipe(Effect.provide(instructionLayer)),
  );

it.effect("concurrent instructions stop exactly at the limit, and copies of one count once", () =>
  Effect.gen(function* () {
    const f = yield* coordinating;
    const sentOf = (labels: string[]) =>
      Effect.all(
        labels.map((label) => Effect.exit(f.send(label))),
        { concurrency: "unbounded" },
      ).pipe(Effect.map((all) => all.filter((result) => result._tag === "Success").length));
    assert.equal(yield* sentOf(Array.from({ length: 8 }, () => "same")), 1);
    const distinct = Array.from({ length: 40 }, (_, i) => "distinct " + i);
    assert.equal(yield* sentOf(distinct), INSTRUCTION_LIMIT - 1);
    assert.lengthOf(yield* f.userMessages(f.manager), INSTRUCTION_LIMIT);
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

it.effect("every instruction refused in a burst names the limit it hit", () =>
  Effect.gen(function* () {
    const f = yield* coordinating;
    const results = yield* Effect.all(
      Array.from({ length: 60 }, (_, i) => Effect.exit(f.send("" + i))),
      { concurrency: "unbounded" },
    );
    const refused = results.flatMap((result) =>
      result._tag === "Failure" ? [String(result.cause)] : [],
    );
    assert.lengthOf(refused, 60 - INSTRUCTION_LIMIT);
    for (const text of refused)
      assert.include(text, `already has ${INSTRUCTION_LIMIT} unfinished instructions`);
    assert.lengthOf(yield* f.userMessages(f.manager), INSTRUCTION_LIMIT);
  }).pipe(Effect.provide(instructionLayer)),
);

const bothFull = INSTRUCTION_RATE_LIMIT - INSTRUCTION_LIMIT;
it.effect("the unfinished limit applies while the hourly limit still has room", () =>
  Effect.gen(function* () {
    const f = yield* coordinating;
    const finished = bothFull / 2;
    for (let i = 0; i < finished; i++) {
      yield* f.send("done " + i);
      yield* f.work("done " + i);
    }
    for (let i = 0; i < INSTRUCTION_LIMIT; i++) yield* f.send("" + i);
    const refused = yield* f.refusal("next");
    assert.include(refused, `already has ${INSTRUCTION_LIMIT} unfinished instructions`);
    assert.include(refused, "A slot opens when one of them finishes");
    assert.notInclude(refused, "Hourly limit");
    assert.lengthOf(yield* f.userMessages(f.manager), finished + INSTRUCTION_LIMIT);
  }).pipe(Effect.provide(instructionLayer)),
);

it.effect("with both limits full, a finished instruction alone is not promised a slot", () =>
  Effect.gen(function* () {
    const f = yield* coordinating;
    for (let i = 0; i < bothFull; i++) {
      yield* f.send("done " + i);
      yield* f.work("done " + i);
      yield* TestClock.adjust("1 minute");
    }
    yield* f.send("0");
    yield* f.beginTurn(f.manager, TurnId.make("work-0"));
    for (let i = 1; i < INSTRUCTION_LIMIT; i++) yield* f.send("" + i);
    const refused = yield* f.refusal("next");
    assert.include(refused, `sent ${INSTRUCTION_RATE_LIMIT} instructions to this agent`);
    assert.include(refused, `${INSTRUCTION_LIMIT} unfinished instructions`);
    assert.include(
      refused,
      "allowed at 2026-09-28T13:00:00.000Z at the earliest, and only after one of them finishes",
    );
    assert.notInclude(refused, "A slot opens");
    // One finishes: only the hourly limit is left, and it opens at the time it named.
    yield* f.endTurn(f.manager, TurnId.make("work-0"), "Done");
    const hourly = yield* f.refusal("next");
    assert.include(hourly, "The next send is allowed at 2026-09-28T13:00:00.000Z. ");
    assert.notInclude(hourly, "unfinished");
    yield* TestClock.setTime(Date.parse("2026-09-28T13:00:00.000Z"));
    yield* f.send("next");
    // Full again, and now the hourly limit opens a minute later.
    assert.include(yield* f.refusal("later"), "2026-09-28T13:01:00.000Z at the earliest");
    // Past that time only the unfinished limit is left.
    yield* TestClock.setTime(Date.parse("2026-09-28T13:01:00.000Z"));
    assert.include(yield* f.refusal("later"), "A slot opens when one of them finishes");
  }).pipe(Effect.provide(instructionLayer)),
);

it.effect("waiting and running instructions keep their slots for as long as they take", () =>
  Effect.gen(function* () {
    const f = yield* coordinating;
    yield* f.send("0");
    yield* f.beginTurn(f.manager, TurnId.make("work-0"));
    for (let i = 1; i < INSTRUCTION_LIMIT; i++) yield* f.send("" + i);
    yield* TestClock.adjust("5 hours");
    const refused = yield* f.refusal("next");
    assert.include(refused, `${INSTRUCTION_LIMIT} unfinished instructions`);
    assert.include(refused, "Nothing was sent");
    assert.lengthOf(yield* f.userMessages(f.manager), INSTRUCTION_LIMIT);
    // One slot opens. Only one of the concurrent senders may take it.
    yield* f.endTurn(f.manager, TurnId.make("work-0"), "", "error", "Provider failed");
    const raced = yield* Effect.all(
      ["a", "b", "c"].map((label) => Effect.exit(f.send(label))),
      { concurrency: 3 },
    );
    assert.lengthOf(
      raced.filter((exit) => exit._tag === "Success"),
      1,
    );
    assert.lengthOf(yield* f.userMessages(f.manager), INSTRUCTION_LIMIT + 1);
  }).pipe(Effect.provide(instructionLayer)),
);

/** Work a coordinator gives one agent: minutes for the task, then for each follow-up to its report. */
type PlannedTask = readonly [task: number, ...followUps: number[]];
const BUSY_DAY: ReadonlyArray<{ readonly manager: boolean; readonly tasks: PlannedTask[] }> = [
  // Quick reviews: short turns, a burst after most reports.
  { manager: true, tasks: [[6, 3, 2, 4], [4, 2], [9, 3, 3], [5, 2, 2, 3], [3], [12, 4, 2]] },
  // Mixed work.
  { manager: true, tasks: [[25, 5, 8], [10, 3, 4, 6, 2], [40, 10], [7]] },
  // Long work.
  {
    manager: true,
    tasks: [
      [90, 15, 5],
      [55, 20, 10, 5],
    ],
  },
  // Direct agents.
  { manager: false, tasks: [[15, 5], [8, 3, 2], [30]] },
  { manager: false, tasks: [[5, 2], [5], [20, 4, 4, 4]] },
];

it.effect("a busy ten-hour day with a restart and a rewind never reaches a limit", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture;
    const sql = yield* SqlClient.SqlClient;
    const start = Date.parse(NOW);
    const agents = BUSY_DAY.map(({ manager, tasks }, index) => ({
      id: ThreadId.make("agent-" + index),
      manager,
      tasks,
      next: 0,
      waiting: 0,
      ends: null as number | null,
      turn: TurnId.make("none"),
      finished: "",
      sent: [] as number[],
      peakUnfinished: 0,
      failed: null as string | null,
    }));
    for (const agent of agents)
      yield* f.createThread(agent.id, "Agent " + agent.id, {
        createdBy: COORDINATOR,
        pinned: agent.manager,
      });
    let now = 0;
    let turns = 0;
    let corrections = 0;
    let checkpoints = 0;
    let resent = 0;
    // Every send must be accepted. A refusal fails the test.
    const send = Effect.fn(function* (
      agent: (typeof agents)[number],
      what: string,
      minutes: number,
    ) {
      yield* f.send(COORDINATOR, agent.id, `${what} ${agent.sent.length} takes ${minutes} min`);
      agent.sent.push(now);
      agent.peakUnfinished = Math.max(agent.peakUnfinished, ++agent.waiting);
    });
    const assign = Effect.fn(function* (agent: (typeof agents)[number]) {
      yield* send(agent, "Task", agent.tasks[agent.next++ % agent.tasks.length]![0]);
    });
    yield* f.startTurn(COORDINATOR, MessageId.make("human"));
    /** Runs the day up to a minute, then on until `ready`. Each call starts the server anew. */
    const workUntil = (end: number, ready = () => true) =>
      f.withReactor((drain) =>
        Effect.gen(function* () {
          while (now < end || !ready()) {
            const [wake] = yield* f.pending(COORDINATOR);
            if (wake) {
              const turn = TurnId.make("coordinator-" + ++turns);
              yield* f.beginTurn(COORDINATOR, turn);
              const reporter = agents.find((agent) => wake.startsWith(agentPushId(agent.id, "")));
              for (const agent of agents) {
                if (agent.failed === null) continue;
                yield* send(agent, agent.failed, 5);
                agent.failed = null;
                resent++;
              }
              if (reporter?.finished === "Task") {
                const [, ...followUps] =
                  reporter.tasks[(reporter.next - 1) % reporter.tasks.length]!;
                for (const minutes of followUps) yield* send(reporter, "Follow-up", minutes);
                // What one agent reports often corrects another that still works.
                const other = agents[turns % agents.length]!;
                if (other !== reporter && other.ends !== null) {
                  yield* send(other, "Correction", 2);
                  corrections++;
                }
              }
              for (const agent of agents) if (agent.waiting === 0) yield* assign(agent);
              yield* f.endTurn(COORDINATOR, turn, "Assigned");
              yield* f.dispatch({
                type: "thread.turn.diff.complete",
                commandId: CommandId.make("checkpoint-" + turn),
                threadId: COORDINATOR,
                turnId: turn,
                checkpointRef: CheckpointRef.make("refs/test/" + turn),
                checkpointTurnCount: ++checkpoints,
                status: "ready",
                files: [],
                completedAt: NOW,
                createdAt: NOW,
              });
              yield* drain;
              continue;
            }
            if (agents.some((agent) => agent.waiting === 0)) {
              // An answer to a report owes no report, so a check-in finds the idle agent.
              yield* f.startTurn(COORDINATOR, MessageId.make("cp-schedule:check-in-" + turns), {
                kind: "agent",
                threadId: COORDINATOR,
                scheduleId: "check-in",
              });
              continue;
            }
            for (const agent of agents) {
              if (agent.ends !== null) continue;
              const [message] = yield* f.pending(agent.id);
              assert.isDefined(message, `${agent.id} has work that never started`);
              const text = (yield* f.userMessages(agent.id)).find(
                (row) => row.id === message,
              )!.text;
              agent.turn = TurnId.make(`${agent.id}-at-${now}`);
              yield* f.beginTurn(agent.id, agent.turn);
              agent.finished = /(Task|Follow-up|Correction) \d+ takes/.exec(text)![1]!;
              agent.ends = now + Number(/takes (\d+) min/.exec(text)![1]);
            }
            const first = agents.reduce((a, b) => (b.ends! < a.ends! ? b : a));
            now = first.ends!;
            yield* TestClock.setTime(start + now * 60_000);
            first.ends = null;
            first.waiting--;
            yield* f.endTurn(first.id, first.turn, "Done");
            yield* drain;
          }
        }),
      );
    yield* workUntil(200);
    // The server restarts. The turns that ran are lost, and the coordinator sends them again.
    yield* f.rebuildToolkit;
    for (const agent of agents) {
      if (agent.ends === null) continue;
      agent.ends = null;
      agent.waiting--;
      agent.failed = agent.finished;
      yield* f.endTurn(agent.id, agent.turn, "", "error", "The server restarted");
    }
    yield* workUntil(400, () => agents.every((agent) => agent.waiting <= 1));
    // The user rewinds the coordinator past its last turns. Everything they sent has started,
    // and the agents work on.
    const claims = sql<{ n: number }>`SELECT count(*) AS n FROM projection_thread_activities
      WHERE thread_id=${COORDINATOR} AND kind='agent-instruction.claim'`;
    const [before] = yield* claims;
    checkpoints -= 5;
    yield* f.dispatch({
      type: "thread.revert.complete",
      commandId: CommandId.make("rewind"),
      threadId: COORDINATOR,
      turnCount: checkpoints,
      createdAt: NOW,
    });
    const [after] = yield* claims;
    assert.isBelow(after!.n, before!.n);
    yield* workUntil(600);
    const peakHour = agents.map((agent) =>
      Math.max(...agent.sent.map((at) => agent.sent.filter((t) => t > at - 60 && t <= at).length)),
    );
    // The day is busy enough to mean something, and still well inside the limits.
    assert.isAtLeast(Math.max(...peakHour), 12);
    assert.isAtMost(Math.max(...peakHour), INSTRUCTION_RATE_LIMIT / 2);
    const peakUnfinished = Math.max(...agents.map((agent) => agent.peakUnfinished));
    assert.isAtLeast(peakUnfinished, 5);
    assert.isAtMost(peakUnfinished, INSTRUCTION_LIMIT / 2);
    assert.isAbove(corrections, 10);
    assert.isAbove(resent, 0);
  }).pipe(Effect.provide(instructionLayer)),
);

it.effect("a linked instruction keeps its slot until its result arrives", () =>
  Effect.gen(function* () {
    const manager = ThreadId.make("linked-manager");
    const record = makeRecord({
      manager: true,
      threadId: manager,
      homeProjectId: PROJECT,
      creatorThreadId: COORDINATOR,
    });
    const sent: string[] = [];
    const f = yield* makeFixture.pipe(
      Effect.provide(
        Layer.mock(RemoteAgents)({
          ...localOnlyRemoteAgents,
          find: () => Effect.succeed([record]),
          send: (_, input) =>
            Effect.sync(() => {
              sent.push(`cp-remote-send:${manager}:${input.receiptId}`);
              return { queued: true };
            }),
        }),
      ),
    );
    const send = (i: number) => f.send(COORDINATOR, manager, "Instruction " + i);
    let turn = TurnId.make("human");
    yield* f.startTurn(COORDINATOR, MessageId.make("human"));
    yield* f.beginTurn(COORDINATOR, turn);
    const report = Effect.fn(function* (message: string, outcome = "") {
      yield* f.endTurn(COORDINATOR, turn, "Done");
      const push = agentPushId(manager, `${message}:${record.machineId}@${NOW}${outcome}`);
      yield* f.startTurn(
        COORDINATOR,
        MessageId.make(push),
        { kind: "agent", threadId: manager, replyPath: [COORDINATOR, manager] },
        push,
      );
      turn = TurnId.make("report-" + message + outcome);
      yield* f.beginTurn(COORDINATOR, turn);
    });
    for (let i = 0; i < INSTRUCTION_LIMIT; i++) yield* send(i);
    yield* TestClock.adjust("5 hours");
    const refused = Effect.map(Effect.flip(send(INSTRUCTION_LIMIT)), String);
    assert.include(yield* refused, `${INSTRUCTION_LIMIT} unfinished instructions`);
    // Nobody knows how these ended, so they still hold their slots.
    yield* report(sent[0]!, ":lost");
    yield* report(sent[1]!, ":unverified");
    assert.include(yield* refused, `${INSTRUCTION_LIMIT} unfinished instructions`);
    yield* report(sent[2]!);
    yield* send(INSTRUCTION_LIMIT);
    assert.include(
      String(yield* Effect.flip(send(INSTRUCTION_LIMIT + 1))),
      `${INSTRUCTION_LIMIT} unfinished instructions`,
    );
    assert.lengthOf(sent, INSTRUCTION_LIMIT + 1);
  }).pipe(Effect.provide(instructionLayer)),
);

for (const version of ["no evidence", "no peer limits", "139 and 140"] as const) {
  it.effect(
    `routes instructions without peer budget to a linked manager (peer: ${version})`,
    () => {
      let checks = 0;
      let refuseFinalCheck = false;
      const hasEvidence = version !== "no evidence";
      let loseAck = false;
      const peer = makeFakePeer({
        agentTurns: hasEvidence,
        projectPeerMessageLimits: version === "139 and 140",
      });
      const services = RemoteAgentsLive.pipe(
        Layer.provideMerge(
          Layer.succeed(AgentMachines, {
            ...peer.service,
            dispatch: (...args) =>
              peer.service
                .dispatch(...args)
                .pipe(
                  Effect.flatMap(() =>
                    loseAck
                      ? Effect.fail(new PeerError({ kind: "unreachable", detail: "lost ack" }))
                      : Effect.void,
                  ),
                ),
            shell: (...args) =>
              peer.service.shell(...args).pipe(
                Effect.map((shell) => ({
                  ...shell,
                  ...(refuseFinalCheck && ++checks === 2 ? { threads: [] } : {}),
                  projects: shell.projects.map((project) => ({ ...project, assistant: null })),
                })),
              ),
          }),
        ),
        Layer.provideMerge(MemoryRemoteAgentStore),
        Layer.provideMerge(EngineLayer),
      );
      return Effect.gen(function* () {
        const f = yield* makeFixture;
        const store = yield* RemoteAgentStore;
        const id = ThreadId.make("linked-manager");
        const record = makeRecord({
          threadId: id,
          manager: true,
          homeProjectId: PROJECT,
          creatorThreadId: COORDINATOR,
          firstMessageAccepted: true,
          peerReceipts: Array.from({ length: 6 }, (_, i) => ({
            messageId: "old-" + i,
            senderThreadId: COORDINATOR,
            text: "prior " + i,
          })),
          firstMessageId: "initial",
        });
        const live = makePeerThread(id, { pinnedAt: TEST_NOW });
        peer.threads.set(id, live);
        yield* f.startTurn(COORDINATOR, MessageId.make("cp-schedule:review"), {
          kind: "agent",
          threadId: f.manager,
          replyPath: [f.manager],
        });
        yield* f.beginTurn(COORDINATOR, TurnId.make("scheduled"));
        for (const [i, closed] of [
          { waitId: "manual" },
          { stoppingAt: TEST_NOW },
          { state: "lost" as const },
          { homeProjectId: "elsewhere" },
        ].entries()) {
          yield* store.put({ ...record, ...closed });
          yield* f.send(COORDINATOR, id, "blocked " + i).pipe(Effect.flip);
        }
        yield* store.put(record);
        for (const blocked of [
          { hasPendingApprovals: true },
          { hasPendingUserInput: true },
          { archivedAt: TEST_NOW },
        ]) {
          peer.threads.set(id, { ...live, ...blocked });
          yield* f.send(COORDINATOR, id, "pending " + Object.keys(blocked)[0]).pipe(Effect.flip);
        }
        assert.isEmpty(peer.commands);
        peer.threads.set(id, live);
        for (let i = 0; i < 8; i++) {
          const send = f.send(COORDINATOR, id, "step " + i);
          const result = yield* send;
          expect(result.at(-1)?.result).toMatchObject({ queued: i > 0 });
          yield* send.pipe(Effect.flip);
        }
        assert.lengthOf(peer.commands, 1);
        const saved = Option.getOrThrow(yield* store.get(id));
        assert.lengthOf(saved.queuedSends, 7);
        assert.isEmpty(saved.peerReceipts ?? []);
        expect(saved.inFlight?.replyTo).toBe(COORDINATOR);
        expect(peer.commands[0]).toMatchObject({
          type: "thread.turn.start",
          message: { source: { threadId: COORDINATOR, replyPath: [f.manager, COORDINATOR] } },
        });
        const remote = yield* RemoteAgents;
        const idle = { ...saved, inFlight: null };
        yield* store.put(idle);
        if (!hasEvidence) {
          yield* store.put({ ...idle, creatorThreadId: "replacement" });
          const changed = Option.getOrThrow(yield* store.get(id));
          yield* remote.startQueued(changed, live).pipe(Effect.ignore);
          assert.lengthOf(peer.commands, 1);
          yield* store.put(idle);
        }
        refuseFinalCheck = true;
        yield* remote.startQueued(idle, live).pipe(Effect.flip);
        refuseFinalCheck = false;
        assert.isUndefined(Option.getOrThrow(yield* store.get(id)).queuedSends[0]?.baselineTurnId);
        loseAck = true;
        yield* remote.startQueued(idle, live).pipe(Effect.flip);
        loseAck = false;
        const attempted = Option.getOrThrow(yield* store.get(id));
        assert.isDefined(attempted.queuedSends[0]?.baselineTurnId);
        yield* remote.startQueued(attempted, live);
        assert.lengthOf(peer.commands, 2);
        const head = attempted.queuedSends[0]!;
        const adopted = TurnId.make("delivered");
        const after = {
          ...live,
          latestTurn: {
            turnId: adopted,
            state: "completed" as const,
            requestedAt: NOW,
            startedAt: NOW,
            completedAt: NOW,
            assistantMessageId: null,
          },
        };
        peer.threads.set(id, after);
        peer.details.set(id, {
          messages: [
            {
              id: MessageId.make(head.messageId),
              role: "user",
              text: head.text,
              turnId: adopted,
              createdAt: NOW,
              updatedAt: NOW,
              streaming: false,
              source: { kind: "agent", threadId: COORDINATOR },
            },
          ],
        });
        yield* remote.startQueued(attempted, after);
        assert.lengthOf(peer.commands, 2);
        const reconciled = Option.getOrThrow(yield* store.get(id));
        if (hasEvidence) assert.equal(reconciled.inFlight?.messageId, head.messageId);
        else {
          // Without agentTurns even matching transcript text cannot prove adoption.
          assert.isNull(reconciled.inFlight);
          assert.equal(reconciled.queuedSends[0]?.messageId, head.messageId);
        }
      }).pipe(Effect.provide(services));
    },
  );
}

it.effect("drains a 139 home queue entry on 140 without requiring a coordinator claim", () => {
  const peer = makeFakePeer({ agentTurns: true, projectPeerMessageLimits: true });
  const id = ThreadId.make("legacy-manager");
  const live = makePeerThread(id, { pinnedAt: TEST_NOW });
  peer.threads.set(id, live);
  return Effect.gen(function* () {
    const store = yield* RemoteAgentStore;
    const remote = yield* RemoteAgents;
    const messageId = "cp-remote-send:legacy-manager:original";
    const record = makeRecord({
      threadId: id,
      manager: true,
      homeProjectId: PROJECT,
      creatorThreadId: COORDINATOR,
      firstMessageAccepted: true,
      queuedSends: [
        {
          messageId,
          text: "Continue",
          replyTo: COORDINATOR,
          sender: { id: COORDINATOR, title: "Coordinator" },
          queuedAt: TEST_NOW,
        },
      ],
    });
    yield* store.put(record);
    yield* remote.startQueued(record, live);
    yield* remote.startQueued(record, live);
    assert.lengthOf(peer.commands, 1);
    expect(peer.commands[0]).toMatchObject({
      commandId: messageId,
      message: { messageId, text: "Continue" },
    });
    assert.equal(Option.getOrThrow(yield* store.get(id)).inFlight?.messageId, messageId);
  }).pipe(
    Effect.provide(
      RemoteAgentsLive.pipe(
        Layer.provide(Layer.succeed(AgentMachines, peer.service)),
        Layer.provideMerge(MemoryRemoteAgentStore),
        Layer.provideMerge(EngineLayer),
      ),
    ),
  );
});

it.effect("does not replay an uncertain coordinator instruction after rebuilding the toolkit", () =>
  Effect.gen(function* () {
    const id = ThreadId.make("linked-manager");
    const record = makeRecord({
      threadId: id,
      manager: true,
      homeProjectId: PROJECT,
      creatorThreadId: COORDINATOR,
    });
    let attempts = 0;
    const remote = Layer.mock(RemoteAgents)({
      ...localOnlyRemoteAgents,
      find: () => Effect.succeed([record]),
      send: () =>
        Effect.gen(function* () {
          attempts++;
          return yield* new RemoteAgentError({ detail: "Acknowledgement lost" });
        }),
    });
    const f = yield* makeFixture.pipe(Effect.provide(remote));
    yield* f.startTurn(COORDINATOR, MessageId.make("request"));
    yield* f.beginTurn(COORDINATOR, TurnId.make("automatic"));
    yield* f.send(COORDINATOR, id, "Check").pipe(Effect.flip);
    const toolkit = yield* ThreadsToolkit.pipe(
      Effect.provide(ThreadsToolkitHandlersLive.pipe(Layer.provide(remote))),
    );
    yield* toolkit.handle("cp_thread_send", { threadId: id, message: "Check" }).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.provideService(McpInvocationContext, {
        environmentId: EnvironmentId.make("test"),
        threadId: COORDINATOR,
        providerSessionId: "reconnected",
        providerInstanceId: CODEX,
        capabilities: new Set<never>(),
        issuedAt: 2,
      }),
      Effect.flip,
    );
    assert.equal(attempts, 1);
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

it.effect("requires adopted requests and coordinator ownership, and preserves worker routing", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture;
    const unknown = ThreadId.make("unknown-creator");
    yield* f.createThread(unknown, "Unknown");
    yield* f.send(COORDINATOR, f.manager, "No request").pipe(Effect.flip);
    yield* f.startTurn(COORDINATOR, MessageId.make("request"));
    yield* f.beginTurn(COORDINATOR, TurnId.make("active"));
    yield* f.send(COORDINATOR, unknown, "Unowned").pipe(Effect.flip);
    yield* f.send(COORDINATOR, f.worker, "Check a detail");
    assert.isEmpty(yield* f.userMessages(f.worker));
    assert.include((yield* f.userMessages(f.manager))[0]!.text, "Manage this follow-up");
    yield* f.beginTurn(f.manager, TurnId.make("working"));
    yield* f.dispatch({
      type: "thread.session.stop",
      commandId: CommandId.make("user-stop"),
      threadId: f.manager,
      createdAt: NOW,
    });
    yield* f.endTurn(f.manager, TurnId.make("working"), "Stopped", "stopped");
    yield* f.send(COORDINATOR, f.manager, "Do not restart").pipe(Effect.flip);
    assert.lengthOf(yield* f.userMessages(f.manager), 1);
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

it.effect("rejects a malformed report even when its sender is an agent", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture;
    yield* f.startTurn(COORDINATOR, MessageId.make(agentPushId(f.worker, "report")), {
      kind: "agent",
      threadId: f.worker,
    });
    yield* f.beginTurn(COORDINATOR, TurnId.make("bad"));
    yield* f.send(COORDINATOR, f.manager, "Reject").pipe(Effect.flip);
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

it.effect("releases confirmed refusals and retains uncertain instructions", () =>
  Effect.gen(function* () {
    const id = ThreadId.make("linked-manager");
    const record = makeRecord({
      threadId: id,
      manager: true,
      homeProjectId: PROJECT,
      creatorThreadId: COORDINATOR,
    });
    let attempts = 0;
    const remote = Layer.mock(RemoteAgents)({
      ...localOnlyRemoteAgents,
      find: () => Effect.succeed([record]),
      send: () =>
        Effect.gen(function* () {
          if (++attempts === 1)
            return yield* new RemoteAgentError({ detail: "Refused", turnRefused: true });
          return { queued: false };
        }),
    });
    const f = yield* makeFixture.pipe(Effect.provide(remote));
    yield* f.startTurn(COORDINATOR, MessageId.make("human"));
    yield* f.beginTurn(COORDINATOR, TurnId.make("active"));
    const send = f.send(COORDINATOR, id, "Retry");
    yield* send.pipe(Effect.flip);
    yield* send;
    yield* send.pipe(Effect.flip);
    assert.equal(attempts, 2);
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

it.effect("separates inherited turns and deduplicates across an acknowledged steer", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture;
    yield* f.startTurn(COORDINATOR, MessageId.make("cp-schedule:fixture"), {
      kind: "agent",
      threadId: f.worker,
      replyPath: [f.worker],
    });
    const first = TurnId.make("event");
    yield* f.beginTurn(COORDINATOR, first);
    const send = f.send(COORDINATOR, f.manager, "Check");
    yield* send;
    yield* f.endTurn(COORDINATOR, first, "Reviewed");
    const second = TurnId.make("continuation");
    yield* f.beginTurn(COORDINATOR, second);
    yield* send;
    const steer = MessageId.make("human-steer");
    yield* f.startTurn(COORDINATOR, steer);
    yield* f.appendActivity(
      COORDINATOR,
      "provider.user-steer.accepted",
      { requestId: steer },
      second,
    );
    yield* send.pipe(Effect.flip);
    yield* f.send(COORDINATOR, f.manager, "New detail");
    assert.lengthOf(yield* f.userMessages(f.manager), 3);
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

it.effect("does not start a queued instruction after the coordinator changes", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture;
    yield* f.startTurn(COORDINATOR, MessageId.make("human"));
    yield* f.beginTurn(COORDINATOR, TurnId.make("assign"));
    yield* f.send(COORDINATOR, f.manager, "Start");
    yield* f.beginTurn(f.manager, TurnId.make("busy"));
    yield* f.send(COORDINATOR, f.manager, "Queue");
    yield* f.endTurn(f.manager, TurnId.make("busy"), "Done");
    yield* f.dispatch({
      type: "project.meta.update",
      commandId: CommandId.make("replace"),
      projectId: PROJECT,
      assistant: { coordinatorThreadId: f.worker },
    });
    yield* f.drain;
    assert.isEmpty(yield* f.pending(f.manager));
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

it.effect("keeps a refused local report answer answer-only on retry", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture;
    yield* f.startTurn(COORDINATOR, MessageId.make("human"));
    const assign = TurnId.make("assign");
    yield* f.beginTurn(COORDINATOR, assign);
    yield* f.send(COORDINATOR, f.manager, "Review options");
    yield* f.endTurn(COORDINATOR, assign, "Assigned");
    yield* f.finishTurn(f.manager, TurnId.make("question"), "Which option?");
    yield* f.drain;
    yield* f.beginTurn(COORDINATOR, TurnId.make("review"));
    const answer = f.answer(COORDINATOR, f.manager, "First option");
    const admission = yield* AgentAdmission;
    const deferred = vi.spyOn(admission, "launch").mockReturnValueOnce(Effect.succeed("held"));
    try {
      yield* answer.pipe(Effect.flip);
    } finally {
      deferred.mockRestore();
    }
    yield* answer;
    yield* answer.pipe(Effect.flip);
    const messages = yield* f.userMessages(f.manager);
    assert.deepEqual(
      messages.map((m) => m.text),
      ["Review options", assignmentAnswer("First option")],
    );
    const sql = yield* SqlClient.SqlClient;
    const [source] = yield* sql<{ revision: string; reply: string | null }>`
      SELECT json_extract(source_json,'$.revisionOf') AS revision,
        json_extract(source_json,'$.replyTo') AS reply FROM projection_thread_messages
      WHERE message_id=${messages[1]!.id}`;
    assert.deepEqual(source, { revision: "question", reply: null });
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

for (const [uncertain, movedOn] of [
  [false, false],
  [true, false],
  [false, true],
  [true, true],
])
  it.effect(
    `keeps a refused linked report answer answer-only on retry (lost ack: ${uncertain}, moved on: ${movedOn})`,
    () =>
      Effect.gen(function* () {
        const manager = ThreadId.make("linked-manager");
        const requestId = MessageId.make("cp-agent-message:coordinator:release");
        const turnId = TurnId.make("manager-wait");
        const record = makeRecord({
          manager: true,
          threadId: manager,
          recoveredRequestId: requestId,
          homeProjectId: PROJECT,
          creatorThreadId: COORDINATOR,
        });
        let verified = true;
        const messages: string[] = [];
        const f = yield* makeFixture.pipe(
          Effect.provide(
            Layer.mock(RemoteAgents)({
              ...localOnlyRemoteAgents,
              find: () => Effect.succeed([record]),
              verifyRevision: (_, proof, resume) =>
                Effect.succeed(verified && resume === true && proof.turnId === turnId),
              send: (_, input) =>
                Effect.gen(function* () {
                  assert.equal(input.revisionOf, verified ? turnId : undefined);
                  assert.isUndefined(input.coordinatorInstruction);
                  // Its result is found by the claim in this id.
                  assert.match(input.receiptId ?? "", /^answer-/);
                  messages.push(input.text);
                  if (messages.length === 1)
                    return yield* new RemoteAgentError({ detail: "Refused", turnRefused: true });
                  if (uncertain)
                    return yield* new RemoteAgentError({ detail: "Lost acknowledgement" });
                  return { queued: false };
                }),
            }),
          ),
        );
        const push = agentPushId(manager, requestId);
        yield* f.startTurn(
          COORDINATOR,
          MessageId.make(push),
          {
            kind: "agent",
            threadId: manager,
            replyPath: [COORDINATOR, manager],
            linkedResult: {
              requestId,
              turnId,
              machineId: record.machineId,
              projectId: ProjectId.make(record.peerProjectId),
              recipient: COORDINATOR,
              peerCreatedAt: record.createdAt,
            },
          },
          push,
        );
        yield* f.beginTurn(COORDINATOR, TurnId.make("review"));
        const answer = f.answer(COORDINATOR, manager, "First option");
        yield* answer.pipe(Effect.flip);
        verified = !movedOn;
        yield* uncertain ? answer.pipe(Effect.flip) : answer;
        yield* answer.pipe(Effect.flip);
        assert.deepEqual(messages, [
          assignmentAnswer("First option"),
          assignmentAnswer("First option"),
        ]);
      }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
  );

it.effect("a coordinator can answer again after a linked machine did not answer", () =>
  Effect.gen(function* () {
    const worker = ThreadId.make("linked-worker");
    const requestId = MessageId.make("cp-remote-send:linked-worker:assignment");
    const record = makeRecord({
      threadId: worker,
      homeProjectId: PROJECT,
      creatorThreadId: COORDINATOR,
    });
    const peer = makeFakePeer({ agentTurns: true });
    let silent = true;
    let sent = 0;
    const machines: AgentMachines["Service"] = {
      ...peer.service,
      thread: (...args) =>
        silent
          ? Effect.fail(new PeerError({ kind: "timeout", detail: "No answer in time." }))
          : peer.service.thread(...args),
    };
    const real = yield* RemoteAgents.pipe(
      Effect.provide(RemoteAgentsLive.pipe(Layer.provide(Layer.succeed(AgentMachines, machines)))),
    );
    const f = yield* makeFixture.pipe(
      Effect.provideService(RemoteAgents, {
        ...real,
        send: () =>
          Effect.sync(() => {
            sent++;
            return { queued: false };
          }),
      }),
    );
    yield* (yield* RemoteAgentStore).put(record);
    peer.threads.set(worker, makePeerThread(worker));
    yield* f.startTurn(COORDINATOR, MessageId.make(agentPushId(worker, requestId)), {
      kind: "agent",
      threadId: worker,
      replyPath: [COORDINATOR, worker],
      linkedResult: {
        requestId,
        turnId: TurnId.make("reported"),
        machineId: record.machineId,
        projectId: ProjectId.make(record.peerProjectId),
        recipient: COORDINATOR,
        peerCreatedAt: record.createdAt,
      },
    });
    yield* f.beginTurn(COORDINATOR, TurnId.make("review"));
    const answer = f.send(COORDINATOR, worker, "First option");
    const told = String((yield* Effect.flip(answer)).message);
    assert.match(told, new RegExp(`Could not reach ${record.machineLabel}: No answer in time`));
    assert.equal(sent, 0);
    silent = false;
    yield* answer;
    yield* Effect.flip(answer);
    assert.equal(sent, 1);
  }).pipe(
    Effect.provide(Layer.mergeAll(RemoteAgentsLocalOnly, MemoryRemoteAgentStore, EngineLayer)),
  ),
);

it.effect("a manager answers a linked worker's report after later work started", () =>
  Effect.gen(function* () {
    const worker = ThreadId.make("linked-worker");
    const requestId = MessageId.make("cp-remote-send:linked-worker:assignment");
    const turnId = TurnId.make("reported");
    const record = makeRecord({
      threadId: worker,
      homeProjectId: PROJECT,
      creatorThreadId: ThreadId.make("manager"),
    });
    const sent: unknown[] = [];
    const f = yield* makeFixture.pipe(
      Effect.provide(
        Layer.mock(RemoteAgents)({
          ...localOnlyRemoteAgents,
          find: () => Effect.succeed([record]),
          verifyRevision: () => Effect.succeed(false),
          send: (_, input) =>
            Effect.gen(function* () {
              sent.push(input);
              if (sent.length === 1)
                return yield* new RemoteAgentError({ detail: "Refused", turnRefused: true });
              return { queued: true };
            }),
        }),
      ),
    );
    yield* f.parent("parent");
    const push = agentPushId(worker, requestId);
    yield* f.startTurn(f.manager, MessageId.make(push), {
      kind: "agent",
      threadId: worker,
      replyPath: [COORDINATOR, f.manager, worker],
      linkedResult: {
        requestId,
        turnId,
        machineId: record.machineId,
        projectId: ProjectId.make(record.peerProjectId),
        recipient: f.manager,
        peerCreatedAt: record.createdAt,
      },
    });
    yield* f.beginTurn(f.manager, TurnId.make("review"));
    const answer = f.send(f.manager, worker, "First option");
    yield* answer.pipe(Effect.flip);
    yield* answer;
    yield* answer.pipe(Effect.flip);
    yield* f.send(f.manager, worker, "Second option").pipe(Effect.flip);
    assert.lengthOf(sent, 2);
    for (const input of sent) {
      assert.include(input, { text: assignmentAnswer("First option") });
      assert.notProperty(input, "revisionOf");
      assert.notProperty(input, "peer");
    }
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

const sleepThread = (f: Fixture, threadId: ThreadId) =>
  f.endTurn(threadId, TurnId.make("idle"), "", "stopped");

type Fixture = Effect.Success<typeof makeFixture>;
const TARGET_STATES = ["awake", "asleep", "busy", "stopped", "settled", "approval"] as const;
const LOCAL_STATES = [
  ...TARGET_STATES,
  // Each of these is asleep by the time the message arrives.
  "slept, then stopped",
  "interrupted, then slept",
  "turn interrupted, then slept",
  // No turn is running, but the approval is still open.
  "idle with an approval",
  // Its provider went down during a turn. No one asked it to stop.
  "crashed",
  "turn aborted",
  // Its Project moved to this machine.
  "moved asleep",
  "moved stopped",
] as const;
type LocalState = (typeof LOCAL_STATES)[number];
const wasStopped = (state: LocalState) => state.endsWith("stopped") || state.includes(", then ");
const isWakeable = (state: LocalState) =>
  ["awake", "asleep", "crashed", "turn aborted", "moved asleep"].includes(state);

/** Rewrites a thread's history the way a Project move stores it. */
const moveProject = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE orchestration_events SET
        payload_json=json_object('event', json_object('type', event_type,
          'commandId', command_id, 'payload', json(payload_json))),
        event_type='thread.history-restored', command_id='restore:' || event_id
      WHERE aggregate_kind='thread' AND stream_id=${threadId}
        AND event_type<>'thread.history-restored'`;
  });

/** Ends a running turn the way each provider failure does. */
const crash = (f: Fixture, threadId: ThreadId, how: "stopped" | "interrupted" = "stopped") =>
  f.endTurn(threadId, TurnId.make("busy"), "", how);

/** Puts a thread that already finished one request into a delivery state. */
const enterState = (f: Fixture, threadId: ThreadId, state: LocalState) =>
  Effect.gen(function* () {
    if (state === "crashed" || state === "turn aborted") {
      yield* f.startTurn(threadId, MessageId.make("own-work"));
      yield* f.beginTurn(threadId, TurnId.make("busy"));
      yield* crash(f, threadId, state === "crashed" ? "stopped" : "interrupted");
    }
    const interrupted = state.endsWith("interrupted, then slept");
    if (interrupted) {
      yield* f.startTurn(threadId, MessageId.make("own-work"));
      yield* f.beginTurn(threadId, TurnId.make("busy"));
      yield* f.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("user-interrupt:" + threadId),
        threadId,
        ...(state.startsWith("turn") ? { turnId: TurnId.make("busy") } : {}),
        createdAt: NOW,
      });
      yield* f.endTurn(threadId, TurnId.make("busy"), "");
    }
    if (interrupted || state === "slept, then stopped") yield* sleepThread(f, threadId);
    if (state === "slept, then stopped")
      yield* f.dispatch({
        type: "thread.session.stop",
        commandId: CommandId.make("late-stop:" + threadId),
        threadId,
        createdAt: NOW,
      });
    if (state === "busy" || state === "approval") {
      yield* f.startTurn(threadId, MessageId.make("own-work"));
      yield* f.beginTurn(threadId, TurnId.make("busy"));
    }
    if (state === "approval" || state === "idle with an approval")
      yield* f.appendActivity(
        threadId,
        "approval.requested",
        { requestId: "approval-1", requestKind: "command" },
        state === "approval" ? TurnId.make("busy") : null,
      );
    if (state === "settled")
      yield* f.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("settle:" + threadId),
        threadId,
      });
    if (state === "stopped" || state === "settled" || state === "moved stopped")
      yield* f.dispatch({
        type: "thread.session.stop",
        commandId: CommandId.make(
          (state === "settled" ? "session-stop-for-settle:" : "user-stop:") + threadId,
        ),
        threadId,
        createdAt: NOW,
      });
    if (state.endsWith("asleep") || state.endsWith("stopped") || state === "settled")
      yield* sleepThread(f, threadId);
    if (state.startsWith("moved")) yield* moveProject(threadId);
  });

it.effect("tells a sleeping session from a Stop by its recorded events", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture;
    const query = yield* ProjectionSnapshotQuery;
    const reason = Effect.fnUntraced(function* (threadId: ThreadId) {
      const one = Option.getOrThrow(yield* query.getThreadShellById(threadId));
      const listed = (yield* query.getShellSnapshot()).threads.find((t) => t.id === threadId);
      assert.equal(listed?.sessionStop, one.sessionStop);
      return one.sessionStop;
    });
    const stop = (id: string) =>
      f.dispatch({
        type: "thread.session.stop",
        commandId: CommandId.make(id),
        threadId: f.worker,
        createdAt: NOW,
      });
    // A session that never ran a turn has no evidence either way.
    yield* sleepThread(f, f.worker);
    assert.isUndefined(yield* reason(f.worker));
    yield* f.startTurn(f.worker, MessageId.make("first"));
    yield* f.beginTurn(f.worker, TurnId.make("first"));
    assert.isUndefined(yield* reason(f.worker));
    yield* f.endTurn(f.worker, TurnId.make("first"), "Done");
    assert.equal(yield* reason(f.worker), "idle");
    yield* sleepThread(f, f.worker);
    assert.equal(yield* reason(f.worker), "idle");
    yield* stop("session-stop-for-settle:one");
    assert.equal(yield* reason(f.worker), "idle");
    // A Project move keeps every answer, and later events here still count.
    yield* moveProject(f.worker);
    assert.equal(yield* reason(f.worker), "idle");
    yield* stop("user-stop");
    assert.equal(yield* reason(f.worker), "requested");
    yield* moveProject(f.worker);
    assert.equal(yield* reason(f.worker), "requested");
    // Only a newer turn clears a Stop.
    yield* f.startTurn(f.worker, MessageId.make("second"));
    yield* f.finishTurn(f.worker, TurnId.make("second"), "Done");
    yield* sleepThread(f, f.worker);
    assert.equal(yield* reason(f.worker), "idle");
    // An interrupt counts at once, and still does after the session sleeps.
    yield* f.startTurn(f.worker, MessageId.make("third"));
    yield* f.beginTurn(f.worker, TurnId.make("third"));
    yield* f.dispatch({
      type: "thread.turn.interrupt",
      commandId: CommandId.make("user-interrupt"),
      threadId: f.worker,
      turnId: TurnId.make("third"),
      createdAt: NOW,
    });
    yield* f.endTurn(f.worker, TurnId.make("third"), "");
    assert.equal(yield* reason(f.worker), "requested");
    yield* sleepThread(f, f.worker);
    assert.equal(yield* reason(f.worker), "requested");
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

/**
 * The coordinator has a stopped manager's result once, in full, and the manager
 * never starts it, not even after it is resumed. `left` counts copies still
 * readable in the manager's own thread.
 */
const expectHandover = (f: Fixture, left: number) =>
  Effect.gen(function* () {
    const reports = f
      .userMessages(COORDINATOR)
      .pipe(Effect.map((all) => all.filter((m) => m.text.includes("Finished"))));
    const [report] = yield* reports;
    assert.include(report?.text, `(threadId ${f.worker}): finished`);
    assert.match(report!.text, /Handoff blocked\./);
    assert.include(report!.text, f.manager);
    assert.isEmpty(yield* f.pending(f.manager));
    yield* f.startTurn(f.manager, MessageId.make("resume"));
    yield* f.finishTurn(f.manager, TurnId.make("resumed"), "Back");
    yield* f.drain;
    yield* f.drain;
    assert.isEmpty(yield* f.pending(f.manager));
    assert.lengthOf(yield* reports, 1);
    assert.lengthOf(
      (yield* f.userMessages(f.manager)).filter((m) => m.text.includes("Finished")),
      left,
    );
  });

it.effect("a result never wakes a manager that was interrupted and then fell asleep", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture;
    yield* f.parent("parent");
    yield* f.finishTurn(f.manager, TurnId.make("assign"), "Assigned");
    yield* f.startTurn(f.worker, original, {
      kind: "agent",
      threadId: f.manager,
      replyTo: f.manager,
      replyPath: [COORDINATOR, f.manager],
    });
    yield* f.startTurn(f.manager, MessageId.make("own-work"));
    yield* f.beginTurn(f.manager, TurnId.make("busy"));
    yield* f.dispatch({
      type: "thread.turn.interrupt",
      commandId: CommandId.make("user-interrupt"),
      threadId: f.manager,
      turnId: TurnId.make("busy"),
      createdAt: NOW,
    });
    yield* f.endTurn(f.manager, TurnId.make("busy"), "");
    yield* sleepThread(f, f.manager);
    yield* f.finishTurn(f.worker, partial, "Finished");
    yield* f.drain;
    yield* expectHandover(f, 0);
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

it.effect("a deferred start retries on the timer, never in a loop", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture;
    yield* f.parent("parent");
    yield* f.finishTurn(f.manager, TurnId.make("assign"), "Assigned");
    yield* f.startTurn(f.worker, original, {
      kind: "agent",
      threadId: f.manager,
      replyTo: f.manager,
      replyPath: [COORDINATOR, f.manager],
    });
    yield* f.finishTurn(f.worker, partial, "Finished");
    const engine = yield* OrchestrationEngineService;
    const start = agentDeliveryStartId(agentPushId(f.worker, original));
    let attempts = 0;
    let refuse = true;
    // The engine's own check refuses although the reactor's earlier look passed.
    const raced = OrchestrationEngineService.of({
      ...engine,
      dispatch: (command, options) =>
        Effect.suspend(() => {
          if (command.commandId !== start) return engine.dispatch(command, options);
          attempts++;
          return refuse
            ? Effect.fail(new AgentCapacityDeferred({ detail: "Awaits approval." }))
            : engine.dispatch(command, options);
        }),
    });
    yield* f
      .withReactor((drain) =>
        Effect.gen(function* () {
          assert.equal(attempts, 1);
          yield* drain;
          yield* drain;
          assert.equal(attempts, 1);
          for (const expected of [2, 3]) {
            yield* TestClock.adjust("5 seconds");
            yield* drain;
            assert.equal(attempts, expected);
          }
          refuse = false;
          yield* TestClock.adjust("5 seconds");
          yield* drain;
          assert.equal(attempts, 4);
          yield* TestClock.adjust("1 minute");
          yield* drain;
          assert.equal(attempts, 4);
        }),
      )
      .pipe(Effect.provideService(OrchestrationEngineService, raced));
    assert.lengthOf(yield* f.pending(f.manager), 1);
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

for (const block of ["stop", "approval"] as const)
  it.effect(`a scheduled run ignores the agent start check (${block})`, () =>
    Effect.gen(function* () {
      const f = yield* makeFixture;
      yield* f.startTurn(f.manager, MessageId.make("earlier"));
      yield* f.finishTurn(f.manager, TurnId.make("earlier"), "Done");
      if (block === "stop")
        yield* f.dispatch({
          type: "thread.session.stop",
          commandId: CommandId.make("late"),
          threadId: f.manager,
          createdAt: NOW,
        });
      else
        yield* f.appendActivity(f.manager, "approval.requested", {
          requestId: "approval-1",
          requestKind: "command",
        });
      const run = MessageId.make("cp-schedule:project-personal:brief:2026-09-28T13:00:00.000Z");
      yield* f.startTurn(f.manager, run, {
        kind: "agent",
        threadTitle: "Morning brief",
        scheduleId: "brief",
      });
      assert.deepEqual(yield* f.pending(f.manager), [run]);
    }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
  );

for (const by of ["a delivery pass", "cp_agent_stop"] as const)
  it.effect(`a result handed over by ${by} wakes the coordinator in a quiet Project`, () =>
    Effect.gen(function* () {
      const f = yield* makeFixture;
      const engine = yield* OrchestrationEngineService;
      const queries = makeAgentPushQueries(yield* SqlClient.SqlClient);
      if (by === "a delivery pass") yield* enterState(f, f.manager, "stopped");
      yield* f.withReactor((drain) =>
        Effect.gen(function* () {
          const id = agentPushId(f.worker, original);
          yield* f.dispatch({
            type: "thread.message.user.append",
            commandId: CommandId.make(id),
            threadId: f.manager,
            message: {
              messageId: MessageId.make(id),
              text: output,
              attachments: [],
              source: { kind: "agent", threadId: f.worker, replyPath: [f.manager, f.worker] },
            },
            createdAt: NOW,
          });
          if (by === "a delivery pass")
            yield* (yield* AgentCompletionReactor.AgentCompletionReactor).enqueueProject(PROJECT);
          else
            yield* handOverResults(
              engine,
              { coordinatorThreadId: COORDINATOR } as ProjectAssistant,
              yield* queries.listWaitingResults(f.manager, (yield* engine.latestSequence) + 1),
            );
          yield* drain;
          // Nothing else happens in the Project.
          assert.lengthOf(
            (yield* f.userMessages(COORDINATOR)).filter((m) => m.text.includes(output)),
            1,
          );
          assert.lengthOf(yield* f.pending(COORDINATOR), 1);
          assert.isEmpty(yield* f.pending(f.manager));
        }),
      );
    }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
  );

it.effect("finds a result that lands while an agent is being stopped, and no older one", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture;
    const engine = yield* OrchestrationEngineService;
    const queries = makeAgentPushQueries(yield* SqlClient.SqlClient);
    const land = (request: string) => {
      const id = agentPushId(f.worker, request);
      return f.dispatch({
        type: "thread.message.user.append",
        commandId: CommandId.make(id),
        threadId: f.manager,
        message: {
          messageId: MessageId.make(id),
          text: request,
          attachments: [],
          source: { kind: "agent", threadId: f.worker },
        },
        createdAt: NOW,
      });
    };
    const stop = (id: string) =>
      f.dispatch({
        type: "thread.session.stop",
        commandId: CommandId.make("mcp-agent-session-stop:" + id),
        threadId: f.manager,
        createdAt: NOW,
      });
    yield* land("closed by an earlier Stop");
    yield* stop("earlier");
    yield* land("landed meanwhile");
    yield* stop("this one");
    const stopped = yield* engine.latestSequence;
    const waiting = yield* queries.listWaitingResults(f.manager, stopped);
    assert.deepEqual(
      waiting.map((result) => result.text),
      ["landed meanwhile"],
    );
    const assistant = { coordinatorThreadId: COORDINATOR } as ProjectAssistant;
    yield* handOverResults(engine, assistant, waiting);
    // The claim commits with the append, so a second attempt changes nothing.
    yield* handOverResults(engine, assistant, waiting);
    assert.isEmpty(yield* queries.listWaitingResults(f.manager, stopped));
    const reports = (yield* f.userMessages(COORDINATOR)).filter((m) =>
      m.text.includes("landed meanwhile"),
    );
    assert.lengthOf(reports, 1);
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

for (const [close, waits] of [
  // A busy manager, or one with an open approval, cannot be settled.
  ["settle", "capacity"],
  ["archive", "capacity"],
  ["archive", "busy"],
  ["archive", "approval"],
] as const)
  it.effect(`a result waiting in a home manager survives a user's ${close} (${waits})`, () =>
    Effect.gen(function* () {
      const f = yield* makeFixture;
      yield* f.parent("parent");
      yield* f.finishTurn(f.manager, TurnId.make("assign"), "Assigned");
      yield* f.startTurn(f.worker, original, {
        kind: "agent",
        threadId: f.manager,
        replyTo: f.manager,
        replyPath: [COORDINATOR, f.manager],
      });
      if (waits !== "capacity") {
        yield* f.startTurn(f.manager, MessageId.make("own-work"));
        yield* f.beginTurn(f.manager, TurnId.make("busy"));
      }
      if (waits === "approval")
        yield* f.appendActivity(f.manager, "approval.requested", {
          requestId: "approval-1",
          requestKind: "command",
        });
      const engine = yield* OrchestrationEngineService;
      const full = OrchestrationEngineService.of({
        ...engine,
        dispatch: (command, options) =>
          waits === "capacity" && command.type === "thread.turn.start"
            ? Effect.fail(new AgentCapacityDeferred({ detail: "This machine is full." }))
            : engine.dispatch(command, options),
      });
      const reports = f
        .userMessages(COORDINATOR)
        .pipe(Effect.map((all) => all.filter((m) => m.text.includes("Finished"))));
      yield* f
        .withReactor((drain) =>
          Effect.gen(function* () {
            yield* f.finishTurn(f.worker, partial, "Finished");
            yield* drain;
            assert.isEmpty(yield* reports);
            yield* f.dispatch({
              type: close === "settle" ? "thread.settle" : "thread.archive",
              commandId: CommandId.make("close"),
              threadId: f.manager,
            });
            yield* drain;
          }),
        )
        .pipe(Effect.provideService(OrchestrationEngineService, full));
      const [report, ...others] = yield* reports;
      assert.isEmpty(others);
      assert.match(report!.text, /Handoff blocked\. Manager .* was settled or archived/);
      // Reopening it brings nothing back, and a restart repeats nothing.
      if (close === "archive")
        yield* f.dispatch({
          type: "thread.unarchive",
          commandId: CommandId.make("reopen"),
          threadId: f.manager,
        });
      if (waits !== "capacity") yield* f.endTurn(f.manager, TurnId.make("busy"), "Done");
      const pending = (yield* f.pending(f.manager)).length;
      yield* f.drain;
      assert.lengthOf(yield* f.pending(f.manager), pending);
      assert.lengthOf(yield* reports, 1);
    }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
  );

it.effect("a waiting result never blocks a new message to a settled local manager", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture;
    yield* f.parent("parent");
    yield* f.finishTurn(f.manager, TurnId.make("assign"), "Assigned");
    yield* f.startTurn(f.worker, original, {
      kind: "agent",
      threadId: f.manager,
      replyTo: f.manager,
      replyPath: [COORDINATOR, f.manager],
    });
    yield* f.startTurn(f.manager, MessageId.make("own-work"));
    yield* f.beginTurn(f.manager, TurnId.make("busy"));
    yield* f.finishTurn(f.worker, partial, "Finished");
    yield* f.drain;
    // It settles before the waiting result can start.
    yield* f.endTurn(f.manager, TurnId.make("busy"), "Done");
    yield* enterState(f, f.manager, "settled");
    yield* f.startTurn(COORDINATOR, MessageId.make("human"));
    yield* f.beginTurn(COORDINATOR, TurnId.make("again"));
    yield* f.send(COORDINATOR, f.manager, "Next task");
    const started: string[] = [];
    for (let turn = 0; turn < 3; turn++) {
      yield* f.drain;
      const [next] = yield* f.pending(f.manager);
      if (!next) break;
      started.push(next);
      yield* f.finishTurn(f.manager, TurnId.make(`turn-${turn}`), "Done");
    }
    const messages = yield* f.userMessages(f.manager);
    const text = (id: string) => messages.find((m) => m.id === id)?.text;
    assert.deepEqual(started.map(text), ["Next task"]);
    // Settling closed the older result, so it starts nothing. Its text stays in the thread.
    assert.lengthOf(
      messages.filter((m) => m.text.includes("Finished")),
      1,
    );
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

for (const from of ["coordinator", "manager"] as const)
  for (const state of LOCAL_STATES)
    it.effect(`an owner's message reaches its local agent (${from}, ${state})`, () =>
      Effect.gen(function* () {
        const f = yield* makeFixture;
        const target = from === "coordinator" ? f.manager : f.worker;
        const sender = from === "coordinator" ? COORDINATOR : f.manager;
        yield* f.startTurn(target, MessageId.make("earlier"));
        yield* f.finishTurn(target, TurnId.make("earlier"), "Done");
        if (from === "coordinator") yield* f.startTurn(COORDINATOR, MessageId.make("human"));
        else yield* f.parent("parent");
        yield* f.beginTurn(sender, TurnId.make("assign"));
        yield* enterState(f, target, state);
        const before = (yield* f.userMessages(target)).length;
        const sent = yield* Effect.result(f.send(sender, target, "Next task"));
        const added = (yield* f.userMessages(target)).length - before;
        const stopped = wasStopped(state);
        const approval = state === "approval" || state === "idle with an approval";
        const refused = stopped || (approval && from === "coordinator");
        if (refused) {
          assert.equal(sent._tag, "Failure");
          assert.equal(added, 0);
          if (sent._tag === "Failure")
            assert.match(String(sent.failure.message), stopped ? /stopped/ : /approval/);
          return;
        }
        assert.equal(sent._tag === "Failure" ? String(sent.failure.message) : "sent", "sent");
        assert.equal(added, 1);
        assert.lengthOf(yield* f.pending(target), state === "busy" || approval ? 0 : 1);
        if (state === "idle with an approval") {
          // The answer starts it, once.
          yield* f.drain;
          assert.isEmpty(yield* f.pending(target));
          yield* f.appendActivity(target, "approval.resolved", { requestId: "approval-1" });
          yield* f.drain;
          yield* f.drain;
          assert.lengthOf(yield* f.pending(target), 1);
        }
        const shell = Option.getOrThrow(
          yield* (yield* ProjectionSnapshotQuery).getThreadShellById(target),
        );
        assert.isNull(shell.settledAt);
      }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
    );

for (const block of ["stop", "approval"] as const)
  for (const usePeer of [false, true])
    it.effect(
      `a local manager hears why a ${block} just before the start blocked it (peer: ${usePeer})`,
      () =>
        Effect.gen(function* () {
          const engine = yield* OrchestrationEngineService;
          let land: Effect.Effect<void> = Effect.void;
          const raced = OrchestrationEngineService.of({
            ...engine,
            dispatch: (command, options) =>
              Effect.suspend(() => {
                const first = command.type === "thread.turn.start" ? land : Effect.void;
                if (command.type === "thread.turn.start") land = Effect.void;
                return first.pipe(Effect.andThen(engine.dispatch(command, options)));
              }),
          });
          const f = yield* makeFixture.pipe(
            Effect.provideService(OrchestrationEngineService, raced),
          );
          yield* f.startTurn(f.worker, MessageId.make("earlier"));
          yield* f.finishTurn(f.worker, TurnId.make("earlier"), "Done");
          yield* f.parent("parent");
          yield* f.beginTurn(f.manager, TurnId.make("assign"));
          land = (
            block === "approval"
              ? f.appendActivity(f.worker, "approval.requested", {
                  requestId: "approval-1",
                  requestKind: "command",
                })
              : f.dispatch({
                  type: "thread.session.stop",
                  commandId: CommandId.make("late"),
                  threadId: f.worker,
                  createdAt: NOW,
                })
          ).pipe(Effect.orDie);
          const before = (yield* f.userMessages(f.worker)).length;
          const error = usePeer
            ? yield* Effect.flip(f.peer(f.manager, f.worker, "Next"))
            : yield* Effect.flip(f.send(f.manager, f.worker, "Next"));
          assert.include(
            String(error.message),
            block === "approval"
              ? '"Worker" awaits approval or user input. Ask the user to answer it, then send this again.'
              : '"Worker" was stopped. Ask the user to open it and send it a message to restart it.',
          );
          assert.lengthOf(yield* f.userMessages(f.worker), before);
        }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
    );

for (const state of LOCAL_STATES)
  it.effect(`a finished worker's result reaches its local manager (${state})`, () =>
    Effect.gen(function* () {
      const f = yield* makeFixture;
      yield* f.parent("parent");
      yield* f.finishTurn(f.manager, TurnId.make("assign"), "Assigned");
      yield* f.startTurn(f.worker, original, {
        kind: "agent",
        threadId: f.manager,
        replyTo: f.manager,
        replyPath: [COORDINATOR, f.manager],
      });
      yield* enterState(f, f.manager, state);
      yield* f.finishTurn(f.worker, partial, "Finished");
      yield* f.drain;
      yield* f.drain;
      const results = (yield* f.userMessages(f.manager)).filter((m) => m.text.includes("Finished"));
      const shell = Option.getOrThrow(
        yield* (yield* ProjectionSnapshotQuery).getThreadShellById(f.manager),
      );
      const wakes = (yield* f.pending(f.manager)).length;
      // An automatic result never reopens a stopped or settled manager.
      assert.equal(wakes, isWakeable(state) ? 1 : 0);
      if (isWakeable(state)) assert.lengthOf(results, 1);
      if (state === "settled") {
        assert.isNotNull(shell.settledAt);
        const reports = yield* f.userMessages(COORDINATOR);
        assert.lengthOf(
          reports.filter((m) => m.text.includes("Finished")),
          1,
        );
      }
      if (state === "idle with an approval") {
        assert.lengthOf(results, 1);
        yield* f.appendActivity(f.manager, "approval.resolved", { requestId: "approval-1" });
        yield* f.drain;
        yield* f.drain;
        assert.deepEqual(yield* f.pending(f.manager), [results[0]!.id]);
        return;
      }
      if (!wasStopped(state)) return;
      yield* expectHandover(f, 0);
    }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
  );

for (const kind of ["message", "result"] as const)
  for (const block of ["stop", "interrupt", "approval", "settle"] as const)
    it.effect(`the receiving server holds a ${kind} when a ${block} lands after the check`, () =>
      Effect.gen(function* () {
        const f = yield* makeFixture;
        yield* f.startTurn(f.manager, MessageId.make("earlier"));
        yield* f.finishTurn(f.manager, TurnId.make("earlier"), "Done");
        const common = { threadId: f.manager, createdAt: NOW };
        if (block === "stop")
          yield* f.dispatch({
            type: "thread.session.stop",
            commandId: CommandId.make("late"),
            ...common,
          });
        if (block === "interrupt")
          yield* f.dispatch({
            type: "thread.turn.interrupt",
            commandId: CommandId.make("late"),
            ...common,
          });
        if (block === "approval")
          yield* f.appendActivity(f.manager, "approval.requested", {
            requestId: "approval-1",
            requestKind: "command",
          });
        if (block === "settle")
          yield* f.dispatch({
            type: "thread.settle",
            commandId: CommandId.make("late"),
            threadId: f.manager,
          });
        // The command a linked home sends after its own check passed.
        const id = `cp-remote-send:${f.manager}:${kind === "result" ? "result:" : ""}one`;
        const deliver = f.startTurn(
          f.manager,
          MessageId.make(id),
          { kind: "agent", threadId: COORDINATOR, replyPath: [f.manager, COORDINATOR] },
          id,
        );
        const before = (yield* f.userMessages(f.manager)).length;
        const first = yield* Effect.result(deliver);
        // Only a new message may reopen a settled agent.
        if (block === "settle" && kind === "message") {
          assert.equal(first._tag, "Success");
          return;
        }
        assert.equal(first._tag, "Failure");
        if (first._tag === "Failure") assert.equal(first.failure._tag, "AgentCapacityDeferred");
        assert.lengthOf(yield* f.userMessages(f.manager), before);
        // Nothing was recorded, so the same delivery starts once the user is back.
        yield* f.startTurn(f.manager, MessageId.make("resume"));
        yield* f.finishTurn(f.manager, TurnId.make("resumed"), "Back");
        if (block === "approval")
          yield* f.appendActivity(f.manager, "approval.resolved", { requestId: "approval-1" });
        yield* deliver;
        assert.deepEqual(yield* f.pending(f.manager), [MessageId.make(id)]);
      }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
    );

it.effect("a result does not start between a manager's Stop and its session going down", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture;
    yield* f.parent("parent");
    yield* f.finishTurn(f.manager, TurnId.make("assign"), "Assigned");
    yield* f.startTurn(f.worker, original, {
      kind: "agent",
      threadId: f.manager,
      replyTo: f.manager,
      replyPath: [COORDINATOR, f.manager],
    });
    yield* f.dispatch({
      type: "thread.session.stop",
      commandId: CommandId.make("user-stop"),
      threadId: f.manager,
      createdAt: NOW,
    });
    yield* f.finishTurn(f.worker, partial, "Finished");
    yield* f.drain;
    yield* f.drain;
    assert.isEmpty(yield* f.pending(f.manager));
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

it.effect("a new message wakes a settled agent whose turn history is gone", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture;
    yield* f.startTurn(f.manager, MessageId.make("earlier"));
    yield* f.finishTurn(f.manager, TurnId.make("earlier"), "Done");
    yield* enterState(f, f.manager, "settled");
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM orchestration_events
      WHERE stream_id=${f.manager} AND event_type='thread.turn-start-requested'`;
    yield* f.startTurn(COORDINATOR, MessageId.make("human"));
    yield* f.beginTurn(COORDINATOR, TurnId.make("assign"));
    yield* f.send(COORDINATOR, f.manager, "Next task");
    assert.lengthOf(yield* f.pending(f.manager), 1);
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

it.effect(
  "a result queued for a busy manager goes to the coordinator when the user then stops it",
  () =>
    Effect.gen(function* () {
      const f = yield* makeFixture;
      yield* f.parent("parent");
      yield* f.finishTurn(f.manager, TurnId.make("assign"), "Assigned");
      yield* f.startTurn(f.worker, original, {
        kind: "agent",
        threadId: f.manager,
        replyTo: f.manager,
        replyPath: [COORDINATOR, f.manager],
      });
      yield* f.startTurn(f.manager, MessageId.make("own-work"));
      yield* f.beginTurn(f.manager, TurnId.make("busy"));
      yield* f.finishTurn(f.worker, partial, "Finished");
      yield* f.drain;
      const results = (yield* f.userMessages(f.manager)).filter((m) => m.text.includes("Finished"));
      assert.lengthOf(results, 1);
      yield* f.dispatch({
        type: "thread.session.stop",
        commandId: CommandId.make("user-stop"),
        threadId: f.manager,
        createdAt: NOW,
      });
      yield* crash(f, f.manager);
      yield* f.drain;
      yield* expectHandover(f, 1);
    }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

for (const [from, to] of [
  ["coordinator", "manager"],
  ["coordinator", "its own worker"],
  ["manager", "worker"],
] as const)
  for (const how of ["stopped", "interrupted"] as const)
    for (const usePeer of [false, true])
      it.effect(
        `a message queued before a crash starts once by itself (${from} to ${to}, ${how}, peer: ${usePeer})`,
        () =>
          Effect.gen(function* () {
            const f = yield* makeFixture;
            const own = ThreadId.make("own-worker");
            yield* f.createThread(own, "Own worker", { createdBy: COORDINATOR });
            const target = to === "manager" ? f.manager : to === "worker" ? f.worker : own;
            const sender = from === "coordinator" ? COORDINATOR : f.manager;
            if (from === "coordinator") yield* f.startTurn(COORDINATOR, MessageId.make("human"));
            else yield* f.parent("parent");
            yield* f.beginTurn(sender, TurnId.make("assign"));
            yield* f.startTurn(target, MessageId.make("own-work"));
            yield* f.beginTurn(target, TurnId.make("busy"));
            if (usePeer) yield* f.peer(sender, target, "Old task");
            else yield* f.send(sender, target, "Old task");
            yield* crash(f, target, how);
            yield* f.drain;
            yield* f.drain;
            const [started, ...others] = yield* f.pending(target);
            assert.isEmpty(others);
            const messages = yield* f.userMessages(target);
            assert.include(messages.find((message) => message.id === started)?.text, "Old task");
            yield* f.finishTurn(target, TurnId.make("old"), "Old done");
            yield* f.drain;
            yield* f.drain;
            // Neither it nor the message the crashed turn had taken runs again.
            assert.isEmpty(yield* f.pending(target));
            assert.lengthOf(yield* f.userMessages(target), messages.length);
          }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
      );

/** What the sender was told about messages that never started. */
const droppedNotices = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ detail: string }>`
      SELECT json_extract(payload_json,'$.detail') AS detail FROM projection_thread_activities
      WHERE thread_id=${threadId} AND kind='agent-send.dropped'`;
    return rows.map((row) => row.detail);
  });

for (const from of ["coordinator", "manager"] as const)
  for (const usePeer of [false, true])
    it.effect(
      `the sender hears once that a settle dropped its queued message (${from}, peer: ${usePeer})`,
      () =>
        Effect.gen(function* () {
          const f = yield* makeFixture;
          const target = from === "coordinator" ? f.manager : f.worker;
          const sender = from === "coordinator" ? COORDINATOR : f.manager;
          const send = (message: string) =>
            usePeer
              ? f.peer(sender, target, message).pipe(Effect.asVoid)
              : f.send(sender, target, message).pipe(Effect.asVoid);
          if (from === "coordinator") yield* f.startTurn(COORDINATOR, MessageId.make("human"));
          else yield* f.parent("parent");
          yield* f.beginTurn(sender, TurnId.make("assign"));
          yield* f.startTurn(target, MessageId.make("own-work"));
          yield* f.beginTurn(target, TurnId.make("busy"));
          yield* send("Later");
          yield* f.endTurn(target, TurnId.make("busy"), "Done");
          yield* enterState(f, target, "settled");
          // The first pass is a server that starts after the settle, as an update does.
          yield* f.drain;
          yield* f.drain;
          assert.isEmpty(yield* f.pending(target));
          const [notice, ...others] = yield* droppedNotices(sender);
          assert.isEmpty(others);
          assert.include(notice, from === "coordinator" ? '"Manager"' : '"Worker"');
          assert.include(notice, "Send it again");
          assert.include(notice, "Later");
          // The user reopens the agent. Only a new message starts, never the dropped one.
          yield* f.startTurn(target, MessageId.make("reopen"));
          yield* f.finishTurn(target, TurnId.make("reopened"), "Back");
          yield* f.drain;
          assert.isEmpty(yield* f.pending(target));
          assert.lengthOf(yield* droppedNotices(sender), 1);
          // Sent again as the notice asks, even word for word, it runs once.
          yield* f.finishTurn(sender, TurnId.make("assign"), "Assigned");
          if (from === "coordinator") yield* f.startTurn(COORDINATOR, MessageId.make("next"));
          else yield* f.parent("next");
          yield* f.beginTurn(sender, TurnId.make("next"));
          yield* send("Later");
          yield* f.drain;
          assert.lengthOf(yield* f.pending(target), 1);
          assert.lengthOf(yield* droppedNotices(sender), 1);
        }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
    );

it.effect("a result starts past an instruction that is held in front of it", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture;
    yield* f.startTurn(COORDINATOR, MessageId.make("human"));
    yield* f.beginTurn(COORDINATOR, TurnId.make("assign"));
    yield* f.startTurn(f.worker, original, {
      kind: "agent",
      threadId: f.manager,
      replyTo: f.manager,
      replyPath: [COORDINATOR, f.manager],
    });
    yield* f.startTurn(f.manager, MessageId.make("own-work"));
    yield* f.beginTurn(f.manager, TurnId.make("busy"));
    yield* f.send(COORDINATOR, f.manager, "Later");
    yield* f.finishTurn(f.worker, partial, "Finished");
    yield* f.drain;
    // The coordinator's open question holds its instruction.
    yield* f.appendActivity(COORDINATOR, "approval.requested", {
      requestId: "approval-1",
      requestKind: "command",
    });
    yield* f.endTurn(f.manager, TurnId.make("busy"), "Done");
    yield* f.drain;
    assert.deepEqual(yield* f.pending(f.manager), [agentPushId(f.worker, original)]);
    yield* f.finishTurn(f.manager, TurnId.make("result"), "Read it");
    yield* f.appendActivity(COORDINATOR, "approval.resolved", { requestId: "approval-1" });
    yield* f.drain;
    const [next] = yield* f.pending(f.manager);
    const messages = yield* f.userMessages(f.manager);
    assert.include(messages.find((message) => message.id === next)?.text, "Later");
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

it.effect("a queued instruction never reopens an agent settled after it was sent", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture;
    yield* f.startTurn(COORDINATOR, MessageId.make("human"));
    yield* f.beginTurn(COORDINATOR, TurnId.make("assign"));
    yield* f.startTurn(f.manager, MessageId.make("own-work"));
    yield* f.beginTurn(f.manager, TurnId.make("busy"));
    yield* f.send(COORDINATOR, f.manager, "Later");
    yield* f.endTurn(f.manager, TurnId.make("busy"), "Done");
    yield* enterState(f, f.manager, "settled");
    yield* f.drain;
    assert.isEmpty(yield* f.pending(f.manager));
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

it.effect("a manager's queued request never reopens a worker settled after it was sent", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture;
    yield* f.parent("parent");
    yield* f.beginTurn(f.manager, TurnId.make("assign"));
    yield* f.startTurn(f.worker, MessageId.make("own-work"));
    yield* f.beginTurn(f.worker, TurnId.make("busy"));
    yield* f.send(f.manager, f.worker, "Later");
    yield* f.endTurn(f.worker, TurnId.make("busy"), "Done");
    yield* enterState(f, f.worker, "settled");
    yield* f.drain;
    assert.isEmpty(yield* f.pending(f.worker));
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

it.effect("a queued instruction starts after both the coordinator and agent fall asleep", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture;
    yield* f.startTurn(COORDINATOR, MessageId.make("human"));
    yield* f.beginTurn(COORDINATOR, TurnId.make("assign"));
    yield* f.startTurn(f.manager, MessageId.make("own-work"));
    yield* f.beginTurn(f.manager, TurnId.make("busy"));
    yield* f.send(COORDINATOR, f.manager, "Later");
    yield* f.endTurn(COORDINATOR, TurnId.make("assign"), "Assigned");
    yield* f.endTurn(f.manager, TurnId.make("busy"), "Done");
    yield* sleepThread(f, COORDINATOR);
    yield* sleepThread(f, f.manager);
    yield* f.drain;
    assert.lengthOf(yield* f.pending(f.manager), 1);
  }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
);

for (const state of ["awake", "asleep", "busy", "later", "stopped", "settled", "approval"] as const)
  it.effect(`a manager answers a finished local worker's report once (${state})`, () =>
    Effect.gen(function* () {
      const f = yield* makeFixture;
      yield* f.parent("parent");
      yield* f.finishTurn(f.manager, TurnId.make("assign"), "Assigned");
      yield* f.startTurn(f.worker, original, {
        kind: "agent",
        threadId: f.manager,
        replyTo: f.manager,
        replyPath: [COORDINATOR, f.manager],
      });
      yield* f.finishTurn(f.worker, partial, "Which option?");
      yield* f.drain;
      yield* f.beginTurn(f.manager, TurnId.make("review"));
      yield* enterState(f, f.worker, state === "later" ? "busy" : state);
      if (state === "later") yield* f.endTurn(f.worker, TurnId.make("busy"), "Done");
      const answer = f.answer(f.manager, f.worker, "First option");
      const before = (yield* f.userMessages(f.worker)).length;
      if (state === "stopped" || state === "approval") {
        const denied = yield* answer.pipe(Effect.flip);
        assert.include(denied.message, state === "stopped" ? "was stopped" : "awaits approval");
        assert.lengthOf(yield* f.userMessages(f.worker), before);
        return;
      }
      yield* answer;
      yield* answer.pipe(Effect.flip);
      yield* f.peer(f.manager, f.worker, "First option").pipe(Effect.flip);
      assert.lengthOf(yield* f.userMessages(f.worker), before + 1);
      if (state !== "busy") return;
      // The answer waits for the newer work, then starts once.
      assert.isEmpty(yield* f.pending(f.worker));
      yield* f.endTurn(f.worker, TurnId.make("busy"), "Done");
      yield* f.drain;
      assert.lengthOf(yield* f.pending(f.worker), 1);
    }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
  );

for (const retry of ["cp_thread_send", "cp_agent_message"] as const)
  for (const from of ["coordinator", "manager"] as const)
    it.effect(`a refused answer can be sent again (${from}, ${retry})`, () =>
      Effect.gen(function* () {
        const f = yield* makeFixture;
        const sender = from === "coordinator" ? COORDINATOR : f.manager;
        const target = from === "coordinator" ? f.manager : f.worker;
        if (from === "coordinator") yield* f.startTurn(COORDINATOR, MessageId.make("human"));
        else yield* f.parent("parent");
        yield* f.beginTurn(sender, TurnId.make("assign"));
        yield* f.send(sender, target, "Review options");
        yield* f.endTurn(sender, TurnId.make("assign"), "Assigned");
        yield* f.finishTurn(target, TurnId.make("question"), "Which option?");
        yield* f.drain;
        yield* f.beginTurn(sender, TurnId.make("review"));
        const admission = yield* AgentAdmission;
        const deferred = vi.spyOn(admission, "launch").mockReturnValueOnce(Effect.succeed("held"));
        try {
          yield* f.answer(sender, target, "First option").pipe(Effect.flip);
        } finally {
          deferred.mockRestore();
        }
        assert.lengthOf(yield* f.userMessages(target), 1);
        const again = Effect.gen(function* () {
          if (retry === "cp_thread_send") yield* f.answer(sender, target, "First option");
          else yield* f.peer(sender, target, "First option");
        });
        yield* again;
        yield* again.pipe(Effect.flip);
        assert.lengthOf(yield* f.userMessages(target), 2);
      }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
    );

const LINKED_STATES = [...TARGET_STATES, "unknown"] as const;
for (const manager of [true, false])
  for (const state of LINKED_STATES) {
    const peer = makeFakePeer({ agentTurns: true, projectPeerMessageLimits: true });
    const services = RemoteAgentsLive.pipe(
      Layer.provideMerge(
        Layer.succeed(AgentMachines, {
          ...peer.service,
          shell: (...args) =>
            peer.service.shell(...args).pipe(
              Effect.map((shell) => ({
                ...shell,
                projects: shell.projects.map((project) => ({ ...project, assistant: null })),
              })),
            ),
        }),
      ),
      Layer.provideMerge(MemoryRemoteAgentStore),
      Layer.provideMerge(EngineLayer),
    );
    it.effect(
      `a coordinator's message reaches its linked ${manager ? "manager" : "worker"} once (${state})`,
      () =>
        Effect.gen(function* () {
          const f = yield* makeFixture;
          const store = yield* RemoteAgentStore;
          const id = ThreadId.make("linked-agent");
          const settled = state === "settled";
          yield* store.put(
            makeRecord({
              threadId: id,
              manager,
              homeProjectId: PROJECT,
              creatorThreadId: COORDINATOR,
              firstMessageAccepted: true,
              firstMessageId: "initial",
              ...(settled ? { state: "settled" as const, endedAt: TEST_NOW } : {}),
            }),
          );
          const working = state === "busy" || state === "approval";
          const live = makePeerThread(id, {
            pinnedAt: manager ? TEST_NOW : null,
            settledAt: settled ? TEST_NOW : null,
            hasPendingApprovals: state === "approval",
            latestTurn: {
              turnId: TurnId.make("earlier"),
              state: working ? "running" : "completed",
              requestedAt: TEST_NOW,
              startedAt: TEST_NOW,
              completedAt: working ? null : TEST_NOW,
              assistantMessageId: null,
            },
            session: {
              threadId: id,
              status: working ? "running" : state === "awake" ? "ready" : "stopped",
              providerName: "codex",
              runtimeMode: "approval-required",
              activeTurnId: working ? TurnId.make("earlier") : null,
              lastError: null,
              updatedAt: TEST_NOW,
            },
            ...(state === "asleep" || settled ? { sessionStop: "idle" as const } : {}),
            ...(state === "stopped" ? { sessionStop: "requested" as const } : {}),
          });
          peer.threads.set(id, live);
          yield* f.startTurn(COORDINATOR, MessageId.make("human"));
          yield* f.beginTurn(COORDINATOR, TurnId.make("assign"));
          const send = f.send(COORDINATOR, id, "Next task");
          const sent = yield* Effect.result(send);
          const saved = () => store.get(id).pipe(Effect.map(Option.getOrThrow));
          if (state === "stopped" || state === "unknown" || state === "approval") {
            assert.equal(sent._tag, "Failure");
            if (sent._tag === "Failure")
              assert.match(
                String(sent.failure.message),
                state === "stopped"
                  ? /was stopped/
                  : state === "unknown"
                    ? /Update Control Plane on Mac Mini/
                    : /approval/,
              );
            assert.isEmpty(peer.commands);
            assert.isEmpty((yield* saved()).queuedSends);
            // The refusal proved nothing was sent, so the same text may be sent once it clears.
            peer.threads.set(id, {
              ...live,
              sessionStop: undefined,
              hasPendingApprovals: false,
              latestTurn: { ...live.latestTurn!, state: "completed", completedAt: TEST_NOW },
              session: { ...live.session!, status: "ready", activeTurnId: null },
            });
            yield* send;
            assert.lengthOf(peer.commands, 1);
            return;
          }
          assert.equal(sent._tag === "Failure" ? String(sent.failure.message) : "sent", "sent");
          yield* send.pipe(Effect.flip);
          assert.lengthOf(peer.commands, state === "busy" ? 0 : 1);
          const record = yield* saved();
          assert.equal(record.state, "open");
          assert.lengthOf(record.queuedSends, state === "busy" ? 1 : 0);
          if (state !== "busy") return;
          // The agent finishes and falls asleep before the queue is served.
          peer.threads.set(id, {
            ...live,
            latestTurn: { ...live.latestTurn!, state: "completed", completedAt: TEST_NOW },
            session: { ...live.session!, status: "stopped", activeTurnId: null },
            sessionStop: "idle",
          });
          const remote = yield* RemoteAgents;
          const start = remote.startQueued(record, peer.threads.get(id)!);
          yield* start;
          yield* start;
          assert.lengthOf(peer.commands, 1);
        }).pipe(Effect.provide(services)),
    );
  }

for (const state of [
  "settled",
  "settled for an unknown reason",
  "settled before the home closed its request",
  "stopped",
] as const) {
  const settled = state !== "stopped";
  const closing = state.includes("closed");
  const peer = makeFakePeer({ agentTurns: true, projectPeerMessageLimits: true });
  const services = RemoteAgentsLive.pipe(
    Layer.provideMerge(
      Layer.succeed(AgentMachines, {
        ...peer.service,
        shell: (...args) =>
          peer.service.shell(...args).pipe(
            Effect.map((shell) => ({
              ...shell,
              projects: shell.projects.map((project) => ({ ...project, assistant: null })),
            })),
          ),
      }),
    ),
    Layer.provideMerge(MemoryRemoteAgentStore),
    Layer.provideMerge(EngineLayer),
  );
  it.effect(`a waiting result never blocks a new message to a ${state} linked manager`, () =>
    Effect.gen(function* () {
      const f = yield* makeFixture;
      const store = yield* RemoteAgentStore;
      const remote = yield* RemoteAgents;
      const id = ThreadId.make("linked-agent");
      const waiting = {
        messageId: `cp-remote-send:${id}:result:${encodeURIComponent("cp-push:child:request")}`,
        replyTo: COORDINATOR,
        replyPath: [COORDINATOR, id, ThreadId.make("child")],
        sender: { id: "child", title: "Helper" },
        text: "Ready for review.",
        queuedAt: TEST_NOW,
      };
      yield* store.put(
        makeRecord({
          threadId: id,
          manager: true,
          homeProjectId: PROJECT,
          creatorThreadId: COORDINATOR,
          firstMessageAccepted: true,
          firstMessageId: "initial",
          queuedSends: [waiting],
          ...(closing
            ? {
                inFlight: {
                  messageId: "cp-remote-send:linked-agent:earlier",
                  replyTo: COORDINATOR,
                  sentAt: TEST_NOW,
                  baselineTurnId: null,
                  suppressed: false,
                },
              }
            : {}),
        }),
      );
      const live = makePeerThread(id, {
        pinnedAt: TEST_NOW,
        settledAt: settled ? TEST_NOW : null,
        latestTurn: {
          turnId: TurnId.make("earlier"),
          state: "completed",
          requestedAt: TEST_NOW,
          startedAt: TEST_NOW,
          completedAt: TEST_NOW,
          assistantMessageId: null,
        },
        session: {
          threadId: id,
          status: "stopped",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: TEST_NOW,
        },
        ...(state.includes("unknown") ? {} : { sessionStop: settled ? "idle" : "requested" }),
      });
      peer.threads.set(id, live);
      yield* f.startTurn(COORDINATOR, MessageId.make("human"));
      yield* f.beginTurn(COORDINATOR, TurnId.make("assign"));
      const send = f.send(COORDINATOR, id, "Next task");
      const saved = store.get(id).pipe(Effect.map(Option.getOrThrow));
      const awake = {
        ...live,
        settledAt: null,
        sessionStop: undefined,
        session: { ...live.session!, status: "ready" as const },
      };
      if (!settled) {
        // It is refused outright, never parked behind the result.
        assert.match(String((yield* Effect.flip(send)).message), /was stopped/);
        assert.deepEqual((yield* saved).queuedSends, [waiting]);
        assert.isEmpty(peer.commands);
      } else {
        yield* send;
        if (closing) {
          // It had to queue, and still starts while the manager is settled.
          assert.isEmpty(peer.commands);
          yield* store.update(id, (record) => ({ ...record, inFlight: null }));
          yield* remote.startQueued(yield* saved, live);
        }
        assert.lengthOf(peer.commands, 1);
        assert.nestedPropertyVal(peer.commands[0], "message.text", "Next task");
        assert.deepEqual((yield* saved).queuedSends, [waiting]);
        yield* store.update(id, (record) => ({ ...record, inFlight: null }));
      }
      peer.threads.set(id, awake);
      const start = saved.pipe(Effect.flatMap((record) => remote.startQueued(record, awake)));
      yield* start;
      yield* start;
      assert.lengthOf(
        peer.commands.filter(
          (c) => c.type === "thread.turn.start" && c.message.text === "Ready for review.",
        ),
        1,
      );
      assert.isEmpty((yield* saved).queuedSends);
    }).pipe(Effect.provide(services)),
  );
}

for (const uncertain of [false, true])
  it.effect(`cp_agent_message after a failed cp_thread_send answer (uncertain: ${uncertain})`, () =>
    Effect.gen(function* () {
      const manager = ThreadId.make("linked-manager");
      const requestId = MessageId.make("cp-agent-message:coordinator:release");
      const turnId = TurnId.make("manager-wait");
      const record = makeRecord({
        manager: true,
        threadId: manager,
        homeProjectId: PROJECT,
        creatorThreadId: COORDINATOR,
      });
      let sends = 0;
      const f = yield* makeFixture.pipe(
        Effect.provide(
          Layer.mock(RemoteAgents)({
            ...localOnlyRemoteAgents,
            get: () => Effect.succeed(Option.some(record)),
            find: () => Effect.succeed([record]),
            list: () => Effect.succeed([{ record, phase: "idle" as const }]),
            verifyRevision: () => Effect.succeed(true),
            send: () =>
              Effect.gen(function* () {
                if (++sends === 1)
                  return yield* new RemoteAgentError({
                    detail: "Not delivered",
                    ...(uncertain ? {} : { turnRefused: true as const }),
                  });
                return { queued: false };
              }),
          }),
        ),
      );
      const push = agentPushId(manager, requestId);
      yield* f.startTurn(
        COORDINATOR,
        MessageId.make(push),
        {
          kind: "agent",
          threadId: manager,
          replyPath: [COORDINATOR, manager],
          linkedResult: {
            requestId,
            turnId,
            machineId: record.machineId,
            projectId: ProjectId.make(record.peerProjectId),
            recipient: COORDINATOR,
            peerCreatedAt: record.createdAt,
          },
        },
        push,
      );
      yield* f.beginTurn(COORDINATOR, TurnId.make("review"));
      yield* f.send(COORDINATOR, manager, "First option").pipe(Effect.flip);
      const retry = f.peer(COORDINATOR, manager, "First option");
      if (uncertain) {
        yield* retry.pipe(Effect.flip);
        assert.equal(sends, 1);
        return;
      }
      yield* retry;
      yield* retry.pipe(Effect.flip);
      assert.equal(sends, 2);
    }).pipe(Effect.provide(Layer.merge(RemoteAgentsLocalOnly, EngineLayer))),
  );
