// @effect-diagnostics nodeBuiltinImport:off - real SQLite files for WAL and shrink checks.
import * as Fiber from "effect/Fiber";
import * as Hash from "effect/Hash";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  expandedPayloadBytes,
  expandQuietPayload,
  packQuietPayload,
} from "../quietThreads/codec.ts";
import { reclaimQuietPages } from "../quietThreads/compact.ts";
import { QuietThreadEngine } from "../quietThreads/engine.ts";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeSqliteClient from "@cp/shared/nodeSqliteClient";
import { QuietStore } from "../quietThreads/store.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  ThreadMetaUpdatedPayload,
} from "@cp/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { TestClock } from "effect/testing";
import { MemoryRemoteAgentStore } from "../agentMachines/testFixtures.ts";
import * as ServerSettings from "../serverSettings.ts";
import { AgentCompletionReactor } from "./AgentCompletionReactor.ts";
import { answerRule, PROJECT_QUESTION_START, SHOWN_ANSWER_RULE } from "./answerMarks.ts";
import * as recovery from "./interruptedRecoveryFixture.ts";
import {
  cleanQuietStorage,
  layer,
  QuietThreadReactor,
  makeQuietChecks,
  recoverQuietEvidence,
} from "./QuietThreadReactor.ts";
import { ServerConfig } from "../config.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import {
  makeSqlitePersistenceLive,
  SqlitePersistenceMemory,
} from "../persistence/Layers/Sqlite.ts";
import { OrchestrationEventStore } from "../persistence/Services/OrchestrationEventStore.ts";
import { readMovePage } from "../reach/projectMoveRead.ts";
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
          recoverWaitingStarts: () => Effect.void,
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
it.effect("shows a question from another Project without the instructions about marks", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(NOW));
    const engine = yield* setup;
    yield* Effect.gen(function* () {
      const launch = yield* QuietThreadReactor;
      yield* launch;
      yield* TestClock.adjust("1 second");
      const messageId = MessageId.make("question-1a2b3c4d");
      const text = (rule: string) =>
        `${PROJECT_QUESTION_START}Pricing". It is not from the user. ${rule}\n\nWhich layout?`;
      yield* engine.dispatch({
        type: "thread.message.user.append",
        commandId: CommandId.make("question"),
        threadId: COORDINATOR,
        message: {
          messageId,
          text: text(answerRule(messageId)),
          attachments: [],
          source: { kind: "agent", threadTitle: "Pricing", quietOrigin: true },
        },
        createdAt: NOW,
      });
      yield* TestClock.adjust("1 minute");
      const events = yield* Stream.runCollect(engine.readEvents(0, 100));
      const shown = events.flatMap((event) =>
        event.type === "thread.meta-updated" ? (event.payload.quietThread?.activity ?? []) : [],
      );
      expect(shown.at(-1)).toMatchObject({ messageId, result: text(SHOWN_ANSWER_RULE) });
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(AgentCompletionReactor, {
        recoverWaitingStarts: () => Effect.void,
        start: () => Effect.void,
        drain: Effect.void,
        enqueueProject: () => Effect.void,
      }),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(recovery.EngineLayer, ServerSettings.layerTest(), MemoryRemoteAgentStore),
    ),
  ),
);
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

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeOlder = Schema.decodeUnknownSync(ThreadMetaUpdatedPayload);

// Repeated filler would compress unrealistically well.
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
function variedText(length: number, seed: number) {
  let text = "";
  for (let i = 0; text.length < length; i++)
    text += Hash.string(seed + ":" + i).toString(36) + (i % 9 ? " " : ". ");
  return text.slice(0, length);
}

