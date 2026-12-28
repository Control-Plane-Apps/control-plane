import { EventId, MessageId, ThreadId, TurnId } from "@cp/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";

import { answerClaim } from "../../../orchestration/managedClarification.ts";
import { SqlitePersistenceMemory } from "../../../persistence/Layers/Sqlite.ts";
import {
  claimedAnswerReceipt,
  claimedCommandId,
  claimedMessageId,
  INSTRUCTION_RATE_LIMIT,
  instructionWindow,
  PLACED_CLAIM_KIND,
} from "./instructionWindow.ts";

const SENDER = ThreadId.make("coordinator");
const TARGET = ThreadId.make("agent");
const ACTIVE = TurnId.make("t3000");
const NOW = "2026-09-28T12:00:00.000Z";
const HOUR_AGO = "2026-09-28T11:00:00.000Z";

const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const read = (sql: SqlClient.SqlClient, key = "key") =>
  instructionWindow(sql, SENDER, TARGET, ACTIVE, key, HOUR_AGO);

/** A coordinator 3,000 turns in, whose current turn a user message started. */
const coordinator = Effect.fn(function* (sql: SqlClient.SqlClient) {
  yield* sql`INSERT INTO projection_thread_sessions(thread_id,status,active_turn_id,updated_at)
    VALUES (${SENDER},'running',${ACTIVE},${NOW})`;
  yield* sql`INSERT INTO projection_turns(thread_id,turn_id,pending_message_id,state,requested_at,checkpoint_files_json)
    WITH RECURSIVE history(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM history WHERE n<3001)
    SELECT ${SENDER}, 't'||n, 'm'||n, CASE WHEN n=3000 THEN 'running' ELSE 'completed' END,
      ${NOW}, '[]' FROM history`;
  yield* sql`INSERT INTO projection_thread_messages(message_id,thread_id,role,text,is_streaming,created_at,updated_at)
    SELECT pending_message_id,thread_id,'user','',0,${NOW},${NOW} FROM projection_turns`;
});

const claims = (sql: SqlClient.SqlClient, count: number) =>
  sql`INSERT INTO projection_thread_activities(activity_id,thread_id,tone,kind,summary,payload_json,created_at)
    WITH RECURSIVE claims(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM claims WHERE n<${count})
    SELECT 'claim'||n,${SENDER},'info','agent-instruction.claim','',
      json_object('target',${TARGET},'reset','m3000','key',CASE WHEN n=1 THEN 'key' ELSE n END,
        'parent','question'||n),${NOW} FROM claims`;

const receipt = (sql: SqlClient.SqlClient, id: string, status = "accepted") =>
  sql`INSERT INTO orchestration_command_receipts(command_id,aggregate_kind,aggregate_id,accepted_at,result_sequence,status)
    VALUES (${id},'thread',${SENDER},${NOW},1,${status})`;

