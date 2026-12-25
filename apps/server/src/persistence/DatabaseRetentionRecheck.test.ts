// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodePath from "node:path";
import { ProjectId } from "@cp/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { describe, expect } from "vite-plus/test";

import { ServerConfig } from "../config.ts";
import { makeAgentPushQueries } from "../orchestration/agentPushes.ts";
import { ORCHESTRATION_PROJECTOR_NAMES } from "../orchestration/Layers/ProjectionPipeline.ts";
import { DatabaseRetention, DatabaseRetentionLive } from "./DatabaseRetention.ts";
import {
  DEFAULT_DATABASE_RETENTION_POLICY,
  type DatabaseRetentionPolicy,
} from "./DatabaseRetentionPolicy.ts";
import { ATTACHMENT_CLEANUP_PROJECTOR_NAME } from "./DatabaseRetentionState.ts";
import { SqlitePersistenceMemory } from "./Layers/Sqlite.ts";

/**
 * A sweep yields between steps, so users change threads while it runs. These tests make
 * such a change from a trigger on one of the sweep's own deletes, which puts it at the
 * same place every time.
 */

const now = DateTime.toDateUtc(DateTime.makeUnsafe("2026-04-15T12:00:00.000Z"));
const nowIso = now.toISOString();
const oldIso = "2026-04-01T12:00:00.000Z";
const recentIso = "2026-04-14T12:00:00.000Z";
/** More than any single delete step takes. */
const ROWS = 120;

type State = "archived" | "deleted" | "live" | "settled";

