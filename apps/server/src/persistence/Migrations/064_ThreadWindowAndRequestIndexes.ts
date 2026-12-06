import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Indexes for four reads that walked every row of a long thread and froze the
 * server's event loop for seconds (connection audit, 2026-12-05).
 *
 * A page of thread history selects activities by turn. No index had the turn,
 * so every activity row of the thread was read to test it. This one also holds
 * the sort key and the id, so the id read never touches the table.
 *
 * The agent reactor looks for requests from other agents (`replyTo`) and for
 * deliveries (by message id) in every thread of a Project. Both read every
 * message row, assistant replies included. This index holds only user
 * messages, with the two values those passes filter on.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_projection_thread_activities_thread_turn
    ON projection_thread_activities(thread_id, turn_id, created_at, sequence, activity_id)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_projection_thread_messages_user_requests
    ON projection_thread_messages(thread_id, message_id, json_extract(source_json, '$.replyTo'))
    WHERE role = 'user'
  `;
});
