import { expect, it } from "@effect/vitest";
import {
  AgentMachinesInput,
  AgentMachinesResult,
  type AgentMachineTurnover,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { agentPushId } from "../orchestration/agentProtocol.ts";
import { makeManagerPhaseTurnover } from "../orchestration/managerPhaseTurnover.ts";
import { turnoverForReport } from "./turnoverReport.ts";
import { agentMachinesRpcResult } from "./rpc.ts";

const completed = "2026-12-16T10:00:00.000Z";
const started = "2026-12-16T10:00:02.000Z";
const projects = [{ projectId: "project", peerProjectId: "peer" }];
const request = Schema.fromJsonString(AgentMachinesInput);
const response = Schema.fromJsonString(AgentMachinesResult);
function rpc(input: AgentMachinesInput, result: AgentMachinesResult) {
  const decoded = Schema.decodeSync(request)(Schema.encodeSync(request)(input));
  return Schema.decodeSync(response)(
    Schema.encodeSync(response)(agentMachinesRpcResult(decoded, result)),
  );
}

it.effect(
  "keeps unrelated waits and compatible completions when another thread owns a request ID, even after deletion",
  () =>
    Effect.gen(function* () {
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
      yield* sql`CREATE TABLE projection_thread_messages(message_id PRIMARY KEY,thread_id)`;
      yield* sql`CREATE TABLE projection_turns(thread_id,pending_message_id,turn_id,state,completed_at)`;
      // Explicit attempts and delivery provenance model the fields required by Activity.
      yield* sql`CREATE TABLE manager_phases(project_id DEFAULT 'project',manager_id DEFAULT 'manager',coordinator_id DEFAULT 'coordinator',
    assignment_id DEFAULT 'build',phase_id,results_json DEFAULT '[]',attempt DEFAULT 3,decision_id DEFAULT 'decision',destination_id DEFAULT 'office',
    request_id PRIMARY KEY,next_worker_id,trigger_worker_id,trigger_request_id,trigger_turn_id,trigger_completed_at,
    trigger_sequence,trigger_delivery,adopted_at,adopted_turn_id,adopted_sequence,adopted_delivery,attempt_sequence,approved_sequence DEFAULT 4,accepted DEFAULT 1,
    source_json DEFAULT '{"kind":"agent","threadId":"manager","replyTo":"manager","replyPath":["manager"]}',hold,stopped,blocker)`;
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
      yield* sql`CREATE TABLE orchestration_command_receipts(command_id,aggregate_kind,aggregate_id,status,result_sequence)`;
      for (const [id, seq] of [
        ["verify", 5],
        ["lint", 7],
      ] as const) {
        const prior = "compile-" + id;
        const push = agentPushId("first", prior);
        yield* sql`INSERT INTO projection_turns VALUES ('first',${prior},${prior},'completed',${completed})`;
        yield* sql`INSERT INTO manager_phases(phase_id,request_id,next_worker_id,attempt_sequence) VALUES (${prior},${prior},'first',${seq})`;
        yield* sql`INSERT INTO manager_phases(phase_id,request_id,next_worker_id,trigger_worker_id,trigger_request_id,trigger_turn_id,
 trigger_completed_at,trigger_sequence,trigger_delivery,accepted,attempt,blocker)
 VALUES (${id},${id},'second','first',${prior},${prior},${completed},${seq + 1},'original',0,null,'capacity controller: drain')`;
        yield* sql`INSERT INTO orchestration_command_receipts VALUES (${prior},'thread','first','accepted',${seq})`;
        yield* sql`INSERT INTO orchestration_events VALUES
 (${seq},'thread','first',${prior},'thread.turn-start-requested',${prior},json_object('threadId','first','messageId',${prior}),'{}'),
 (${seq + 1},'thread','manager',${push},'thread.message-sent',${push},json_object('threadId','manager','messageId',${push},'source',json_object('kind','agent','threadId','first','replyPath',json_array('manager','first'))),'{"delivery":"original"}')`;
      }
      const reader = makeManagerPhaseTurnover(sql, (_, requestId) => ({
        current: sample,
        inspection: {
          sample,
          scope: { ...base, workerId: "second", requestId, phaseId: requestId, attempt: 1 },
          observationId: "wait-" + requestId,
          sequence: 10,
          inspectedAt: now - 50,
          claims: [],
        },
      }));
      const report = turnoverForReport(reader, "office", projects, now);
      const initial = (yield* report) ?? [];
      const done = initial.filter((row) => row.completedAt !== undefined);
      expect(done.map((row) => row.phaseId).sort()).toEqual(["compile-lint", "compile-verify"]);
      expect(
        initial
          .filter((row) => row.state === "waiting")
          .map((row) => row.phaseId)
          .sort(),
      ).toEqual(["lint", "verify"]);
      const machine = (id: string, turnover: readonly AgentMachineTurnover[]) => ({
        id,
        status: "connected" as const,
        matchedProjectCount: 1,
        projectCount: 2,
        activity: { reportedAt: started, agents: [], turnover },
      });
      const sibling = machine("sibling", done);
      const result = (rows: readonly AgentMachineTurnover[]) => ({
        machines: [machine("office", rows), sibling],
      });
      const check = Effect.fnUntraced(function* (expected: readonly AgentMachineTurnover[]) {
        const actual = result((yield* report) ?? []);
        expect(rpc({ action: "check" }, actual)).toStrictEqual(result(done));
        expect(rpc({ action: "check", supportsPendingTurnover: false }, actual)).toStrictEqual(
          result(done),
        );
        expect(rpc({ action: "check", supportsPendingTurnover: true }, actual)).toStrictEqual(
          result(expected),
        );
      });
      yield* sql`INSERT INTO projection_threads VALUES ('other','project',null,null,null)`;
      yield* sql`INSERT INTO projection_thread_messages VALUES ('unrelated','other')`;
      yield* check(initial);
      yield* sql`INSERT INTO projection_thread_messages VALUES ('verify','other')`;
      const remaining = initial.filter((row) => row.phaseId !== "verify");
      yield* check(remaining);
      yield* sql`UPDATE projection_threads SET deleted_at=${started} WHERE thread_id='other'`;
      yield* check(remaining);
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);
