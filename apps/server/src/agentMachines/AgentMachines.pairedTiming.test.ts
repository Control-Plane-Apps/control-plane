import * as DateTime from "effect/DateTime";
import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AgentMachinesResult,
  EnvironmentId,
  ExecutionEnvironmentDescriptor,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  HostProcessEnvironment,
  HostProcessHomeDirectory,
  HostProcessPlatform,
} from "@t3tools/shared/hostProcess";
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
import { makeManagerPhaseTurnover } from "../orchestration/managerPhaseTurnover.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import migrate from "../persistence/Migrations/067_ManagerPhases.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { AGENT_MACHINE_PROTOCOL_VERSION } from "./AgentMachineClient.ts";
import { AgentMachines, AgentMachinesLive, agentMachineSecretName } from "./AgentMachines.ts";
import { MemoryRemoteAgentStore, peerProject, TEST_NOW } from "./testFixtures.ts";
import { TurnoverReader } from "./turnoverReport.ts";

const projectId = ProjectId.make("home-project");
const coordinatorId = ThreadId.make("coordinator");
const managerId = ThreadId.make("manager");
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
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

// Inject the stored reader inputs directly. This does not exercise claim issuance or journal writes.
const at = (ms: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(Date.parse("2026-09-01T10:00:00.000Z") + ms));
const journal = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* migrate;
  yield* sql`CREATE TABLE project_move_fences(project_id TEXT PRIMARY KEY NOT NULL, move_id TEXT NOT NULL)`;
  yield* sql`CREATE TABLE projection_projects(project_id,deleted_at,assistant_json)`;
  yield* sql`INSERT INTO projection_projects VALUES (${projectId},null,'{"coordinatorThreadId":"coordinator"}')`;
  yield* sql`CREATE TABLE projection_threads(thread_id,project_id,pinned_at,deleted_at,archived_at)`;
  yield* sql`CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY,aggregate_kind,stream_id,event_id,event_type,command_id,payload_json,metadata_json)`;
  yield* sql`CREATE TABLE projection_thread_messages(message_id TEXT PRIMARY KEY)`;
  yield* sql`CREATE TABLE projection_turns(thread_id,pending_message_id,turn_id,state,completed_at)`;
  yield* sql`CREATE TABLE orchestration_command_receipts(command_id,aggregate_kind,aggregate_id,status,result_sequence)`;
  for (const id of [coordinatorId, managerId, "a", "b", "a-next", "b-next"]) {
    const creator = id === coordinatorId ? null : id === managerId ? coordinatorId : managerId;
    yield* sql`INSERT INTO projection_threads VALUES (${id},${projectId},${id === managerId ? 1 : null},null,null)`;
    yield* sql`INSERT INTO orchestration_events VALUES (null,'thread',${id},${id},'thread.created',null,json_object('createdByThreadId',${creator}),'{}')`;
  }
  const source = encode({
    kind: "agent",
    threadId: managerId,
    replyTo: managerId,
    replyPath: [managerId],
  });
  // A finishes first, B's result arrives first, then A starts before B.
  for (const [id, attempt, completion, resultSeq, adoption, startSeq] of [
    ["a", 3, 125, 10, 4321, 13],
    ["b", 7, 950, 9, 5789, 14],
  ] as const) {
    const next = id + "-next";
    const push = agentPushId(id, id);
    const done = at(completion);
    const started = at(adoption);
    for (const [worker, seq] of [
      [id, resultSeq - 2],
      [next, resultSeq + 2],
    ] as const) {
      const payload = encode({
        threadId: worker,
        messageId: worker,
        requestedAt: at(worker === id ? 0 : 2600),
      });
      yield* sql`INSERT INTO orchestration_events VALUES (${seq},'thread',${worker},${"claim-" + worker},'thread.turn-start-requested',${worker},${payload},'{}')`;
      yield* sql`INSERT INTO orchestration_command_receipts VALUES (${worker},'thread',${worker},'accepted',${seq})`;
      yield* sql`INSERT INTO manager_phases(request_id,project_id,manager_id,coordinator_id,assignment_id,phase_id,decision_id,destination_id,action,results_json,approved_sequence,next_worker_id,source_json,accepted,attempt,attempt_sequence)
        VALUES (${worker},${projectId},${managerId},${coordinatorId},${id},${worker === id ? "compile" : "verify"},${worker},'env-mini','run',${worker === id ? "[]" : encode([{ workerId: id, requestId: id, push }])},6,${worker},${source},1,${worker === id ? attempt : 1},${seq})`;
    }
    yield* sql`INSERT INTO projection_turns VALUES (${id},${id},${"turn-" + id},'completed',${done}),(${next},${next},${"turn-" + next},'running',null)`;
    const result = encode({
      threadId: managerId,
      messageId: push,
      source: { kind: "agent", threadId: id, replyPath: [managerId, id] },
    });
    const session = encode({
      threadId: next,
      session: { status: "running", activeTurnId: "turn-" + next, updatedAt: started },
    });
    yield* sql`INSERT INTO orchestration_events VALUES
      (${resultSeq},'thread',${managerId},${"result-" + id},'thread.message-sent',${push},${result},'{"delivery":"original"}'),
      (${startSeq},'thread',${next},${"start-" + id},'thread.session-set',null,${session},'{"delivery":"original"}')`;
    yield* sql`UPDATE manager_phases SET trigger_worker_id=${id},trigger_request_id=${id},trigger_turn_id=${"turn-" + id},
      trigger_completed_at=${done},trigger_sequence=${resultSeq},trigger_delivery='original',
      adopted_at=${started},adopted_sequence=${startSeq},adopted_turn_id=${"turn-" + next},adopted_delivery='original' WHERE request_id=${next}`;
  }
  return sql;
});

