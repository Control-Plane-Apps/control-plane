/**
 * Agent sends that a crash cut off, kept in `open_sends` with `cut_at` set
 * (see `mcp/toolkits/threads/openSends.ts`). Their sender never got an answer, so it often
 * sends the same words again in the turn that goes on. That repeat settles the first
 * attempt. A failure is therefore only reported once the sender's turn is over.
 */
import type { ProjectId, ThreadId, TurnId } from "@cp/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import { withRemoteAgentLock } from "../agentMachines/remoteAgentLock.ts";
import { appendDeliveryReport } from "./deliveryReport.ts";
import type { OrchestrationEngineShape } from "./Services/OrchestrationEngine.ts";
import { sessionStopReason } from "./sessionStop.ts";
import { quoteMessage } from "./undeliveredSends.ts";

export interface SendRow {
  readonly sendId: string;
  readonly senderId: ThreadId;
  readonly turnId: TurnId | null;
  readonly targetId: ThreadId;
  readonly label: string;
  readonly text: string;
  readonly createdAt: string;
  /** The newest event while only releases that know this table ran. */
  readonly lastSequence: number;
  /** Null when nothing can have left. */
  readonly messageId: string | null;
  /** On a cut row only set while no queue has the message and its sender is owed a report. */
  readonly entry: string | null;
  readonly cutAt: string | null;
}

export const sendRows = (sql: SqlClient.SqlClient) => sql<SendRow>`
  SELECT send_id AS "sendId", sender_id AS "senderId", turn_id AS "turnId",
    target_id AS "targetId", target_label AS label, text, created_at AS "createdAt",
    last_sequence AS "lastSequence", message_id AS "messageId", queue_entry AS entry, cut_at AS "cutAt"
  FROM open_sends`;

export const removeSend = (sql: SqlClient.SqlClient, sendId: string) =>
  sql`DELETE FROM open_sends WHERE send_id=${sendId}`.pipe(Effect.asVoid);

/**
 * Keeps the open sends in step with an event, inside the transaction that commits it. An
 * event another release wrote breaks the chain for good: its agents may have said the same
 * again there, so such a send is only ever reported as uncertain.
 */
export const followOpenSends = (sql: SqlClient.SqlClient, sequence: number) =>
  // Retention may drop an event in between, hence no strict equality.
  sql`UPDATE open_sends SET last_sequence=${sequence} WHERE last_sequence>=(
    SELECT COALESCE(MAX(sequence),0) FROM orchestration_events WHERE sequence<${sequence})`.pipe(
    Effect.asVoid,
  );

/** Whether the outcome of a cut send still has to be reported from here. */
export const owesReport = (row: SendRow) =>
  row.cutAt !== null && (row.messageId === null || row.entry !== null);

/** A repeat and the report about the first attempt exclude each other. */
export const withSenderLock = <A, E, R>(sender: string, effect: Effect.Effect<A, E, R>) =>
  withRemoteAgentLock(`open-send:${sender}`, effect);

/** Projects whose agents are owed a report about a cut send. */
export const cutSendProjects = (sql: SqlClient.SqlClient, sender?: ThreadId) =>
  sql<{ projectId: ProjectId }>`SELECT DISTINCT t.project_id AS "projectId" FROM open_sends o
    JOIN projection_threads t ON t.thread_id=o.sender_id
    WHERE o.cut_at IS NOT NULL AND (o.message_id IS NULL OR o.queue_entry IS NOT NULL)
      AND (${sender ?? null} IS NULL OR o.sender_id=${sender ?? null})`;

const working = (sql: SqlClient.SqlClient, sender: string) =>
  sql`SELECT 1 FROM projection_thread_sessions WHERE thread_id=${sender}
    AND (status IN ('starting','running') OR active_turn_id IS NOT NULL)`.pipe(
    Effect.map((found) => found.length > 0),
  );

/** Whether a report about these queued messages waits, because their sender may repeat one. */
export const mayBeRepeated = Effect.fn("mayBeRepeated")(function* (
  sql: SqlClient.SqlClient,
  sender: string,
  messageIds: ReadonlyArray<string>,
) {
  const cut = (yield* sendRows(sql)).some(
    (row) => row.cutAt !== null && row.messageId !== null && messageIds.includes(row.messageId),
  );
  return cut && (yield* working(sql, sender));
});

/**
 * Reports the cut sends of one Project whose sender is no longer in a turn. The row goes
 * last and the report has a fixed id, so a crash in between repeats nothing.
 */
export const reportCutSends = Effect.fn("reportCutSends")(function* (
  sql: SqlClient.SqlClient,
  engine: Pick<OrchestrationEngineShape, "dispatch">,
  projectId: string,
) {
  const senders = new Set((yield* sendRows(sql)).filter(owesReport).map((row) => row.senderId));
  for (const senderId of senders)
    yield* withSenderLock(
      senderId,
      Effect.gen(function* () {
        const [sender] = yield* sql<{ quiet: number; archived: number }>`
          SELECT (t.settled_at IS NOT NULL OR ${sessionStopReason(sql, "s")} IS 'requested') AS quiet,
            t.archived_at IS NOT NULL AS archived
          FROM projection_threads t
          LEFT JOIN projection_thread_sessions s ON s.thread_id=t.thread_id
          WHERE t.thread_id=${senderId} AND t.project_id=${projectId} AND t.deleted_at IS NULL`;
        if (!sender || (yield* working(sql, senderId))) return;
        for (const row of yield* sendRows(sql)) {
          if (row.senderId !== senderId || !owesReport(row)) continue;
          if (!sender.archived)
            yield* appendDeliveryReport(engine, {
              threadId: senderId,
              sendId: row.sendId,
              quiet: sender.quiet === 1,
              text: `Delivery report for your earlier message to "${row.label}" (threadId ${row.targetId}), sent ${row.createdAt}: ${
                row.messageId === null
                  ? "it did not arrive, because Control Plane restarted before it was sent. Send it again only if it still applies."
                  : "it may have arrived. Control Plane restarted while it was sent. Check with cp_agent_read before you send it again."
              }\n\nMessage: ${quoteMessage(row.text)}`,
            });
          yield* removeSend(sql, row.sendId);
        }
      }),
    );
});