it.effect(
  "bounds busy coordinator events while retaining replay and duplicate receipts",
  () =>
    Effect.gen(function* () {
      const engine = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      const decision = {
        id: "q",
        projectId: PROJECT,
        statusId: "build",
        version: NOW,
        question: "Ship?",
        recommendation: "Wait",
        openedAt: NOW,
      };
      const history = Array.from({ length: 10 }, (_, revision) => ({
        revision,
        updatedAt: NOW,
        decisions: [decision],
        items: [
          {
            id: "i",
            projectId: PROJECT,
            statusId: "build",
            kind: "progress",
            updatedAt: NOW,
            text: variedText(1500, revision),
          },
        ],
      }));
      const state = {
        revision: 11,
        updatedAt: NOW,
        items: [],
        decisions: [decision],
        history,
        readRevision: 0,
        alertIds: [],
        activity: Array.from({ length: 200 }, (_, i) => ({
          id: String(i),
          at: NOW,
          source: "Worker",
          action: "Reported",
          result: variedText(1000, i),
        })),
        answerReceipts: [
          {
            messageId: "a",
            coordinatorThreadId: COORDINATOR,
            projectId: PROJECT,
            statusId: "other",
            version: NOW,
            answeredAt: NOW,
            stage: "confirmed" as const,
          },
        ],
      };
      const stateAt = (activeCount: number) => ({
        ...state,
        activeCount,
        activity: state.activity.map((item, i) => ({ ...item, id: String(activeCount + i) })),
      });
      const publish = (activeCount: number) =>
        engine.dispatch({
          type: "thread.quiet.publish",
          commandId: CommandId.make("busy-" + activeCount),
          threadId: COORDINATOR,
          createdAt: NOW,
          quietThread: stateAt(activeCount),
        });
      const first = yield* publish(0);
      for (let i = 1; i < 64; i++) yield* publish(i);
      expect(yield* publish(0)).toEqual(first);
      const read = (id: string) =>
        engine.dispatch({
          type: "thread.quiet.read",
          threadId: COORDINATOR,
          revision: 11,
          commandId: CommandId.make(id),
          createdAt: NOW,
        });
      const accepted = yield* read("read");
      expect(yield* read("second-device")).toEqual(accepted);
      expect(yield* read("second-device")).toEqual(accepted);
      yield* sql`INSERT INTO project_move_fences(project_id,move_id) VALUES (${PROJECT},'move')`;
      expect((yield* Effect.flip(read("fenced")))._tag).toBe("OrchestrationProjectMoveFencedError");
      yield* sql`DELETE FROM project_move_fences WHERE project_id=${PROJECT}`;
      const rows = yield* sql<{
        expanded: number;
        bytes: number;
        count: number;
      }>`SELECT sum(${sql.literal(expandedPayloadBytes)}) expanded,sum(octet_length(payload_json)) bytes,count(*) count
      FROM orchestration_events WHERE sequence>=${first.sequence} AND stream_id=${COORDINATOR} AND event_type='thread.meta-updated'`;
      const { bytes, count } = rows[0]!;
      expect(count).toBe(65);
      expect(rows[0]!.expanded).toBeGreaterThan(count * 200_000);
      expect(bytes).toBeLessThan(rows[0]!.expanded * 0.75);
      const events = yield* Stream.runCollect(engine.readEvents(first.sequence - 1, 100));
      const snapshots = events.flatMap((e) =>
        e.type === "thread.meta-updated" && e.payload.quietThread ? [e.payload.quietThread] : [],
      );
      // Every earlier state reaches clients exactly as it was published.
      expect(snapshots).toEqual([
        ...Array.from({ length: 64 }, (_, i) => stateAt(i)),
        { ...stateAt(63), readRevision: 11 },
      ]);
      expect(encodeJson(events)).not.toContain("quietThreadZstd");
      const page = yield* Stream.runCollect(
        engine.readThreadEvents({
          threadId: COORDINATOR,
          fromSequenceExclusive: first.sequence + 29,
          toSequenceInclusive: accepted.sequence,
          limit: 3,
        }),
      );
      expect(
        page.map(
          (event) => event.type === "thread.meta-updated" && event.payload.quietThread?.activeCount,
        ),
      ).toEqual([30, 31, 32]);
      // A Project move sends expanded states and sizes its pages the same way
      // as a version without packing, so either side can be older.
      const moved = yield* readMovePage(
        sql,
        engine,
        COORDINATOR,
        first.sequence - 1,
        accepted.sequence,
      );
      expect(moved).toEqual(events.slice(0, moved.length));
      expect(moved.length).toBeGreaterThan(1);
      const encoded = events.reduce((n, e) => n + Buffer.byteLength(encodeJson(e.payload)), 0);
      expect(rows[0]!.expanded).toBe(encoded);
      const db = new NodeSqlite.DatabaseSync(":memory:");
      try {
        yield* recoverQuietEvidence(sql, new QuietStore(db), COORDINATOR, PROJECT);
        expect(db.prepare("SELECT count(*) n FROM quiet_activity").get()?.n).toBe(263);
        expect(db.prepare("SELECT count(*) n FROM quiet_answers").get()?.n).toBe(1);
      } finally {
        db.close();
      }
      const projection = yield* sql<{
        state: string;
      }>`SELECT quiet_thread_json state FROM projection_threads WHERE thread_id=${COORDINATOR}`;
      expect(yield* decodeJson(projection[0]!.state)).toEqual(snapshots.at(-1));
    }).pipe(Effect.provide(BaseEngineLayer)),
  30000,
);

