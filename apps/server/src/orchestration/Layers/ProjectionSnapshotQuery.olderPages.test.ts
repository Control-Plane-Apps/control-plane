import {
  EnvironmentId,
  EventId,
  ORCHESTRATION_WS_METHODS,
  ThreadId,
  TurnId,
  type OrchestrationEvent,
  type OrchestrationThread,
  type OrchestrationThreadDetailSnapshot,
  type OrchestrationThreadStreamItem,
} from "@cp/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../../../../../packages/client-runtime/src/connection/model.ts";
import { EnvironmentSupervisor } from "../../../../../packages/client-runtime/src/connection/supervisor.ts";
import { EnvironmentCacheStore } from "../../../../../packages/client-runtime/src/platform/persistence.ts";
import type { WsRpcProtocolClient } from "../../../../../packages/client-runtime/src/rpc/protocol.ts";
import type { RpcSession } from "../../../../../packages/client-runtime/src/rpc/session.ts";
import { applyThreadDetailEvent } from "../../../../../packages/client-runtime/src/state/threadReducer.ts";
import {
  makeEnvironmentThreadState,
  requestOlderThreadTurns,
  ThreadSnapshotLoader,
  type EnvironmentThreadState,
} from "../../../../../packages/client-runtime/src/state/threads.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import * as ThreadBackgroundLiveness from "../ThreadBackgroundLiveness.ts";
import { encodeThreadDetailPageCursor } from "../threadDetailCursor.ts";
import * as ThreadPlanProgress from "../ThreadPlanProgress.ts";
import { ORCHESTRATION_PROJECTOR_NAMES } from "./ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";

const layer = it.layer(
  OrchestrationProjectionSnapshotQueryLive.pipe(
    Layer.provide(ThreadBackgroundLiveness.layer),
    Layer.provide(ThreadPlanProgress.layer),
    Layer.provideMerge(RepositoryIdentityResolver.layer),
    Layer.provideMerge(SqlitePersistenceMemory),
    Layer.provideMerge(NodeServices.layer),
  ),
);

const THREAD = ThreadId.make("thread-1");
const FIRST_PAGE = { turnLimit: 10 };
const T0 = "2026-01-01T00:00:00.000Z";

/**
 * Turn i is `turn-000i`. An odd turn starts at the same time as the next one,
 * so page boundaries fall between equal times. Every seventh turn has no checkpoint
 * and every fifth has a plan. `subagentsFrom` makes all turns after it
 * subagent turns. Two extra plans have no turn, or one that does not exist.
 */
