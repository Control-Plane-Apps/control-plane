import migrateReceipts from "../persistence/Migrations/080_ManagerPhaseReceipts.ts";
import { assert, it } from "@effect/vitest";
import { OrchestrationEvent } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import migrate, {
  upgradeManagerPhaseProvenance,
} from "../persistence/Migrations/067_ManagerPhases.ts";
import { agentPushId, MANAGER_PHASE_PREFIX } from "./agentProtocol.ts";
import type { PhaseClaim } from "./managerPhaseProvenance.ts";
import { encodePhaseValue, recordPhaseEvent } from "./managerPhases.ts";

const decodeEvent = Schema.decodeUnknownEffect(OrchestrationEvent);
const at = "2026-12-16T10:00:00.000Z";
const id = MANAGER_PHASE_PREFIX + "phase";
const push = agentPushId("first", "request");
// Claim 1 was not delivered. Claim 2 is the only one with a native start.
const secondClaim: PhaseClaim = {
  requestId: id,
  projectId: "project",
  assignmentId: "assignment",
  phaseId: "phase",
  owner: "manager",
  decisionId: "decision",
  destinationId: "office",
  attempt: 2,
};
const fixture = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* migrate;
  yield* migrateReceipts;
  yield* sql`CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY,event_id,aggregate_kind,stream_id,event_type,command_id,payload_json,metadata_json)`;
  yield* sql`CREATE TABLE orchestration_command_receipts(command_id)`;
  yield* sql`CREATE TABLE projection_threads(thread_id,project_id)`;
  yield* sql`CREATE TABLE projection_thread_messages(thread_id,message_id,source_json)`;
  yield* sql`CREATE TABLE projection_turns(thread_id,pending_message_id,turn_id,state,completed_at)`;
  yield* sql`INSERT INTO projection_threads VALUES ('first','project')`;
  yield* sql`INSERT INTO projection_thread_messages VALUES ('first','request','{"replyTo":"manager","threadId":"manager"}')`;
  yield* sql`INSERT INTO projection_turns VALUES ('first','request','one','completed',${at}),('second',${id},null,'pending',null)`;
  yield* sql`INSERT INTO manager_phases(request_id,project_id,manager_id,coordinator_id,assignment_id,phase_id,decision_id,destination_id,action,results_json,approved_sequence,next_worker_id,source_json)
    VALUES (${id},'project','manager','coordinator','assignment','phase','decision','office','test','[]',1,'second','{}')`;
  const append = (
    sequence: number,
    type: string,
    commandId: string,
    payload: { threadId: string } & Record<string, unknown>,
    metadata: object,
    claim?: PhaseClaim,
  ) =>
    Effect.gen(function* () {
      const event = yield* decodeEvent({
        sequence,
        eventId: "e" + sequence,
        aggregateKind: "thread",
        aggregateId: payload.threadId,
        type,
        occurredAt: at,
        commandId,
        causationEventId: null,
        correlationId: null,
        payload,
        metadata,
      });
      yield* sql`INSERT INTO orchestration_events VALUES (${sequence},${event.eventId},'thread',${payload.threadId},${type},${commandId},${yield* encodePhaseValue(payload)},${yield* encodePhaseValue(metadata)})`;
      yield* recordPhaseEvent(sql, event, claim);
      return event;
    });
  const result = (sequence: number, metadata: object) =>
    append(
      sequence,
      "thread.message-sent",
      push,
      {
        threadId: "manager",
        messageId: push,
        role: "user",
        text: "done",
        source: { kind: "agent", threadId: "first" },
        turnId: null,
        streaming: false,
        createdAt: at,
        updatedAt: at,
      },
      metadata,
    );
  const start = (sequence: number, claim?: PhaseClaim) =>
    append(
      sequence,
      "thread.turn-start-requested",
      id,
      { threadId: "second", messageId: id, createdAt: at },
      {},
      claim,
    );
  const adopt = (sequence: number, metadata: object) =>
    append(
      sequence,
      "thread.session-set",
      "session" + sequence,
      {
        threadId: "second",
        session: {
          threadId: "second",
          status: "running",
          activeTurnId: "two",
          lastError: null,
          providerName: null,
          updatedAt: at,
        },
      },
      metadata,
    );
  return { sql, result, start, adopt };
});

