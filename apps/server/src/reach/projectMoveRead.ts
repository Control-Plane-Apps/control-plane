import { expandedPayloadBytes } from "../quietThreads/codec.ts";
// @effect-diagnostics nodeBuiltinImport:off - incremental hashing keeps large projections out of memory.
import * as NodeCrypto from "node:crypto";
import type { ThreadId } from "@cp/contracts";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine.ts";

class MoveReadError extends Data.TaggedError("MoveReadError")<{ message: string }> {}

export const pageBytes = 512 * 1024;
export const maxRecordBytes = 16 * 1024 * 1024;

export const retiredThrough = (sql: SqlClient.SqlClient, threadId: ThreadId) =>
  sql<{ seq: number }>`SELECT COALESCE(MAX(sequence),0) AS seq FROM orchestration_events
    WHERE aggregate_kind='thread' AND stream_id=${threadId} AND event_type='thread.deleted'
    AND substr(command_id,1,19)='cp-project-cleanup:'`.pipe(
    Effect.map((rows) => rows[0]?.seq ?? 0),
  );

// Probe lengths before asking the event store to decode anything. A row count
// alone permits hundreds of large tool results in the same SQLite response.
export const readMovePage = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  engine: OrchestrationEngineShape,
  threadId: ThreadId,
  after: number,
  head: number,
  limit = 128,
) {
  const lengths = yield* sql<{ size: number }>`SELECT
    ${sql.literal(expandedPayloadBytes)}+octet_length(metadata_json) AS size
    FROM orchestration_events WHERE aggregate_kind='thread' AND stream_id=${threadId}
    AND sequence>${after} AND sequence<=${head} ORDER BY sequence LIMIT ${limit}`;
  let size = 0;
  let count = 0;
  for (const row of lengths) {
    if (count && size + row.size > pageBytes) break;
    if (row.size > maxRecordBytes)
      return yield* new MoveReadError({
        message: "An individual history event exceeds the move record limit.",
      });
    size += row.size;
    count++;
  }
  if (!count) return [];
  const events = yield* Stream.runCollect(
    engine.readThreadEvents({
      threadId,
      fromSequenceExclusive: after,
      toSequenceInclusive: head,
      limit: count,
    }),
  );
  if (events.length !== count)
    return yield* new MoveReadError({ message: "Thread history changed during the move." });
  return events;
});

// Read the durable rows independently of the event stream. SQLite sequence
// numbers and turn row IDs are local, but their ordering must survive replay.
export const projectionDigest = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  canonical: (value: unknown) => string,
) {
  const digest = NodeCrypto.createHash("sha256");
  // The replay schema can reorder object keys inside stored JSON. Compare
  // their values while keeping plain text columns byte-sensitive.
  const add = (value: Record<string, unknown> | string | null) => {
    if (value && typeof value === "object") {
      const fields = Object.entries(value).map(([name, field]) => {
        if (!name.endsWith("_json") || typeof field !== "string") return [name, field];
        try {
          return [name, JSON.parse(field) as unknown];
        } catch {
          return [name, field];
        }
      });
      digest.update(canonical(Object.fromEntries(fields))).update("\n");
    } else digest.update(canonical(value)).update("\n");
  };
  const [thread] = yield* sql<{ project_id: string; worktree_path: string | null }>`
    SELECT * FROM projection_threads WHERE thread_id=${threadId}`;
  const [session] = yield* sql<{ status: string; active_turn_id: string | null }>`
    SELECT * FROM projection_thread_sessions WHERE thread_id=${threadId}`;
  if (
    !thread ||
    thread.worktree_path != null ||
    session?.active_turn_id ||
    session?.status === "running" ||
    session?.status === "starting"
  )
    return yield* new MoveReadError({
      message: "A Project thread requires its original worktree or still has an active turn.",
    });
  add({ ...thread, project_id: null });
  add(session ?? null);
  // Only fixed local table and column names are interpolated into these queries.
  for (const [table, keys] of [
    ["projection_thread_messages", ["created_at", "message_id"]],
    ["projection_thread_activities", ["sequence", "created_at", "activity_id"]],
    ["projection_thread_proposed_plans", ["created_at", "plan_id"]],
    ["projection_turns", ["row_id"]],
    ["projection_thread_pull_requests", ["host", "repository", "number"]],
  ] as const) {
    add(table);
    // Legacy activities can have NULL sequence, which SQLite tuple comparisons skip.
    for (const missingSequence of table === "projection_thread_activities"
      ? [true, false]
      : [false]) {
      const columns = missingSequence ? keys.slice(1) : keys;
      const order = columns.join(",");
      const filter =
        table === "projection_thread_activities"
          ? missingSequence
            ? "AND sequence IS NULL"
            : "AND sequence IS NOT NULL"
          : "";
      // Activity rows dominate big Projects. Keep messages (which can carry
      // much larger content) on the smaller read budget.
      const limit = table === "projection_thread_activities" ? 128 : 16;
      let cursor: (string | number)[] = [];
      for (;;) {
        const after = cursor.length ? `AND (${order}) > (${columns.map(() => "?").join(",")})` : "";
        const rows = yield* sql.unsafe<Record<string, string | number | null>>(
          `SELECT * FROM ${table} WHERE thread_id=? ${filter} ${after} ORDER BY ${order} LIMIT ${limit}`,
          [threadId, ...cursor],
        );
        for (const row of rows) {
          const { sequence: _sequence, row_id: _rowId, ...portable } = row;
          add(portable);
        }
        const last = rows.at(-1);
        if (!last || rows.length < limit) break;
        yield* Effect.yieldNow;
        cursor = columns.map((key) => last[key]!);
      }
    }
  }
  return digest.digest("hex");
});
