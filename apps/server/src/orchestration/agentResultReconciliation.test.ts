import * as Schema from "effect/Schema";
import { assert, it } from "@effect/vitest";
import { MessageId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { agentPushId, agentStopId, agentDeliveryStartId } from "./agentProtocol.ts";
import { makeAgentPushQueries } from "./agentPushes.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const layer = it.layer(NodeSqliteClient.layerMemory());
const recipient = ThreadId.make("manager");
const project = ProjectId.make("project");
const a = agentPushId("worker", "request:a");
const b = agentPushId("worker", "request:b");

layer("queued result reconciliation", (it) => {
  it.effect("keeps the exact evidence across Stop, settlement, reopening and restart", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE projection_threads(thread_id PRIMARY KEY,project_id,runtime_mode,interaction_mode,deleted_at,archived_at,settled_at,settled_override)`;
      yield* sql`CREATE TABLE projection_thread_messages(message_id PRIMARY KEY,thread_id,role,text,source_json)`;
      yield* sql`CREATE TABLE projection_thread_activities(thread_id,kind,payload_json)`;
      yield* sql`CREATE TABLE projection_turns(thread_id,turn_id,state,pending_message_id)`;
      yield* sql`CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY,aggregate_kind,stream_id,event_type,command_id,payload_json)`;
      yield* sql`CREATE TABLE orchestration_command_receipts(command_id PRIMARY KEY,status,result_sequence,aggregate_id,aggregate_kind)`;
      yield* sql`INSERT INTO projection_threads VALUES ('manager','project','full-access','default',NULL,NULL,NULL,NULL)`;
      const receipt = (id: string, seq: number, target = "manager", status = "accepted") =>
        sql`INSERT INTO orchestration_command_receipts VALUES (${id},${status},${seq},${target},'thread')`;
      const append = Effect.fn("append")(function* (id: string, seq: number) {
        yield* sql`INSERT INTO projection_thread_messages VALUES (${id},'manager','user','original','{"kind":"agent","threadId":"worker"}')`;
        yield* receipt(id, seq);
      });
      const check = Effect.fn("restart")(function* (expected: string[]) {
        const queries = makeAgentPushQueries(sql);
        assert.deepStrictEqual(
          (yield* queries.listDeliveries(project)).map((row) => row.messageId),
          expected,
        );
        assert.strictEqual(yield* queries.hasHeldDelivery(recipient), expected.length > 0);
        assert.deepStrictEqual(
          yield* queries.listProjectsWithHeldDeliveries(),
          expected.length ? [project] : [],
        );
      });
      const parent = "cp-managed-send:stable";
      const managed = "cp-send:manager:managed-v2:" + parent;
      yield* sql`INSERT INTO projection_thread_messages VALUES ('cp-send:manager:old','manager','user','old','{}')`;
      yield* sql`INSERT INTO projection_thread_messages VALUES (${managed},'manager','user','queued','{"kind":"agent","threadId":"worker"}')`;
      yield* receipt(parent, 20);
      yield* check([]);
      yield* sql`INSERT INTO orchestration_events VALUES (20,'thread','manager','thread.message-sent',${parent},${encodeJson({ messageId: managed, threadId: recipient })})`;
      yield* check([managed]);
      yield* sql`UPDATE orchestration_command_receipts SET aggregate_kind = 'project' WHERE command_id = ${parent}`;
      yield* check([]);
      yield* sql`UPDATE orchestration_command_receipts SET aggregate_kind = 'thread' WHERE command_id = ${parent}`;
      yield* check([managed]);
      yield* sql`INSERT INTO orchestration_events VALUES (21,'thread','manager','thread.session-stop-requested','stop-managed','{}')`;
      yield* check([]);
      yield* append(a, 1);
      yield* append(b, 2);
      yield* sql`INSERT INTO orchestration_events VALUES (3,'thread','worker','thread.settled','settle-worker','{}')`;
      yield* receipt(agentStopId(recipient, "worker", "request:a"), 4, "worker", "rejected");
      yield* check([a, b]);
      const batch = (ids: string[], retry = false) =>
        makeAgentPushQueries(sql).canStartResultBatch(
          recipient,
          ids.map((id) => MessageId.make(id)),
          retry,
        );
      assert.isTrue(yield* batch([a, b]));
      yield* receipt(agentStopId(recipient, "worker", "request:b"), 5, "worker");
      yield* check([a]);
      assert.isFalse(yield* batch([a, b]));
      assert.isTrue(yield* batch([a]));
      yield* sql`INSERT INTO orchestration_events VALUES (6,'thread','manager','thread.settled','settle', '{}')`;
      yield* check([]);
      yield* sql`INSERT INTO orchestration_events VALUES (7,'thread','manager','thread.unsettled','reopen','{}')`;
      yield* check([]);
      assert.isFalse(yield* batch([a]));
      const next = agentPushId("worker", "next");
      yield* append(next, 8);
      yield* check([next]);
      yield* receipt(agentDeliveryStartId(next), 9);
      const failure = encodeJson({
        activity: { kind: "provider.turn.start.failed", payload: { requestId: next } },
      });
      yield* sql`INSERT INTO orchestration_events VALUES (10,'thread','manager','thread.activity-appended','failed',${failure})`;
      yield* sql`INSERT INTO projection_thread_activities VALUES ('manager','provider.turn.start.failed',${encodeJson({ requestId: next })})`;
      yield* check([next]);
      assert.isFalse(yield* batch([next]));
      assert.isTrue(yield* batch([next], true));
      yield* sql`INSERT INTO orchestration_events VALUES (11,'thread','manager','thread.session-stop-requested','mcp-agent-session-stop:manager:uuid','{}')`;
      yield* check([]);
      assert.isFalse(yield* batch([next], true));
      const routed = agentPushId("worker", "other:request");
      yield* sql`INSERT INTO projection_thread_messages VALUES ('other:request','worker','user','ask','{"kind":"agent","threadId":"owner","replyTo":"owner"}')`;
      yield* append(routed, 12);
      yield* check([routed]);
      yield* receipt(agentStopId("owner", "worker", "other:request"), 13, "worker");
      yield* check([]);
      const sibling = agentPushId("worker", "fresh");
      yield* append(sibling, 14);
      yield* append("cp-send:manager:fresh", 15);
      yield* check([sibling, "cp-send:manager:fresh"]);
      assert.isTrue(yield* batch([sibling]));
      yield* sql`INSERT INTO projection_turns VALUES ('manager','turn','completed',${sibling})`;
      assert.isFalse(yield* batch([sibling]));
      assert.isTrue((yield* makeAgentPushQueries(sql).listDeliveries(project))[0]?.handled);
      yield* sql`INSERT INTO orchestration_events VALUES (16,'thread','manager','thread.session-stop-requested','cp-remote-session-stop:uuid','{}')`;
      yield* check(["cp-send:manager:fresh"]);
      assert.strictEqual(
        (yield* sql`SELECT * FROM projection_thread_messages WHERE text='original'`).length,
        6,
      );
      assert.strictEqual(
        (yield* sql`SELECT * FROM orchestration_command_receipts WHERE command_id=${agentDeliveryStartId(a)} OR command_id=${agentDeliveryStartId(b)}`)
          .length,
        0,
      );
    }),
  );
});