it("leaves unchanged quiet rounds untouched and persists deadline changes", () => {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  try {
    const store = new QuietStore(db);
    store.save("c", { revision: 1 }, null);
    const count = () => db.prepare("SELECT total_changes() n").get()!.n;
    const before = count();
    store.save("c", { revision: 1 }, null);
    expect(count()).toBe(before);
    store.save("c", { revision: 1 }, 1);
    expect(store.due(1)).toEqual(["c"]);
    store.save("c", { revision: 1 }, null);
    expect(store.due(1)).toEqual([]);
  } finally {
    db.close();
  }
});

const legacyRows = (sql: SqlClient.SqlClient, thread: string, first: number, last: number) =>
  sql`WITH RECURSIVE ids(n) AS (VALUES(${first}) UNION ALL SELECT n+1 FROM ids WHERE n<${last})
    INSERT INTO orchestration_events(event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json)
    SELECT ${thread}||n,'thread',${thread},n,'thread.meta-updated',${NOW},'system',
      json_object('title','kept','quietThread',json_object('revision',n,'padding',hex(zeroblob(2048)),'activity',
        json_array(json_object('id','event'||n,'at',${NOW},'source','Worker','action','Reported')))),'{}'
    FROM ids`;
const coordinatorRow = (sql: SqlClient.SqlClient, thread: string, project: string) =>
  sql`INSERT INTO projection_threads(thread_id,project_id,title,model_selection_json,runtime_mode,created_at,updated_at,quiet_thread_json)
    VALUES (${thread},${project},'Coordinator','{}','full-access',${NOW},${NOW},'{}')`;
const packedRows = (sql: SqlClient.SqlClient) =>
  sql<{ thread: string; full: number; packed: number }>`SELECT stream_id AS thread,
    count(json_extract(payload_json,'$.quietThread.revision')) AS full,
    count(json_extract(payload_json,'$.quietThreadZstd.data')) AS packed
    FROM orchestration_events WHERE json_valid(payload_json) GROUP BY stream_id ORDER BY stream_id`;

const memoryDatabase = SqlitePersistenceMemory.pipe(Layer.provide(NodeServices.layer));
const sidecar = Effect.map(
  Effect.acquireRelease(
    Effect.sync(() => new NodeSqlite.DatabaseSync(":memory:")),
    (db) => Effect.sync(() => db.close()),
  ),
  (db) => ({ db, store: new QuietStore(db) }),
);
const captureWarnings = (warnings: unknown[]) =>
  Logger.layer([Logger.make(({ message }) => void warnings.push(message))], {
    mergeWithExisting: false,
  });
const clean = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, store: QuietStore) {
  const cleanup = yield* Effect.forkChild(cleanQuietStorage(sql, store));
  yield* TestClock.adjust("30 seconds");
  yield* Fiber.join(cleanup);
});

