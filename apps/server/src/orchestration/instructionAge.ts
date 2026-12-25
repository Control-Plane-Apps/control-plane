/**
 * How long a queued instruction could have run but did not. Time in which either
 * thread was held, or this server was off, does not count. Read only when a
 * message was refused for good, never per poll.
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import { sessionStopReason } from "./sessionStop.ts";

/** How long an instruction may wait behind a blocked message before it is outdated. */
export const OUTDATED_AFTER_MS = 15 * 60_000;

/** The last thing this server recorded before it was started, and when it was started. */
export interface ServerStart {
  readonly lastRun: number | null;
  readonly startedAt: number;
}

export const readServerStart = Effect.fn("readServerStart")(function* (sql: SqlClient.SqlClient) {
  const startedAt =
    DateTime.toEpochMillis(yield* DateTime.now) - Math.ceil(process.uptime() * 1000);
  const before = DateTime.formatIso(DateTime.makeUnsafe(startedAt));
  const [row] = yield* sql<{ at: string }>`
    SELECT occurred_at AS at FROM orchestration_events
    WHERE occurred_at < ${before} ORDER BY sequence DESC LIMIT 1`.pipe(
    Effect.orElseSucceed(() => []),
  );
  return { lastRun: row ? Date.parse(row.at) || null : null, startedAt } satisfies ServerStart;
});

/**
 * When the last hold on this thread ended, 0 when nothing shows one, or null
 * while it is held: by an approval, an open question, a Stop or its archived Project.
 */
export const holdEndedAt = Effect.fn("holdEndedAt")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  since: string,
) {
  const [row] = yield* sql<{
    held: number;
    answered: string | null;
    resumed: string | null;
    unarchived: string | null;
  }>`
    SELECT (t.pending_approval_count>0 OR t.pending_user_input_count>0
        OR json_extract(p.assistant_json,'$.archivedAt') IS NOT NULL
        OR ${sessionStopReason(sql, "s")} IS 'requested') AS held,
      (SELECT MAX(a.created_at) FROM projection_thread_activities a WHERE a.thread_id=t.thread_id
        AND a.kind IN ('approval.resolved','user-input.resolved')) AS answered,
      (SELECT e.occurred_at FROM orchestration_events e
        WHERE e.aggregate_kind='thread' AND e.stream_id=t.thread_id
          AND e.event_type='thread.turn-start-requested'
          AND e.sequence>(SELECT MAX(halt.sequence) FROM orchestration_events halt
            WHERE halt.aggregate_kind='thread' AND halt.stream_id=t.thread_id
              AND halt.event_type IN ('thread.session-stop-requested','thread.turn-interrupt-requested'))
        ORDER BY e.sequence LIMIT 1) AS resumed,
      (SELECT e.occurred_at FROM orchestration_events e
        WHERE e.aggregate_kind='project' AND e.stream_id=t.project_id
          AND e.event_type='project.meta-updated'
          AND e.sequence>(SELECT MAX(archived.sequence) FROM orchestration_events archived
            WHERE archived.aggregate_kind='project' AND archived.stream_id=t.project_id
              AND archived.event_type='project.meta-updated' AND archived.occurred_at>=${since}
              AND archived.payload_json GLOB '*"archivedAt":"*')
        ORDER BY e.sequence LIMIT 1) AS unarchived
    FROM projection_threads t
    LEFT JOIN projection_projects p ON p.project_id=t.project_id
    LEFT JOIN projection_thread_sessions s ON s.thread_id=t.thread_id
    WHERE t.thread_id=${threadId}`;
  if (!row) return 0;
  if (row.held) return null;
  return Math.max(
    ...[row.answered, row.resumed, row.unarchived].map((at) => (at ? Date.parse(at) || 0 : 0)),
  );
});

/**
 * Why an instruction queued at `queuedAt` is outdated, or null. `able` lists when
 * each side last became able to run it, with null for one that is held now.
 */
export const outdatedReason = (input: {
  readonly now: number;
  readonly queuedAt: string;
  readonly able: ReadonlyArray<number | null>;
  readonly server: ServerStart;
}) => {
  const { now, server } = input;
  const since = Math.max(Date.parse(input.queuedAt) || now, ...input.able.map((at) => at ?? now));
  // What it waited before this server stopped counts. Its time off does not.
  const before = server.lastRun === null ? 0 : server.lastRun - since;
  const waited = since < server.startedAt ? Math.max(before, now - server.startedAt) : now - since;
  return waited > OUTDATED_AFTER_MS
    ? `It waited ${Math.floor(waited / 60_000)} minutes behind a message that could not be delivered while the agent was idle, so it is out of date.`
    : null;
};
