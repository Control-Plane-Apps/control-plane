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
import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { admissionLayer } from "../agentMachines/admission.ts";
import { fixtureHost, roomyHost } from "../agentMachines/testFixtures.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { agentCreateIds, agentPushId } from "./agentProtocol.ts";
import * as Completion from "./AgentCompletionReactor.ts";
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
        Layer.provideMerge(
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

export { fixture, EngineLayer, host, worker, turn, ids, recoveryId, COORDINATOR, NOW, PROJECT };
