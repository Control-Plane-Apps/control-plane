import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AgentMachinesResult,
  EnvironmentId,
  ExecutionEnvironmentDescriptor,
  OrchestrationEvent,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  HostProcessEnvironment,
  HostProcessHostname,
  HostProcessHomeDirectory,
  HostProcessPlatform,
} from "@t3tools/shared/hostProcess";
import * as NodeSqlite from "node:sqlite";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/unstable/http/HttpClient";
import * as HttpClientResponse from "effect/unstable/http/HttpClientResponse";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { agentPushId } from "../orchestration/agentProtocol.ts";
import { createManagerPhaseClaims } from "../orchestration/managerPhaseClaimSchema.ts";
import createAdmission from "../persistence/Migrations/066_AgentAdmission.ts";
import { makeAdmission } from "./admission.ts";
import { MEMORY_SHORTAGE } from "./admissionRefill.ts";
import { makeManagerPhaseTurnover } from "../orchestration/managerPhaseTurnover.ts";
import { managerPhases, recordPhaseEvent } from "../orchestration/managerPhases.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import migrate from "../persistence/Migrations/067_ManagerPhases.ts";
import phaseDemand from "../persistence/Migrations/074_AgentPhaseDemand.ts";
import linkedBacklog from "../persistence/Migrations/075_LinkedBacklog.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { AGENT_MACHINE_PROTOCOL_VERSION } from "./AgentMachineClient.ts";
import { AgentMachines, AgentMachinesLive, agentMachineSecretName } from "./AgentMachines.ts";
import { MemoryRemoteAgentStore, peerProject, TEST_NOW } from "./testFixtures.ts";
import { TurnoverReader } from "./turnoverReport.ts";

const projectId = ProjectId.make("home-project");
const coordinatorId = ThreadId.make("coordinator");
const managerId = ThreadId.make("manager");
const first = ThreadId.make("first");
const second = ThreadId.make("second");
const completed = "2026-09-01T10:00:00.000Z";
const started = "2026-09-01T10:00:02.000Z";
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);
const decodeEvent = Schema.decodeUnknownEffect(OrchestrationEvent);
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
      Layer.mock(ServerEnvironment.ServerEnvironment)({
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
                id: projectId,
                workspaceRoot: "/work/acme",
                assistant: { coordinatorThreadId: coordinatorId },
              },
            ],
          }),
      }),
    ),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-phase-consumer-" })),
    Layer.provide(NodeServices.layer),
  );

const approved = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* migrate;
  yield* linkedBacklog;
  yield* sql`CREATE TABLE orchestration_command_receipts(command_id,aggregate_kind,aggregate_id,status,result_sequence)`;
  yield* sql`CREATE TABLE project_move_fences(project_id TEXT PRIMARY KEY NOT NULL, move_id TEXT NOT NULL)`;
  yield* sql`CREATE TABLE projection_projects(project_id,deleted_at,assistant_json)`;
  yield* sql`INSERT INTO projection_projects VALUES (${projectId},null,'{"coordinatorThreadId":"coordinator"}')`;
  yield* sql`CREATE TABLE projection_threads(thread_id,project_id,pinned_at,deleted_at,archived_at)`;
  yield* sql`CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY,aggregate_kind,stream_id,event_id,event_type,command_id,payload_json,metadata_json)`;
  for (const [id, creator] of [
    [coordinatorId, null],
    [managerId, coordinatorId],
    [first, managerId],
    [second, managerId],
  ] as const) {
    yield* sql`INSERT INTO projection_threads VALUES (${id},${projectId},${id === managerId ? 1 : null},null,null)`;
    yield* sql`INSERT INTO orchestration_events VALUES (null,'thread',${id},${id},'thread.created',null,json_object('createdByThreadId',${creator}),'{}')`;
  }
  const phases = managerPhases(sql);
  const grant = {
    projectId,
    assignmentId: "build",
    coordinatorId,
    managerId,
    destinationId: "env-mini",
    action: "run",
  };
  const source = {
    kind: "agent",
    threadId: managerId,
    replyTo: managerId,
    replyPath: [managerId],
  } as const;
  const compile = yield* phases.approve({
    ...grant,
    phaseId: "compile",
    decisionId: "one",
    nextWorkerId: first,
    results: [],
  });
  if (!compile) return yield* Effect.die("compile approval failed");
  const verify = yield* phases.approve({
    ...grant,
    phaseId: "verify",
    decisionId: "two",
    nextWorkerId: second,
    results: [{ workerId: first, requestId: compile }],
  });
  if (!verify) return yield* Effect.die("verify approval failed");
  expect(yield* phases.bind(compile, projectId, first, "run", source)).toBe(true);
  expect(yield* phases.bind(verify, projectId, second, "run", source)).toBe(true);
  yield* sql`UPDATE manager_phases SET accepted=1 WHERE request_id=${compile}`;
  yield* sql`CREATE TABLE projection_thread_messages(thread_id,message_id,source_json)`;
  yield* sql`INSERT INTO projection_thread_messages VALUES (${first},${compile},${encode(source)})`;
  yield* sql`CREATE TABLE projection_turns(thread_id,pending_message_id,turn_id,state,completed_at)`;
  yield* sql`INSERT INTO projection_turns VALUES (${first},${compile},'t1','completed',${completed})`;
  return { sql, compile, verify, phases };
});

