import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { hasProgressOrigin } from "./progressAuthority.ts";

it.effect("restricts adopted questions and acknowledged steers across continuations only", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const owner = ThreadId.make("owner");
    const restricted = () => hasProgressOrigin(sql, owner);
    yield* sql`CREATE TABLE projection_thread_sessions(thread_id,active_turn_id)`;
    yield* sql`CREATE TABLE projection_turns(thread_id,row_id,turn_id,pending_message_id)`;
    yield* sql`CREATE TABLE projection_thread_messages(thread_id,message_id,role,text)`;
    yield* sql`CREATE TABLE projection_thread_activities(thread_id,turn_id,kind,payload_json)`;
    const question = "> Replying to update [reply:agent:pulse:1:date:owner]\n> Running\n\nyes 1";
    yield* sql`INSERT INTO projection_thread_messages VALUES
      ('owner','approved','user','Keep checking'),('owner','question','user',${question}),
      ('owner','new','user','Continue authorized work')`;
    yield* sql`INSERT INTO projection_thread_sessions VALUES ('owner','a')`;
    yield* sql`INSERT INTO projection_turns VALUES ('owner',1,'a','approved')`;
    assert.isFalse(yield* restricted());
    yield* sql`INSERT INTO projection_thread_activities VALUES
      ('owner','a','provider.user-steer.accepted',json_object('requestId','question'))`;
    assert.isTrue(yield* restricted());
    yield* sql`INSERT INTO projection_turns VALUES ('owner',2,'b',NULL)`;
    yield* sql`UPDATE projection_thread_sessions SET active_turn_id='b'`;
    assert.isTrue(yield* restricted());
    yield* sql`INSERT INTO projection_turns VALUES ('owner',3,'c','new')`;
    yield* sql`UPDATE projection_thread_sessions SET active_turn_id='c'`;
    assert.isFalse(yield* restricted());
    yield* sql`INSERT INTO projection_turns VALUES ('owner',4,'d','question')`;
    yield* sql`UPDATE projection_thread_sessions SET active_turn_id='d'`;
    assert.isTrue(yield* restricted());
    yield* sql`INSERT INTO projection_thread_messages VALUES ('owner','clarification:question','assistant','Published answer')`;
    yield* sql`UPDATE projection_thread_messages SET text='yes' WHERE message_id='question'`;
    assert.isTrue(yield* restricted());
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);
