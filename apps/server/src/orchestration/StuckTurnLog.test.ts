import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  ClaudeSettings,
  type ProviderSession,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
} from "@cp/contracts";
import * as NodeSqliteClient from "@cp/shared/nodeSqliteClient";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";
import * as Tracer from "effect/Tracer";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { makeClaudeAdapter } from "../provider/Layers/ClaudeAdapter.ts";
import {
  ProviderService,
  type ProviderServiceShape,
} from "../provider/Services/ProviderService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { registerDrain, serviceDrain } from "../serviceDrain.ts";
import { ProviderRuntimeIngestionService } from "./Services/ProviderRuntimeIngestion.ts";
import {
  CHECK_INTERVAL_MS,
  countWaitingMessages,
  DRAIN_TIMEOUT_MS,
  readSavedSessions,
  StuckTurnLogLive,
} from "./StuckTurnLog.ts";
import * as ThreadBackgroundLiveness from "./ThreadBackgroundLiveness.ts";

const at = (minutes: number) => DateTime.formatIso(DateTime.makeUnsafe(minutes * 60_000));
const claude = ProviderDriverKind.make("claudeAgent");
const thread = ThreadId.make("thread");
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeSettings = Schema.decodeSync(ClaudeSettings);

type Line = { readonly event: string; readonly fields: Record<string, unknown> };
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const session = (
  threadId = thread,
  overrides: Partial<ProviderSession> = {},
): Mutable<ProviderSession> => ({
  provider: claude,
  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  status: "ready",
  runtimeMode: "full-access",
  threadId,
  createdAt: at(0),
  updatedAt: at(2),
  ...overrides,
});

const table = (sql: SqlClient.SqlClient, name: string) =>
  sql.unsafe<Record<string, unknown>>(`SELECT * FROM ${name} ORDER BY rowid`);
const TABLES = [
  "projection_threads",
  "projection_thread_sessions",
  "projection_turns",
  "projection_thread_messages",
  "provider_session_runtime",
  "orchestration_events",
  "orchestration_command_receipts",
];

