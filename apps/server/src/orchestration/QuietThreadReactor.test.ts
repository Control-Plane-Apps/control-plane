import { QuietThreadEngine } from "../quietThreads/engine.ts";
import * as NodeSqlite from "node:sqlite";
import { QuietStore } from "../quietThreads/store.ts";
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
import {
  layer,
  QuietThreadReactor,
  makeQuietChecks,
  recoverQuietEvidence,
} from "./QuietThreadReactor.ts";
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
it.effect("recovers retained history into a fresh sidecar without rewriting events", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const db = new NodeSqlite.DatabaseSync(":memory:");
    yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));
    const receipt = {
      projectId: PROJECT,
      coordinatorThreadId: COORDINATOR,
      messageId: "early",
      statusId: "row",
      version: NOW,
      answeredAt: NOW,
      stage: "queued",
    };
    const event = {
      id: "turn:old",
      turnId: "old",
      at: NOW,
      source: "Worker",
      action: "Agent turn",
    };
    const insert = (n: number, payload: unknown, project = false) => sql`
      INSERT INTO orchestration_events (event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json)
      VALUES (${String(n)},${project ? "project" : "thread"},${project ? PROJECT : COORDINATOR},${n},
      ${project ? "project.status-updated" : "thread.meta-updated"},${NOW},'system',${JSON.stringify(payload)},'{}')`;
    yield* insert(1, { quietThread: { answerReceipts: [receipt], activity: [event] } });
    yield* insert(2, { quietThread: { answerReceipts: [{ ...receipt, stage: "confirmed" }] } });
    for (let n = 3; n < 36; n++) yield* insert(n, { quietThread: { activity: [] } });
    yield* sql`INSERT INTO projection_thread_messages(message_id,thread_id,role,text,is_streaming,created_at,updated_at)
      VALUES ('overflow',${COORDINATOR},'user','yes',0,${NOW},${NOW}),('other','another','user','yes',0,${NOW},${NOW}),('local',${COORDINATOR},'user','yes',0,${NOW},${NOW})`;
    for (const [n, id] of ["overflow", "other"].entries())
      yield* insert(
        n + 36,
        {
          statusId: "batch",
          status: {
            id: "batch",
            title: "Batch",
            state: "needs-you",
            summary: "Choose",
            updatedAt: NOW,
            decision: {
              question: "Go?",
              recommendation: "Yes",
              answerMessageId: id,
              answeredAt: NOW,
              openedAt: NOW,
              confirmedAt: NOW,
            },
          },
        },
        true,
      );
    const questions = ["other", "local"].map((answerMessageId, i) => ({
      question: "Choose?",
      recommendation: "Yes",
      openedAt: new Date(Date.parse(NOW) + i).toISOString(),
      answeredAt: NOW,
      answerMessageId,
    }));
    yield* insert(
      38,
      {
        statusId: "mixed",
        status: {
          id: "mixed",
          title: "Mixed",
          state: "needs-you",
          summary: "Choose",
          updatedAt: NOW,
          decision: questions[0],
          questions,
        },
      },
      true,
    );
    const read = sql`SELECT * FROM orchestration_events ORDER BY sequence`;
    const original = yield* read;
    for (let pass = 0; pass < 2; pass++) {
      const store = new QuietStore(db);
      yield* recoverQuietEvidence(sql, store, COORDINATOR, PROJECT);
      expect(store.activity(COORDINATOR, 0, 10)).toEqual([event]);
      expect(
        db
          .prepare(
            "SELECT message,json_extract(data,'$.stage') AS stage FROM quiet_answers ORDER BY message",
          )
          .all(),
      ).toEqual([
        { message: "early", stage: "confirmed" },
        { message: "local", stage: "received" },
        { message: "overflow", stage: "confirmed" },
      ]);
    }
    expect(yield* read).toEqual(original);
  }).pipe(
    Effect.scoped,
    Effect.provide(SqlitePersistenceMemory),
    Effect.provide(NodeServices.layer),
  ),
);

