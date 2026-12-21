import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { CommandId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { makeQuietChecks } from "./QuietThreadReactor.ts";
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
