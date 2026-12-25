import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

/** The turn a message speaks for. Undefined when the thread is not on this server. */
export const readSenderTurn = (sql: SqlClient.SqlClient, threadId: string) =>
  sql<{ turn: string | null; gone: number }>`
    SELECT s.active_turn_id AS turn,
      (t.deleted_at IS NOT NULL OR t.archived_at IS NOT NULL OR t.settled_at IS NOT NULL) AS gone
    FROM projection_threads t LEFT JOIN projection_thread_sessions s ON s.thread_id = t.thread_id
    WHERE t.thread_id = ${threadId}`.pipe(Effect.map((rows) => rows[0]));

type SenderTurn = Effect.Success<ReturnType<typeof readSenderTurn>>;

/** Whether a repeat still speaks for the turn that sent it: a Stop, a settle or an archive ends that. */
export const isSameSender = (sent: SenderTurn, now: SenderTurn) =>
  sent === undefined ||
  (now !== undefined && now.gone === sent.gone && (sent.turn === null || now.turn === sent.turn));
