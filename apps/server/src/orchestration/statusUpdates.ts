import {
  isStatusProgress,
  type ProjectStatusUpdate,
  type ProjectStatusUpdatedPayload,
} from "@cp/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import { toPersistenceSqlError } from "../persistence/Errors.ts";

const retentionMs = 5 * 24 * 60 * 60 * 1000;
export const pruneStatusUpdates = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const cutoff = (yield* Clock.currentTimeMillis) - retentionMs;
  yield* sql`DELETE FROM projection_status_updates WHERE at_ms <= ${cutoff}`.pipe(
    Effect.mapError(toPersistenceSqlError("pruneStatusUpdates")),
  );
  return cutoff;
});

// Replay uses the current clock, never the event's clock, for expiry.
export const projectStatusUpdate = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  sequence: number,
  payload: typeof ProjectStatusUpdatedPayload.Type,
) {
  const { projectId, statusId, update, status } = payload;
  if (!status) {
    yield* sql`DELETE FROM projection_status_latest WHERE project_id=${projectId}
      AND status_id=${statusId} AND sequence <= ${sequence}`.pipe(
      Effect.mapError(toPersistenceSqlError("removeLatestStatusUpdate")),
    );
    yield* sql`DELETE FROM projection_status_updates WHERE project_id=${projectId}
      AND status_id=${statusId} AND sequence <= ${sequence}`.pipe(
      Effect.mapError(toPersistenceSqlError("removeStatusUpdates")),
    );
    return;
  }
  if (!update) return;
  const cutoff = yield* pruneStatusUpdates(sql);
  const at = Date.parse(update.at);
  // Replaying an older event must never replace a later update. A stage-only
  // event (including completion) leaves the last attributed text in place.
  yield* sql`INSERT INTO projection_status_latest(project_id,status_id,sequence,at_ms,actor,text)
    VALUES (${projectId},${statusId},${sequence},${at},${update.actor},${update.text})
    ON CONFLICT(project_id,status_id) DO UPDATE SET
      sequence=excluded.sequence, at_ms=excluded.at_ms, actor=excluded.actor, text=excluded.text
    WHERE excluded.sequence > projection_status_latest.sequence`.pipe(
    Effect.mapError(toPersistenceSqlError("projectLatestStatusUpdate")),
  );
  if (at <= cutoff) return;
  yield* sql`INSERT INTO projection_status_updates(sequence,project_id,status_id,at_ms,actor,text)
    VALUES (${sequence},${projectId},${statusId},${at},${update.actor},${update.text})
    ON CONFLICT(sequence) DO NOTHING`.pipe(
    Effect.mapError(toPersistenceSqlError("projectStatusUpdate")),
  );
});

export const readStatusUpdates = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  input: { projectId: string; statusId: string; before?: number; limit?: number },
) {
  const cutoff = yield* pruneStatusUpdates(sql);
  const limit = Math.min(50, Math.max(1, Math.trunc(input.limit ?? 10)));
  // The first page includes the current update once. Only the current update
  // can outlive the window, and it never appears on a continuation page.
  const rows = yield* sql<{
    sequence: number;
    at_ms: number;
    actor: ProjectStatusUpdate["actor"];
    text: string;
  }>`
    SELECT sequence,at_ms,actor,text FROM projection_status_updates
    WHERE project_id=${input.projectId} AND status_id=${input.statusId}
      AND sequence < ${input.before ?? Number.MAX_SAFE_INTEGER} AND at_ms > ${cutoff}
    UNION ALL
    SELECT sequence,at_ms,actor,text FROM projection_status_latest
    WHERE project_id=${input.projectId} AND status_id=${input.statusId}
      AND ${input.before === undefined ? 1 : 0} = 1 AND at_ms <= ${cutoff}
    ORDER BY sequence DESC LIMIT ${limit + 1}`.pipe(
    Effect.mapError(toPersistenceSqlError("readStatusUpdates")),
  );
  return {
    updates: rows
      .slice(0, limit)
      .filter((row) => isStatusProgress(row.text))
      .map(({ at_ms, actor, text }) => ({
        at: DateTime.formatIso(DateTime.makeUnsafe(at_ms)),
        actor,
        text,
      })),
    ...(rows.length > limit ? { before: rows[limit - 1]!.sequence } : {}),
  };
});

// One instance per server lifetime. A late completion cannot clear a newer run.
export function makeStatusUpdating() {
  const active = new Map<string, symbol>();
  return {
    begin(projectId: string, statusId: string) {
      const key = JSON.stringify([projectId, statusId]);
      const token = Symbol();
      active.set(key, token);
      return () => {
        if (active.get(key) === token) active.delete(key);
      };
    },
    has(projectId: string, statusId: string) {
      return active.has(JSON.stringify([projectId, statusId]));
    },
  };
}
