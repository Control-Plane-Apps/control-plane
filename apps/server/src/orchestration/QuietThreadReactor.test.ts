import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { CommandId, ProjectId, ProviderInstanceId, ThreadId } from "@cp/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { TestClock } from "effect/testing";
import { MemoryRemoteAgentStore } from "../agentMachines/testFixtures.ts";
import * as ServerSettings from "../serverSettings.ts";
import { AgentCompletionReactor } from "./AgentCompletionReactor.ts";
import * as recovery from "./interruptedRecoveryFixture.ts";
import { layer, QuietThreadReactor, makeQuietChecks } from "./QuietThreadReactor.ts";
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
const BaseEngineLayer = OrchestrationEngineLive.pipe(
  Layer.provideMerge(OrchestrationProjectionSnapshotQueryLive),
  Layer.provideMerge(ThreadBackgroundLiveness.layer),
  Layer.provide(ThreadPlanProgress.layer),
  Layer.provideMerge(OrchestrationProjectionPipelineLive),
  Layer.provide(OrchestrationEventStoreLive),
  Layer.provide(OrchestrationCommandReceiptRepositoryLive),
  Layer.provide(RepositoryIdentityResolver.layer),
  Layer.provideMerge(SqlitePersistenceMemory),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "quiet-checks-" })),
  Layer.provideMerge(NodeServices.layer),
);

const NOW = "2026-09-28T12:00:00.000Z";
const PROJECT = ProjectId.make("project-personal");
const COORDINATOR = ThreadId.make("coordinator");
const CODEX = ProviderInstanceId.make("codex");

const setup = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  yield* engine.dispatch({
    type: "project.create",
    commandId: CommandId.make("project"),
    projectId: PROJECT,
    title: "Project",
    workspaceRoot: "/tmp/grant",
    createdAt: NOW,
  });
  yield* engine.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create"),
    projectId: PROJECT,
    threadId: COORDINATOR,
    title: "Coordinator",
    modelSelection: { instanceId: CODEX, model: "gpt-5-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdAt: NOW,
  });
  yield* engine.dispatch({
    type: "project.meta.update",
    commandId: CommandId.make("marker"),
    projectId: PROJECT,
    assistant: { coordinatorThreadId: COORDINATOR },
  });
  yield* engine.dispatch({
    type: "project.status.set",
    commandId: CommandId.make("status"),
    actorThreadId: COORDINATOR,
    projectId: PROJECT,
    createdAt: NOW,
    change: {
      kind: "upsert",
      id: "build",
      title: "Build",
      summary: "Review the package",
      statusKind: "in-progress",
      state: "working",
    },
  });
  return engine;
});

it.effect(
  "checks unchanged work privately across restart without touching the projected thread",
  () =>
    Effect.gen(function* () {
      yield* setup;
      const sql = yield* SqlClient.SqlClient;
      const read = Effect.gen(function* () {
        return {
          thread: yield* sql`SELECT * FROM projection_threads WHERE thread_id=${COORDINATOR}`,
          messages:
            yield* sql`SELECT * FROM projection_thread_messages WHERE thread_id=${COORDINATOR}`,
          events: yield* sql`SELECT max(sequence) AS seq FROM orchestration_events`,
        };
      });
      const before = yield* read;
      expect(before.thread).toHaveLength(1);
      const since = Date.parse(NOW);
      for (const offset of [0, 600_000]) {
        const check = yield* makeQuietChecks;
        expect(yield* check(since + offset, [])).toBe(0);
        for (const minutes of [2, 4, 6, 8]) {
          expect(yield* check(since + offset + minutes * 60_000, [])).toBe(1);
          expect(yield* read).toEqual(before);
        }
      }
    }).pipe(Effect.provide(BaseEngineLayer)),
);

