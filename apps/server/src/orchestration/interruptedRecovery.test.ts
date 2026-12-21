import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationSessionStatus,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { admissionLayer } from "../agentMachines/admission.ts";
import { fixtureHost, pressuredHost, roomyHost } from "../agentMachines/testFixtures.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { formatAgentResult } from "./agentPushes.ts";
import {
  agentDeliveryStartId,
  agentCreateIds,
  agentPushId,
  agentStopId,
  resumeAssignment,
} from "./agentProtocol.ts";
import { reportAssignment } from "./assignmentReceipts.ts";
import { currentHandoffs } from "./handoffRecovery.ts";
import { recoverInterruptedAssignment, recoveryPrefix } from "./Services/OrchestrationEngine.ts";
import { ServerConfig } from "../config.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { OrchestrationEngineLive } from "./Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./Layers/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import * as ThreadBackgroundLiveness from "./ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "./ThreadPlanProgress.ts";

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
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-interrupted-recovery-" }),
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

const worker = ThreadId.make("worker");
const turn = TurnId.make("adopted");
const ids = agentCreateIds(COORDINATOR, "original");
const recoveryId = recoveryPrefix + ids.messageId;

const fixture = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  const sql = yield* SqlClient.SqlClient;
  yield* host.set(roomyHost);
  yield* engine.dispatch({
    type: "project.create",
    projectId: PROJECT,
    commandId: CommandId.make("project"),
    title: "Personal",
    workspaceRoot: "/tmp/recovery",
    createdAt: NOW,
  });
  const create = (threadId: ThreadId) =>
    engine.dispatch({
      type: "thread.create",
      commandId: CommandId.make(threadId === worker ? ids.createCommandId : "coordinator"),
      threadId,
      projectId: PROJECT,
      title: threadId,
      modelSelection: { instanceId: CODEX, model: "gpt-5-codex" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdAt: NOW,
      ...(threadId === worker ? { createdByThreadId: COORDINATOR } : {}),
    });
  yield* create(COORDINATOR);
  yield* engine.dispatch({
    type: "project.meta.update",
    commandId: CommandId.make("marker"),
    projectId: PROJECT,
    assistant: { coordinatorThreadId: COORDINATOR },
  });
  yield* create(worker);
  yield* engine.dispatch({
    type: "thread.turn.start",
    commandId: CommandId.make(ids.startCommandId),
    threadId: worker,
    message: {
      messageId: MessageId.make(ids.messageId),
      role: "user",
      text: "Review the change",
      attachments: [],
      source: { kind: "agent", threadId: COORDINATOR, replyTo: COORDINATOR, assignmentVersion: 1 },
    },
    runtimeMode: "approval-required",
    interactionMode: "default",
    createdAt: NOW,
  });
  const session = (status: OrchestrationSessionStatus) =>
    engine.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make(status),
      threadId: worker,
      session: {
        threadId: worker,
        status,
        providerName: "codex",
        providerInstanceId: CODEX,
        runtimeMode: "approval-required",
        activeTurnId: status === "running" ? turn : null,
        lastError: null,
        updatedAt: NOW,
      },
      createdAt: NOW,
    });
  yield* session("running");
  expect(
    yield* reportAssignment(sql, engine, PROJECT, worker, [], {
      requestId: ids.messageId,
      scopeVersion: 1,
      revision: 0,
      state: "accepted",
      evidence: "Review started",
    }),
  ).toBe(true);
  yield* session("interrupted");
  yield* session("ready");
  const [row] = yield* currentHandoffs(sql, [], PROJECT);
  if (!row) throw new Error("Missing assignment");
  const claim = recoverInterruptedAssignment(engine, row, turn, NOW);
  return { claim, row, engine, sql };
});

it.effect("admits only one wake and keeps the original return route without a sender", () =>
  Effect.gen(function* () {
    const { claim, row, engine, sql } = yield* fixture;
    yield* recoverInterruptedAssignment(engine, { ...row, revision: 0 }, turn, NOW).pipe(
      Effect.flip,
    );
    yield* recoverInterruptedAssignment(engine, row, "older", NOW).pipe(Effect.flip);
    yield* host.set(pressuredHost);
    yield* claim.pipe(Effect.flip);
    yield* host.set(roomyHost);
    const outcomes = yield* Effect.all([Effect.option(claim), Effect.option(claim)], {
      concurrency: 2,
    });
    expect(outcomes.filter((o) => o._tag === "Some")).toHaveLength(1);
    expect(
      yield* sql`SELECT text,json_extract(source_json,'$.threadId') AS sender,
      json_extract(source_json,'$.replyTo') AS owner FROM projection_thread_messages
      WHERE thread_id=${worker} AND message_id=${recoveryId}`,
    ).toEqual([{ text: resumeAssignment, sender: null, owner: COORDINATOR }]);
    expect(
      yield* sql`SELECT 1 FROM orchestration_events WHERE command_id=${recoveryId}
      AND event_type='thread.turn-start-requested'`,
    ).toHaveLength(1);
  }).pipe(Effect.provide(EngineLayer)),
);