it.effect("retries failed cleanup without blocking others, then recovers a lost sidecar", () => {
  const warnings: unknown[] = [];
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { db, store } = yield* sidecar;
    yield* coordinatorRow(sql, "c", PROJECT);
    yield* coordinatorRow(sql, "d", PROJECT);
    yield* legacyRows(sql, "c", 1, 35);
    yield* legacyRows(sql, "d", 1, 5);
    yield* sql`CREATE TRIGGER fail_cleanup BEFORE UPDATE ON orchestration_events WHEN OLD.stream_id='c' AND OLD.stream_version=20
      BEGIN SELECT RAISE(ABORT,'busy'); END`;
    const cleanup = yield* Effect.forkChild(cleanQuietStorage(sql, store));
    yield* TestClock.adjust("5 minutes");
    expect(yield* packedRows(sql)).toEqual([
      { thread: "c", full: 21, packed: 14 },
      { thread: "d", full: 0, packed: 5 },
    ]);
    expect(warnings).toHaveLength(1);
    yield* sql`DROP TRIGGER fail_cleanup`;
    yield* TestClock.adjust("90 seconds");
    yield* Fiber.join(cleanup);
    expect((yield* packedRows(sql))[0]).toEqual({ thread: "c", full: 0, packed: 35 });

    // A version without packing can run in between and leave newer full copies.
    yield* legacyRows(sql, "c", 36, 38);
    const damagedFull = '{"private":"' + "x".repeat(2000);
    yield* sql`UPDATE orchestration_events SET payload_json=${damagedFull} WHERE stream_id='c' AND stream_version=38`;
    yield* sql`UPDATE orchestration_events SET payload_json='{"quietThreadZstd":{"data":"bad","bytes":1}}' WHERE stream_id='c' AND stream_version=5`;
    const damaged = (yield* sql<{ sequence: number }>`SELECT sequence FROM orchestration_events
      WHERE stream_id='c' AND stream_version IN (38,5) ORDER BY sequence DESC`).map(
      (row) => row.sequence,
    );
    warnings.length = 0;
    yield* clean(sql, store);
    yield* clean(sql, store);
    expect((yield* packedRows(sql))[0]).toEqual({ thread: "c", full: 0, packed: 37 });
    expect(warnings).toEqual([["Quiet cleanup skipped damaged events", [damaged[0]]]]);

    db.exec("DELETE FROM quiet_activity; DELETE FROM quiet_recovery_cursor");
    // History imported by a Project move wraps the original event.
    yield* sql`UPDATE orchestration_events SET event_type='thread.history-restored',
      payload_json=json_object('event',json_object('type','thread.meta-updated','payload',
        json_object('quietThread',json_object('activity',json_array(json_object('id','imported'))))))
      WHERE stream_id='c' AND stream_version=1`;
    warnings.length = 0;
    yield* recoverQuietEvidence(sql, store, "c", PROJECT);
    yield* recoverQuietEvidence(sql, store, "c", PROJECT);
    expect(store.activity("c", 0, 100)).toHaveLength(36);
    expect(store.activity("c", 0, 100)).toContainEqual({ id: "imported" });
    expect(warnings).toEqual([["Quiet recovery skipped damaged events", damaged]]);
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(memoryDatabase, captureWarnings(warnings))));
});

