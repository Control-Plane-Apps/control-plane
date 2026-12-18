import { assert, expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { TurnoverReader, turnoverForReport } from "../agentMachines/turnoverReport.ts";
import { agentPushId } from "./agentProtocol.ts";
import { makeManagerPhaseTurnover } from "./managerPhaseTurnover.ts";
import { MEMORY_SHORTAGE } from "../agentMachines/admissionRefill.ts";
import { AgentLineage } from "./agentLineage.ts";
import { livePhaseDelivery } from "./managerPhaseDelivery.ts";
import { managerPhases } from "./managerPhases.ts";
import {
  AgentMachinesResult,
  ExecutionEnvironmentDescriptor,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationCommand,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import { replaceDecision } from "../../scripts/publish-agent-capacity.ts";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { AgentAdmission, admissionLayer } from "../agentMachines/admission.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { ServerConfig } from "../config.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as AgentCompletionReactor from "./AgentCompletionReactor.ts";
import { OrchestrationEngineLive } from "./Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipeline } from "./Services/ProjectionPipeline.ts";
import {
  ORCHESTRATION_PROJECTOR_NAMES,
  OrchestrationProjectionPipelineLive,
} from "./Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./Layers/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import * as ThreadBackgroundLiveness from "./ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "./ThreadPlanProgress.ts";
import {
  HostProcessEnvironment,
  HostProcessHostname,
  HostProcessHomeDirectory,
  HostProcessPlatform,
} from "@t3tools/shared/hostProcess";
import * as HttpClient from "effect/unstable/http/HttpClient";
import * as HttpClientResponse from "effect/unstable/http/HttpClientResponse";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { AGENT_MACHINE_PROTOCOL_VERSION } from "../agentMachines/AgentMachineClient.ts";
import {
  AgentMachines,
  AgentMachinesLive,
  agentMachineSecretName,
} from "../agentMachines/AgentMachines.ts";
import { MemoryRemoteAgentStore, peerProject, TEST_NOW } from "../agentMachines/testFixtures.ts";

import { issuePhaseClaim, pendingPhaseClaim } from "./managerPhaseClaim.ts";

const completed = "2026-12-16T10:00:00.000Z";
const started = "2026-12-16T10:00:02.000Z";
const projects = [{ projectId: "project", peerProjectId: "peer" }];
const report = (sql: SqlClient.SqlClient) =>
  turnoverForReport(makeManagerPhaseTurnover(sql), "office", projects, Date.parse(started) + 500);

const fixture = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE project_move_fences(project_id,move_id)`;
  yield* sql`CREATE TABLE projection_projects(project_id,deleted_at,assistant_json)`;
  yield* sql`INSERT INTO projection_projects VALUES ('project',null,'{"coordinatorThreadId":"coordinator"}')`;
  yield* sql`CREATE TABLE projection_threads(thread_id,project_id,pinned_at,deleted_at,archived_at)`;
  yield* sql`CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY,aggregate_kind,stream_id,event_id,event_type,command_id,payload_json,metadata_json)`;
  for (const [id, creator] of [
    ["coordinator", null],
    ["manager", "coordinator"],
    ["first", "manager"],
    ["second", "manager"],
  ] as const) {
    yield* sql`INSERT INTO projection_threads VALUES (${id},'project',${id === "manager" ? 1 : null},null,null)`;
    yield* sql`INSERT INTO orchestration_events VALUES (null,'thread',${id},${id},'thread.created',null,json_object('createdByThreadId',${creator}),'{}')`;
  }
  yield* sql`CREATE TABLE projection_thread_messages(message_id PRIMARY KEY)`;
  yield* sql`CREATE TABLE projection_turns(thread_id,pending_message_id,turn_id,state,completed_at)`;
  yield* sql`INSERT INTO projection_turns VALUES ('first','compile','t1','completed',${completed}),('second','verify','t2','running',null)`;
  // Explicit attempts and delivery provenance model the fields required by Activity.
  yield* sql`CREATE TABLE manager_phases(project_id DEFAULT 'project',manager_id DEFAULT 'manager',coordinator_id DEFAULT 'coordinator',
    assignment_id DEFAULT 'build',phase_id,results_json DEFAULT '[]',attempt DEFAULT 3,decision_id DEFAULT 'decision',destination_id DEFAULT 'office',
    request_id PRIMARY KEY,next_worker_id,trigger_worker_id,trigger_request_id,trigger_turn_id,trigger_completed_at,
    trigger_sequence,trigger_delivery,adopted_at,adopted_turn_id,adopted_sequence,adopted_delivery,attempt_sequence,approved_sequence DEFAULT 4,accepted DEFAULT 1,
    source_json DEFAULT '{"kind":"agent","threadId":"manager","replyTo":"manager","replyPath":["manager"]}',hold,stopped,blocker)`;
  yield* sql`INSERT INTO manager_phases(phase_id,request_id,next_worker_id,attempt_sequence) VALUES ('compile','compile','first',5)`;
  yield* sql`INSERT INTO manager_phases(phase_id,request_id,next_worker_id,trigger_worker_id,trigger_request_id,trigger_turn_id,
    trigger_completed_at,trigger_sequence,trigger_delivery,attempt_sequence,adopted_at,adopted_turn_id,adopted_sequence,adopted_delivery)
    VALUES ('verify','verify','second','first','compile','t1',${completed},6,'original',7,${started},'t2',8,'original')`;
  yield* sql`CREATE TABLE orchestration_command_receipts(command_id,aggregate_kind,aggregate_id,status,result_sequence)`;
  yield* sql`INSERT INTO orchestration_command_receipts VALUES ('compile','thread','first','accepted',5),('verify','thread','second','accepted',7)`;
  const push = agentPushId("first", "compile");
  yield* sql`INSERT INTO orchestration_events VALUES
    (5,'thread','first','claim1','thread.turn-start-requested','compile','{"threadId":"first","messageId":"compile"}','{}'),
    (7,'thread','second','claim2','thread.turn-start-requested','verify','{"threadId":"second","messageId":"verify"}','{}'),
    (6,'thread','manager','result','thread.message-sent',${push},json_object('threadId','manager','messageId',${push},'source',json_object('kind','agent','threadId','first','replyPath',json_array('manager','first'))),'{"delivery":"original"}'),
    (8,'thread','second','adoption','thread.session-set',null,json_object('threadId','second','session',json_object('status','running','activeTurnId','t2','updatedAt',${started})),'{"delivery":"original"}')`;
  return sql;
});

const check = <E>(name: string, body: (sql: SqlClient.SqlClient) => Effect.Effect<void, E>) =>
  it.effect(name, () =>
    fixture.pipe(Effect.flatMap(body), Effect.provide(NodeSqliteClient.layerMemory())),
  );

check(
  "reads one persisted worker adoption after restart without writing",
  Effect.fnUntraced(function* (sql) {
    const before = yield* sql`SELECT total_changes() AS writes`;
    const result = yield* report(sql);
    assert.deepEqual(result, [
      {
        projectId: "project",
        owner: "manager",
        assignmentId: "build",
        phaseId: "compile",
        attempt: 3,
        completedAt: completed,
        state: "started",
        startedAt: started,
        elapsedMs: 2000,
        duplicateReceipts: 0,
        delayedReceipts: 0,
      },
    ]);
    assert.deepEqual(yield* report(sql), result);
    assert.deepEqual(yield* sql`SELECT total_changes() AS writes`, before);
  }),
);

check(
  "omits missing storage and unverifiable attempts",
  Effect.fnUntraced(function* (sql) {
    yield* sql`ALTER TABLE manager_phases DROP COLUMN attempt`;
    assert.isUndefined(yield* report(sql));
    yield* sql`DROP TABLE manager_phases`;
    assert.isUndefined(yield* report(sql));
  }),
);

check(
  "never counts command acceptance, manager adoption, a different request or multiple turns",
  Effect.fnUntraced(function* (sql) {
    yield* sql`UPDATE manager_phases SET adopted_at=null,adopted_sequence=null,adopted_turn_id=null,adopted_delivery=null WHERE request_id='verify'`;
    assert.equal((yield* report(sql))?.[0]?.state, "unknown");
    yield* sql`UPDATE manager_phases SET adopted_at=${started},adopted_sequence=8,adopted_turn_id='t2',adopted_delivery='original' WHERE request_id='verify'`;
    yield* sql`UPDATE orchestration_events SET stream_id='manager' WHERE sequence=8`;
    assert.isUndefined(yield* report(sql));
    yield* sql`UPDATE orchestration_events SET stream_id='second' WHERE sequence=8`;
    yield* sql`UPDATE projection_turns SET pending_message_id='other' WHERE thread_id='second'`;
    assert.isUndefined(yield* report(sql));
    yield* sql`INSERT INTO projection_turns VALUES ('second','verify','t2','running',null),('second','verify','t3','running',null)`;
    assert.isUndefined(yield* report(sql));
    yield* sql`DELETE FROM projection_turns WHERE thread_id='second'`;
    assert.isUndefined(yield* report(sql));
  }),
);

check(
  "reports scoped waits only before acceptance and respects Stop",
  Effect.fnUntraced(function* (sql) {
    yield* sql`DELETE FROM projection_turns WHERE thread_id='second'`;
    yield* sql`DELETE FROM orchestration_events WHERE sequence>=7`;
    yield* sql`DELETE FROM orchestration_command_receipts WHERE command_id='verify'`;
    yield* sql`UPDATE manager_phases SET accepted=0,attempt=null,attempt_sequence=null,adopted_delivery=null,adopted_at=null,adopted_turn_id=null,adopted_sequence=null,blocker='Waiting for verified worker results' WHERE request_id='verify'`;
    assert.equal((yield* report(sql))?.[0]?.reason, "dependency");
    yield* sql`UPDATE manager_phases SET blocker='capacity controller: drain' WHERE request_id='verify'`;
    const sample = yield* makeManagerPhaseTurnover(sql).read({
      destinationId: "office",
      projects,
      asOf: Date.parse(started) + 500,
    });
    assert.equal(sample?.completions[0]?.wait, "capacity");
    // A blocker alone provides no current capacity observation.
    assert.equal((yield* report(sql))?.[0]?.state, "unknown");
    yield* sql`UPDATE manager_phases SET blocker='unrecognized' WHERE request_id='verify'`;
    assert.equal((yield* report(sql))?.[0]?.state, "unknown");
    yield* sql`UPDATE manager_phases SET hold='approval' WHERE request_id='verify'`;
    assert.equal((yield* report(sql))?.[0]?.reason, "hold");
    yield* sql`UPDATE manager_phases SET stopped='user' WHERE request_id='verify'`;
    assert.equal((yield* report(sql))?.[0]?.reason, "stopped");
  }),
);

check(
  "rejects cross-Project, destination and current creator mismatches",
  Effect.fnUntraced(function* (sql) {
    yield* sql`UPDATE manager_phases SET destination_id='elsewhere' WHERE request_id='compile'`;
    assert.isUndefined(yield* report(sql));
    yield* sql`UPDATE manager_phases SET destination_id='office',project_id='other' WHERE request_id='compile'`;
    assert.isUndefined(yield* report(sql));
    yield* sql`UPDATE manager_phases SET project_id='project'`;
    yield* sql`UPDATE orchestration_events SET payload_json='{"createdByThreadId":"other"}' WHERE stream_id='first'`;
    assert.isUndefined(yield* report(sql));
  }),
);

check(
  "does not promote a delayed, missing or out-of-order receipt",
  Effect.fnUntraced(function* (sql) {
    yield* sql`UPDATE orchestration_events SET metadata_json='{"delivery":"delayed"}' WHERE sequence=8`;
    yield* sql`UPDATE manager_phases SET adopted_delivery='delayed' WHERE request_id='verify'`;
    const delayed = (yield* report(sql))?.[0];
    assert.equal(delayed?.state, "unknown");
    assert.equal(delayed?.delayedReceipts, 1);
    yield* sql`UPDATE orchestration_events SET metadata_json='{}' WHERE sequence=8`;
    assert.isUndefined(yield* report(sql));
    yield* sql`UPDATE manager_phases SET adopted_delivery='original' WHERE request_id='verify'`;
    yield* sql`UPDATE manager_phases SET adopted_sequence=5 WHERE request_id='verify'`;
    assert.isUndefined(yield* report(sql));
  }),
);

check(
  "counts a duplicated completion once and rejects unrelated trigger requests",
  Effect.fnUntraced(function* (sql) {
    yield* sql`INSERT INTO manager_phases(phase_id,request_id,next_worker_id,trigger_worker_id,trigger_request_id,trigger_turn_id,
    trigger_completed_at,trigger_sequence,trigger_delivery,accepted,attempt)
    VALUES ('other','other','second','first','compile','t1',${completed},6,'original',0,null)`;
    const duplicate = yield* report(sql);
    assert.equal(duplicate?.length, 1);
    assert.equal(duplicate?.[0]?.state, "unknown");
    assert.equal(duplicate?.[0]?.duplicateReceipts, 1);
    yield* sql`UPDATE manager_phases SET trigger_request_id='unrelated' WHERE trigger_sequence=6`;
    assert.isUndefined(yield* report(sql));
  }),
);

check(
  "withholds unclassified results and recreated coordinator identities",
  Effect.fnUntraced(function* (sql) {
    yield* sql`UPDATE orchestration_events SET metadata_json='{}' WHERE sequence=6`;
    assert.isUndefined(yield* report(sql));
    yield* sql`UPDATE orchestration_events SET metadata_json='{"delivery":"original"}' WHERE sequence=6`;
    yield* sql`INSERT INTO orchestration_events VALUES (9,'thread','coordinator','replacement','thread.created',null,'{}','{}')`;
    assert.isUndefined(yield* report(sql));
  }),
);

check(
  "rejects the entire snapshot when one in-scope handoff loses proof",
  Effect.fnUntraced(function* (sql) {
    const read = () =>
      makeManagerPhaseTurnover(sql).read({
        destinationId: "office",
        projects,
        asOf: Date.parse(started),
      });
    assert.isDefined(yield* read());
    yield* sql`INSERT INTO manager_phases(phase_id,request_id,next_worker_id,trigger_worker_id,trigger_request_id,trigger_turn_id,
    trigger_completed_at,trigger_sequence,trigger_delivery,accepted,attempt)
    VALUES ('another','another','second','first','missing','t1',${completed},6,'original',0,null)`;
    assert.isUndefined(yield* read());
    yield* sql`UPDATE manager_phases SET source_json=null WHERE request_id='another'`;
    assert.isUndefined(yield* read());
    yield* sql`UPDATE manager_phases SET destination_id='elsewhere' WHERE request_id='another'`;
    assert.isDefined(yield* read());
    yield* sql`UPDATE manager_phases SET trigger_completed_at='invalid' WHERE request_id='verify'`;
    assert.isUndefined(yield* read());
  }),
);

check(
  "requires the exact claim and accepted receipt for both phases",
  Effect.fnUntraced(function* (sql) {
    for (const id of ["compile", "verify"]) {
      yield* sql`UPDATE orchestration_command_receipts SET status='rejected' WHERE command_id=${id}`;
      assert.isUndefined(yield* report(sql));
      yield* sql`UPDATE orchestration_command_receipts SET status='accepted' WHERE command_id=${id}`;
      yield* sql`UPDATE manager_phases SET attempt=0 WHERE request_id=${id}`;
      assert.isUndefined(yield* report(sql));
      yield* sql`UPDATE manager_phases SET attempt=3 WHERE request_id=${id}`;
      yield* sql`UPDATE orchestration_events SET command_id='other' WHERE command_id=${id}`;
      assert.isUndefined(yield* report(sql));
      yield* sql`UPDATE orchestration_events SET command_id=${id} WHERE command_id='other'`;
    }
    assert.isDefined(yield* report(sql));
  }),
);

check(
  "does not pass linked, peer or rerouted results through local proof",
  Effect.fnUntraced(function* (sql) {
    for (const path of [
      "$.source.linkedResult",
      "$.source.clarificationOf",
      "$.source.replyTo",
      "$.source.replyPath[0]",
      "$.source.threadId",
      "$.threadId",
    ]) {
      yield* sql`UPDATE orchestration_events SET payload_json=json_set(payload_json,${path},'other') WHERE sequence=6`;
      assert.isUndefined(yield* report(sql));
      yield* sql`UPDATE orchestration_events SET payload_json=json_object('threadId','manager','messageId',command_id,'source',json_object('kind','agent','threadId','first','replyPath',json_array('manager','first'))) WHERE sequence=6`;
    }
    assert.isDefined(yield* report(sql));
  }),
);

check(
  "requires the exact declared result and suppresses evidence across a move",
  Effect.fnUntraced(function* (sql) {
    yield* sql`UPDATE manager_phases SET results_json=json_array(json_object('workerId','first','requestId','other','push',${agentPushId("first", "compile")})) WHERE request_id='verify'`;
    assert.isUndefined(yield* report(sql));
    yield* sql`UPDATE manager_phases SET results_json=json_set(results_json,'$[0].requestId','compile') WHERE request_id='verify'`;
    assert.isDefined(yield* report(sql));
    yield* sql`INSERT INTO project_move_fences VALUES ('project','move')`;
    assert.isUndefined(yield* report(sql));
    yield* sql`DELETE FROM project_move_fences`;
    assert.isDefined(yield* report(sql));
    yield* sql`UPDATE orchestration_command_receipts SET result_sequence=8 WHERE command_id='verify'`;
    assert.isUndefined(yield* report(sql));
  }),
);

check(
  "reports the pending attempt wait and its own causal release only",
  Effect.fnUntraced(function* (sql) {
    yield* sql`DELETE FROM projection_turns WHERE thread_id='second'`;
    yield* sql`DELETE FROM orchestration_events WHERE sequence>=7`;
    yield* sql`DELETE FROM orchestration_command_receipts WHERE command_id='verify'`;
    yield* sql`UPDATE manager_phases SET accepted=0,attempt=null,attempt_sequence=null,
      adopted_at=null,adopted_turn_id=null,adopted_sequence=null,adopted_delivery=null,
      blocker='capacity controller: drain' WHERE request_id='verify'`;
    yield* sql`CREATE TABLE manager_phase_claims(request_id,attempt,project_id,assignment_id,phase_id,manager_id,decision_id,destination_id,target_id,not_delivered, PRIMARY KEY(request_id,attempt))`;
    const base = {
      projectId: "project",
      peerProjectId: "peer",
      destinationId: "office",
      assignmentId: "build",
      owner: "manager",
      decisionId: "decision",
    };
    const now = Date.parse(started);
    const sample = {
      environmentId: "office",
      boot: "boot",
      generation: "g",
      sampledAt: now - 100,
      expiresAt: now + 100,
      state: "drain" as const,
      available: { bytes: 0, millicores: 0 },
      projects: {},
      accounted: {},
    };
    const scope = {
      ...base,
      workerId: "second",
      requestId: "verify",
      phaseId: "verify",
      attempt: 1,
    };
    const reader = makeManagerPhaseTurnover(sql, () => ({
      current: sample,
      inspection: {
        sample,
        scope,
        observationId: "wait",
        sequence: 10,
        inspectedAt: now - 50,
        claims: [],
      },
      release: {
        scope,
        observationId: "wait",
        decisionId: "decision",
        receiptId: "release",
        sequence: 11,
        releasedAt: "2026-12-16T10:00:01.975Z",
      },
    }));
    const query = { destinationId: "office", projects, asOf: now };
    const result = yield* reader.read(query);
    assert.deepEqual(result?.capacityObservations, [
      {
        ...base,
        phaseId: "verify",
        attempt: 1,
        observedAt: "2026-12-16T10:00:01.950Z",
        validUntil: "2026-12-16T10:00:02.100Z",
        observationId: "wait",
        sequence: 10,
        release: {
          observationId: "wait",
          decisionId: "decision",
          receiptId: "release",
          sequence: 11,
          releasedAt: "2026-12-16T10:00:01.975Z",
        },
      },
    ]);
    assert.isUndefined((yield* makeManagerPhaseTurnover(sql).read(query))?.capacityObservations);
    yield* sql`INSERT INTO manager_phase_claims VALUES ('verify',1,'project','build','verify','manager','decision','office','second',null)`;
    const invalid = yield* reader.read(query);
    assert.isDefined(invalid);
    assert.isUndefined(invalid?.capacityObservations);
  }),
);

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const peak = 256 * 1024 ** 2;
const environmentId = EnvironmentId.make("env-mini");

const publish = (bytes: number, millicores: number) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig;
    const sampledAt = DateTime.toEpochMillis(yield* DateTime.now);
    replaceDecision(
      path.join(stateDir, "agent-capacity.json"),
      encode({
        environmentId,
        machine: "fixture",
        boot: "fixture",
        generation: "test",
        execution: { worker: true, manager: true, standing: true },
        sampledAt,
        expiresAt: sampledAt + 15_000,
        state: "admit",
        available: { bytes, millicores },
        projects: { [PROJECT]: { bytes: peak, millicores: 500 } },
        accounted: {},
      }),
    );
  });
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
    Layer.provideMerge(
      admissionLayer.pipe(
        Layer.provide(Layer.succeed(HostProcessHostname, "fixture.invalid")),
        Layer.provide(Layer.succeed(HostProcessEnvironment, {})),
        Layer.provide(
          Layer.mock(ServerEnvironment)({ getEnvironmentId: Effect.succeed(environmentId) }),
        ),
      ),
    ),
  ),
);

const NOW = "2026-09-28T12:00:00.000Z";
const PROJECT = peerProject.id;
const COORDINATOR = ThreadId.make("coordinator");
const CODEX = ProviderInstanceId.make("codex");

const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);
const decodeResult = Schema.decodeUnknownSync(AgentMachinesResult);
const shell = { snapshotSequence: 1, projects: [peerProject], threads: [], updatedAt: TEST_NOW };
const descriptor = (environmentId: string) => ({
  environmentId,
  label: "Mini",
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.0.40",
  orchestrationProtocolVersion: AGENT_MACHINE_PROTOCOL_VERSION,
  capabilities: {},
});

const machinesLayer = (reader: typeof TurnoverReader.Service) =>
  AgentMachinesLive.pipe(
    Layer.provide(Layer.succeed(TurnoverReader, reader)),
    Layer.provide(SqlitePersistenceMemory),
    Layer.provide(Layer.succeed(HostProcessPlatform, "linux")),
    Layer.provide(Layer.succeed(HostProcessEnvironment, {})),
    Layer.provide(Layer.succeed(HostProcessHomeDirectory, "/synthetic-placement/home")),
    Layer.provide(Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([]) })),
    Layer.provide(MemoryRemoteAgentStore),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request, url) => {
          const body =
            url.pathname === "/api/orchestration/shell"
              ? shell
              : url.pathname === "/.well-known/t3/environment"
                ? descriptor("env-mini")
                : null;
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, Response.json(body, { status: body ? 200 : 404 })),
          );
        }),
      ),
    ),
    Layer.provide(
      ServerSettings.layerTest({
        agentPlacement: {
          machines: {
            "env-mini": {
              label: "Mini",
              baseUrl: "http://100.101.102.103:4000",
              enabled: true,
              preference: 50,
            },
          },
        },
      }),
    ),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provide(
      Layer.mock(ServerEnvironment)({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("env-home")),
        getDescriptor: Effect.succeed(decodeDescriptor(descriptor("env-home"))),
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectionSnapshotQuery)({
        getShellSnapshot: () =>
          Effect.succeed({
            ...shell,
            projects: [
              {
                ...peerProject,
                id: PROJECT,
                workspaceRoot: "/work/acme",
                assistant: { coordinatorThreadId: COORDINATOR },
              },
            ],
          }),
      }),
    ),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-phase-consumer-" })),
    Layer.provide(NodeServices.layer),
  );

it.effect("compares linked capacity with claim eligibility across thread message collisions", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(NOW));
    const engine = yield* OrchestrationEngineService;
    const sql = yield* SqlClient.SqlClient;
    const creators = new Map<ThreadId, ThreadId>();
    let counter = 0;
    const nextId = (label: string) => `test:${label}:${++counter}`;
    const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
    const dispatch = (command: OrchestrationCommand) =>
      engine.dispatch(command).pipe(Effect.asVoid);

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
          yield* dispatch({
            type: "thread.pin",
            commandId: CommandId.make(nextId("pin")),
            threadId,
          });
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

    const phases = managerPhases(sql);
    const manager = ThreadId.make("manager");
    yield* createProject;
    yield* createThread(manager, "Owner", { pinned: true, createdBy: COORDINATOR });
    const first = ThreadId.make("first");
    const second = ThreadId.make("second");
    const other = ThreadId.make("other");
    for (const id of [first, second, other]) yield* createThread(id, id, { createdBy: manager });
    const approve = (target: ThreadId, results: { workerId: ThreadId; requestId: MessageId }[]) =>
      Effect.gen(function* () {
        const id = yield* phases.approve({
          projectId: PROJECT,
          managerId: manager,
          coordinatorId: COORDINATOR,
          assignmentId: "build",
          phaseId: target,
          decisionId: "grant-" + target,
          destinationId: environmentId,
          action: "Implement",
          results,
          nextWorkerId: target,
        });
        assert.ok(id);
        assert.isTrue(
          yield* phases.bind(id, PROJECT, target, "Implement", {
            kind: "agent",
            threadId: manager,
            threadTitle: "Owner",
            replyPath: [manager],
            replyTo: manager,
          }),
        );
        return id;
      });
    const compile = yield* approve(first, []);
    const verify = yield* approve(second, [{ workerId: first, requestId: compile }]);
    yield* publish(peak, 500);
    const events = yield* engine.subscribeDomainEvents;
    yield* withReactor((drain) =>
      Effect.gen(function* () {
        const [request] = yield* events.pipe(
          Stream.filter((e) => e.type === "thread.turn-start-requested"),
          Stream.take(1),
          Stream.runCollect,
        );
        assert.ok(request && request.type === "thread.turn-start-requested");
        assert.equal(request.payload.messageId, compile);
        const turnId = TurnId.make("compile-turn");
        const session = (running: boolean) =>
          Effect.gen(function* () {
            const eventId = EventId.make(nextId("provider"));
            const createdAt = yield* now;
            const base = {
              eventId,
              threadId: first,
              turnId,
              provider: ProviderDriverKind.make("codex"),
              providerInstanceId: CODEX,
              createdAt,
            };
            const delivery = livePhaseDelivery(
              request,
              running
                ? { ...base, type: "turn.started", payload: {} }
                : { ...base, type: "turn.completed", payload: { state: "completed" } },
            );
            assert.ok(delivery);
            yield* engine.dispatch(
              {
                type: "thread.session.set",
                commandId: CommandId.make(`provider:${eventId}:thread-session-set:live`),
                threadId: first,
                session: {
                  threadId: first,
                  status: running ? "running" : "ready",
                  providerName: "codex",
                  providerInstanceId: CODEX,
                  runtimeMode: "full-access",
                  activeTurnId: running ? turnId : null,
                  lastError: null,
                  updatedAt: createdAt,
                },
                createdAt,
              },
              { metadata: { phaseDelivery: delivery } },
            );
            yield* drain;
          });
        yield* session(true);
        yield* TestClock.adjust(100);
        const messageId = MessageId.make("compile-result");
        yield* dispatch({
          type: "thread.message.assistant.delta",
          commandId: CommandId.make("delta"),
          threadId: first,
          messageId,
          turnId,
          delta: "Done",
          createdAt: yield* now,
        });
        yield* dispatch({
          type: "thread.message.assistant.complete",
          commandId: CommandId.make("complete"),
          threadId: first,
          messageId,
          turnId,
          createdAt: yield* now,
        });
        yield* publish(peak - 1, 500);
        yield* session(false);
        const waits = (yield* AgentAdmission).refill.waits;
        assert.ok(waits);
        const projects = new Map([[PROJECT, PROJECT]]);
        const activity = waits.read(sql, environmentId, projects);
        expect(yield* activity).toEqual([
          {
            projectId: PROJECT,
            assignmentId: "build",
            phaseId: second,
            measurement: `Memory after pending demand: ${peak - 1} bytes available, ${peak} needed`,
            nextCheckAt: new Date(Date.parse(NOW) + 5000).toISOString(),
          },
        ]);
        expect(yield* waits.read(sql, "wrong", projects)).toEqual([]);
        expect(yield* waits.read(sql, environmentId, new Map())).toEqual([]);
        yield* sql`UPDATE manager_phases SET hold='Stop' WHERE request_id=${verify}`;
        expect(yield* activity).toEqual([]);
        yield* sql`UPDATE manager_phases SET hold=NULL WHERE request_id=${verify}`;
      }),
    );
    expect(
      yield* sql`SELECT trigger_delivery,blocker FROM manager_phases WHERE request_id=${verify}`,
    ).toEqual([{ trigger_delivery: "original", blocker: MEMORY_SHORTAGE }]);
    const admission = yield* AgentAdmission;
    const reader = makeManagerPhaseTurnover(sql, undefined, admission.phaseCapacitySource);
    const route = {
      requestId: verify,
      projectId: PROJECT,
      decisionId: "grant-second",
      destinationId: environmentId,
      targetId: second,
    };
    // Roll back even a successful issue so the registry and both claim paths
    // observe the same unconsumed attempt.
    const probe = Effect.gen(function* () {
      const candidate = yield* pendingPhaseClaim(sql, route);
      const issued = yield* Effect.flip(
        sql.withTransaction(
          Effect.gen(function* () {
            const value = yield* issuePhaseClaim(sql, route);
            return yield* Effect.fail({ value });
          }),
        ),
      );
      assert.ok("value" in issued);
      expect(issued.value?.claim).toEqual(candidate);
      return issued.value;
    });
    yield* Effect.gen(function* () {
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      yield* secrets.set(
        agentMachineSecretName(environmentId),
        new TextEncoder().encode(
          encode({ token: "peer-token", expiresAt: "2026-10-29T00:00:00.000Z" }),
        ),
      );
      const machines = yield* AgentMachines;
      const check = Effect.gen(function* () {
        const machine = decodeResult(yield* machines.manage({ action: "check" })).machines[0];
        expect(machine?.status).toBe("connected");
        return machine?.activity?.turnover;
      });

      const waiting = yield* check;
      expect(waiting).toMatchObject([
        { phaseId: "first", state: "unknown" },
        { phaseId: "second", state: "waiting", reason: "capacity", attempt: 1 },
      ]);
      expect(yield* probe).toMatchObject({ fresh: true });
      const append = (threadId: ThreadId, id: MessageId) =>
        dispatch({
          type: "thread.message.user.append",
          commandId: CommandId.make(nextId("append")),
          threadId,
          message: { messageId: id, text: "Review", attachments: [] },
          createdAt: NOW,
        });
      yield* append(COORDINATOR, MessageId.make("unrelated"));
      expect(yield* probe).toMatchObject({ fresh: true });
      expect(yield* check).toEqual(waiting);
      const refused = yield* Effect.flip(
        dispatch({
          type: "thread.turn.start",
          threadId: other,
          commandId: CommandId.make(nextId("start")),
          message: { messageId: verify, role: "user", text: "Review", attachments: [] },
          runtimeMode: "full-access",
          interactionMode: "default",
          createdAt: NOW,
        }),
      );
      expect(refused).toMatchObject({
        _tag: "AgentCapacityDeferred",
        detail: "Reserved manager phase request",
      });
      expect(yield* probe).toMatchObject({ fresh: true });
      // Use the actual approved ID as the message ID only. The append command
      // has its own ID and never creates a turn.
      // Mirror the bootstrap send on a newly created thread.
      const bootstrap = ThreadId.make("bootstrap");
      yield* createThread(bootstrap, "Bootstrap");
      expect(yield* check).toEqual(waiting);
      expect(yield* probe).toMatchObject({ fresh: true, claim: { attempt: 1 } });
      yield* append(bootstrap, verify);
      const occupied = Effect.gen(function* () {
        expect(yield* probe).toBeNull();
        expect(yield* check).toEqual([waiting?.[0]]);
      });
      yield* occupied;
      yield* dispatch({
        type: "thread.delete",
        commandId: CommandId.make(nextId("delete")),
        threadId: bootstrap,
      });
      // Rebuild the message projection from events after deleting its owning thread.
      yield* sql`DELETE FROM projection_thread_messages`;
      yield* sql`DELETE FROM projection_state WHERE projector=${ORCHESTRATION_PROJECTOR_NAMES.threadMessages}`;
      yield* (yield* OrchestrationProjectionPipeline).bootstrap;
      yield* occupied;
      yield* append(second, verify);
      // A direct wait reason must respect the same occupancy as sampled capacity.
      yield* sql`UPDATE manager_phases SET blocker='Waiting for verified worker results' WHERE request_id=${verify}`;
      yield* occupied;
    }).pipe(Effect.provide(machinesLayer(reader)));
  }).pipe(Effect.provide(EngineLayer)),
);
