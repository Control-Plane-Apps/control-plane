import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { runMigrations } from "../persistence/Migrations.ts";
import { rotationPolicy, sessionKey, sessionRotation } from "./sessionRotation.ts";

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