const journal = Effect.gen(function* () {
  const { sql, compile, verify } = yield* approved;
  const append = (input: unknown) =>
    Effect.gen(function* () {
      const event = yield* decodeEvent(input);
      yield* sql`INSERT INTO orchestration_events VALUES (${event.sequence},${event.aggregateKind},${event.aggregateId},${event.eventId},${event.type},${event.commandId},${encode(event.payload)},${encode(event.metadata)})`;
      yield* recordPhaseEvent(sql, event);
    });
  const base = {
    aggregateKind: "thread",
    causationEventId: null,
    correlationId: null,
    metadata: {},
  };
  const push = agentPushId(first, compile);
  yield* append({
    ...base,
    sequence: 6,
    eventId: "result",
    aggregateId: managerId,
    occurredAt: completed,
    commandId: push,
    type: "thread.message-sent",
    payload: {
      threadId: managerId,
      messageId: push,
      source: { kind: "agent", threadId: first, replyPath: [managerId, first] },
      role: "user",
      text: "done",
      turnId: null,
      streaming: false,
      createdAt: completed,
      updatedAt: completed,
    },
  });
  yield* sql`UPDATE manager_phases SET accepted=1 WHERE request_id=${verify}`;
  yield* sql`INSERT INTO projection_turns VALUES (${second},${verify},'t2','running',null)`;
  yield* append({
    ...base,
    sequence: 8,
    eventId: "adopt",
    aggregateId: second,
    occurredAt: started,
    commandId: null,
    type: "thread.session-set",
    payload: {
      threadId: second,
      session: {
        threadId: second,
        status: "running",
        providerName: null,
        lastError: null,
        activeTurnId: "t2",
        updatedAt: started,
      },
    },
  });
  expect(
    yield* sql`SELECT trigger_sequence,adopted_sequence FROM manager_phases WHERE request_id=${verify}`,
  ).toEqual([{ trigger_sequence: 6, adopted_sequence: 8 }]);
  return { sql, compile, verify };
});

