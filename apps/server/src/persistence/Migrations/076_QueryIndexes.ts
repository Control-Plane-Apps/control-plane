import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Event reads for one thread that filter by event type (provider handoff
 * history, the first agent turn guard, manager lineage) used the stream index,
 * which has no event type. SQLite then read every event row of the thread,
 * payload included, to test its type. A long coordinator thread holds hundreds
 * of thousands of events, so one read took seconds to tens of seconds, and
 * node:sqlite runs on the event loop, freezing the whole server meanwhile.
 * Building it reads the event table once at startup; see the PR for timings.
 *
 * The dropped indexes are strict prefixes of a longer index on the same table,
 * which serves the same lookups, so they only cost a write per row.
 * idx_projection_thread_messages_thread_created looks like one too but stays:
 * its implicit rowid tail orders the "latest user message" reads
 * (ORDER BY created_at DESC, rowid DESC), which the longer index cannot.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_orch_events_stream_type
    ON orchestration_events(aggregate_kind, stream_id, event_type, sequence)
  `;
  // Push delivery looks up one request's start failure in an agent's stream
  // (agentPushes.ts). Failures are rare, so the partial index stays small; its
  // WHERE must match those literal predicates for the planner to use it.
  // json_valid comes first: json_extract throws on a malformed payload, which
  // would fail the event append (and this migration on a database holding one).
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_orch_events_turn_start_failed
    ON orchestration_events(
      aggregate_kind,
      stream_id,
      json_extract(payload_json, '$.activity.payload.requestId'),
      sequence
    )
    WHERE event_type = 'thread.activity-appended'
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.activity.kind') = 'provider.turn.start.failed'
  `;
  // Served by idx_projection_thread_activities_thread_sequence_created_id.
  yield* sql`DROP INDEX IF EXISTS idx_projection_thread_activities_thread_sequence`;
  // Served by idx_projection_turns_thread_keyset.
  yield* sql`DROP INDEX IF EXISTS idx_projection_turns_thread_requested`;
  // Served by idx_projection_threads_project_archived_at.
  yield* sql`DROP INDEX IF EXISTS idx_projection_threads_project_id`;
});