it.effect(
  "pairs each completion with its own native adoption across reordered results and mixed evidence",
  () =>
    Effect.gen(function* () {
      const sql = yield* journal;
      const reader = makeManagerPhaseTurnover(sql);
      yield* Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(at(10000)));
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
        const common = {
          projectId,
          owner: managerId,
          phaseId: "compile",
          duplicateReceipts: 0,
          delayedReceipts: 0,
        };
        const a = {
          ...common,
          assignmentId: "a",
          attempt: 3,
          completedAt: at(125),
          state: "started",
          startedAt: at(4321),
          elapsedMs: 4196,
        };
        const b = { ...common, assignmentId: "b", attempt: 7, completedAt: at(950) };
        const both = [a, { ...b, state: "started", startedAt: at(5789), elapsedMs: 4839 }];
        const rows = Effect.map(check, (result) =>
          result?.slice().sort((x, y) => x.assignmentId.localeCompare(y.assignmentId)),
        );
        expect(yield* rows).toEqual(both);
        // Pending adoption must not borrow A's start or use B's accepted request time.
        yield* sql`SAVEPOINT pending`;
        yield* sql`DELETE FROM orchestration_events WHERE sequence=14`;
        yield* sql`UPDATE manager_phases SET adopted_at=null,adopted_sequence=null,adopted_turn_id=null,adopted_delivery=null WHERE request_id='b-next'`;
        expect(yield* rows).toEqual([a, { ...b, state: "unknown" }]);
        yield* sql`ROLLBACK TO pending`;
        yield* sql`RELEASE pending`;
        expect(yield* rows).toEqual(both);
        yield* sql`SAVEPOINT incomplete`;
        yield* sql`DELETE FROM orchestration_command_receipts WHERE command_id='b-next'`;
        const missingReceipt = yield* rows;
        yield* sql`ROLLBACK TO incomplete`;
        yield* sql`RELEASE incomplete`;
        yield* sql`UPDATE manager_phases SET adopted_delivery=null WHERE request_id='b-next'`;
        const missingDelivery = yield* rows;
        expect({ missingReceipt, missingDelivery }).toEqual({
          missingReceipt: undefined,
          missingDelivery: undefined,
        });
      }).pipe(Effect.provide(machinesLayer(reader)));
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);