it.effect(
  "resumes bounded history pages and restores activity independently of both revisions",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const db = new NodeSqlite.DatabaseSync(":memory:");
      yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));
      const engine = new QuietThreadEngine(db);
      const base = engine.sync(COORDINATOR, {});
      const recover = () => recoverQuietEvidence(sql, new QuietStore(db), COORDINATOR, PROJECT);
      const publish = (start: number, end: number) => sql`
      WITH RECURSIVE ids(n) AS (VALUES(CAST(${start} AS INTEGER)) UNION ALL SELECT n+1 FROM ids WHERE n<${end})
      INSERT INTO orchestration_events(event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json)
      SELECT 'event'||n,'thread',${COORDINATOR},n,'thread.meta-updated',${NOW},'system',
        json_object('quietThread',json_object('revision',0,'receiptRevision',0,'activity',
          json_array(json_object('id','event'||n,'at',${NOW},'source','Worker','action','Reported')))),'{}'
      FROM ids`;
      yield* publish(1, 1);
      yield* recover();
      db.exec(`CREATE TRIGGER protect_initial BEFORE INSERT ON quiet_activity WHEN NEW.event='event1'
        BEGIN SELECT RAISE(ABORT,'replayed history from before the restore'); END`);
      yield* publish(2, 1025);
      yield* sql`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<1024)
      INSERT INTO projection_thread_messages(message_id,thread_id,role,text,is_streaming,created_at,updated_at)
      SELECT 'answer'||n,${COORDINATOR},'user','yes',0,${NOW},${NOW} FROM ids`;
      yield* sql`INSERT INTO orchestration_events(event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json)
      SELECT message_id,'project',${PROJECT},rowid,'project.status-updated',${NOW},'system',
        json_object('status',json_object('id',CASE WHEN rowid=1 THEN 'answer1024' ELSE message_id END,
          'title','Batch','state','needs-you','summary','Choose','updatedAt',${NOW},
          'decision',json_object('question','Go?','recommendation','Yes','answerMessageId',message_id,
          'answeredAt',${NOW},'openedAt',${NOW},'confirmedAt',${NOW}))),'{}'
      FROM projection_thread_messages ORDER BY rowid`;
      db.prepare(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<1024)
      INSERT INTO quiet_revisions SELECT ?,n,json_object('answerReceipts',json_array(json_object(
        'messageId','revision'||n,'coordinatorThreadId',?,'projectId',?,'statusId','row',
        'version',?,'answeredAt',?,'stage','confirmed'))) FROM ids`).run(
        COORDINATOR,
        COORDINATOR,
        PROJECT,
        NOW,
        NOW,
      );
      const projected = {
        ...base,
        activity: Array.from({ length: 200 }, (_, i) => ({
          id: "event" + (826 + i),
          at: NOW,
          source: "Worker",
          action: "Reported",
        })),
      };
      new QuietThreadEngine(db).seedEvidence(COORDINATOR, projected);
      // Interrupt each phase after one committed page. Reject any replay of
      // that page on the next run, even if INSERT OR IGNORE would hide it.
      for (const [table, column, stop, committed] of [
        ["quiet_activity", "event", "event993", "event1025"],
        ["quiet_answers", "message", "revision992", "revision1024"],
        ["quiet_answers", "message", "answer992", "answer1024"],
      ] as const) {
        db.exec(`CREATE TRIGGER interrupt BEFORE INSERT ON ${table} WHEN NEW.${column}='${stop}'
        BEGIN SELECT RAISE(ABORT,'stop at page two'); END`);
        const result = yield* Effect.exit(recover());
        expect(result._tag, stop).toBe("Failure");
        expect(db.prepare(`SELECT 1 FROM ${table} WHERE ${column}=?`).get(committed)).toBeDefined();
        db.exec(`DROP TRIGGER interrupt; CREATE TRIGGER protect_${committed} BEFORE INSERT ON ${table}
        WHEN NEW.${column}='${committed}' BEGIN SELECT RAISE(ABORT,'replayed committed page'); END`);
      }
      yield* recover();
      yield* recover();
      expect(db.prepare("SELECT count(*) AS n FROM quiet_activity").get()?.n).toBe(1025);
      expect(db.prepare("SELECT count(*) AS n FROM quiet_answers").get()?.n).toBe(2048);
      expect(
        db
          .prepare(
            "SELECT json_extract(data,'$.stage') AS stage FROM quiet_answers WHERE message='answer1'",
          )
          .get()?.stage,
      ).toBe("replaced");
    }).pipe(
      Effect.scoped,
      Effect.provide(SqlitePersistenceMemory),
      Effect.provide(NodeServices.layer),
    ),
);

it.effect("backfills an equal-revision 139 sidecar before the live receipts roll off", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const db = new NodeSqlite.DatabaseSync(":memory:");
    yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));
    const engine = new QuietThreadEngine(db);
    const old = {
      projectId: "p",
      coordinatorThreadId: "c",
      statusId: "row",
      messageId: "old",
      version: NOW,
      answeredAt: NOW,
      stage: "confirmed" as const,
    };
    engine.sync("c", {
      items: [
        { id: "row", projectId: "p", statusId: "row", kind: "risk", text: "Risk", updatedAt: NOW },
      ],
      answerReceipts: [old],
    });
    const live = { ...old, messageId: "live", stage: "queued" as const };
    const state = engine.sync("c", { answerReceipts: [live] });
    db.exec("DROP TABLE quiet_answers; DROP TABLE quiet_recovery_cursor");
    const projected = {
      ...state,
      receiptRevision: 3,
      answerReceipts: [{ ...live, stage: "delivered" as const }],
    };
    for (let i = 0; i < 2; i++) {
      const restarted = new QuietThreadEngine(db);
      restarted.seedEvidence("c", projected);
      yield* recoverQuietEvidence(sql, new QuietStore(db), "c", "p");
      restarted.reconcile("c", projected, false);
      restarted.sync("c", { answerReceipts: [] });
      const rows = db.prepare("SELECT data FROM quiet_answers ORDER BY message").all();
      expect(rows.map((row) => JSON.parse(String(row.data)))).toEqual([
        projected.answerReceipts[0],
        old,
      ]);
    }
  }).pipe(
    Effect.scoped,
    Effect.provide(SqlitePersistenceMemory),
    Effect.provide(NodeServices.layer),
  ),
);