for (const progress of ["finished", "partial"] as const)
  it.effect(`packs full copies restored by a rollback over ${progress} cleanup`, () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { store } = yield* sidecar;
      yield* coordinatorRow(sql, "c", PROJECT);
      yield* legacyRows(sql, "c", 1, 18);
      if (progress === "partial")
        yield* sql`CREATE TRIGGER fail_cleanup BEFORE UPDATE ON orchestration_events WHEN OLD.stream_version=8
          BEGIN SELECT RAISE(ABORT,'stopped'); END`;
      const cleanup = yield* Effect.forkChild(cleanQuietStorage(sql, store));
      yield* TestClock.adjust("30 seconds");
      yield* Fiber.interrupt(cleanup);
      expect((yield* packedRows(sql))[0]?.packed).toBe(progress === "partial" ? 10 : 18);
      yield* sql`DROP TRIGGER IF EXISTS fail_cleanup`;
      // The database returns to full copies while the sidecar keeps its cursor.
      yield* sql`DELETE FROM orchestration_events`;
      yield* sql`DELETE FROM sqlite_sequence WHERE name='orchestration_events'`;
      yield* legacyRows(sql, "c", 1, 24);
      yield* clean(sql, store);
      expect(yield* packedRows(sql)).toEqual([{ thread: "c", full: 0, packed: 24 }]);
      const changes = sql<{ n: number }>`SELECT total_changes() n`;
      const before = yield* changes;
      yield* clean(sql, store);
      expect(yield* changes).toEqual(before);
    }).pipe(Effect.scoped, Effect.provide(memoryDatabase)),
  );

it.effect("writes far less to the WAL for each update than a full copy", () =>
  Effect.gen(function* () {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "quiet-wal-"));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => NodeFS.rmSync(directory, { recursive: true })),
    );
    const filename = NodePath.join(directory, "state.sqlite");
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const events = yield* OrchestrationEventStore;
      yield* sql`PRAGMA wal_autocheckpoint=0`;
      const walSize = () => NodeFS.statSync(filename + "-wal").size;
      const payloadAt = (n: number) => ({
        threadId: COORDINATOR,
        updatedAt: NOW,
        quietThread: {
          revision: 1,
          updatedAt: NOW,
          items: [],
          decisions: [],
          activity: Array.from({ length: 200 }, (_, i) => ({
            id: String(n + i),
            at: NOW,
            source: "Worker",
            action: "Reported",
            result: variedText(1000, n + i),
          })),
          activeCount: n,
          readRevision: 0,
          alertIds: [],
          history: [],
        },
      });
      const updates = 10;
      const start = walSize();
      for (let n = 0; n < updates; n++)
        yield* events.append({
          type: "thread.meta-updated",
          eventId: EventId.make("wal-" + n),
          aggregateKind: "thread",
          aggregateId: COORDINATOR,
          occurredAt: NOW,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          payload: payloadAt(n),
        });
      const packed = walSize() - start;
      for (let n = 0; n < updates; n++)
        yield* sql`INSERT INTO orchestration_events(event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json)
          VALUES (${"full-" + n},'thread','full',${n},'thread.meta-updated',${NOW},'system',${encodeJson(payloadAt(n))},'{}')`;
      const full = walSize() - start - packed;
      expect(full / updates).toBeGreaterThan(200_000);
      expect(packed).toBeGreaterThan(0);
      expect(packed).toBeLessThan(full * 0.65);
    }).pipe(
      Effect.provide(
        OrchestrationEventStoreLive.pipe(
          Layer.provideMerge(makeSqlitePersistenceLive(filename)),
          Layer.provide(NodeServices.layer),
        ),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect("leaves a moving Project untouched until its move ends without delaying others", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const db = new NodeSqlite.DatabaseSync(":memory:");
    yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));
    yield* coordinatorRow(sql, "a", "moving");
    yield* coordinatorRow(sql, "b", "settled");
    yield* legacyRows(sql, "a", 1, 6);
    yield* legacyRows(sql, "b", 1, 6);
    yield* sql`INSERT INTO project_move_fences(project_id,move_id) VALUES ('moving','move')`;
    const cleanup = yield* Effect.forkChild(cleanQuietStorage(sql, new QuietStore(db)));
    yield* TestClock.adjust("30 seconds");
    expect(yield* packedRows(sql)).toEqual([
      { thread: "a", full: 6, packed: 0 },
      { thread: "b", full: 0, packed: 6 },
    ]);
    yield* sql`DELETE FROM project_move_fences`;
    yield* TestClock.adjust("2 minutes");
    yield* Fiber.join(cleanup);
    expect((yield* packedRows(sql))[0]).toEqual({ thread: "a", full: 0, packed: 6 });
  }).pipe(
    Effect.scoped,
    Effect.provide(SqlitePersistenceMemory.pipe(Layer.provide(NodeServices.layer))),
  ),
);

