import type { ProjectMoveBundle } from "@t3tools/contracts";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

export class ReceiptCaptureError extends Data.TaggedError("ReceiptCaptureError")<{
  message: string;
}> {}

type KeyRow = { cursor: number; command_id: string };
type Receipt = ProjectMoveBundle["receipts"][number];

// The archive digest binds both SQLite's binary command order and the original
// 128-row page boundaries. First collect only this Project's keys via the existing
// aggregate index. SQLite can spill the temporary b-tree without retaining every
// receipt in JS. The server uses one SQLite connection and serializes moves.
export const visitMoveReceipts = <E, R>(
  sql: SqlClient.SqlClient,
  id: string,
  visit: (rows: readonly Receipt[]) => Effect.Effect<void, E, R>,
  progress?: (done: number, total: number) => void,
) =>
  Effect.acquireUseRelease(
    sql`CREATE TEMP TABLE move_receipt_keys (command_id TEXT PRIMARY KEY) WITHOUT ROWID`,
    () =>
      Effect.gen(function* () {
        const threads = yield* sql<{ thread_id: string }>`
        SELECT thread_id FROM projection_threads WHERE project_id=${id}`;
        let total = 0;
        const collect = Effect.fnUntraced(function* (kind: "thread" | "project", key: string) {
          let after: number | undefined;
          for (;;) {
            const rows: readonly KeyRow[] = yield* sql<KeyRow>`
            SELECT rowid AS cursor, command_id FROM orchestration_command_receipts
            INDEXED BY idx_orch_command_receipts_aggregate
            WHERE aggregate_kind=${kind} AND aggregate_id=${key}
            ${after === undefined ? sql.literal("") : sql`AND rowid > ${after}`}
            ORDER BY rowid LIMIT 1024`;
            if (rows.length === 0) break;
            const keys = rows
              .filter(
                ({ command_id: command }) =>
                  command !== "" &&
                  (kind === "thread" ||
                    command.startsWith("cp-schedule-run:") ||
                    command.startsWith("cp-status:")),
              )
              .map(({ command_id }) => ({ command_id }));
            if (keys.length) yield* sql`INSERT INTO temp.move_receipt_keys ${sql.insert(keys)}`;
            total += keys.length;
            if (rows.length < 1024) break;
            after = rows.at(-1)!.cursor;
            yield* Effect.yieldNow;
          }
        });
        yield* collect("project", id);
        for (const thread of threads) yield* collect("thread", thread.thread_id);
        let cursor = "";
        let done = 0;
        progress?.(done, total);
        while (done < total) {
          const rows: readonly Receipt[] = yield* sql<Receipt>`
          SELECT r.command_id AS commandId, r.aggregate_kind AS aggregateKind,
            r.aggregate_id AS aggregateId, r.accepted_at AS acceptedAt, r.status, r.error
          FROM temp.move_receipt_keys k CROSS JOIN orchestration_command_receipts r
          WHERE k.command_id > ${cursor} AND r.command_id=k.command_id
            AND ((r.aggregate_kind='project' AND r.aggregate_id=${id}
              AND (r.command_id GLOB 'cp-schedule-run:*' OR r.command_id GLOB 'cp-status:*'))
              OR (r.aggregate_kind='thread' AND r.aggregate_id IN
                (SELECT thread_id FROM projection_threads WHERE project_id=${id})))
          ORDER BY k.command_id LIMIT 512`;
          if (!rows.length)
            return yield* new ReceiptCaptureError({
              message: "Project receipts changed during capture.",
            });
          for (let i = 0; i < rows.length; i += 128) yield* visit(rows.slice(i, i + 128));
          done += rows.length;
          cursor = rows.at(-1)!.commandId;
          progress?.(done, total);
          yield* Effect.yieldNow;
        }
      }),
    () => sql`DROP TABLE temp.move_receipt_keys`.pipe(Effect.orDie),
  );