it.effect("resolves instruction resets without scanning history for each message", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* coordinator(sql);
    const plan = yield* sql<{ detail: string }>`EXPLAIN QUERY PLAN ${read(sql)}`;
    const steps = plan.map((row) => row.detail).join("\n");
    expect(steps).toMatch(
      /SEARCH a .*thread_id=\? AND kind=\?.*\nSEARCH t .*thread_id=\? AND turn_id=\?/,
    );
    expect(steps).toContain("idx_projection_thread_activities_thread_kind");
    // Claims, their messages and the target's requests are short lists built once.
    // Nothing reads a stored table from end to end, or indexes one to avoid it.
    expect(steps).not.toMatch(
      /SCAN ([amrst]\b|refused|projection|orch)|SEARCH ([amrst]|refused) USING AUTOMATIC/,
    );
    expect((yield* read(sql))[0]).toMatchObject({ reset: "m3000", last: null });
    yield* claims(sql, INSTRUCTION_RATE_LIMIT);
    expect((yield* read(sql))[0]).toMatchObject({
      last: `claim${INSTRUCTION_RATE_LIMIT}`,
      unfinished: INSTRUCTION_RATE_LIMIT,
      recent: INSTRUCTION_RATE_LIMIT,
      rateSlot: NOW,
      duplicate: 1,
    });
    // One that may have arrived has only this record, so the same words stay refused.
    yield* receipt(
      sql,
      `cp-queued-failed:cp-send:${TARGET}:managed-v2:cp-managed-send:instruction-claim1`,
    );
    expect((yield* read(sql))[0]).toMatchObject({ recent: INSTRUCTION_RATE_LIMIT, duplicate: 1 });
    // One that provably did not arrive can go out again.
    yield* receipt(sql, "cp-instruction-refused:claim1");
    expect((yield* read(sql))[0]).toMatchObject({
      last: `claim${INSTRUCTION_RATE_LIMIT}`,
      unfinished: INSTRUCTION_RATE_LIMIT - 1,
      recent: INSTRUCTION_RATE_LIMIT - 1,
      rateSlot: null,
      duplicate: 0,
    });
    yield* sql`INSERT INTO projection_thread_messages(message_id,thread_id,role,text,is_streaming,created_at,updated_at)
      VALUES ('cp-status:id:answer',${SENDER},'user','',0,${NOW},${NOW})`;
    expect((yield* read(sql))[0]?.reset).toBe("m3000");
    yield* sql`INSERT INTO projection_thread_activities(activity_id,thread_id,turn_id,tone,kind,summary,payload_json,created_at)
      VALUES ('steer',${SENDER},${ACTIVE},'info','provider.user-steer.accepted','',
        json_object('requestId','cp-status:id:answer'),${NOW})`;
    expect((yield* read(sql))[0]).toMatchObject({
      reset: "cp-status:id:answer",
      last: `claim${INSTRUCTION_RATE_LIMIT}`,
      unfinished: 0,
      recent: 0,
    });
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("counts a linked manager's instructions from the coordinator's thread", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* coordinator(sql);
    const manager = ThreadId.make("linked-manager");
    const window = (reset: string | null) =>
      instructionWindow(sql, manager, TARGET, TurnId.make("away"), "key", HOUR_AGO, {
        holder: SENDER,
        reset,
      });
    // The coordinator's own claims and another manager's share this thread and must not count.
    yield* claims(sql, 3);
    yield* sql`INSERT INTO projection_thread_activities(activity_id,thread_id,tone,kind,summary,payload_json,created_at)
      WITH RECURSIVE claims(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM claims WHERE n<40)
      SELECT 'placed'||n,${SENDER},'info',${PLACED_CLAIM_KIND},'',
        json_object('target',${TARGET},'sender',CASE WHEN n<=34 THEN ${manager} ELSE 'other' END,
          'reset','asked','key',CASE WHEN n=1 THEN 'key' ELSE n END,'message','sent'||n),${NOW}
      FROM claims`;
    expect((yield* window("asked"))[0]).toMatchObject({
      reset: "asked",
      last: "placed34",
      unfinished: 34,
      recent: 34,
      duplicate: 1,
    });
    yield* sql`INSERT INTO projection_turns(thread_id,turn_id,pending_message_id,state,requested_at,checkpoint_files_json)
      VALUES (${TARGET},'done','sent2','completed',${NOW},'[]')`;
    expect((yield* window("asked"))[0]).toMatchObject({ unfinished: 33, recent: 34 });
    // Given up after it may have arrived: the slot is free, the hourly count is not.
    yield* receipt(sql, "cp-queued-failed:sent3");
    expect((yield* window("asked"))[0]).toMatchObject({ unfinished: 32, recent: 34 });
    expect((yield* window("asked again"))[0]).toMatchObject({ unfinished: 0, recent: 0 });
    const plan = yield* sql<{ detail: string }>`EXPLAIN QUERY PLAN ${window("asked")}`;
    expect(plan.map((row) => row.detail).join("\n")).not.toMatch(
      /SCAN ([amrst]\b|refused|projection|orch)|SEARCH ([amrst]|refused) USING AUTOMATIC/,
    );
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("counts an instruction as finished only on a durable record of its end", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* coordinator(sql);
    yield* claims(sql, 50);
    const claim = (n: number) => EventId.make(`claim${n}`);
    const direct = (n: number) => claimedMessageId(TARGET, claim(n));
    const queued = (n: number, answer = false) =>
      `cp-send:${TARGET}:managed-v2:${claimedCommandId(claim(n), answer)}`;
    const linked = (n: number) => `cp-remote-send:${TARGET}:instruction-${claim(n)}`;
    const linkedAnswer = (n: number) =>
      `cp-remote-send:${TARGET}:${claimedAnswerReceipt(claim(n))}`;
    const turn = (message: string, state: string, id: string | null = `turn-${message}`) =>
      sql`INSERT INTO projection_turns(thread_id,turn_id,pending_message_id,state,requested_at,checkpoint_files_json)
        VALUES (${TARGET},${id},${message},${state},${NOW},'[]')`;
    const activity = (thread: string, id: string, kind: string, payload: object) =>
      sql`INSERT INTO projection_thread_activities(activity_id,thread_id,tone,kind,summary,payload_json,created_at)
        VALUES (${id},${thread},'info',${kind},'',${json(payload)},${NOW})`;

    const unfinished = Effect.map(read(sql), (rows) => rows[0]?.unfinished);
    let expected = 50;
    const step = Effect.fn(function* (
      name: string,
      ends: boolean,
      ...records: ReadonlyArray<Effect.Effect<unknown, SqlError>>
    ) {
      for (const record of records) yield* record;
      if (ends) expected--;
      expect(yield* unfinished, name).toBe(expected);
    });

    yield* step("nothing recorded", false);
    yield* step("own turn completed", true, turn(direct(1), "completed"));
    yield* step("own turn failed", true, turn(direct(2), "error"));
    yield* step("own turn interrupted", true, turn(queued(3), "interrupted"));
    yield* step("queued answer completed", true, turn(queued(4, true), "completed"));
    yield* step("own turn running", false, turn(direct(5), "running"));
    yield* step("turn not started", false, turn(direct(6), "pending", null));
    yield* step("another instruction's id is a prefix", false, turn(direct(7) + "0", "completed"));
    yield* step(
      "dropped from the queue",
      true,
      activity(TARGET, "dropped", "agent-send.dropped", { messageId: queued(8) }),
    );
    yield* step(
      "turn never started",
      true,
      activity(TARGET, "failed", "provider.turn.start.failed", { requestId: direct(9) }),
    );
    yield* step(
      "start held for later",
      false,
      activity(TARGET, "held", "provider.turn.start.failed", {
        requestId: direct(10),
        deliveryHeld: true,
      }),
    );
    yield* step("local result delivered", true, receipt(sql, `cp-push:${TARGET}:${queued(11)}`));
    yield* step(
      "linked result delivered",
      true,
      receipt(sql, `cp-push:${TARGET}:${linked(12)}:machine@${NOW}`),
    );
    yield* step(
      "linked answer delivered",
      true,
      receipt(sql, `cp-push:${TARGET}:${linkedAnswer(13)}:machine@${NOW}`),
    );
    yield* step(
      "linked outcome lost",
      false,
      receipt(sql, `cp-push:${TARGET}:${linked(14)}:machine@${NOW}:lost`),
    );
    yield* step(
      "linked outcome unverified",
      false,
      receipt(sql, `cp-push:${TARGET}:${linked(15)}:machine@${NOW}:unverified`),
    );
    yield* step("superseded", true, receipt(sql, `cp-queued-superseded:${linked(16)}`));
    yield* step("dismissed", true, receipt(sql, `cp-remote-dismissed:${linked(17)}`));
    yield* step("handoff refused", true, receipt(sql, `cp-queued-handoff-blocked:${linked(18)}`));
    // Given up after it may have arrived. The record is in the sender's thread.
    yield* step("given up in the queue", true, receipt(sql, `cp-queued-failed:${queued(25)}`));
    yield* step("given up on a link", true, receipt(sql, `cp-queued-failed:${linked(26)}`));
    yield* step(
      "a given up answer on a link",
      true,
      receipt(sql, `cp-queued-failed:${linkedAnswer(27)}`),
    );
    // It frees a slot only. The hourly limit still counts it, and its words are not free again.
    yield* step("given up with the key", true, receipt(sql, `cp-queued-failed:${direct(28)}`));
    yield* sql`UPDATE projection_thread_activities SET payload_json=json_set(payload_json,'$.key','given up')
      WHERE activity_id=${claim(28)}`;
    expect((yield* read(sql, "given up"))[0]).toMatchObject({ recent: 50, duplicate: 1 });
    yield* step(
      "a rejected record is no record",
      false,
      receipt(sql, `cp-remote-dismissed:${linked(19)}`, "rejected"),
    );
    yield* step(
      "stopped before it started",
      true,
      receipt(sql, `cp-agent-stop:${SENDER}:${TARGET}:${queued(20)}`),
    );
    yield* step(
      "stop requested, turn still open",
      false,
      turn(direct(21), "running", "stopping"),
      receipt(sql, `cp-agent-stop:${SENDER}:${TARGET}:${direct(21)}`),
    );
    yield* step(
      "answered a turn that still runs",
      false,
      turn("asked", "running", "asking"),
      sql`INSERT INTO projection_thread_messages(message_id,thread_id,role,text,is_streaming,source_json,created_at,updated_at)
        VALUES (${direct(22)},${TARGET},'user','',0,${json({ kind: "agent", answerTurnId: "asking" })},${NOW},${NOW})`,
    );
    yield* step(
      "the answered turn ended",
      true,
      sql`UPDATE projection_turns SET state='completed' WHERE turn_id='asking'`,
    );
    yield* step(
      "linked agent answered mid-turn",
      false,
      activity(
        SENDER,
        "cp-confirmed:" + answerClaim(TARGET, MessageId.make("question23")),
        "agent-reply.clarification-confirmed",
        { target: TARGET, claim: claim(23), assignment: "first", question: "question23" },
      ),
    );
    yield* step(
      "that linked assignment reported",
      true,
      receipt(sql, `cp-push:${TARGET}:first:machine@${NOW}`),
    );
    yield* step("refused", true, receipt(sql, `cp-instruction-refused:${claim(24)}`));
    // Two records of one ending free one slot.
    yield* step("recorded twice", false, receipt(sql, `cp-push:${TARGET}:${direct(1)}`));
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);