/** The incident: saved as running on `turn` since minute 1 while the adapter is idle. */
const stick = Effect.fn("stick")(function* (id: string = thread, provider: string = claude) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at)
    VALUES (${id}, 'project', 'SECRET title', ${at(0)}, ${at(0)})`;
  yield* sql`INSERT INTO projection_thread_sessions
    (thread_id, status, provider_name, active_turn_id, updated_at)
    VALUES (${id}, 'running', ${provider}, 'turn', ${at(1)})`;
  yield* sql`INSERT INTO projection_turns
    (thread_id, turn_id, state, requested_at, started_at, checkpoint_files_json)
    VALUES (${id}, 'turn', 'running', ${at(1)}, ${at(1)}, '[]')`;
  yield* sql`INSERT INTO provider_session_runtime
    (thread_id, provider_name, adapter_key, status, last_seen_at, runtime_payload_json)
    VALUES (${id}, ${provider}, ${provider}, 'running', ${at(1)}, '{}')`;
});

const pendingStart = (sql: SqlClient.SqlClient, messageId = "message") =>
  sql`INSERT INTO projection_turns
    (thread_id, pending_message_id, state, requested_at, checkpoint_files_json)
    VALUES (${thread}, ${messageId}, 'pending', ${at(2)}, '[]')`;

const makeHarness = Effect.gen(function* () {
  yield* runMigrations();
  const sql = yield* SqlClient.SqlClient;
  const lines: Array<Line> = [];
  const spans: Array<Tracer.NativeSpan> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  const state = {
    sessions: [session()] as ReadonlyArray<ProviderSession>,
    drain: Effect.void as Effect.Effect<void>,
    drains: 0,
    queries: 0,
    frozenMs: 0,
  };
  const liveness = ThreadBackgroundLiveness.make();
  const logger = Logger.make(({ message }) => {
    const [event, fields] = Array.isArray(message) ? message : [message];
    if (String(event).startsWith("provider.turn.stuck."))
      lines.push({ event: String(event).slice(20), fields: (fields ?? {}) as Line["fields"] });
  });
  // Every other provider or ingestion call dies, so any change it tried to make fails the test.
  const only = <T extends object>(allowed: Partial<T>) =>
    new Proxy(allowed, {
      get: (target, key) =>
        key in target
          ? target[key as keyof T]
          : () => Effect.die(new Error(`Unexpected call: ${String(key)}`)),
    }) as T;
  const spiedSql = new Proxy(sql, {
    apply: (target, self, args) => {
      state.queries += 1;
      return Reflect.apply(target, self, args);
    },
  });
  // A frozen or sleeping server wakes with the wall clock far past its timer.
  const clock = yield* Clock.Clock;
  const wallClock: Clock.Clock = {
    currentTimeMillis: Effect.map(clock.currentTimeMillis, (now) => now + state.frozenMs),
    currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe() + state.frozenMs,
    currentTimeNanos: clock.currentTimeNanos,
    currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
    monotonicTimeNanos: clock.monotonicTimeNanos,
    monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
    sleep: (duration) => clock.sleep(duration),
  };
  const layer = StuckTurnLogLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(SqlClient.SqlClient, spiedSql),
        Layer.succeed(Clock.Clock, wallClock),
        Layer.succeed(
          ProviderService,
          only<ProviderServiceShape>({ listSessions: () => Effect.sync(() => state.sessions) }),
        ),
        Layer.succeed(ProviderRuntimeIngestionService, {
          start: () => Effect.die("unexpected start"),
          drain: Effect.suspend(() => {
            state.drains += 1;
            return state.drain;
          }),
        }),
        Layer.succeed(ThreadBackgroundLiveness.ThreadBackgroundLivenessService, liveness),
        Layer.succeed(Tracer.Tracer, tracer),
        Logger.layer([logger, Logger.tracerLogger], { mergeWithExisting: false }),
      ),
    ),
  );
  return {
    sql,
    lines,
    spans,
    state,
    liveness,
    events: () => lines.map((line) => line.event),
    /** Starts one server's log. It checks at once. */
    start: Effect.gen(function* () {
      const scope = yield* Scope.make();
      yield* Layer.buildWithScope(layer, scope);
      yield* TestClock.adjust(0);
      return scope;
    }),
    next: TestClock.adjust(CHECK_INTERVAL_MS),
    snapshot: Effect.forEach(TABLES, (name) => table(sql, name)),
  };
});

type Harness = Effect.Success<typeof makeHarness>;
const test = (
  name: string,
  body: (harness: Harness) => Effect.Effect<void, SqlError, SqlClient.SqlClient | Scope.Scope>,
) =>
  it.effect(name, () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10 * 60_000);
      yield* body(yield* makeHarness);
    }).pipe(Effect.scoped, Effect.provide(NodeSqliteClient.layerMemory())),
  );

describe("StuckTurnLog", () => {
  test("logs the incident's state once as would-close and changes nothing", (h) =>
    Effect.gen(function* () {
      yield* stick();
      const message = (id: string, createdAt: string) =>
        h.sql`INSERT INTO projection_thread_messages
          (message_id, thread_id, role, text, is_streaming, created_at, updated_at)
          VALUES (${id}, ${thread}, 'user', 'SECRET /home/me', 0, ${createdAt}, ${createdAt})`;
      yield* message("cp-push:before-the-turn", at(0));
      yield* message("cp-push:waiting", at(3));
      yield* message("cp-send:waiting", at(4));
      yield* message("cp-send:started", at(5));
      yield* message("typed-by-the-user", at(6));
      yield* h.sql`INSERT INTO orchestration_command_receipts
        (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status)
        VALUES ('cp-start:cp-send:started', 'thread', ${thread}, ${at(5)}, 1, 'accepted')`;
      h.state.sessions = [session(thread, { cwd: "/SECRET/path" })];
      const before = [yield* h.snapshot, structuredClone(h.state.sessions)];

      yield* h.start;
      assert.deepEqual(h.events(), []);
      yield* h.next;
      assert.deepEqual(h.lines, [
        {
          event: "would-close",
          fields: {
            threadId: thread,
            turnId: "turn",
            provider: "claudeAgent",
            turnAgeMs: 12 * 60_000,
            mismatchMs: CHECK_INTERVAL_MS,
            startedBy: "background",
            waitingMessages: 2,
            guards: {
              onTime: true,
              drained: true,
              unchanged: true,
              adapterIdle: true,
              noBackgroundWork: true,
              noPendingStart: true,
              noPendingInput: true,
              noServerUpdate: true,
            },
            heldBy: {},
          },
        },
      ]);
      for (let index = 0; index < 5; index += 1) yield* h.next;
      assert.lengthOf(h.lines, 1);
      assert.equal(h.state.drains, 1);
      // The trace file keeps only log lines written inside a span.
      const saved = h.spans.flatMap((span) => span.events.map(([name]) => name));
      assert.lengthOf(saved, 1);
      assert.include(saved[0], "provider.turn.stuck.would-close");
      assert.include(saved[0], "waitingMessages");
      const logged = encodeJson(h.lines);
      assert.include(logged, thread);
      assert.notInclude(logged, "SECRET");
      assert.deepEqual([yield* h.snapshot, h.state.sessions], before);
    }));

  test("says when a message started the turn, or the turn is unknown", (h) =>
    Effect.gen(function* () {
      yield* stick();
      yield* stick("other");
      yield* h.sql`UPDATE projection_turns SET pending_message_id = 'm' WHERE thread_id = ${thread}`;
      yield* h.sql`DELETE FROM projection_turns WHERE thread_id = 'other'`;
      h.state.sessions = [session(), session(ThreadId.make("other"))];
      yield* h.start;
      yield* h.next;
      assert.sameDeepMembers(
        h.lines.map((line) => [line.fields.threadId, line.fields.startedBy]),
        [
          [thread, "message"],
          ["other", "unknown"],
        ],
      );
    }));

  describe("guards", () => {
    const holds: ReadonlyArray<{
      readonly name: string;
      readonly guard: string;
      readonly on: (h: Harness) => Effect.Effect<unknown, SqlError>;
      readonly off: (h: Harness) => Effect.Effect<unknown, SqlError>;
    }> = [
      {
        name: "a background task or subagent the adapter tracks",
        guard: "noBackgroundWork",
        on: (h) =>
          Effect.sync(
            () => (h.state.sessions = [session(thread, { claudeHasBackgroundWork: true })]),
          ),
        off: (h) => Effect.sync(() => (h.state.sessions = [session()])),
      },
      {
        name: "background work only ingestion tracks",
        guard: "noBackgroundWork",
        on: (h) =>
          Effect.sync(() =>
            h.liveness.recordTaskLiveness({
              threadId: thread,
              taskId: "task",
              taskType: "local_agent",
              status: undefined,
              kind: "started",
            }),
          ),
        off: (h) => Effect.sync(() => h.liveness.clearThreadLiveness(thread)),
      },
      {
        name: "a message being sent, or a requested compaction",
        guard: "noPendingStart",
        on: (h) => pendingStart(h.sql),
        off: (h) => h.sql`DELETE FROM projection_turns WHERE turn_id IS NULL`,
      },
      {
        name: "a pending approval",
        guard: "noPendingInput",
        on: (h) => h.sql`UPDATE projection_threads SET pending_approval_count = 1`,
        off: (h) => h.sql`UPDATE projection_threads SET pending_approval_count = 0`,
      },
      {
        name: "a pending question",
        guard: "noPendingInput",
        on: (h) => h.sql`UPDATE projection_threads SET pending_user_input_count = 1`,
        off: (h) => h.sql`UPDATE projection_threads SET pending_user_input_count = 0`,
      },
      ...["continueAfterServerUpdate", "continueAfterServerUpdatePrepared"].map((key) => ({
        name: `a server update marker (${key})`,
        guard: "noServerUpdate",
        on: (h: Harness) =>
          h.sql`UPDATE provider_session_runtime SET runtime_payload_json = json_object(${key}, 'turn')`,
        off: (h: Harness) =>
          h.sql`UPDATE provider_session_runtime SET runtime_payload_json = json_object(${key}, NULL)`,
      })),
      ...(["connecting", "error"] as const).map((status) => ({
        name: `an adapter session that is ${status}`,
        guard: "adapterIdle",
        on: (h: Harness) => Effect.sync(() => (h.state.sessions = [session(thread, { status })])),
        off: (h: Harness) => Effect.sync(() => (h.state.sessions = [session()])),
      })),
      {
        name: "two live sessions while the thread changes provider account",
        guard: "adapterIdle",
        on: (h) =>
          Effect.sync(
            () =>
              (h.state.sessions = [
                session(),
                session(thread, { providerInstanceId: ProviderInstanceId.make("claude-work") }),
              ]),
          ),
        off: (h) => Effect.sync(() => (h.state.sessions = [session()])),
      },
    ];
    for (const hold of holds)
      test(`is held by ${hold.name}, then needs another full wait`, (h) =>
        Effect.gen(function* () {
          yield* stick();
          yield* hold.on(h);
          yield* h.start;
          for (let index = 0; index < 4; index += 1) yield* h.next;
          assert.deepEqual(h.events(), ["held"]);
          const guards = h.lines[0]!.fields.guards as Record<string, boolean>;
          assert.deepEqual(
            Object.keys(guards).filter((name) => !guards[name]),
            [hold.guard],
          );
          yield* hold.off(h);
          yield* h.next;
          assert.deepEqual(h.events(), ["held"]);
          yield* h.next;
          assert.deepEqual(h.events(), ["held", "would-close"]);
          assert.deepEqual(h.lines[1]!.fields.heldBy, { [hold.guard]: 4, unchanged: 1 });
        }));

    test("is held while the service drains for an update", (h) =>
      Effect.gen(function* () {
        yield* stick();
        const unregister = registerDrain(() => Promise.resolve(true));
        yield* Effect.addFinalizer(() => Effect.sync(unregister));
        assert.equal(yield* Effect.promise(() => serviceDrain()!.drain()), "drained");
        yield* h.start;
        yield* h.next;
        assert.deepEqual(h.events(), ["held"]);
        assert.deepEqual(h.lines[0]!.fields.heldBy, { noServerUpdate: 1 });
        yield* Effect.promise(() => serviceDrain()!.resume());
        yield* h.next;
        yield* h.next;
        assert.deepEqual(h.events(), ["held", "would-close"]);
      }));

    test("is held while ingestion still has events to handle", (h) =>
      Effect.gen(function* () {
        yield* stick();
        h.state.drain = Effect.never;
        yield* h.start;
        yield* h.next;
        assert.deepEqual(h.events(), []);
        yield* TestClock.adjust(DRAIN_TIMEOUT_MS);
        assert.deepEqual(h.events(), ["held"]);
        assert.deepEqual(h.lines[0]!.fields.heldBy, { drained: 1 });
        h.state.drain = Effect.void;
        yield* h.next;
        assert.deepEqual(h.events(), ["held", "would-close"]);
      }));

    test("says nothing when the queued turn end is handled during the check", (h) =>
      Effect.gen(function* () {
        yield* stick();
        h.state.drain = h.sql`UPDATE projection_thread_sessions
          SET status = 'ready', active_turn_id = NULL`.pipe(Effect.orDie, Effect.asVoid);
        yield* h.start;
        yield* h.next;
        yield* h.next;
        assert.deepEqual(h.events(), []);
      }));

    test("looks again after the drain, in case Claude just started another turn", (h) =>
      Effect.gen(function* () {
        yield* stick();
        h.state.drain = Effect.sync(() => {
          h.state.sessions = [
            session(thread, { status: "running", activeTurnId: TurnId.make("next") }),
          ];
        });
        yield* h.start;
        yield* h.next;
        assert.deepEqual(h.events(), ["held"]);
        assert.deepEqual(h.lines[0]!.fields.heldBy, { unchanged: 1, adapterIdle: 1 });
      }));

    test("is held while the adapter names another turn", (h) =>
      Effect.gen(function* () {
        yield* stick();
        yield* h.start;
        h.state.sessions = [session(thread, { activeTurnId: TurnId.make("next") })];
        for (let index = 0; index < 4; index += 1) yield* h.next;
        assert.deepEqual(h.events(), ["held"]);
      }));

    test("is held when the saved session or the adapter session changed since the last check", (h) =>
      Effect.gen(function* () {
        yield* stick();
        yield* h.start;
        yield* h.sql`UPDATE projection_thread_sessions SET updated_at = ${at(11)}`;
        yield* h.next;
        // A short turn or a replaced session since the last check.
        h.state.sessions = [session(thread, { updatedAt: at(14) })];
        yield* h.next;
        h.state.sessions = [session(thread, { createdAt: at(17), updatedAt: at(14) })];
        yield* h.next;
        assert.deepEqual(h.events(), ["held"]);
        yield* h.next;
        assert.deepEqual(h.events(), ["held", "would-close"]);
        assert.deepEqual(h.lines[1]!.fields.heldBy, { unchanged: 3 });
      }));

    test("is held after the server was frozen or asleep between checks", (h) =>
      Effect.gen(function* () {
        yield* stick();
        yield* h.start;
        h.state.frozenMs = 60 * 60_000;
        yield* h.next;
        assert.deepEqual(h.events(), ["held"]);
        assert.deepEqual(h.lines[0]!.fields.heldBy, { onTime: 1 });
        yield* h.next;
        assert.deepEqual(h.events(), ["held", "would-close"]);
      }));
  });

  test("ignores a turn the adapter is still running, however long it takes", (h) =>
    Effect.gen(function* () {
      yield* stick();
      h.state.sessions = [
        session(thread, { status: "running", activeTurnId: TurnId.make("turn") }),
      ];
      yield* h.start;
      for (let index = 0; index < 40; index += 1) yield* h.next;
      assert.deepEqual(h.events(), []);
      assert.equal(h.state.queries, 0);
      assert.equal(h.state.drains, 0);
    }));

  test("says nothing once the adapter reports the same turn again", (h) =>
    Effect.gen(function* () {
      yield* stick();
      yield* h.start;
      h.state.sessions = [
        session(thread, { status: "running", activeTurnId: TurnId.make("turn") }),
      ];
      yield* h.next;
      yield* h.next;
      assert.deepEqual(h.events(), []);
    }));

  test("ignores threads that are starting, ready or already gone", (h) =>
    Effect.gen(function* () {
      yield* stick();
      yield* stick("ready");
      yield* stick("deleted");
      yield* h.sql`UPDATE projection_thread_sessions SET status = 'starting' WHERE thread_id = ${thread}`;
      yield* h.sql`UPDATE projection_thread_sessions SET status = 'ready', active_turn_id = NULL
        WHERE thread_id = 'ready'`;
      yield* h.sql`UPDATE projection_threads SET deleted_at = ${at(2)} WHERE thread_id = 'deleted'`;
      h.state.sessions = [thread, "ready", "deleted"].map((id) => session(ThreadId.make(id)));
      yield* h.start;
      yield* h.next;
      yield* h.next;
      assert.deepEqual(h.events(), []);
      assert.equal(h.state.drains, 0);
    }));

  test("reads nothing when no provider session is live", (h) =>
    Effect.gen(function* () {
      yield* stick();
      h.state.sessions = [];
      yield* h.start;
      yield* h.next;
      assert.equal(h.state.queries, 0);
      assert.equal(h.state.drains, 0);
    }));

  test("logs once when a reported turn clears by itself, and nothing for a short mismatch", (h) =>
    Effect.gen(function* () {
      const end = h.sql`UPDATE projection_thread_sessions SET status = 'ready', active_turn_id = NULL`;
      yield* stick();
      yield* h.start;
      yield* end;
      yield* h.next;
      assert.deepEqual(h.events(), []);

      yield* h.sql`UPDATE projection_thread_sessions SET status = 'running', active_turn_id = 'turn'`;
      yield* h.next;
      yield* h.next;
      yield* end;
      yield* h.next;
      yield* h.next;
      assert.deepEqual(h.events(), ["would-close", "cleared"]);
      assert.deepEqual(h.lines[1]!.fields, {
        threadId: thread,
        turnId: "turn",
        verdict: "would-close",
        mismatchMs: 2 * CHECK_INTERVAL_MS,
        savedStatus: "ready",
        savedTurnId: null,
        heldBy: {},
      });
    }));

  test("keeps one report while Claude runs later turns, then follows a new stuck turn", (h) =>
    Effect.gen(function* () {
      yield* stick();
      yield* h.start;
      yield* h.next;
      h.state.sessions = [session(thread, { status: "running", activeTurnId: TurnId.make("b") })];
      yield* h.next;
      h.state.sessions = [session(thread, { updatedAt: at(16) })];
      yield* h.next;
      yield* h.next;
      assert.deepEqual(h.events(), ["would-close"]);
      yield* h.sql`UPDATE projection_thread_sessions SET active_turn_id = 'later'`;
      yield* h.next;
      yield* h.next;
      assert.deepEqual(h.events(), ["would-close", "cleared", "would-close"]);
      assert.equal(h.lines[1]!.fields.savedTurnId, "later");
      assert.equal(h.lines[2]!.fields.turnId, "later");
    }));

  test("starts over after a restart", (h) =>
    Effect.gen(function* () {
      yield* stick();
      const first = yield* h.start;
      yield* h.next;
      yield* Scope.close(first, yield* Effect.exit(Effect.void));
      h.state.sessions = [];
      yield* h.start;
      yield* h.next;
      assert.deepEqual(h.events(), ["would-close"]);
      // The thread is resumed, still saved as running on the old turn.
      h.state.sessions = [session(thread, { createdAt: at(16), updatedAt: at(16) })];
      yield* h.next;
      assert.deepEqual(h.events(), ["would-close"]);
      yield* h.next;
      assert.deepEqual(h.events(), ["would-close", "would-close"]);
    }));

  test("judges several threads separately", (h) =>
    Effect.gen(function* () {
      for (const id of ["stuck", "held", "busy"]) yield* stick(id);
      yield* h.sql`UPDATE projection_threads SET pending_approval_count = 1 WHERE thread_id = 'held'`;
      h.state.sessions = [
        session(ThreadId.make("stuck")),
        session(ThreadId.make("held")),
        session(ThreadId.make("busy"), { status: "running", activeTurnId: TurnId.make("turn") }),
      ];
      yield* h.start;
      yield* h.next;
      assert.sameDeepMembers(
        h.lines.map((line) => [line.event, line.fields.threadId]),
        [
          ["would-close", "stuck"],
          ["held", "held"],
        ],
      );
      assert.equal(h.state.drains, 1);
    }));

  test("logs only the mismatch for another provider", (h) =>
    Effect.gen(function* () {
      yield* stick(thread, "codex");
      h.state.sessions = [session(thread, { provider: ProviderDriverKind.make("codex") })];
      yield* h.start;
      yield* h.next;
      yield* h.next;
      assert.deepEqual(h.events(), ["mismatch"]);
      assert.notProperty(h.lines[0]!.fields, "guards");
    }));

  test("keeps checking after a check fails", (h) =>
    Effect.gen(function* () {
      yield* stick();
      yield* h.start;
      h.state.drain = Effect.die("broken");
      yield* h.next;
      assert.deepEqual(h.events(), ["check-failed"]);
      h.state.drain = Effect.void;
      yield* h.next;
      assert.deepEqual(h.events(), ["check-failed", "would-close"]);
    }));

  test("changes nothing whatever it logs", (h) =>
    Effect.gen(function* () {
      for (const id of [thread, "held", "other"])
        yield* stick(id, id === "other" ? "codex" : claude);
      yield* h.sql`UPDATE projection_threads SET pending_approval_count = 1 WHERE thread_id = 'held'`;
      yield* pendingStart(h.sql);
      h.state.sessions = [thread, "held", "other"].map((id) => session(ThreadId.make(id)));
      const before = [yield* h.snapshot, structuredClone(h.state.sessions)];
      yield* h.start;
      for (let index = 0; index < 4; index += 1) yield* h.next;
      assert.sameMembers(h.events(), ["held", "held", "mismatch"]);
      assert.deepEqual([yield* h.snapshot, h.state.sessions], before);
    }));

  it.effect("never judges a real Claude turn during tools, subagents or compaction", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10 * 60_000);
      const h = yield* makeHarness;
      const output = yield* Queue.unbounded<SDKMessage>();
      const adapter = yield* makeClaudeAdapter(decodeSettings({}), {
        createQuery: () => ({
          [Symbol.asyncIterator]: () =>
            Stream.toAsyncIterable(Stream.fromQueue(output))[Symbol.asyncIterator](),
          initializationResult: async () => ({}),
          setModel: async () => {},
          setPermissionMode: async () => {},
          setMaxThinkingTokens: async () => {},
          close: () => {},
        }),
      });
      yield* adapter.startSession({ threadId: thread, runtimeMode: "full-access" });
      const turn = yield* adapter.sendTurn({ threadId: thread, input: "go", attachments: [] });
      yield* stick();
      yield* h.sql`UPDATE projection_thread_sessions SET active_turn_id = ${turn.turnId}`;
      const sync = Effect.map(adapter.listSessions(), (sessions) => (h.state.sessions = sessions));
      yield* sync;
      yield* h.start;
      const step = Effect.fn("step")(function* (type: string, message: Record<string, unknown>) {
        const seen = yield* Deferred.make<void>();
        yield* Queue.offer(output, { session_id: "native", uuid: type, ...message } as never);
        yield* adapter.streamEvents.pipe(
          Stream.takeUntil((event) => event.type === type),
          Stream.runDrain,
          Effect.andThen(Deferred.succeed(seen, undefined)),
        );
        yield* Deferred.await(seen);
        yield* sync;
        for (let index = 0; index < 3; index += 1) yield* h.next;
      });
      yield* step("item.started", {
        type: "stream_event",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "tool", name: "Bash", input: { command: "x" } },
        },
      });
      yield* step("task.started", {
        type: "system",
        subtype: "task_started",
        task_id: "task",
        description: "work",
        task_type: "local_agent",
      });
      yield* step("session.state.changed", {
        type: "system",
        subtype: "status",
        status: "compacting",
      });
      assert.deepEqual(h.events(), []);
      yield* step("turn.completed", {
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        user_message_uuids: [turn.turnId],
      });
      // Saved state never learned about the end, but the subagent is still working.
      assert.deepEqual(h.events(), ["held"]);
      assert.include(h.lines[0]!.fields.heldBy, { noBackgroundWork: 1 });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeSqliteClient.layerMemory(),
          ServerConfig.layerTest(process.cwd(), process.cwd()),
          ServerSettingsService.layerTest(),
        ).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
  );

  test("seeks by thread in every lookup", (h) =>
    Effect.gen(function* () {
      const planOf = Effect.fn("planOf")(function* <A>(query: Effect.Effect<A, SqlError>) {
        const all = vi.spyOn(NodeSqlite.StatementSync.prototype, "all");
        const calls = yield* query.pipe(
          Effect.map(() =>
            all.mock.calls.map((params, index) => ({
              params,
              text: (all.mock.contexts[index] as NodeSqlite.StatementSync).sourceSQL,
            })),
          ),
          Effect.ensuring(Effect.sync(() => all.mockRestore())),
        );
        const rows = yield* h.sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${calls[0]!.text}`,
          calls[0]!.params,
        );
        return rows.map((row) => row.detail);
      });
      const plans = [
        yield* planOf(readSavedSessions(h.sql, [thread, "other"])),
        yield* planOf(countWaitingMessages(h.sql, thread, at(0))),
      ];
      for (const detail of plans.flat()) assert.notMatch(detail, /^SCAN/);
      assert.match(
        plans[1]![0]!,
        /^SEARCH m USING INDEX idx_projection_thread_messages_thread_created\w* \(thread_id=\? AND created_at>\?\)/,
      );
      assert.deepEqual(plans[0], [
        "SEARCH t USING INDEX sqlite_autoindex_projection_threads_1 (thread_id=?)",
        "SEARCH s USING INDEX sqlite_autoindex_projection_thread_sessions_1 (thread_id=?)",
        "SEARCH turn USING INDEX sqlite_autoindex_projection_turns_1 (thread_id=? AND turn_id=?) LEFT-JOIN",
        "SEARCH r USING INDEX sqlite_autoindex_provider_session_runtime_1 (thread_id=?) LEFT-JOIN",
        "CORRELATED SCALAR SUBQUERY 1",
        "SEARCH p USING INDEX sqlite_autoindex_projection_turns_1 (thread_id=? AND turn_id=?)",
      ]);
    }));
});