it.effect("rechecks unavailable ownership at five minutes and every two minutes thereafter", () =>
  Effect.gen(function* () {
    yield* setup;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO manager_phases(request_id,project_id,manager_id,coordinator_id,assignment_id,phase_id,decision_id,destination_id,action,results_json,approved_sequence)
      VALUES ('request',${PROJECT},'missing-manager',${COORDINATOR},'build','review','decision','local','Review','[]',0)`;
    yield* sql`UPDATE manager_phases SET receipt_state='queued'`;
    yield* sql`UPDATE manager_phase_receipts SET recorded_at=${NOW}`;
    const check = yield* makeQuietChecks;
    const read = sql`SELECT updated_at FROM projection_threads WHERE thread_id=${COORDINATOR}`;
    const before = yield* read;
    const checkAt = (minute: number) => check(Date.parse(NOW) + minute * 60_000, []);
    expect(yield* checkAt(0)).toBe(0);
    expect(yield* checkAt(2)).toBe(1);
    expect(yield* checkAt(4)).toBe(1);
    expect(yield* checkAt(5)).toBe(1);
    expect(yield* checkAt(6)).toBe(0);
    expect(yield* checkAt(7)).toBe(1);
    expect(yield* checkAt(9)).toBe(1);
    expect(yield* read).toEqual(before);
    expect(yield* sql`SELECT * FROM projection_thread_messages`).toHaveLength(0);
  }).pipe(Effect.provide(BaseEngineLayer)),
);

for (const scenario of ["provider", "human Stop"] as const) {
  it.effect("runs silent assignment recovery from the registered timer after " + scenario, () =>
    Effect.gen(function* () {
      const start = Date.parse(recovery.NOW);
      yield* TestClock.setTime(start);
      const { sql } = yield* recovery.fixture(scenario);
      // Independent queued work proves that the completion queue is still connected.
      yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,model_selection_json,runtime_mode,interaction_mode,created_at,updated_at,pinned_at)
        VALUES ('manager',${recovery.PROJECT},'Manager','{"provider":"codex","model":"gpt-5"}','full-access','default',${NOW},${NOW},${NOW})`;
      yield* sql`INSERT INTO manager_phases(request_id,project_id,manager_id,coordinator_id,assignment_id,phase_id,decision_id,destination_id,action,results_json,approved_sequence,source_json)
        VALUES ('queued-request',${recovery.PROJECT},'manager',${recovery.COORDINATOR},'build','review','decision','local','Review','[]', (SELECT max(sequence) FROM orchestration_events),'{"kind":"agent","threadId":"coordinator","threadTitle":"Coordinator","replyTo":"coordinator"}')`;
      yield* sql`UPDATE manager_phases SET receipt_state='queued' WHERE request_id='queued-request'`;
      yield* sql`UPDATE manager_phase_receipts SET recorded_at=${NOW} WHERE request_id='queued-request'`;
      const posts = sql`SELECT message_id,text FROM projection_thread_messages WHERE thread_id=${recovery.COORDINATOR}`;
      const before = yield* posts;
      const starts = sql`SELECT 1 FROM orchestration_events WHERE command_id=${recovery.recoveryId} AND event_type='thread.turn-start-requested'`;
      const wakes: ProjectId[] = [];
      // Offset startup so the five-minute threshold falls between ticks.
      yield* TestClock.adjust("1 second");
      yield* Effect.gen(function* () {
        const launch = yield* QuietThreadReactor;
        yield* launch;
        yield* TestClock.adjust("299 seconds");
        expect(yield* starts).toHaveLength(0);
        expect(wakes).toEqual([]);
        yield* TestClock.adjust("1 second");
        expect(wakes).toEqual([recovery.PROJECT]);
        expect(yield* starts).toHaveLength(scenario === "provider" ? 1 : 0);
        yield* sql`UPDATE manager_phases SET hold='Review pending' WHERE request_id='queued-request'`;
        yield* TestClock.adjust("5 minutes");
        expect(yield* starts).toHaveLength(scenario === "provider" ? 1 : 0);
        expect(wakes).toEqual([recovery.PROJECT]);
        expect(yield* posts).toEqual(before);
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(AgentCompletionReactor, {
          start: () => Effect.void,
          drain: Effect.void,
          enqueueProject: (id) =>
            Effect.sync(() => {
              wakes.push(id);
            }),
        }),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(recovery.EngineLayer, ServerSettings.layerTest(), MemoryRemoteAgentStore),
      ),
    ),
  );
}