const seed = Effect.fnUntraced(function* (turns: number, subagentsFrom = turns) {
  const sql = yield* SqlClient.SqlClient;
  for (const table of [
    "projection_projects",
    "projection_threads",
    "projection_turns",
    "projection_thread_messages",
    "projection_thread_activities",
    "projection_thread_proposed_plans",
    "projection_state",
  ])
    yield* sql`DELETE FROM ${sql(table)}`;
  yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES ('project-1', 'Project', '/tmp/project-1', '[]', ${T0}, ${T0})`;
  yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, model_selection_json, runtime_mode,
      interaction_mode, latest_turn_id, created_at, updated_at)
    VALUES (${THREAD}, 'project-1', 'Thread', '{"provider":"codex","model":"gpt-5-codex"}', 'full-access',
      'default', ${turns === 0 ? null : turnId(turns - 1)}, ${T0}, ${T0})`;
  const numbers = sql`WITH RECURSIVE n(i) AS (SELECT 0 WHERE ${turns} > 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ${turns}),
    t AS (SELECT i, printf('turn-%04d', i) AS id,
      strftime('%Y-%m-%dT%H:%M:%S.000Z', ${T0}, printf('+%d minutes', (i + 1) / 2)) AS at FROM n)`;
  yield* sql`${numbers} INSERT INTO projection_turns (thread_id, turn_id, pending_message_id, assistant_message_id,
      state, requested_at, started_at, completed_at, checkpoint_turn_count, checkpoint_ref, checkpoint_status,
      checkpoint_files_json)
    SELECT ${THREAD}, id, CASE WHEN i < ${subagentsFrom} THEN 'ask-' || id END, 'reply-' || id, 'completed', at, at, at,
      CASE WHEN i % 7 <> 6 THEN i + 1 END, CASE WHEN i % 7 <> 6 THEN 'ref-' || i END,
      CASE WHEN i % 7 <> 6 THEN 'ready' END,
      json_array(json_object('path', 'src/' || i || '.ts', 'kind', 'modified', 'additions', i, 'deletions', 1)) FROM t`;
  yield* sql`${numbers} INSERT INTO projection_thread_messages (message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at)
    SELECT 'ask-' || id, ${THREAD}, NULL, 'user', 'ask', 0, at, at FROM t WHERE i < ${subagentsFrom}
    UNION ALL SELECT 'reply-' || id, ${THREAD}, id, 'assistant', 'reply', 0, at, at FROM t`;
  yield* sql`${numbers} INSERT INTO projection_thread_proposed_plans (plan_id, thread_id, turn_id, plan_markdown, created_at, updated_at)
    SELECT 'plan-' || id, ${THREAD}, id, 'plan', at, at FROM t WHERE i % 5 = 0
    UNION ALL SELECT 'plan-without-turn', ${THREAD}, NULL, 'plan', ${T0}, ${T0}
    UNION ALL SELECT 'plan-of-unknown-turn', ${THREAD}, 'turn-gone', 'plan', ${T0}, ${T0}`;
  for (const projector of Object.values(ORCHESTRATION_PROJECTOR_NAMES))
    yield* sql`INSERT INTO projection_state (projector, last_applied_sequence, updated_at) VALUES (${projector}, 1, ${T0})`;
});

function turnId(index: number) {
  return TurnId.make(`turn-${String(index).padStart(4, "0")}`);
}

const read = Effect.fnUntraced(function* (window?: {
  readonly turnLimit: number;
  readonly beforeCursor?: string;
}) {
  const query = yield* ProjectionSnapshotQuery;
  return Option.getOrThrow(yield* query.getThreadDetailSnapshot(THREAD, window));
});

