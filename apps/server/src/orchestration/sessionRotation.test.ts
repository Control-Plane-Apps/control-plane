import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, ThreadId } from "@cp/contracts";
import * as NodeSqliteClient from "@cp/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { runMigrations } from "../persistence/Migrations.ts";
import { agentPushId } from "./agentProtocol.ts";
import {
  rotationPolicy,
  rotationSourcePayload,
  sessionKey,
  sessionRotation,
} from "./sessionRotation.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const threadId = ThreadId.make("manager");
const startedAt = "2026-01-01T00:00:00.000Z";
const start = Date.parse(startedAt);
const policy = rotationPolicy({});
const initial = { threadId, key: "old", startedAt, policy, now: start + 1 };

it("uses stable native identities across changes to Claude's turn cursor", () => {
  const claude = ProviderDriverKind.make("claudeAgent");
  assert.equal(
    sessionKey(claude, "a", { resume: "one", turnCount: 1 }),
    sessionKey(claude, "a", { resume: "one", turnCount: 8 }),
  );
  assert.notEqual(
    sessionKey(claude, "a", { resume: "one" }),
    sessionKey(claude, "a", { resume: "two" }),
  );
  assert.isUndefined(sessionKey(claude, "a", { threadId }));
  assert.deepEqual(
    rotationPolicy({ CPLANE_ROTATION_HOURS: "0.5", CPLANE_ROTATION_COMPACTIONS: "2" }),
    { maxAgeMs: 1_800_000, compactions: 2 },
  );
});

it.layer(NodeSqliteClient.layerMemory())("session rotation", (it) => {
  it.effect(
    "counts five distinct completed compactions and resets only after accepted delivery",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;
        const rotation = sessionRotation(sql);
        yield* rotation.observe(threadId, "old", startedAt);
        for (const [i, id] of ["one", "one", "two", "three", "four", "five"].entries()) {
          yield* sql`INSERT INTO projection_thread_activities
          (activity_id, thread_id, tone, kind, summary, payload_json, created_at)
          VALUES (${String(i)}, ${threadId}, 'info', 'context-compaction', 'done',
            json_object('requestId', ${id}), ${startedAt})`;
          assert.equal(yield* rotation.due(initial), i === 5);
        }
        const later = "2026-01-01T01:00:00.000Z";
        assert.isFalse(yield* rotation.prepare(threadId, "old", startedAt, " ", later));
        assert.isTrue(yield* rotation.prepare(threadId, "old", startedAt, "open work", later));
        assert.isUndefined(yield* sessionRotation(sql).observe(threadId, "old", later));
        const replacement = { ...initial, key: "new", now: Date.parse(later) };
        assert.isFalse(yield* sessionRotation(sql).due(replacement));
        assert.equal(
          (yield* sessionRotation(sql).observe(threadId, "new", later))?.text,
          "open work",
        );
        const retry = yield* sessionRotation(sql).observe(threadId, "new", later);
        assert.isDefined(retry);
        yield* retry!.acknowledge;
        assert.isUndefined(yield* rotation.observe(threadId, "new", later));
        assert.isFalse(yield* rotation.due(replacement));
      }),
  );
});