it.effect("persists claim 2 after a not-delivered first claim with only one native start", () =>
  Effect.gen(function* () {
    const { sql, result, start, adopt } = yield* fixture;
    const completion = yield* result(2, { delivery: "delayed" });
    yield* sql`UPDATE manager_phases SET accepted=1`;
    const requested = yield* start(3, secondClaim);
    yield* sql`INSERT INTO orchestration_command_receipts VALUES (${id})`;
    yield* sql`UPDATE projection_turns SET state='running',turn_id='two' WHERE thread_id='second'`;
    yield* adopt(4, { delivery: "original" });
    yield* upgradeManagerPhaseProvenance;
    yield* recordPhaseEvent(sql, completion);
    yield* recordPhaseEvent(sql, requested, { ...secondClaim, attempt: 1 });
    yield* adopt(5, { delivery: "replay" });
    assert.deepEqual(
      yield* sql`SELECT attempt,attempt_sequence,trigger_sequence,trigger_delivery,adopted_sequence,adopted_delivery FROM manager_phases`,
      [
        {
          attempt: 2,
          attempt_sequence: 3,
          trigger_sequence: 2,
          trigger_delivery: "delayed",
          // An injected original label cannot establish a live provider adoption.
          adopted_sequence: 5,
          adopted_delivery: "replay",
        },
      ],
    );
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect(
  "leaves ambiguous turns, imports, unclassified receipts and duplicate starts unavailable",
  () =>
    Effect.gen(function* () {
      const { sql, result, start, adopt } = yield* fixture;
      yield* result(2, { historyImport: true, delivery: "original" });
      yield* sql`INSERT INTO projection_turns VALUES ('first','request','other','completed',${at})`;
      yield* result(3, { delivery: "original" });
      assert.deepEqual(yield* sql`SELECT trigger_sequence FROM manager_phases`, [
        { trigger_sequence: null },
      ]);
      yield* sql`DELETE FROM projection_turns WHERE turn_id='other'`;
      yield* result(4, {});
      yield* start(5);
      yield* sql`UPDATE manager_phases SET accepted=1`;
      yield* start(6, secondClaim);
      yield* sql`UPDATE projection_turns SET state='running',turn_id='two' WHERE thread_id='second'`;
      yield* adopt(7, { delivery: "unknown" });
      assert.deepEqual(
        yield* sql`SELECT attempt,trigger_sequence,trigger_delivery,adopted_delivery FROM manager_phases`,
        [{ attempt: null, trigger_sequence: 4, trigger_delivery: null, adopted_delivery: null }],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("upgrades old 067 twice without inventing historical attempts", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE manager_phases(request_id TEXT PRIMARY KEY) STRICT`;
    yield* sql`INSERT INTO manager_phases VALUES ('old')`;
    yield* upgradeManagerPhaseProvenance;
    yield* upgradeManagerPhaseProvenance;
    assert.deepEqual(yield* sql`SELECT * FROM manager_phases`, [
      {
        request_id: "old",
        attempt: null,
        attempt_sequence: null,
        trigger_delivery: null,
        adopted_delivery: null,
      },
    ]);
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("does not promote a held or stopped result or replay a receipted request", () =>
  Effect.gen(function* () {
    const { sql, result, start } = yield* fixture;
    yield* sql`UPDATE manager_phases SET hold='paused'`;
    yield* result(2, { delivery: "stale" });
    yield* sql`UPDATE manager_phases SET hold=NULL,stopped='stopped'`;
    yield* result(3, { delivery: "replay" });
    assert.deepEqual(yield* sql`SELECT trigger_sequence FROM manager_phases`, [
      { trigger_sequence: null },
    ]);
    yield* sql`UPDATE manager_phases SET stopped=NULL,accepted=1`;
    yield* sql`INSERT INTO orchestration_command_receipts VALUES (${id})`;
    yield* start(4, secondClaim);
    assert.deepEqual(yield* sql`SELECT attempt FROM manager_phases`, [{ attempt: null }]);
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("keeps the first receipt for a request and rejects ambiguous adoptions", () =>
  Effect.gen(function* () {
    const { sql, result, start, adopt } = yield* fixture;
    yield* result(2, { delivery: "stale" });
    yield* result(3, { delivery: "replay" });
    yield* sql`UPDATE manager_phases SET accepted=1`;
    yield* start(4, secondClaim);
    yield* sql`UPDATE projection_turns SET state='running',turn_id='two' WHERE thread_id='second'`;
    yield* sql`INSERT INTO projection_turns VALUES ('second',${id},'another','running',null)`;
    yield* adopt(5, { delivery: "original" });
    assert.deepEqual(
      yield* sql`SELECT trigger_sequence,trigger_delivery,adopted_sequence FROM manager_phases`,
      [{ trigger_sequence: 2, trigger_delivery: "stale", adopted_sequence: null }],
    );
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("leaves a single start unavailable without a matching authoritative claim", () =>
  Effect.gen(function* () {
    const { sql, start } = yield* fixture;
    yield* sql`UPDATE manager_phases SET accepted=1`;
    const event = yield* start(2);
    yield* recordPhaseEvent(sql, event, { ...secondClaim, decisionId: "different" });
    yield* recordPhaseEvent(sql, event, { ...secondClaim, attempt: 0 });
    assert.deepEqual(yield* sql`SELECT attempt,attempt_sequence FROM manager_phases`, [
      { attempt: null, attempt_sequence: null },
    ]);
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);