it.effect("stops at a fence that appears during cleanup and resumes after it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { store } = yield* sidecar;
    yield* coordinatorRow(sql, "a", "moving");
    yield* coordinatorRow(sql, "b", "settled");
    yield* legacyRows(sql, "a", 1, 12);
    yield* legacyRows(sql, "b", 1, 6);
    const cleanup = yield* Effect.forkChild(cleanQuietStorage(sql, store));
    // Cleanup pauses for 10 ms after each page of two rows.
    yield* TestClock.adjust("15 millis");
    yield* sql`INSERT INTO project_move_fences(project_id,move_id) VALUES ('moving','move')`;
    yield* TestClock.adjust("5 minutes");
    expect(yield* packedRows(sql)).toEqual([
      { thread: "a", full: 8, packed: 4 },
      { thread: "b", full: 0, packed: 6 },
    ]);
    yield* sql`DELETE FROM project_move_fences`;
    yield* TestClock.adjust("90 seconds");
    yield* Fiber.join(cleanup);
    expect((yield* packedRows(sql))[0]).toEqual({ thread: "a", full: 0, packed: 12 });
  }).pipe(Effect.scoped, Effect.provide(memoryDatabase)),
);

it.live("finishes shrinking the file after an interrupted attempt", () =>
  Effect.gen(function* () {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "quiet-shrink-"));
    const filename = NodePath.join(directory, "state.sqlite");
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => NodeFS.rmSync(directory, { recursive: true })),
    );
    const seed = new NodeSqlite.DatabaseSync(filename);
    seed.exec(`PRAGMA auto_vacuum=INCREMENTAL; CREATE TABLE filler(data);
      WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<40)
      INSERT INTO filler SELECT zeroblob(262144) FROM ids; DELETE FROM filler`);
    seed.close();
    const before = NodeFS.statSync(filename).size;
    const free = Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql<{ freelist_count: number }>`PRAGMA freelist_count`.pipe(
        Effect.map((rows) => rows[0]!.freelist_count),
      ),
    );
    const connection = NodeSqliteClient.layer({ filename });
    const remaining = yield* Effect.gen(function* () {
      const shrink = yield* Effect.forkChild(reclaimQuietPages(yield* SqlClient.SqlClient), {
        startImmediately: true,
      });
      yield* Fiber.interrupt(shrink);
      return yield* free;
    }).pipe(Effect.provide(connection));
    expect(remaining).toBeGreaterThan(0);
    yield* Effect.gen(function* () {
      yield* reclaimQuietPages(yield* SqlClient.SqlClient);
      expect(yield* free).toBe(0);
    }).pipe(Effect.provide(connection));
    expect(NodeFS.statSync(filename).size).toBeLessThan(before / 10);
  }).pipe(Effect.scoped),
);

it("reads as an ordinary metadata update on versions without packing", () => {
  const event = {
    threadId: "c",
    updatedAt: NOW,
    quietThread: {
      revision: 1,
      updatedAt: NOW,
      items: [],
      decisions: [],
      activity: [{ id: "a", at: NOW, source: "Worker", action: variedText(3000, 1) }],
      activeCount: 0,
      readRevision: 0,
      alertIds: [],
      history: [],
    },
  };
  const packed = packQuietPayload(event);
  // 0.0.141 decodes the stored row directly, without expanding it first.
  const older = decodeOlder(packed);
  expect(older).toEqual({ threadId: "c", updatedAt: NOW });
  expect(expandQuietPayload(packed)).toEqual(event);
  expect(expandQuietPayload({ ...packed, quietThreadZstd: { data: "bad", bytes: 1 } })).toBeNull();
});
