import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Event reads for one thread that filter by event type (provider handoff
 * history, the first agent turn guard, manager lineage) used the stream index,
 * which has no event type. SQLite then read every event row of the thread,
 * payload included, to test its type. A long coordinator thread holds hundreds
 * of thousands of events, so one read took seconds to tens of seconds, and
 * node:sqlite runs on the event loop, freezing the whole server meanwhile.
 *
 * Building it reads the event table once at startup; see the PR for timings.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_orch_events_stream_type
    ON orchestration_events(aggregate_kind, stream_id, event_type, sequence)
  `;
});
