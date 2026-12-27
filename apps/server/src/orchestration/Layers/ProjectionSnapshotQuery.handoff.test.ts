import { ThreadId } from "@cp/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";

import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";
import * as ThreadBackgroundLiveness from "../ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../ThreadPlanProgress.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import { makeSqlStatementCounter } from "../../../integration/SqlStatementCounter.integration.ts";

const layer = it.layer(
  OrchestrationProjectionSnapshotQueryLive.pipe(
    Layer.provide(ThreadBackgroundLiveness.layer),
    Layer.provide(ThreadPlanProgress.layer),
    Layer.provide(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: () => Effect.succeed(null),
      }),
    ),
    Layer.provideMerge(SqlitePersistenceMemory),
  ),
);

const thread = ThreadId.make("thread-handoff");
const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

layer("ProjectionSnapshotQuery handoff markers", (it) => {
  const append = (
    eventId: string,
    type: string,
    payload: string,
    commandId: string | null = null,
    stream: string = thread,
  ) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json
        )
        SELECT ${eventId}, 'thread', ${stream},
          COALESCE(MAX(stream_version), 0) + 1, ${type}, '2026-03-01T00:00:00.000Z',
          ${commandId}, NULL, NULL, 'server', ${payload}, '{}'
        FROM orchestration_events WHERE aggregate_kind = 'thread' AND stream_id = ${stream}
      `;
    });
  /** Append an activity as the engine does: the event, then its projected row. */
  const activity = (
    id: string,
    kind: string,
    {
      eventId = `event-${id}`,
      commandId = kind.startsWith("agent.handoff.") ? `cp-handoff-command:${id}` : `server:${id}`,
      projected = true,
      stream = thread as string,
    } = {},
  ) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const createdAt = "2026-03-01T00:00:00.000Z";
      yield* append(
        eventId,
        "thread.activity-appended",
        encodeJson({
          threadId: stream,
          activity: {
            id,
            tone: "info",
            kind,
            summary: kind,
            turnId: null,
            createdAt,
            payload: { waitId: id },
          },
        }),
        commandId,
        stream,
      );
      if (projected)
        yield* sql`INSERT OR REPLACE INTO projection_thread_activities
          (activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at)
          VALUES (${id}, ${stream}, NULL, 'info', ${kind}, ${kind}, '{}', ${createdAt})`;
    });
  /** Retention moving forward makes the next read start from nothing, as after a restart. */
  const forget = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_retention_state (id, pruned_through_sequence, updated_at)
      VALUES (1, 1, '2026-03-01T00:00:00.000Z')
      ON CONFLICT(id) DO UPDATE SET pruned_through_sequence = pruned_through_sequence + 1`;
  });
  const markerIds = Effect.gen(function* () {
    const query = yield* ProjectionSnapshotQuery;
    return (yield* query.getHandoffActivities(thread)).map((marker): string => marker.id);
  });
  const reset = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM orchestration_events`;
    yield* sql`DELETE FROM projection_thread_activities`;
    yield* forget;
  });

  it.effect("returns markers in order and picks up ones appended after a read", () =>
    Effect.gen(function* () {
      yield* reset;
      assert.deepEqual(yield* markerIds, []);
      yield* append("created-1", "thread.created", "{}");
      yield* activity("tool-1", "tool.completed");
      yield* activity("fence-1", "agent.handoff.fenced");
      assert.deepEqual(yield* markerIds, ["fence-1"]);
      yield* activity("tool-2", "tool.completed");
      assert.deepEqual(yield* markerIds, ["fence-1"]);
      yield* activity("release-1", "agent.handoff.released");
      yield* activity("hold-1", "agent.handoff.held");
      assert.deepEqual(yield* markerIds, ["fence-1", "release-1", "hold-1"]);
    }),
  );

  it.effect("drops markers from before the thread ID was created again", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* append("created-1", "thread.created", "{}");
      yield* activity("fence-1", "agent.handoff.fenced");
      assert.deepEqual(yield* markerIds, ["fence-1"]);
      yield* append("created-2", "thread.created", "{}");
      assert.deepEqual(yield* markerIds, []);
      yield* activity("hold-2", "agent.handoff.held");
      assert.deepEqual(yield* markerIds, ["hold-2"]);
    }),
  );

  it.effect("forgets markers read inside a transaction that rolled back", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* append("created-1", "thread.created", "{}");
      yield* activity("fence-1", "agent.handoff.fenced");
      assert.deepEqual(yield* markerIds, ["fence-1"]);
      const inside = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* activity("release-1", "agent.handoff.released");
            const seen = yield* markerIds;
            return yield* Effect.fail(seen);
          }),
        )
        .pipe(Effect.flip);
      assert.deepEqual(inside, ["fence-1", "release-1"]);
      assert.deepEqual(yield* markerIds, ["fence-1"]);
      // The rolled-back event's sequence is handed to the next event.
      yield* activity("tool-1", "tool.completed");
      yield* activity("hold-1", "agent.handoff.held");
      assert.deepEqual(yield* markerIds, ["fence-1", "hold-1"]);
    }),
  );

  const rolledBackRelease = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* reset;
    yield* append("created-1", "thread.created", "{}");
    yield* activity("fence-1", "agent.handoff.fenced");
    assert.deepEqual(yield* markerIds, ["fence-1"]);
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* activity("release-1", "agent.handoff.released");
          assert.deepEqual(yield* markerIds, ["fence-1", "release-1"]);
          return yield* Effect.fail("roll back");
        }),
      )
      .pipe(Effect.flip);
  });

  it.effect("notices another event at the sequence of a rolled-back marker", () =>
    Effect.gen(function* () {
      yield* rolledBackRelease;
      // Same sequence as the rolled-back release, different event.
      yield* activity("tool-1", "tool.completed");
      assert.deepEqual(yield* markerIds, ["fence-1"]);
    }),
  );

  it.effect("notices a rolled-back marker once the log has grown past it", () =>
    Effect.gen(function* () {
      yield* rolledBackRelease;
      yield* activity("tool-1", "tool.completed");
      yield* activity("hold-1", "agent.handoff.held");
      assert.deepEqual(yield* markerIds, ["fence-1", "hold-1"]);
    }),
  );

  it.effect("never parses a marker from before the thread ID was created again", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* append("created-1", "thread.created", "{}");
      yield* append(
        "event-legacy",
        "thread.activity-appended",
        encodeJson({ activity: { kind: "agent.handoff.held", legacy: true } }),
      );
      yield* append("created-2", "thread.created", "{}");
      yield* activity("fence-2", "agent.handoff.fenced");
      assert.deepEqual(yield* markerIds, ["fence-2"]);
    }),
  );

  it.effect("does not scan the event log again when nothing was appended", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* append("created-1", "thread.created", "{}");
      yield* activity("fence-1", "agent.handoff.fenced");
      assert.deepEqual(yield* markerIds, ["fence-1"]);
      const counter = makeSqlStatementCounter();
      const query = yield* ProjectionSnapshotQuery;
      const read = query.getHandoffActivities(thread).pipe(Effect.withTracer(counter.tracer));
      assert.deepEqual(
        (yield* read).map((marker) => marker.id),
        ["fence-1"],
      );
      // Only the stream head is read.
      assert.strictEqual(counter.count(), 1);
      yield* activity("tool-1", "tool.completed");
      yield* read;
      // Head, proof the cached head survived, and the one new event.
      assert.strictEqual(counter.count(), 4);
    }),
  );

  it.effect("opens no other payload to find markers on a first read", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* append("created-1", "thread.created", "{}");
      yield* activity("fence-1", "agent.handoff.fenced");
      // SQLite fails on this payload, so a read that opens one of them fails too.
      for (let index = 0; index < 50; index++)
        yield* append(`tool-${index}`, "thread.activity-appended", "{", `server:tool-${index}`);
      yield* activity("release-1", "agent.handoff.released");
      assert.deepEqual(yield* markerIds, ["fence-1", "release-1"]);

      yield* forget;
      const counter = makeSqlStatementCounter();
      const query = yield* ProjectionSnapshotQuery;
      yield* query.getHandoffActivities(thread).pipe(Effect.withTracer(counter.tracer));
      // Head, the lookup by command ID, and the projected rows it is checked against.
      assert.strictEqual(counter.count(), 3);
    }),
  );

  it.effect("scans the thread when a projected marker has an unexpected command ID", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* append("created-1", "thread.created", "{}");
      yield* activity("fence-1", "agent.handoff.fenced");
      yield* activity("release-1", "agent.handoff.released", { commandId: "client-command" });
      assert.deepEqual(yield* markerIds, ["fence-1", "release-1"]);
    }),
  );

  it.effect("does not count a marker from before the thread ID was created again as found", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* append("created-1", "thread.created", "{}");
      yield* activity("fence-1", "agent.handoff.fenced");
      yield* append("created-2", "thread.created", "{}");
      yield* sql`DELETE FROM projection_thread_activities WHERE thread_id = ${thread}`;
      yield* activity("fence-1", "agent.handoff.fenced", {
        eventId: "event-fence-again",
        commandId: "client-command",
      });
      assert.deepEqual(yield* markerIds, ["fence-1"]);
    }),
  );

  it.effect("ignores markers of other threads", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* append("created-1", "thread.created", "{}");
      yield* activity("hold-other", "agent.handoff.held", { stream: "thread-other" });
      yield* activity("tool-1", "tool.completed");
      assert.deepEqual(yield* markerIds, []);
    }),
  );

  // The original query, read from the start of the log every time.
  const markersByFullScan = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly type: string; readonly id: string }>`SELECT
        event_type AS type, json_extract(payload_json,'$.activity.id') AS id
      FROM orchestration_events WHERE aggregate_kind = 'thread' AND stream_id = ${thread}
      AND (event_type = 'thread.created' OR (event_type = 'thread.activity-appended'
        AND json_extract(payload_json,'$.activity.kind')
          IN ('agent.handoff.fenced','agent.handoff.held','agent.handoff.released')))
      ORDER BY sequence`;
    return rows
      .slice(rows.findLastIndex((row) => row.type === "thread.created") + 1)
      .map((row) => row.id);
  });

  it.effect("matches a full scan of the log on random histories", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      let seed = 1;
      const below = (limit: number) => {
        seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
        return Math.floor((seed / 0x80000000) * limit);
      };
      const kinds = ["agent.handoff.fenced", "agent.handoff.held", "agent.handoff.released"];
      let next = 0;
      let withMarkers = 0;
      const step: Effect.Effect<void, SqlError, SqlClient.SqlClient> = Effect.suspend(() => {
        const id = `random-${next++}`;
        const kind = kinds[below(3)]!;
        const roll = below(100);
        if (roll < 35) return activity(id, "tool.completed");
        if (roll < 50) return activity(id, kind);
        // The projected row was lost.
        if (roll < 55) return activity(id, kind, { projected: false });
        // The command was named by something else.
        if (roll < 62) return activity(id, kind, { commandId: `client-${id}` });
        // The same marker again.
        if (roll < 66) return activity(`repeated-${below(3)}`, kind, { eventId: id });
        if (roll < 72) return activity(id, kind, { stream: "thread-other" });
        // The thread ID is created again.
        if (roll < 78)
          return append(id, "thread.created", "{}").pipe(
            Effect.andThen(
              sql`DELETE FROM projection_thread_activities WHERE thread_id = ${thread}`,
            ),
            Effect.asVoid,
          );
        // Retention prunes everything but markers and the latest creation.
        if (roll < 86)
          return sql`DELETE FROM orchestration_events WHERE stream_id = ${thread}
            AND event_type = 'thread.activity-appended'
            AND json_extract(payload_json,'$.activity.kind') = 'tool.completed'`.pipe(
            Effect.andThen(forget),
          );
        // Retention is part way through purging the deleted thread.
        if (roll < 89)
          return sql`DELETE FROM orchestration_events WHERE sequence IN (
            SELECT sequence FROM orchestration_events WHERE stream_id = ${thread}
            ORDER BY sequence LIMIT ${1 + below(4)})`.pipe(Effect.andThen(forget));
        return forget;
      });
      for (let history = 0; history < 150; history++) {
        yield* reset;
        yield* append(`created-${history}`, "thread.created", "{}");
        for (let index = 0; index < 25; index++) {
          if (below(8) === 0) {
            // Commands roll back. Retention never reads markers in its transactions.
            const id = `rolled-back-${next++}`;
            yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  yield* below(4) === 0
                    ? append(id, "thread.created", "{}")
                    : activity(id, kinds[below(3)]!);
                  assert.deepEqual(yield* markerIds, yield* markersByFullScan);
                  return yield* Effect.fail("roll back");
                }),
              )
              .pipe(Effect.flip);
          } else yield* step;
          if (below(3) > 0) {
            const expected = yield* markersByFullScan;
            if (expected.length > 0) withMarkers++;
            assert.deepEqual(yield* markerIds, expected, `history ${history}, step ${index}`);
          }
        }
      }
      assert.isAbove(withMarkers, 500);
    }),
  );
});