for (const change of ["Stop", "result", "approval", "run", "queue", "receipt"] as const) {
  it.effect("defers a wake when admission races a new " + change, () =>
    Effect.gen(function* () {
      const { claim, sql } = yield* fixture;
      const gate = yield* host.hold();
      const pending = yield* claim.pipe(Effect.option, Effect.forkChild);
      yield* Effect.promise(() => gate.reached);
      yield* Effect.gen(function* () {
        if (change === "Stop" || change === "result") {
          const id =
            change === "Stop"
              ? agentStopId(COORDINATOR, worker, ids.messageId)
              : agentPushId(worker, ids.messageId);
          yield* sql`INSERT INTO orchestration_command_receipts
            (command_id,aggregate_kind,aggregate_id,accepted_at,result_sequence,status)
            VALUES (${id},'thread',${worker},${NOW},1,'accepted')`;
        } else if (change === "approval") {
          yield* sql`UPDATE projection_threads SET pending_approval_count=1 WHERE thread_id=${worker}`;
        } else if (change === "run") {
          yield* sql`UPDATE projection_thread_sessions SET status='running',active_turn_id='new'
            WHERE thread_id=${worker}`;
        } else if (change === "queue") {
          yield* sql`INSERT INTO projection_turns
            (thread_id,pending_message_id,state,requested_at,checkpoint_files_json)
            VALUES (${worker},'another','pending',${NOW},'[]')`;
        } else {
          yield* sql`UPDATE projection_thread_activities SET payload_json=json_set(payload_json,'$.revision',1)
            WHERE kind='agent.assignment.receipt'`;
        }
      }).pipe(Effect.ensuring(Effect.sync(gate.release)));
      expect((yield* Fiber.join(pending))._tag).toBe("None");
      expect(
        yield* sql`SELECT 1 FROM orchestration_command_receipts
        WHERE command_id=${recoveryId}`,
      ).toHaveLength(0);
    }).pipe(Effect.provide(EngineLayer)),
  );
}

for (const text of [null, "A real result"] as const) {
  it.effect("reconciles only consumed empty interruption notices: " + String(text), () =>
    Effect.gen(function* () {
      const { engine, sql, claim } = yield* fixture;
      const id = agentPushId(worker, ids.messageId);
      yield* engine.dispatch({
        type: "thread.message.user.append",
        commandId: CommandId.make(id),
        threadId: COORDINATOR,
        createdAt: NOW,
        message: {
          messageId: MessageId.make(id),
          attachments: [],
          source: { kind: "agent", threadId: worker, replyPath: [COORDINATOR, worker] },
          text: formatAgentResult({
            agentTitle: worker,
            agentThreadId: worker,
            outcome: { kind: "stopped" },
            text,
            questions: [],
          }),
        },
      });
      yield* claim.pipe(Effect.flip);
      const [push] = yield* sql<{
        text: string;
      }>`SELECT text FROM projection_thread_messages WHERE message_id=${id}`;
      yield* engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make(agentDeliveryStartId(id)),
        threadId: COORDINATOR,
        message: {
          messageId: MessageId.make(id),
          role: "user",
          text: push!.text,
          attachments: [],
          source: { kind: "agent", threadId: worker, replyPath: [COORDINATOR, worker] },
        },
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdAt: NOW,
      });
      yield* claim.pipe(Effect.flip);
      for (const status of ["running", "ready"] as const) {
        yield* engine.dispatch({
          type: "thread.session.set",
          threadId: COORDINATOR,
          commandId: CommandId.make("owner:" + status),
          session: {
            threadId: COORDINATOR,
            status,
            providerName: "codex",
            providerInstanceId: CODEX,
            runtimeMode: "approval-required",
            activeTurnId: status === "running" ? TurnId.make("consume") : null,
            lastError: null,
            updatedAt: NOW,
          },
          createdAt: NOW,
        });
      }
      if (text === null) yield* claim;
      else yield* claim.pipe(Effect.flip);
    }).pipe(Effect.provide(EngineLayer)),
  );
}