/** The real client state of the thread, reading its pages from the database. */
const openInClient = Effect.fnUntraced(function* () {
  const query = yield* ProjectionSnapshotQuery;
  const live = yield* Queue.unbounded<OrchestrationThreadStreamItem>();
  const older: Array<OrchestrationThreadDetailSnapshot> = [];
  const environmentId = EnvironmentId.make("environment-1");
  const target = new PrimaryConnectionTarget({
    environmentId,
    label: "Test",
    httpBaseUrl: "https://environment.example.test",
    wsBaseUrl: "wss://environment.example.test",
  });
  const client = {
    [ORCHESTRATION_WS_METHODS.subscribeThread]: () => Stream.fromQueue(live),
  } as unknown as WsRpcProtocolClient;
  const supervisor = EnvironmentSupervisor.of({
    target,
    state: yield* SubscriptionRef.make<SupervisorConnectionState>(AVAILABLE_CONNECTION_STATE),
    session: yield* SubscriptionRef.make<Option.Option<RpcSession>>(
      Option.some({
        client,
        initialConfig: Effect.succeed({ threadSnapshotPagination: true } as never),
        subscribeServerConfig: () => Stream.empty as never,
        ready: Effect.void,
        probe: Effect.void,
        closed: Effect.never,
      }),
    ),
    prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
      Option.some({
        environmentId,
        label: target.label,
        httpBaseUrl: target.httpBaseUrl,
        socketUrl: target.wsBaseUrl,
        httpAuthorization: null,
        target,
      }),
    ),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const state = yield* makeEnvironmentThreadState(THREAD).pipe(
    Effect.provideService(EnvironmentSupervisor, supervisor),
    Effect.provideService(
      EnvironmentCacheStore,
      EnvironmentCacheStore.of({
        loadThread: () => Effect.succeedNone,
        saveThread: () => Effect.void,
      } as never),
    ),
    Effect.provideService(
      ThreadSnapshotLoader,
      ThreadSnapshotLoader.of({
        load: (_prepared, threadId, window) =>
          query.getThreadDetailSnapshot(threadId, window).pipe(
            Effect.orDie,
            Effect.tap((page) =>
              Effect.sync(() => {
                if (window?.beforeCursor && Option.isSome(page)) older.push(page.value);
              }),
            ),
          ),
      }),
    ),
  );
  const pageOf = (value: EnvironmentThreadState) => Option.getOrUndefined(value.page);
  const until = (ready: (thread: OrchestrationThread, loading: boolean) => boolean) =>
    SubscriptionRef.changes(state).pipe(
      Stream.filter((value) => {
        const thread = Option.getOrUndefined(value.data);
        return thread !== undefined && ready(thread, pageOf(value)?.loadingOlder ?? false);
      }),
      Stream.runHead,
      Effect.map((value) => Option.getOrThrow(Option.getOrThrow(value).data)),
    );
  const loadAll = Effect.gen(function* () {
    for (;;) {
      const before = older.length;
      const thread = yield* until((_thread, loading) => !loading);
      const page = pageOf(yield* SubscriptionRef.get(state));
      if (!page?.hasMore) return thread;
      requestOlderThreadTurns(environmentId, THREAD);
      yield* until((_thread, loading) => older.length > before && !loading);
    }
  });
  const send = (event: Pick<OrchestrationEvent, "type" | "payload">, sequence: number) =>
    Queue.offer(live, { kind: "event", event: liveEvent(event, sequence) });
  return { older, until, loadAll, send };
});

function liveEvent(event: Pick<OrchestrationEvent, "type" | "payload">, sequence: number) {
  return {
    eventId: EventId.make(`event-${sequence}`),
    sequence,
    occurredAt: "2026-02-01T00:00:00.000Z",
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    aggregateKind: "thread",
    aggregateId: THREAD,
    ...event,
  } as Extract<OrchestrationThreadStreamItem, { kind: "event" }>["event"];
}

const reverted = { type: "thread.reverted", payload: { threadId: THREAD, turnCount: 3 } } as const;

/** What the projection keeps of the seeded thread after a revert to three turns. */
const revertInDatabase = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM projection_turns WHERE checkpoint_turn_count IS NULL OR checkpoint_turn_count > 3`;
  for (const table of ["projection_thread_messages", "projection_thread_proposed_plans"])
    yield* sql`DELETE FROM ${sql(table)} WHERE turn_id IS NOT NULL AND turn_id NOT IN (SELECT turn_id FROM projection_turns)`;
  yield* sql`UPDATE projection_state SET last_applied_sequence = 2`;
});

layer("older pages of a thread", (it) => {
  for (const [turns, subagentsFrom] of [
    [0, 0],
    [1, 1],
    [10, 10],
    [200, 200],
    [2_000, 2_000],
    // One request with 399 subagent turns, split by the 150-turn page limit.
    [420, 21],
  ] as const)
    it.effect(`merge to the whole thread: ${turns} turns, ${subagentsFrom} from the user`, () =>
      Effect.gen(function* () {
        yield* seed(turns, subagentsFrom);
        const { thread: whole } = yield* read();
        assert.lengthOf(whole.checkpoints, turns - Math.floor(turns / 7));
        assert.lengthOf(whole.proposedPlans, Math.ceil(turns / 5) + 2);

        const client = yield* openInClient();
        const merged = yield* client.loadAll;
        assert.deepStrictEqual(merged.checkpoints, whole.checkpoints);
        assert.deepStrictEqual(merged.proposedPlans, whole.proposedPlans);
        assert.deepStrictEqual(
          merged.messages.map(({ id }) => id).toSorted(),
          whole.messages.map(({ id }) => id).toSorted(),
        );
        if (turns > 150) assert.isAbove(client.older.length, 0);

        // Each older page holds exactly the checkpoints and plans of its own turns, once.
        const seen = new Set<string>();
        for (const { thread } of client.older) {
          const own = new Set(thread.messages.flatMap((row) => (row.turnId ? [row.turnId] : [])));
          assert.deepStrictEqual(
            thread.checkpoints,
            whole.checkpoints.filter((row) => own.has(row.turnId)),
          );
          assert.deepStrictEqual(
            thread.proposedPlans,
            whole.proposedPlans.filter((plan) => plan.turnId !== null && own.has(plan.turnId)),
          );
          for (const id of own) {
            assert.isFalse(seen.has(id));
            seen.add(id);
          }
        }
      }).pipe(Effect.scoped),
    );

  it.effect("the first page lists every turn for the changes panel and the phone's review", () =>
    Effect.gen(function* () {
      yield* seed(200);
      const { thread: whole } = yield* read();
      const first = yield* read(FIRST_PAGE);
      assert.isTrue(first.page?.hasMore);
      assert.isBelow(first.thread.messages.length, whole.messages.length);
      assert.deepStrictEqual(first.thread.checkpoints, whole.checkpoints);
      assert.isTrue(first.thread.checkpoints.every((row) => row.files.length === 1));
    }),
  );

  it.effect("the first page keeps an open plan from a turn that is not loaded", () =>
    Effect.gen(function* () {
      yield* seed(200);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM projection_thread_proposed_plans WHERE plan_id <> 'plan-turn-0005'`;
      const first = yield* read(FIRST_PAGE);
      assert.isFalse(first.thread.messages.some((row) => row.turnId === turnId(5)));
      assert.deepStrictEqual(
        first.thread.proposedPlans.map(({ id }) => id),
        ["plan-turn-0005"],
      );
    }),
  );

  it.effect("rewinding past the loaded turns still finds the turn it lands on", () =>
    Effect.gen(function* () {
      yield* seed(200);
      const first = yield* read(FIRST_PAGE);
      const result = applyThreadDetailEvent(first.thread, liveEvent(reverted, 2));
      if (result.kind !== "updated") return assert.fail("expected the revert to apply");
      // The web app waits for exactly this before it reports the rewind as done.
      assert.strictEqual(result.thread.latestTurn?.turnId, turnId(2));
      assert.deepStrictEqual(
        result.thread.checkpoints.map((row) => row.turnId),
        [turnId(0), turnId(1), turnId(2)],
      );
    }),
  );

  it.effect("a revert between two pages leaves only the turns that remain", () =>
    Effect.gen(function* () {
      yield* seed(200);
      const old = (yield* read(FIRST_PAGE)).page?.beforeCursor;
      const client = yield* openInClient();
      yield* client.until((thread) => thread.checkpoints.length > 3);
      yield* revertInDatabase;
      yield* client.send(reverted, 2);
      yield* client.until((thread) => thread.checkpoints.length === 3);
      const merged = yield* client.loadAll;
      const { thread: whole } = yield* read();
      assert.deepStrictEqual(merged.checkpoints, whole.checkpoints);
      // The page before the old cursor is the same as the page of what is left.
      const page = yield* read({ turnLimit: 20, beforeCursor: old! });
      assert.deepStrictEqual(page.thread.checkpoints, whole.checkpoints);
      assert.isFalse(page.page?.hasMore);
    }).pipe(Effect.scoped),
  );

  it.effect("a live checkpoint and plan for a turn that is not loaded survive its page", () =>
    Effect.gen(function* () {
      yield* seed(200);
      const client = yield* openInClient();
      yield* client.until((thread) => thread.checkpoints.length > 0);
      const { thread: whole } = yield* read();
      const files = [{ path: "live.ts", kind: "modified", additions: 9, deletions: 9 }];
      yield* client.send(
        {
          type: "thread.turn-diff-completed",
          payload: { ...whole.checkpoints[2]!, threadId: THREAD, files },
        },
        2,
      );
      const plan = { ...whole.proposedPlans.find(({ id }) => id === "plan-turn-0010")! };
      yield* client.send(
        {
          type: "thread.proposed-plan-upserted",
          payload: { threadId: THREAD, proposedPlan: { ...plan, implementedAt: T0 } },
        },
        3,
      );
      yield* client.until((thread) =>
        thread.proposedPlans.some((row) => row.implementedAt !== null),
      );
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE projection_state SET last_applied_sequence = 3`;
      const merged = yield* client.loadAll;
      assert.deepStrictEqual(
        merged.checkpoints,
        whole.checkpoints.map((row, index) => (index === 2 ? { ...row, files } : row)),
      );
      assert.lengthOf(merged.proposedPlans, whole.proposedPlans.length);
      assert.strictEqual(merged.proposedPlans.find(({ id }) => id === plan.id)?.implementedAt, T0);
    }).pipe(Effect.scoped),
  );

  it.effect("a foreign cursor reads the whole list, a cursor before the first turn none", () =>
    Effect.gen(function* () {
      yield* seed(200);
      const first = yield* read(FIRST_PAGE);
      const cursor = (threadId: string, beforeAnchorAt: string) =>
        encodeThreadDetailPageCursor({
          threadId: ThreadId.make(threadId),
          beforeAnchorAt,
          beforeTurnId: turnId(0),
        });
      const foreign = yield* read({ ...FIRST_PAGE, beforeCursor: cursor("thread-2", T0) });
      assert.deepStrictEqual(foreign.thread.checkpoints, first.thread.checkpoints);
      assert.deepStrictEqual(foreign.thread.proposedPlans, first.thread.proposedPlans);
      const empty = yield* read({ ...FIRST_PAGE, beforeCursor: cursor(THREAD, T0) });
      assert.deepStrictEqual(empty.thread.checkpoints, []);
      assert.deepStrictEqual(empty.thread.proposedPlans, []);
      assert.isFalse(empty.page?.hasMore);
    }),
  );

  it.effect("a turn without a reply still brings its checkpoint and plan", () =>
    Effect.gen(function* () {
      yield* seed(200);
      const beforeCursor = (yield* read(FIRST_PAGE)).page!.beforeCursor!;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM projection_thread_messages WHERE turn_id = ${turnId(180)}`;
      const { thread } = yield* read({ turnLimit: 20, beforeCursor });
      assert.isTrue(thread.checkpoints.some((row) => row.turnId === turnId(180)));
      assert.isTrue(thread.proposedPlans.some((plan) => plan.turnId === turnId(180)));
    }),
  );

  it.effect("a damaged checkpoint fails the first page and the older page that holds it", () =>
    Effect.gen(function* () {
      yield* seed(200);
      const beforeCursor = (yield* read(FIRST_PAGE)).page!.beforeCursor!;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE projection_turns SET checkpoint_files_json =
        '[{"path":"a.ts","kind":"modified","additions":-1,"deletions":0}]' WHERE turn_id = ${turnId(180)}`;
      for (const window of [FIRST_PAGE, { turnLimit: 20, beforeCursor }]) {
        const error = yield* Effect.flip(read(window));
        assert.strictEqual(error._tag, "PersistenceDecodeError");
      }
    }),
  );

  it.effect("an older page finds its rows by index", () =>
    Effect.gen(function* () {
      yield* seed(200);
      const beforeCursor = (yield* read(FIRST_PAGE)).page!.beforeCursor!;
      const statements: string[] = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          const attribute = span.attribute.bind(span);
          span.attribute = (key, value) => {
            if (key === "db.query.text") statements.push(String(value));
            attribute(key, value);
          };
          return span;
        },
      });
      yield* read({ turnLimit: 20, beforeCursor }).pipe(Effect.withTracer(tracer));
      const sql = yield* SqlClient.SqlClient;
      const planOf = Effect.fnUntraced(function* (column: string) {
        const statement = statements.find((text) => text.includes(column));
        assert.isDefined(statement);
        const rows = yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${statement}`,
          Array.from({ length: statement!.split("?").length - 1 }, () => ""),
        );
        return rows.map((row) => row.detail).join("\n");
      });
      const range =
        /projection_turns USING .*INDEX idx_projection_turns_thread_keyset \(thread_id=\? AND requested_at>\? AND requested_at<\?\)/;
      const checkpoints = yield* planOf('checkpoint_files_json AS "files"');
      assert.match(checkpoints, range);
      const plans = yield* planOf("plan_markdown");
      assert.match(plans, range);
      assert.match(plans, /projection_thread_proposed_plans USING INDEX .*\(thread_id=\?\)/);
      assert.notMatch(checkpoints + plans, /^SCAN/m);
    }),
  );
});
