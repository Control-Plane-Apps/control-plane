import { TestClock } from "effect/testing";
import * as Deadline from "./StatusDeadlineReactor.ts";
import { makeQuietChecks } from "./QuietThreadReactor.ts";
import { ProjectionProjectRepositoryLive } from "../persistence/Layers/ProjectionProjects.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationSessionStatus,
} from "@cp/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { admissionLayer } from "../agentMachines/admission.ts";
import {
  RemoteAgentsLocalOnly,
  MemoryRemoteAgentStore,
  fixtureHost,
  pressuredHost,
  roomyHost,
} from "../agentMachines/testFixtures.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { agentCreateIds, agentPushId, agentStopId, resumeAssignment } from "./agentProtocol.ts";
import * as Completion from "./AgentCompletionReactor.ts";
import { reportAssignment } from "./assignmentReceipts.ts";
import { currentHandoffs, recoveryPrefix as handoffPrefix } from "./handoffRecovery.ts";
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

const fixture = (
  scenario:
    | "provider"
    | "human Stop"
    | "unverified interruption"
    | "substantive reply" = "provider",
  beforeDelivery: Effect.Effect<void> = Effect.void,
) =>
  Effect.gen(function* () {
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
        source: {
          kind: "agent",
          threadId: COORDINATOR,
          replyTo: COORDINATOR,
          assignmentVersion: 1,
        },
      },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdAt: NOW,
    });
    const session = (status: OrchestrationSessionStatus, threadId = worker) =>
      engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make(
          scenario === "unverified interruption" && status === "interrupted"
            ? "unknown-terminal"
            : `provider:${threadId}:thread-session-set:${status}`,
        ),
        threadId,
        session: {
          threadId,
          status,
          providerName: "codex",
          providerInstanceId: CODEX,
          runtimeMode: "approval-required",
          activeTurnId:
            status === "running" ? (threadId === worker ? turn : TurnId.make("review")) : null,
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
    if (scenario === "substantive reply") {
      const messageId = MessageId.make("reply");
      yield* engine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make("delta"),
        threadId: worker,
        turnId: turn,
        messageId,
        delta: "Review completed",
        createdAt: NOW,
      });
      yield* engine.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make("complete"),
        threadId: worker,
        turnId: turn,
        messageId,
        createdAt: NOW,
      });
    }
    if (scenario === "human Stop")
      yield* engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("human-stop"),
        threadId: worker,
        turnId: turn,
        createdAt: NOW,
      });
    yield* session("interrupted");
    yield* beforeDelivery;
    yield* session("ready");
    yield* Effect.gen(function* () {
      const reactor = yield* Completion.AgentCompletionReactor;
      yield* reactor.start();
      yield* reactor.drain;
    }).pipe(Effect.scoped, Effect.provide(Completion.layer));
    expect(
      yield* sql`SELECT 1 FROM projection_thread_messages WHERE message_id=${agentPushId(worker, ids.messageId)}
    AND thread_id=${COORDINATOR} AND text LIKE '%stopped before finishing%'`,
    ).toHaveLength(1);
    yield* session("running", COORDINATOR);
    yield* session("ready", COORDINATOR);
    const [row] = yield* currentHandoffs(sql, [], PROJECT);
    if (!row) throw new Error("Missing assignment");
    const claim = recoverInterruptedAssignment(engine, row, turn, NOW);
    return { claim, row, engine, sql };
  });

it.effect("admits only one wake and keeps the original return route without a sender", () =>
  Effect.gen(function* () {
    const { claim, row, engine, sql } = yield* fixture();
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

for (const scenario of ["human Stop", "unverified interruption", "substantive reply"] as const) {
  it.effect("does not resume after " + scenario, () =>
    Effect.gen(function* () {
      const { claim } = yield* fixture(scenario);
      yield* claim.pipe(Effect.flip);
    }).pipe(Effect.provide(EngineLayer)),
  );
}
for (const change of [
  "Stop",
  "result",
  "approval",
  "run",
  "queue",
  "receipt",
  "manager",
  "uncertain",
] as const) {
  it.effect("defers a wake when admission races a new " + change, () =>
    Effect.gen(function* () {
      const { claim, sql } = yield* fixture();
      const gate = yield* host.hold();
      const pending = yield* claim.pipe(Effect.option, Effect.forkChild);
      yield* Effect.promise(() => gate.reached);
      yield* Effect.gen(function* () {
        if (change === "result") {
          yield* sql`UPDATE projection_turns SET assistant_message_id='late' WHERE thread_id=${worker}`;
        } else if (change === "manager") {
          yield* sql`UPDATE projection_thread_sessions SET status='running',active_turn_id='acting' WHERE thread_id=${COORDINATOR}`;
        } else if (change === "uncertain") {
          yield* sql`UPDATE orchestration_command_receipts SET status='rejected' WHERE command_id=${agentPushId(worker, ids.messageId)}`;
        } else if (change === "Stop") {
          const id = agentStopId(COORDINATOR, worker, ids.messageId);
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

for (const scenario of [
  "provider",
  "human Stop",
  "substantive reply",
  "unverified interruption",
  "later instruction",
] as const) {
  it.effect("coordinates deadline sweeps and five-minute recovery for " + scenario, () =>
    Effect.gen(function* () {
      const now = Date.parse(NOW);
      yield* TestClock.setTime(now);
      const deadline = yield* Deadline.make;
      const { sql, engine } = yield* fixture(
        scenario === "later instruction" ? "provider" : scenario,
        scenario === "provider" ? deadline.sweep : Effect.void,
      );
      if (scenario === "later instruction")
        yield* engine.dispatch({
          type: "thread.message.user.append",
          commandId: CommandId.make("new-instruction"),
          threadId: COORDINATOR,
          message: {
            messageId: MessageId.make("new-instruction"),
            text: "Pause for my review",
            attachments: [],
          },
          createdAt: NOW,
        });
      const check = yield* makeQuietChecks;
      const starts = sql`SELECT 1 FROM orchestration_events WHERE command_id=${recoveryId}
      AND event_type='thread.turn-start-requested'`;
      const reviews = sql`SELECT 1 FROM projection_thread_messages WHERE thread_id=${COORDINATOR}
      AND message_id LIKE ${handoffPrefix + "%"}`;
      yield* deadline.sweep;
      yield* check(now + 299999, []);
      expect(yield* starts).toHaveLength(0);
      yield* check(now + 300000, []);
      expect(yield* starts).toHaveLength(scenario === "provider" ? 1 : 0);
      yield* deadline.sweep;
      const restarted = yield* makeQuietChecks;
      yield* restarted(now + 600000, []);
      expect(yield* starts).toHaveLength(scenario === "provider" ? 1 : 0);
      expect(yield* reviews).toHaveLength(
        scenario === "substantive reply" || scenario === "unverified interruption" ? 1 : 0,
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ProjectionProjectRepositoryLive.pipe(
          Layer.provideMerge(ServerSettings.layerTest()),
          Layer.provideMerge(RemoteAgentsLocalOnly),
          Layer.provideMerge(EngineLayer),
          Layer.provideMerge(MemoryRemoteAgentStore),
        ),
      ),
    ),
  );
}
