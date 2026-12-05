import { ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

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

layer("ProjectionSnapshotQuery handoff markers", (it) => {
  const append = (eventId: string, type: string, payload: string) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json
        )
        SELECT ${eventId}, 'thread', ${thread},
          COALESCE(MAX(stream_version), 0) + 1, ${type}, '2026-03-01T00:00:00.000Z',
          NULL, NULL, NULL, 'server', ${payload}, '{}'
        FROM orchestration_events WHERE aggregate_kind = 'thread' AND stream_id = ${thread}
      `;
    });
  const activity = (id: string, kind: string) =>
    append(
      `event-${id}`,
      "thread.activity-appended",
      JSON.stringify({
        threadId: thread,
        activity: {
          id,
          tone: "info",
          kind,
          summary: kind,
          turnId: null,
          createdAt: "2026-03-01T00:00:00.000Z",
          payload: { waitId: id },
        },
      }),
    );
  const markerIds = Effect.gen(function* () {
    const query = yield* ProjectionSnapshotQuery;
    return (yield* query.getHandoffActivities(thread)).map((marker) => marker.id);
  });
  const reset = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM orchestration_events`;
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
});