it.effect("reopens the original deadline and an unacknowledged handoff from disk", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "rotation-test-" });
    const database = () => NodeSqliteClient.layer({ filename: `${dir}/state.sqlite` });
    yield* Effect.gen(function* () {
      yield* runMigrations();
      const rotation = sessionRotation(yield* SqlClient.SqlClient);
      yield* rotation.observe(threadId, initial.key, startedAt);
    }).pipe(Effect.provide(database()));
    const later = "2026-01-01T11:59:59.999Z";
    yield* Effect.gen(function* () {
      const restart = sessionRotation(yield* SqlClient.SqlClient);
      yield* restart.observe(threadId, initial.key, later);
      assert.isFalse(yield* restart.due({ ...initial, startedAt: later, now: Date.parse(later) }));
      assert.isTrue(
        yield* restart.due({ ...initial, startedAt: later, now: Date.parse(later) + 1 }),
      );
      assert.isTrue(yield* restart.prepare(threadId, initial.key, later, "pending", later));
    }).pipe(Effect.provide(database()));
    yield* Effect.gen(function* () {
      const restart = sessionRotation(yield* SqlClient.SqlClient);
      assert.equal((yield* restart.observe(threadId, "new", later))?.text, "pending");
      yield* restart.cancel(threadId, initial.key);
      assert.isUndefined(yield* restart.observe(threadId, "unrelated", later));
    }).pipe(Effect.provide(database()));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.layer(NodeSqliteClient.layerMemory())("reserved rotation turns", (it) => {
  it.effect("lets only an agent result outlive an interrupt that names another turn", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const rotation = sessionRotation(sql);
      const result = agentPushId(ThreadId.make("worker"), "job");
      const start = 10;
      const reserved = (messageId: string, eventType: string | null, turnId?: string, at = 11) =>
        Effect.gen(function* () {
          yield* sql`DELETE FROM orchestration_events`;
          yield* sql`DELETE FROM projection_turns`;
          yield* sql`DELETE FROM projection_thread_messages`;
          yield* sql`INSERT INTO projection_thread_messages
            (message_id,thread_id,role,text,is_streaming,created_at,updated_at)
            VALUES (${messageId},${threadId},'user','work',0,${startedAt},${startedAt})`;
          yield* sql`INSERT INTO projection_turns
            (thread_id,pending_message_id,state,requested_at,checkpoint_files_json)
            VALUES (${threadId},${messageId},'pending',${startedAt},'[]')`;
          if (eventType)
            yield* sql`INSERT INTO orchestration_events
              (sequence,event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,
                actor_kind,payload_json,metadata_json)
              VALUES (${at},'event','thread',${threadId},1,${eventType},${startedAt},'client',
                ${encodeJson(turnId ? { turnId } : {})},'{}')`;
          return yield* rotation.reserved(threadId, messageId, start);
        });
      const interrupt = "thread.turn-interrupt-requested";
      for (const id of [result, "typed"]) {
        assert.isTrue(yield* reserved(id, null));
        assert.isTrue(yield* reserved(id, interrupt, undefined, 9));
        assert.isFalse(yield* reserved(id, interrupt));
        for (const type of ["session-stop-requested", "settled", "archived", "deleted"])
          assert.isFalse(yield* reserved(id, `thread.${type}`), type);
      }
      assert.isTrue(yield* reserved(result, interrupt, "finished"));
      assert.isFalse(yield* reserved("typed", interrupt, "finished"));
      yield* sql`INSERT INTO projection_pending_approvals (request_id,thread_id,status,created_at)
        VALUES ('hold',${threadId},'pending',${startedAt})`;
      assert.isFalse(yield* reserved(result, null));
    }),
  );
});

it.layer(NodeSqliteClient.layerMemory())("unfinished rotation", (it) => {
  it.effect("never leaves a replacement whose cursor has a saved reply", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const rotation = sessionRotation(yield* SqlClient.SqlClient);
      const claude = ProviderDriverKind.make("claudeAgent");
      const source = { threadId, resume: "source", resumeSessionAt: "last" };
      const key = sessionKey(claude, "a", source)!;
      yield* rotation.prepare(threadId, key, startedAt, "brief", startedAt);
      const binding = {
        threadId,
        provider: claude,
        providerInstanceId: "a",
        resumeCursor: { threadId, resume: "replacement" },
        runtimePayload: rotationSourcePayload({ cursor: source, sent: false }),
      };
      assert.deepEqual(yield* rotation.unfinished(binding), { key, cursor: source, sent: false });
      const replied = { ...binding.resumeCursor, resumeSessionAt: "reply" };
      assert.isUndefined(yield* rotation.unfinished({ ...binding, resumeCursor: replied }));
    }),
  );
});