const makeDb = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const { attachmentsDir } = yield* ServerConfig;
  const retention = yield* DatabaseRetention;
  for (const projector of [
    ...Object.values(ORCHESTRATION_PROJECTOR_NAMES),
    ATTACHMENT_CLEANUP_PROJECTOR_NAME,
  ])
    yield* sql`INSERT INTO projection_state (projector, last_applied_sequence, updated_at)
      VALUES (${projector}, 100000, ${nowIso})
      ON CONFLICT(projector) DO UPDATE SET last_applied_sequence = 100000`;

  /** Runs `query` with `:thread` bound for `rows` numbered rows. */
  const fill = (thread: string, rows: number, insert: string) =>
    sql.unsafe(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${rows})
       ${insert.replaceAll(":id", `'${thread}-' || i`).replaceAll(":thread", `'${thread}'`).replaceAll(":old", `'${oldIso}'`)}
       FROM n`,
    );
  const seed = {
    project: (id: string) =>
      sql`INSERT INTO projection_projects
        (project_id, title, workspace_root, scripts_json, created_at, updated_at)
        VALUES (${id}, 'Project', '/tmp/project', '[]', ${oldIso}, ${oldIso})`,
    thread: (id: string, state: State, project = "proj-1") =>
      sql`INSERT INTO projection_threads
        (thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
         created_at, updated_at, archived_at, settled_at, deleted_at)
        VALUES (${id}, ${project}, 'Thread', '{"provider":"codex","model":"m"}', 'full-access',
          'default', ${oldIso}, ${oldIso}, ${state === "archived" ? oldIso : null},
          ${state === "settled" ? oldIso : null}, ${state === "deleted" ? oldIso : null})`,
    events: (thread: string, rows = ROWS) =>
      fill(
        thread,
        rows,
        `INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, stream_version,
          event_type, occurred_at, actor_kind, payload_json, metadata_json)
         SELECT 'ev-' || :id, 'thread', :thread, i, 'thread.meta-updated', :old, 'client', '{}', '{}'`,
      ),
    receipts: (thread: string, rows = ROWS) =>
      fill(
        thread,
        rows,
        `INSERT INTO orchestration_command_receipts
          (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status)
         SELECT 'cmd-' || :id, 'thread', :thread, :old, 90000 + i, 'accepted'`,
      ),
    messages: (thread: string, rows = ROWS) =>
      fill(
        thread,
        rows,
        `INSERT INTO projection_thread_messages
          (message_id, thread_id, role, text, is_streaming, created_at, updated_at)
         SELECT 'msg-' || :id, :thread, 'user', 'text', 0, :old, :old`,
      ),
    activities: (thread: string, rows = ROWS) =>
      fill(
        thread,
        rows,
        `INSERT INTO projection_thread_activities
          (activity_id, thread_id, tone, kind, summary, payload_json, created_at)
         SELECT 'act-' || :id, :thread, 'info', 'tool.completed', 's', '{}', :old`,
      ),
    turns: (thread: string, rows = ROWS) =>
      fill(
        thread,
        rows,
        `INSERT INTO projection_turns
          (thread_id, turn_id, state, requested_at, checkpoint_files_json)
         SELECT :thread, 'turn-' || :id, 'completed', :old, '[]'`,
      ),
    plans: (thread: string, rows = ROWS) =>
      fill(
        thread,
        rows,
        `INSERT INTO projection_thread_proposed_plans
          (plan_id, thread_id, plan_markdown, created_at, updated_at)
         SELECT 'plan-' || :id, :thread, 'plan', :old, :old`,
      ),
    approvals: (thread: string, rows = ROWS) =>
      fill(
        thread,
        rows,
        `INSERT INTO projection_pending_approvals (request_id, thread_id, status, created_at)
         SELECT 'req-' || :id, :thread, 'resolved', :old`,
      ),
    pullRequests: (thread: string, rows = ROWS) =>
      fill(
        thread,
        rows,
        `INSERT INTO projection_thread_pull_requests
          (thread_id, host, repository, number, url, source, linked_at)
         SELECT :thread, 'host', 'repo', i, 'url', 'agent', :old`,
      ),
    session: (thread: string) =>
      sql`INSERT INTO projection_thread_sessions (thread_id, status, updated_at)
        VALUES (${thread}, 'stopped', ${oldIso})`,
    transcripts: (thread: string) =>
      sql`INSERT INTO provider_session_runtime (thread_id, provider_name, adapter_key,
          runtime_mode, status, last_seen_at, runtime_payload_json)
        VALUES (${thread}, 'codex', 'codex', 'full-access', 'stopped', ${oldIso},
          '{"importedTranscripts":["text"]}')`,
    rotation: (thread: string) =>
      sql`INSERT INTO provider_session_rotation (thread_id, session_key, started_at)
        VALUES (${thread}, 'key', ${oldIso})`,
    /** An agent's result that `thread` accepted and has not started. */
    heldDelivery: (thread: string) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO projection_thread_messages
          (message_id, thread_id, role, text, is_streaming, created_at, updated_at)
          VALUES (${`cp-push:worker:${thread}`}, ${thread}, 'user', 'result', 0, ${oldIso}, ${oldIso})`;
        yield* sql`INSERT INTO orchestration_command_receipts
          (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status)
          VALUES (${`cp-push:worker:${thread}`}, 'thread', ${thread}, ${oldIso}, 99998, 'accepted')`;
      }),
    /** A finished request whose result `agent` has not sent to `asker`. */
    owedResult: (agent: string, asker: string) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO projection_thread_messages (message_id, thread_id, role, text,
            source_json, is_streaming, created_at, updated_at)
          VALUES ('request', ${agent}, 'user', 'work',
            json_object('kind', 'agent', 'replyTo', ${asker}), 0, ${oldIso}, ${oldIso})`;
        yield* sql`INSERT INTO projection_turns (thread_id, turn_id, pending_message_id, state,
            requested_at, checkpoint_files_json)
          VALUES (${agent}, 'turn', 'request', 'completed', ${oldIso}, '[]')`;
      }),
    /**
     * A request whose empty result was sent, after which `agent` answered in a turn no
     * message started. That answer is owed too.
     */
    owedContinuation: (agent: string, asker: string) =>
      Effect.gen(function* () {
        const message = (id: string, role: string, text: string, turn: string | null) =>
          sql`INSERT INTO projection_thread_messages (message_id, thread_id, turn_id, role, text,
              source_json, is_streaming, created_at, updated_at)
            VALUES (${id}, ${id.startsWith("cp-push:") ? asker : agent}, ${turn}, ${role}, ${text},
              ${id === "request" ? `{"kind":"agent","replyTo":"${asker}"}` : null}, 0, ${oldIso}, ${oldIso})`;
        yield* message("request", "user", "work", null);
        yield* message(`cp-push:${agent}:request`, "user", "no final message", null);
        yield* message("answer", "assistant", "done", "later-turn");
        for (const id of [`cp-push:${agent}:request`, `cp-start:cp-push:${agent}:request`])
          yield* sql`INSERT INTO orchestration_command_receipts
            (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status)
            VALUES (${id}, 'thread', ${asker}, ${oldIso}, 99998, 'accepted')`;
        for (const [turn, request] of [
          ["turn", "request"],
          ["later-turn", null],
        ] as const)
          yield* sql`INSERT INTO projection_turns (thread_id, turn_id, pending_message_id, state,
              requested_at, checkpoint_files_json)
            VALUES (${agent}, ${turn}, ${request}, 'completed', ${oldIso}, '[]')`;
      }),
    phase: (id: string, thread: string) =>
      sql`INSERT INTO manager_phases (request_id, project_id, manager_id, coordinator_id,
          assignment_id, phase_id, decision_id, destination_id, action, results_json,
          approved_sequence, adopted_at, accepted)
        VALUES (${id}, 'proj-1', ${thread}, ${thread}, ${id}, ${id}, ${id}, ${thread},
          'dispatch', '[]', 99999, ${oldIso}, 1)`,
    expiredSignIn: (id: string) =>
      sql`INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at)
        VALUES (${id}, 'u', 'owner', 'token', ${oldIso}, ${oldIso})`,
  };

  /** Applies `change` right after the sweep deletes its first row of `table` matching `when`. */
  const onDelete = (table: string, when: string, change: string) =>
    sql.unsafe(
      `CREATE TRIGGER change_during_sweep AFTER DELETE ON ${table} WHEN ${when} BEGIN ${change}; END`,
    );
  const count = (table: string, where: string) =>
    sql
      .unsafe<{ readonly n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)
      .pipe(Effect.map((rows) => rows[0]!.n));
  const sweep = (policyOverride: Partial<DatabaseRetentionPolicy> = {}) =>
    retention.runSweep({ now, skipReclamation: true, policyOverride });
  /** One sweep on a server so busy that every look at the clock costs more than the budget. */
  const busySweep = Effect.gen(function* () {
    let nowMs = 0;
    const clock = yield* Clock.Clock;
    return yield* sweep({ tickBudgetMs: 1 }).pipe(
      Effect.provideService(Clock.Clock, {
        ...clock,
        currentTimeMillisUnsafe: () => (nowMs += 10),
        currentTimeMillis: Effect.sync(() => (nowMs += 10)),
      }),
    );
  });
  yield* seed.project("proj-1");
  return { sql, retention, attachmentsDir, seed, onDelete, count, sweep, busySweep };
});

const run = <A, E>(
  body: (
    db: Effect.Success<typeof makeDb>,
  ) => Effect.Effect<A, E, DatabaseRetention | SqlClient.SqlClient>,
  /** Changes the client of the sweep, not the one of the test. */
  sweepClient: (sql: SqlClient.SqlClient) => SqlClient.SqlClient = (sql) => sql,
) =>
  Effect.suspend(() => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-ret-recheck-"));
    const config = Layer.effect(
      ServerConfig,
      Effect.map(ServerConfig, (base) => ({
        ...base,
        dbRetention: {
          ...DEFAULT_DATABASE_RETENTION_POLICY,
          enabled: true,
          batchPauseMs: 0,
          tickBudgetMs: 60_000,
        },
      })),
    ).pipe(Layer.provide(ServerConfig.layerTest(dir, dir)));
    return Effect.flatMap(makeDb, body).pipe(
      Effect.provide(
        DatabaseRetentionLive.pipe(
          Layer.provide(
            Layer.effect(SqlClient.SqlClient, Effect.map(SqlClient.SqlClient, sweepClient)),
          ),
          Layer.provideMerge(SqlitePersistenceMemory),
          Layer.provideMerge(config),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true }))),
    );
  });

/** The first `times` queries that contain `text` and are about `thread` fail. */
const failQueries =
  (text: string, thread: string, times: number) =>
  (sql: SqlClient.SqlClient): SqlClient.SqlClient => {
    let left = times;
    return new Proxy(sql, {
      apply: (target, self, args: ReadonlyArray<unknown>) => {
        const [strings, ...values] = args;
        if (
          left > 0 &&
          Array.isArray(strings) &&
          strings.join("?").includes(text) &&
          values.includes(thread)
        ) {
          left -= 1;
          return target`SELECT 1 FROM unreadable`;
        }
        return Reflect.apply(target, self, args);
      },
    });
  };

const TRANSCRIPTS = "json_type(runtime_payload_json, '$.importedTranscripts') IS NOT NULL";

/** In the order a sweep works through them, with what counts as a row of `t`. */
const EVENTS = ["orchestration_events", "stream_id = 't'"] as const;
const RECEIPTS = ["orchestration_command_receipts", "aggregate_id = 't'"] as const;
const child = (table: string) => [table, "thread_id = 't'"] as const;
const ARCHIVED_TABLES = [
  child("projection_thread_messages"),
  EVENTS,
  child("projection_thread_activities"),
  child("projection_turns"),
  child("projection_thread_proposed_plans"),
  child("projection_pending_approvals"),
  ["provider_session_runtime", `thread_id = 't' AND ${TRANSCRIPTS}`],
] as const;
const SOFT_DELETED_TABLES = [
  EVENTS,
  RECEIPTS,
  child("projection_thread_messages"),
  child("projection_thread_activities"),
  child("projection_turns"),
  child("projection_thread_proposed_plans"),
  child("projection_pending_approvals"),
  child("projection_thread_pull_requests"),
  child("projection_thread_sessions"),
  child("provider_session_runtime"),
  child("provider_session_rotation"),
  child("projection_threads"),
] as const;

describe("retention rechecks a thread at every delete", () => {
  it.effect("keeps a picked thread that is unarchived while another one is deleted", () =>
    run(({ seed, onDelete, count, sweep }) =>
      Effect.gen(function* () {
        for (const thread of ["a", "b"]) {
          yield* seed.thread(thread, "archived");
          yield* seed.messages(thread, 30);
        }
        yield* onDelete(
          "projection_thread_messages",
          "OLD.thread_id = 'a'",
          "UPDATE projection_threads SET archived_at = NULL WHERE thread_id = 'b'",
        );
        yield* sweep();
        expect(yield* count("projection_thread_messages", "thread_id = 'a'")).toBe(0);
        expect(yield* count("projection_thread_messages", "thread_id = 'b'")).toBe(30);
      }),
    ),
  );

  it.effect.each(ARCHIVED_TABLES.slice(0, -1).map(([table], at) => ({ table, at })))(
    "stops when the thread is unarchived while its $table are deleted",
    ({ table, at }) =>
      run(({ sql, seed, onDelete, count, sweep }) =>
        Effect.gen(function* () {
          yield* seed.thread("t", "archived");
          yield* seed.events("t");
          yield* seed.messages("t");
          yield* seed.activities("t");
          yield* seed.turns("t");
          yield* seed.plans("t");
          yield* seed.approvals("t");
          yield* seed.transcripts("t");
          yield* onDelete(
            table,
            "1",
            "UPDATE projection_threads SET archived_at = NULL WHERE thread_id = 't'",
          );
          yield* sweep();
          const kept: Array<number> = [];
          for (const [name, where] of ARCHIVED_TABLES) kept.push(yield* count(name, where));
          // The step it happened in is gone, the rest of that table and all later ones stay.
          expect(kept[at]).toBeGreaterThanOrEqual(ROWS - 50);
          expect(kept[at]).toBeLessThan(ROWS);
          expect(kept.slice(at + 1)).toEqual([...Array(5 - at).fill(ROWS), 1]);
          // Messages never outlive what tells whether they may still start a turn.
          if (at > 0) expect(kept[0]).toBe(0);
          const [history] = yield* sql`SELECT archived_at AS "archivedAt",
              pruned_message_count AS "messages" FROM thread_provider_history_index`;
          expect(history).toEqual({ archivedAt: null, messages: ROWS - kept[0]! });
        }),
      ),
  );

  it.effect.each(["projection_thread_messages", "orchestration_events"])(
    "a cancelled result stays cancelled when its thread is unarchived while %s are deleted",
    (table) =>
      run(({ sql, seed, onDelete, count, sweep }) =>
        Effect.gen(function* () {
          const pending = makeAgentPushQueries(sql)
            .listDeliveries(ProjectId.make("proj-1"))
            .pipe(Effect.map((deliveries) => deliveries.length));
          yield* seed.thread("t", "live");
          yield* seed.heldDelivery("t");
          yield* sql`UPDATE orchestration_command_receipts SET result_sequence = 0`;
          // The last message to go. The event that cancels it is the first event to go.
          yield* sql`UPDATE projection_thread_messages SET created_at = '2026-04-02T12:00:00.000Z'`;
          expect(yield* pending).toBe(1);
          yield* sql`INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id,
              stream_version, event_type, occurred_at, actor_kind, payload_json, metadata_json)
            VALUES ('settled', 'thread', 't', 0, 'thread.settled', ${oldIso}, 'client', '{}', '{}')`;
          expect(yield* pending).toBe(0);
          yield* seed.events("t");
          yield* seed.messages("t");
          yield* sql`UPDATE projection_threads SET archived_at = ${oldIso}`;
          yield* onDelete(
            table,
            "1",
            "UPDATE projection_threads SET archived_at = NULL WHERE thread_id = 't'",
          );
          // Several reads per table.
          yield* sweep({ batchRows: 50 });
          expect(yield* count("projection_threads", "archived_at IS NULL")).toBe(1);
          expect(yield* pending).toBe(0);
        }),
      ),
  );

  it.effect.each([0, 1])(
    "keeps the events of an archived thread whose old messages cannot be read, with %i to keep",
    (answers) =>
      run(
        ({ sql, seed, count, sweep }) =>
          Effect.gen(function* () {
            yield* seed.thread("t", "archived");
            yield* seed.events("t");
            yield* seed.messages("t");
            yield* seed.activities("t");
            yield* sql`UPDATE projection_thread_messages SET role = 'assistant'
              WHERE ${answers} = 1 AND message_id = 'msg-t-1'`;
            yield* sweep();
            expect(yield* count("projection_thread_messages", "1")).toBe(ROWS);
            expect(yield* count(...EVENTS)).toBe(ROWS);
            expect(yield* count("projection_thread_activities", "1")).toBe(ROWS);
            yield* sweep();
            expect(yield* count("projection_thread_messages", "1")).toBe(answers);
            expect(yield* count(...EVENTS)).toBe(0);
            expect(yield* count("projection_thread_activities", "1")).toBe(0);
          }),
        // Of the reads in this order, the one of the old messages comes first.
        failQueries("ORDER BY created_at ASC", "t", 1),
      ),
  );

  it.effect.each(SOFT_DELETED_TABLES.slice(0, -1).map(([table], at) => ({ table, at })))(
    "stops when the ID is created again while its $table are deleted",
    ({ table, at }) =>
      run(({ seed, onDelete, count, sweep }) =>
        Effect.gen(function* () {
          yield* seed.thread("t", "deleted");
          yield* seed.events("t");
          yield* seed.receipts("t");
          yield* seed.messages("t");
          yield* seed.activities("t");
          yield* seed.turns("t");
          yield* seed.plans("t");
          yield* seed.approvals("t");
          yield* seed.pullRequests("t");
          yield* seed.session("t");
          yield* seed.transcripts("t");
          yield* seed.rotation("t");
          const before: Array<number> = [];
          for (const [name, where] of SOFT_DELETED_TABLES) before.push(yield* count(name, where));
          yield* onDelete(
            table,
            "1",
            `UPDATE projection_threads SET deleted_at = NULL, created_at = '${nowIso}' WHERE thread_id = 't'`,
          );
          const result = yield* sweep();
          const kept: Array<number> = [];
          for (const [name, where] of SOFT_DELETED_TABLES) kept.push(yield* count(name, where));
          expect(kept[at]).toBeGreaterThanOrEqual(before[at]! - 50);
          expect(kept.slice(at + 1)).toEqual(before.slice(at + 1));
          expect(result.softDeletedThreadsPurged).toBe(0);
          expect(yield* count("thread_provider_history_index", "1")).toBe(0);
        }),
      ),
  );

  it.effect("a thread reopened during a sweep waits for the next one, which reads its pins", () =>
    run(({ sql, seed, onDelete, count, sweep }) =>
      Effect.gen(function* () {
        yield* seed.thread("a", "archived");
        yield* seed.messages("a", 3);
        yield* seed.thread("asker", "live");
        // Archived too recently for its own step.
        yield* seed.thread("b", "archived");
        yield* sql`UPDATE projection_threads SET archived_at = ${recentIso} WHERE thread_id = 'b'`;
        yield* seed.events("b", 3);
        yield* seed.owedResult("b", "asker");
        yield* onDelete(
          "projection_thread_messages",
          "OLD.thread_id = 'a'",
          "UPDATE projection_threads SET archived_at = NULL WHERE thread_id = 'b'",
        );
        for (let sweeps = 0; sweeps < 2; sweeps += 1) {
          yield* sweep();
          expect(yield* count("orchestration_events", "stream_id = 'b'")).toBe(3);
        }
      }),
    ),
  );

  it.effect("a live thread that is archived meanwhile loses nothing more", () =>
    run(({ seed, onDelete, count, sweep }) =>
      Effect.gen(function* () {
        yield* seed.thread("t", "live");
        yield* seed.events("t");
        yield* seed.activities("t");
        yield* seed.transcripts("t");
        yield* onDelete(
          "orchestration_events",
          "1",
          `UPDATE projection_threads SET archived_at = '${nowIso}' WHERE thread_id = 't'`,
        );
        yield* sweep();
        expect(yield* count("orchestration_events", "1")).toBeGreaterThanOrEqual(ROWS - 50);
        expect(yield* count("projection_thread_activities", "1")).toBe(ROWS);
        expect(yield* count("provider_session_runtime", TRANSCRIPTS)).toBe(1);
      }),
    ),
  );

  it.effect("keeps a manager phase whose thread is reopened meanwhile", () =>
    run(({ seed, onDelete, count, sweep }) =>
      Effect.gen(function* () {
        for (let index = 0; index < 12; index += 1) {
          const id = String(index).padStart(2, "0");
          yield* seed.thread(`t-${id}`, "archived");
          yield* seed.phase(`phase-${id}`, `t-${id}`);
        }
        yield* onDelete(
          "manager_phases",
          "OLD.request_id = 'phase-00'",
          "UPDATE projection_threads SET archived_at = NULL WHERE thread_id = 't-11'",
        );
        yield* sweep();
        expect(yield* count("manager_phases", "1")).toBe(1);
        expect(yield* count("manager_phases", "request_id = 'phase-11'")).toBe(1);
      }),
    ),
  );

  it.effect("keeps a manager phase that is taken up again meanwhile", () =>
    run(({ seed, onDelete, count, sweep }) =>
      Effect.gen(function* () {
        for (let index = 0; index < 12; index += 1) {
          const id = String(index).padStart(2, "0");
          yield* seed.thread(`t-${id}`, "archived");
          yield* seed.phase(`phase-${id}`, `t-${id}`);
        }
        yield* onDelete(
          "manager_phases",
          "OLD.request_id = 'phase-00'",
          "UPDATE manager_phases SET accepted = 0, adopted_at = NULL WHERE request_id = 'phase-11'",
        );
        yield* sweep();
        expect(yield* count("manager_phases", "1")).toBe(1);
        expect(yield* count("manager_phases", "request_id = 'phase-11'")).toBe(1);
      }),
    ),
  );

  it.effect("keeps a sign-in that is extended meanwhile", () =>
    run(({ seed, onDelete, count, sweep }) =>
      Effect.gen(function* () {
        for (let index = 0; index < 12; index += 1)
          yield* seed.expiredSignIn(`s-${String(index).padStart(2, "0")}`);
        yield* onDelete(
          "auth_sessions",
          "OLD.session_id = 's-00'",
          "UPDATE auth_sessions SET expires_at = '2026-05-01T00:00:00.000Z' WHERE session_id = 's-11'",
        );
        yield* sweep();
        expect(yield* count("auth_sessions", "session_id = 's-11'")).toBe(1);
      }),
    ),
  );

  it.effect("keeps the files of a thread whose ID was created again", () =>
    run(({ sql, seed, attachmentsDir, sweep }) =>
      Effect.gen(function* () {
        const file = (thread: string) =>
          NodePath.join(attachmentsDir, `${thread}-00000000-0000-4000-8000-000000000001.png`);
        NodeFS.mkdirSync(attachmentsDir, { recursive: true });
        for (const [thread, state] of [
          ["again", "live"],
          ["gone", "deleted"],
        ] as const) {
          yield* seed.thread(thread, state);
          NodeFS.writeFileSync(file(thread), "image");
          yield* sql`INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id,
              stream_version, event_type, occurred_at, actor_kind, payload_json, metadata_json)
            VALUES (${thread}, 'thread', ${thread}, 1, 'thread.deleted', ${recentIso}, 'client', '{}', '{}')`;
        }
        yield* sql`UPDATE projection_state SET last_applied_sequence = 0
          WHERE projector = ${ATTACHMENT_CLEANUP_PROJECTOR_NAME}`;
        yield* sweep();
        expect(NodeFS.existsSync(file("gone"))).toBe(false);
        expect(NodeFS.existsSync(file("again"))).toBe(true);
      }),
    ),
  );
});

describe("retention when it cannot read what an archived thread keeps", () => {
  const READS = [
    ["latest thread.created event", 'AS "latestCreated"'],
    ["latest assistant message", "AND role = 'assistant'"],
    ["latest turn", "CASE WHEN turn_id ="],
  ] as const;
  type Db = Effect.Success<typeof makeDb>;

  const seedThread = ({ sql, seed }: Db, thread: string) =>
    Effect.gen(function* () {
      yield* seed.thread(thread, "archived");
      yield* sql`INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id,
          stream_version, event_type, occurred_at, actor_kind, payload_json, metadata_json)
        VALUES (${`created-${thread}`}, 'thread', ${thread}, 0, 'thread.created', ${oldIso},
          'client', '{}', '{}')`;
      yield* seed.events(thread, 5);
      yield* seed.receipts(thread, 5);
      yield* seed.messages(thread, 5);
      // The latest turn's answer is not the latest one, so each read keeps a message of its own.
      for (const [id, at] of [
        [`answer-${thread}`, oldIso],
        [`last-${thread}`, "2026-04-02T12:00:00.000Z"],
      ] as const)
        yield* sql`INSERT INTO projection_thread_messages
          (message_id, thread_id, role, text, is_streaming, created_at, updated_at)
          VALUES (${id}, ${thread}, 'assistant', 'text', 0, ${at}, ${at})`;
      yield* seed.activities(thread, 5);
      yield* seed.turns(thread, 5);
      yield* sql`UPDATE projection_turns SET assistant_message_id = ${`answer-${thread}`}
        WHERE turn_id = ${`turn-${thread}-5`}`;
      yield* seed.plans(thread, 5);
      yield* seed.approvals(thread, 5);
      yield* seed.transcripts(thread);
    });

  /** Every row of a thread, by table. */
  const rowsOf = ({ sql }: Db, thread: string) =>
    Effect.forEach(
      [
        ["orchestration_events", "stream_id"],
        ["orchestration_command_receipts", "aggregate_id"],
        ["projection_threads", "thread_id"],
        ["projection_thread_messages", "thread_id"],
        ["projection_thread_activities", "thread_id"],
        ["projection_turns", "thread_id"],
        ["projection_thread_proposed_plans", "thread_id"],
        ["projection_pending_approvals", "thread_id"],
        ["provider_session_runtime", "thread_id"],
        ["thread_provider_history_index", "thread_id"],
      ] as const,
      ([table, column]) =>
        sql.unsafe(`SELECT * FROM ${table} WHERE ${column} = '${thread}' ORDER BY rowid`),
    );

  const expectPruned = ({ sql, count }: Db, thread: string) =>
    Effect.gen(function* () {
      const events = yield* sql`SELECT event_id AS id FROM orchestration_events
        WHERE stream_id = ${thread}`;
      expect(events.map(({ id }) => id)).toEqual([`created-${thread}`]);
      const messages = yield* sql`SELECT message_id AS id FROM projection_thread_messages
        WHERE thread_id = ${thread} ORDER BY message_id`;
      expect(messages.map(({ id }) => id)).toEqual([`answer-${thread}`, `last-${thread}`]);
      const turns = yield* sql`SELECT turn_id AS id FROM projection_turns
        WHERE thread_id = ${thread}`;
      expect(turns.map(({ id }) => id)).toEqual([`turn-${thread}-5`]);
      for (const table of [
        "projection_thread_activities",
        "projection_thread_proposed_plans",
        "projection_pending_approvals",
      ])
        expect(yield* count(table, `thread_id = '${thread}'`)).toBe(0);
      expect(
        yield* count("provider_session_runtime", `thread_id = '${thread}' AND ${TRANSCRIPTS}`),
      ).toBe(0);
      expect(yield* count("thread_provider_history_index", `thread_id = '${thread}'`)).toBe(1);
    });

  it.effect.each(READS.map(([read, text]) => ({ read, text })))(
    "leaves the thread for the next sweep when its $read cannot be read",
    ({ text }) =>
      run(
        (db) =>
          Effect.gen(function* () {
            yield* seedThread(db, "a");
            yield* seedThread(db, "b");
            const before = yield* rowsOf(db, "a");
            yield* db.sweep();
            expect(yield* rowsOf(db, "a")).toEqual(before);
            yield* expectPruned(db, "b");
            yield* db.sweep();
            yield* expectPruned(db, "a");
          }),
        failQueries(text, "a", 1),
      ),
  );

  it.effect("a thread that stays unreadable holds up no other and is no backlog", () =>
    run(
      (db) =>
        Effect.gen(function* () {
          yield* seedThread(db, "a");
          yield* seedThread(db, "b");
          // Old receipts have a pass of their own.
          yield* db.sql`DELETE FROM orchestration_command_receipts`;
          const before = yield* rowsOf(db, "a");
          // One thread per read, so the pass has to get past the unreadable one.
          const policy = { threadBatchSize: 1 };
          yield* db.sweep(policy);
          yield* db.sweep(policy);
          yield* expectPruned(db, "b");
          for (let index = 0; index < 3; index += 1) {
            const later = yield* db.sweep(policy);
            expect(later.archivedOrSettledThreadsCompacted).toBe(0);
            expect(later.moreToDelete).toBe(false);
          }
          expect(yield* rowsOf(db, "a")).toEqual(before);
        }),
      failQueries(READS[1][1], "a", Number.POSITIVE_INFINITY),
    ),
  );
});

describe("retention holds", () => {
  it.effect.each(["archived", "deleted", "live"] as const)(
    "a Project move that starts during a sweep keeps the next %s thread",
    (state) =>
      run(({ seed, onDelete, count, sweep }) =>
        Effect.gen(function* () {
          for (const thread of ["a", "b"]) {
            yield* seed.thread(thread, state);
            yield* seed.events(thread, 20);
            yield* seed.receipts(thread, 20);
          }
          yield* onDelete(
            "orchestration_events",
            "OLD.stream_id = 'a'",
            "INSERT OR IGNORE INTO project_move_fences (project_id, move_id) VALUES ('proj-1', 'move-1')",
          );
          const result = yield* sweep();
          expect(result.blockedReasons).toEqual(["active_project_move_fence"]);
          expect(yield* count("orchestration_events", "stream_id = 'a'")).toBe(0);
          expect(yield* count("orchestration_events", "stream_id = 'b'")).toBe(20);
          expect(yield* count("orchestration_command_receipts", "aggregate_id = 'b'")).toBe(20);
        }),
      ),
  );

  it.effect("a Project move that starts during a sweep keeps the manager phases", () =>
    run(({ seed, onDelete, count, sweep }) =>
      Effect.gen(function* () {
        yield* seed.thread("t", "archived");
        yield* seed.phase("phase", "t");
        // Sign-ins are the step before the phases.
        yield* seed.expiredSignIn("s");
        yield* onDelete(
          "auth_sessions",
          "1",
          "INSERT OR IGNORE INTO project_move_fences (project_id, move_id) VALUES ('proj-1', 'move-1')",
        );
        const result = yield* sweep();
        expect(result.blockedReasons).toEqual(["active_project_move_fence"]);
        expect(yield* count("auth_sessions", "1")).toBe(0);
        expect(yield* count("manager_phases", "1")).toBe(1);
      }),
    ),
  );

  it.effect("a Project move that starts during a sweep keeps the receipts", () =>
    run(({ seed, onDelete, count, sweep }) =>
      Effect.gen(function* () {
        yield* seed.thread("t", "live");
        yield* seed.events("t", 20);
        yield* seed.receipts("t", 20);
        yield* onDelete(
          "orchestration_events",
          "OLD.stream_id = 't'",
          "INSERT OR IGNORE INTO project_move_fences (project_id, move_id) VALUES ('proj-1', 'move-1')",
        );
        yield* sweep();
        expect(yield* count("orchestration_events", "1")).toBe(0);
        expect(yield* count("orchestration_command_receipts", "1")).toBe(20);
      }),
    ),
  );

  it.effect("a held delivery alone keeps old activities", () =>
    run(({ seed, count, sweep }) =>
      Effect.gen(function* () {
        for (const thread of ["held", "idle"]) {
          yield* seed.thread(thread, "live");
          yield* seed.activities(thread, 3);
        }
        yield* seed.heldDelivery("held");
        yield* sweep();
        expect(yield* count("projection_thread_activities", "thread_id = 'held'")).toBe(3);
        expect(yield* count("projection_thread_activities", "thread_id = 'idle'")).toBe(0);
      }),
    ),
  );

  it.effect("a held delivery alone keeps imported transcripts", () =>
    run(({ seed, count, sweep }) =>
      Effect.gen(function* () {
        for (const thread of ["held", "idle"]) {
          yield* seed.thread(thread, "live");
          yield* seed.transcripts(thread);
        }
        yield* seed.heldDelivery("held");
        yield* sweep();
        const kept = (thread: string) =>
          count("provider_session_runtime", `thread_id = '${thread}' AND ${TRANSCRIPTS}`);
        expect(yield* kept("held")).toBe(1);
        expect(yield* kept("idle")).toBe(0);
      }),
    ),
  );

  it.effect("a held delivery alone keeps receipts", () =>
    run(({ seed, count, sweep }) =>
      Effect.gen(function* () {
        for (const thread of ["held", "idle"]) {
          yield* seed.thread(thread, "live");
          yield* seed.receipts(thread, 3);
        }
        yield* seed.heldDelivery("held");
        yield* sweep();
        const kept = (thread: string) =>
          count("orchestration_command_receipts", `command_id GLOB 'cmd-${thread}-*'`);
        expect(yield* kept("held")).toBe(3);
        expect(yield* kept("idle")).toBe(0);
      }),
    ),
  );

  it.effect("a held delivery alone keeps a manager phase", () =>
    run(({ sql, seed, sweep }) =>
      Effect.gen(function* () {
        for (const thread of ["held", "idle"]) {
          yield* seed.thread(thread, "settled");
          yield* seed.phase(`phase-${thread}`, thread);
        }
        yield* seed.heldDelivery("held");
        yield* sweep();
        expect(yield* sql`SELECT request_id AS id FROM manager_phases`).toEqual([
          { id: "phase-held" },
        ]);
      }),
    ),
  );

  it.effect("a result the agent still owes keeps the agent's thread", () =>
    run(({ seed, count, sweep }) =>
      Effect.gen(function* () {
        for (const thread of ["agent", "idle", "asker"]) yield* seed.thread(thread, "live");
        for (const thread of ["agent", "idle"]) {
          yield* seed.events(thread, 3);
          yield* seed.activities(thread, 3);
        }
        yield* seed.owedResult("agent", "asker");
        yield* sweep();
        for (const [thread, rows] of [
          ["agent", 3],
          ["idle", 0],
        ] as const) {
          expect(yield* count("orchestration_events", `stream_id = '${thread}'`)).toBe(rows);
          expect(yield* count("projection_thread_activities", `thread_id = '${thread}'`)).toBe(
            rows,
          );
        }
      }),
    ),
  );

  it.effect("skips a Project whose deliveries cannot be read, and only that one", () =>
    run(({ sql, seed, count, sweep }) =>
      Effect.gen(function* () {
        yield* seed.project("proj-2");
        for (const [thread, project] of [
          ["held", "proj-1"],
          ["same-project", "proj-1"],
          ["other-project", "proj-2"],
        ] as const) {
          yield* seed.thread(thread, "live", project);
          yield* seed.events(thread, 3);
          yield* seed.receipts(thread, 3);
        }
        yield* seed.heldDelivery("held");
        // The delivery is found and then fails to decode.
        yield* sql`UPDATE projection_threads SET runtime_mode = 'unknown' WHERE thread_id = 'held'`;
        yield* sweep();
        for (const [thread, rows] of [
          ["held", 3],
          ["same-project", 3],
          ["other-project", 0],
        ] as const) {
          expect(yield* count("orchestration_events", `stream_id = '${thread}'`)).toBe(rows);
          expect(
            yield* count("orchestration_command_receipts", `command_id GLOB 'cmd-${thread}-*'`),
          ).toBe(rows);
        }
      }),
    ),
  );
});

describe("retention when owed results cannot be read", () => {
  it.effect.each(["owedResult", "owedContinuation"] as const)(
    "skips a Project whose %s fails to decode, and only that one",
    (owed) =>
      run(({ sql, seed, count, sweep }) =>
        Effect.gen(function* () {
          yield* seed.project("proj-2");
          for (const [thread, project] of [
            ["agent", "proj-1"],
            ["asker", "proj-1"],
            ["same-project", "proj-1"],
            ["other-project", "proj-2"],
          ] as const) {
            yield* seed.thread(thread, "live", project);
            yield* seed.events(thread, 3);
          }
          yield* seed[owed]("agent", "asker");
          // The request is found, and then its path back is not a list of threads.
          yield* sql`UPDATE projection_thread_messages
            SET source_json = json_set(source_json, '$.replyPath', 'unknown')
            WHERE message_id = 'request'`;
          const queries = makeAgentPushQueries(sql);
          const failed = <A, E>(read: Effect.Effect<A, E>) =>
            Effect.match(read, { onFailure: () => true, onSuccess: () => false });
          expect(yield* failed(queries.listOwedResults(ProjectId.make("proj-1")))).toBe(
            owed === "owedResult",
          );
          expect(yield* failed(queries.listOwedContinuations(ProjectId.make("proj-1")))).toBe(
            owed === "owedContinuation",
          );
          yield* sweep();
          for (const [thread, rows] of [
            ["agent", 3],
            ["same-project", 3],
            ["other-project", 0],
          ] as const)
            expect(yield* count("orchestration_events", `stream_id = '${thread}'`)).toBe(rows);
        }),
      ),
  );
});

describe("retention on a server that is always busy", () => {
  it.effect("gives soft-deleted threads and manager phases a turn", () =>
    run(({ seed, count, busySweep }) =>
      Effect.gen(function* () {
        for (const thread of ["a", "b"]) {
          yield* seed.thread(thread, "deleted");
          yield* seed.events(thread, 20);
          yield* seed.messages(thread, 20);
        }
        yield* seed.phase("phase", "a");
        yield* busySweep;
        expect(yield* count("manager_phases", "1")).toBe(0);
        // Deleting ends the turn, so one thread per sweep.
        expect(yield* count("projection_threads", "1")).toBe(1);
        yield* busySweep;
        expect(yield* count("projection_threads", "1")).toBe(0);
      }),
    ),
  );

  it.effect("gets past more protected receipts than fit in one read", () =>
    run(({ sql, seed, count, busySweep }) =>
      Effect.gen(function* () {
        yield* seed.thread("t", "deleted");
        yield* seed.receipts("t", 600);
        yield* sql`UPDATE orchestration_command_receipts SET command_id = 'cp-send:' || command_id`;
        yield* busySweep;
        expect(yield* count("projection_threads", "1")).toBe(0);
        expect(yield* count("orchestration_command_receipts", "1")).toBe(600);
      }),
    ),
  );

  it.effect("deletes at least 500 events of a live thread", () =>
    run(({ seed, count, busySweep }) =>
      Effect.gen(function* () {
        yield* seed.thread("t", "live");
        yield* seed.events("t", 1_000);
        yield* busySweep;
        // Three reads of 200.
        expect(yield* count("orchestration_events", "1")).toBe(400);
      }),
    ),
  );

  it.effect("resumes the search for old rows after the threads it has searched", () =>
    run(({ seed, count, busySweep }) =>
      Effect.gen(function* () {
        for (let index = 0; index < 25; index += 1)
          yield* seed.thread(`t-${String(index).padStart(2, "0")}`, "live");
        yield* seed.events("t-24", 3);
        yield* busySweep;
        yield* busySweep;
        expect(yield* count("orchestration_events", "1")).toBe(3);
        yield* busySweep;
        expect(yield* count("orchestration_events", "1")).toBe(0);
      }),
    ),
  );

  it.effect("a sweep that deletes nothing is no backlog, even in the middle of a pass", () =>
    run(({ seed, busySweep }) =>
      Effect.gen(function* () {
        yield* seed.thread("t-00", "live");
        yield* seed.events("t-00", 3);
        for (let index = 1; index < 35; index += 1)
          yield* seed.thread(`t-${String(index).padStart(2, "0")}`, "live");
        const first = yield* busySweep;
        expect(first.deletedRows.orchestrationEvents).toBe(3);
        expect(first.moreToDelete).toBe(true);
        const second = yield* busySweep;
        expect(second.deletedRows.orchestrationEvents).toBe(0);
        expect(second.exhausted).toBe(false);
        expect(second.moreToDelete).toBe(false);
      }),
    ),
  );
});

it.effect("no committed delete is above the watermark", () =>
  run(({ sql, seed, sweep }) =>
    Effect.gen(function* () {
      yield* seed.thread("t", "live");
      yield* seed.events("t");
      yield* sql`CREATE TABLE seen (gap INTEGER)`;
      // The watermark moves after the rows of its step, in the same transaction.
      yield* sql.unsafe(`CREATE TRIGGER watermark AFTER UPDATE ON orchestration_retention_state BEGIN
        INSERT INTO seen SELECT NEW.pruned_through_sequence
          - (COALESCE((SELECT MIN(sequence) FROM orchestration_events), ${ROWS + 1}) - 1); END`);
      yield* sweep();
      const gaps = yield* sql<{ readonly gap: number }>`SELECT gap FROM seen`;
      expect(gaps.length).toBeGreaterThan(1);
      expect(gaps.every(({ gap }) => gap === 0)).toBe(true);
    }),
  ),
);