it.effect(
  "checks a linked machine against recorded phases without inventing attempts or delivery",
  () =>
    Effect.gen(function* () {
      const { sql, compile, verify } = yield* journal;
      const reader = makeManagerPhaseTurnover(sql);
      yield* Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(started) + 500);
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        yield* secrets.set(
          agentMachineSecretName("env-mini"),
          new TextEncoder().encode(
            encode({ token: "peer-token", expiresAt: "2026-10-29T00:00:00.000Z" }),
          ),
        );
        const machines = yield* AgentMachines;
        const check = Effect.gen(function* () {
          const result = yield* machines.manage({ action: "check" });
          const machine = decodeResult(result).machines[0];
          expect(machine).toMatchObject({ status: "connected", matchedProjectCount: 1 });
          expect(machine?.activity).toBeDefined();
          return machine?.activity?.turnover;
        });
        expect(yield* check).toBeUndefined();
        // Synthetic controls only. The recorded events supplied neither claims nor delivery metadata.
        yield* sql`UPDATE orchestration_events SET metadata_json='{"delivery":"original"}' WHERE sequence IN (6,8)`;
        expect(yield* check).toBeUndefined();
        yield* sql`UPDATE orchestration_events SET metadata_json='{}' WHERE sequence IN (6,8)`;
        yield* sql`UPDATE manager_phases SET attempt=CASE WHEN phase_id='compile' THEN 3 ELSE 7 END`;
        expect(yield* check).toBeUndefined();
        yield* sql`UPDATE orchestration_events SET metadata_json='{"delivery":"original"}' WHERE sequence=6`;
        expect(yield* check).toBeUndefined();
        // Both accepted attempts must be backed by their own request and receipt.
        for (const [worker, request, sequence] of [
          [first, compile, 5],
          [second, verify, 7],
        ] as const) {
          yield* sql`INSERT INTO orchestration_command_receipts VALUES (${request},'thread',${worker},'accepted',${sequence})`;
          yield* sql`INSERT INTO orchestration_events VALUES (${sequence},'thread',${worker},${"claim-" + sequence},'thread.turn-start-requested',${request},
            json_object('threadId',${worker},'messageId',${request}),'{}')`;
          yield* sql`UPDATE manager_phases SET attempt_sequence=${sequence} WHERE request_id=${request}`;
        }
        yield* sql`UPDATE manager_phases SET trigger_delivery='original',adopted_delivery='stale' WHERE request_id=${verify}`;
        yield* sql`UPDATE orchestration_events SET metadata_json='{"delivery":"stale"}' WHERE sequence=8`;
        expect(yield* check).toMatchObject([{ state: "unknown", attempt: 3 }]);
        yield* sql`UPDATE manager_phases SET adopted_delivery='original' WHERE request_id=${verify}`;
        yield* sql`UPDATE orchestration_events SET metadata_json='{"delivery":"original"}' WHERE sequence=8`;
        expect(yield* check).toEqual([
          {
            projectId,
            owner: managerId,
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
        yield* sql`UPDATE orchestration_events SET metadata_json='{}' WHERE sequence=6`;
        expect(yield* check).toBeUndefined();
      }).pipe(Effect.provide(machinesLayer(reader)));
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

const triggered = Effect.gen(function* () {
  const { sql, compile, verify, phases } = yield* approved;
  const push = agentPushId(first, compile);
  // Synthetic durable receipts for the completed predecessor. The successor is unclaimed.
  const claim = (worker: ThreadId, request: string, sequence: number) =>
    Effect.gen(function* () {
      yield* sql`INSERT INTO orchestration_command_receipts VALUES (${request},'thread',${worker},'accepted',${sequence})`;
      yield* sql`INSERT INTO orchestration_events VALUES (${sequence},'thread',${worker},${"claim-" + sequence},'thread.turn-start-requested',${request},
          json_object('threadId',${worker},'messageId',${request}),'{}')`;
      yield* sql`UPDATE manager_phases SET accepted=1,attempt=1,attempt_sequence=${sequence},blocker='Awaiting manager start proof' WHERE request_id=${request}`;
    });
  yield* claim(first, compile, 5);
  yield* sql`INSERT INTO orchestration_events VALUES (6,'thread',${managerId},'result','thread.message-sent',${push},
      json_object('threadId',${managerId},'messageId',${push},'source',json_object('kind','agent','threadId',${first},'replyPath',json_array(${managerId},${first}))),'{"delivery":"original"}')`;
  yield* sql`UPDATE manager_phases SET trigger_worker_id=${first},trigger_request_id=${compile},trigger_turn_id='t1',
      trigger_completed_at=${completed},trigger_sequence=6,trigger_delivery='original' WHERE request_id=${verify}`;
  return { sql, verify, phases, claim };
});

it.effect(
  "keeps a recorded capacity wait separate from live activity until verified adoption",
  () =>
    Effect.gen(function* () {
      const { sql, verify, phases, claim } = yield* triggered;
      yield* Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(started));
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        yield* secrets.set(
          agentMachineSecretName("env-mini"),
          new TextEncoder().encode(
            encode({ token: "peer-token", expiresAt: "2026-10-29T00:00:00.000Z" }),
          ),
        );
        const machines = yield* AgentMachines;
        const check = Effect.gen(function* () {
          const result = decodeResult(yield* machines.manage({ action: "check" }));
          const activity = result.machines[0]?.activity;
          expect(activity?.agents).toEqual([]);
          expect(activity?.jobs).toBeUndefined();
          expect(activity?.reason).toBeUndefined();
          return activity?.turnover;
        });
        yield* phases.block(verify, "capacity controller: drain");
        expect(yield* check).toMatchObject([{ state: "unknown", completedAt: completed }]);
        yield* sql`UPDATE manager_phases SET trigger_delivery='stale' WHERE request_id=${verify}`;
        yield* sql`UPDATE orchestration_events SET metadata_json='{"delivery":"stale"}' WHERE sequence=6`;
        expect(yield* check).toMatchObject([{ state: "unknown" }]);
        yield* sql`UPDATE manager_phases SET trigger_delivery='original' WHERE request_id=${verify}`;
        yield* sql`UPDATE orchestration_events SET metadata_json='{"delivery":"original"}' WHERE sequence=6`;
        yield* phases.hold(verify, "review");
        expect(yield* check).toMatchObject([{ state: "waiting", reason: "hold" }]);
        yield* phases.hold(verify, null);
        const unknown = yield* check;
        expect(unknown).toMatchObject([{ state: "unknown" }]);
        expect(unknown?.[0]).not.toHaveProperty("reason");
        yield* claim(second, verify, 7);
        expect(yield* check).toEqual(unknown);
        const delayed = "2026-09-01T10:02:00.000Z";
        yield* TestClock.setTime(Date.parse(delayed));
        expect(yield* check).toEqual(unknown);
        yield* sql`INSERT INTO projection_turns VALUES (${second},${verify},'t2','running',null)`;
        yield* sql`INSERT INTO orchestration_events VALUES (8,'thread',${second},'adoption','thread.session-set',null,
        json_object('threadId',${second},'session',json_object('status','running','activeTurnId','t2','updatedAt',${delayed})),'{"delivery":"original"}')`;
        yield* sql`UPDATE manager_phases SET adopted_sequence=8,adopted_at=${delayed},adopted_turn_id='t2',adopted_delivery='original',blocker=null WHERE request_id=${verify}`;
        expect(yield* check).toMatchObject([
          { state: "started", startedAt: delayed, elapsedMs: 120000 },
        ]);
        yield* sql`UPDATE projection_threads SET archived_at=${delayed} WHERE thread_id=${managerId}`;
        expect(yield* check).toBeUndefined();
      }).pipe(Effect.provide(machinesLayer(makeManagerPhaseTurnover(sql))));
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect(
  "stops reporting a capacity wait only for the matching pending message before turn assignment",
  () =>
    Effect.gen(function* () {
      const { sql, verify, phases } = yield* triggered;
      yield* createAdmission;
      yield* phaseDemand;
      yield* createManagerPhaseClaims;
      const now = Date.parse(started);
      yield* TestClock.setTime(now);
      const fs = yield* FileSystem.FileSystem;
      const file = (yield* Path.Path).join(
        (yield* ServerConfig.ServerConfig).stateDir,
        "agent-capacity.json",
      );
      const scope = {
        projectId,
        peerProjectId: peerProject.id,
        owner: managerId,
        assignmentId: "build",
        phaseId: "verify",
        workerId: second,
        decisionId: "two",
        requestId: verify,
        destinationId: "env-mini",
        attempt: 1,
      };
      const publication = encode({
        environmentId: scope.destinationId,
        machine: "Mini",
        execution: { worker: true, manager: true, standing: false },
        boot: "boot",
        generation: "one",
        sampledAt: now,
        expiresAt: now + 5000,
        state: "admit",
        available: { bytes: 512, millicores: 500 },
        projects: { [projectId]: { bytes: 1024, millicores: 500 } },
        accounted: {},
      });
      yield* fs.writeFileString(file, publication);
      const gate = new NodeSqlite.DatabaseSync(file + ".sqlite");
      try {
        gate.exec("PRAGMA journal_mode=DELETE; CREATE TABLE authority(id PRIMARY KEY,decision)");
        gate.prepare("INSERT INTO authority VALUES(1,?)").run(publication);
      } finally {
        gate.close();
      }
      const admission = yield* makeAdmission;
      expect(yield* admission.inspectPhase(scope)).toEqual({ reason: MEMORY_SHORTAGE });
      const restarted = yield* makeAdmission;
      yield* phases.block(verify, MEMORY_SHORTAGE);
      const reader = makeManagerPhaseTurnover(sql, undefined, restarted.phaseCapacitySource);
      yield* Effect.gen(function* () {
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        yield* secrets.set(
          agentMachineSecretName(scope.destinationId),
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
          { phaseId: "compile", state: "unknown", completedAt: completed },
          { phaseId: "verify", state: "waiting", reason: "capacity", attempt: 1 },
        ]);
        yield* sql`INSERT INTO projection_turns VALUES (${second},'unrelated',null,'pending',null)`;
        expect(yield* check).toEqual(waiting);
        yield* sql`INSERT INTO projection_turns VALUES (${second},${verify},null,'pending',null)`;
        const pending = yield* check;
        expect(pending).toMatchObject([
          { phaseId: "compile", state: "unknown", completedAt: completed },
        ]);
        for (const key of ["reason", "releasedAt", "startedAt"])
          expect(pending?.[0]).not.toHaveProperty(key);
        yield* sql`DELETE FROM projection_turns WHERE pending_message_id=${verify}`;
        expect(yield* check).toEqual(waiting);
      }).pipe(Effect.provide(machinesLayer(reader)));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeSqliteClient.layerMemory(),
          Layer.succeed(HostProcessHostname, "fixture.invalid"),
          Layer.succeed(HostProcessEnvironment, {}),
          ServerConfig.layerTest(".", { prefix: "activity-admission-" }),
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(EnvironmentId.make("env-mini")),
          }),
        ).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);
