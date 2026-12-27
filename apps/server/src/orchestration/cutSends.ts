/**
 * Agent sends that a crash cut off, kept in `open_sends` with `cut_at` set
 * (see `mcp/toolkits/threads/openSends.ts`). Their sender never got an answer, so it often
 * sends the same words again in the turn that goes on. That repeat settles the first
 * attempt. A failure is therefore only reported once the sender's turn is over.
 */
import type { ProjectId, ThreadId, TurnId } from "@cp/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import { isRemoteAgentLocked, withRemoteAgentLock } from "../agentMachines/remoteAgentLock.ts";
import type {
  RemoteAgentRecord,
  RemoteAgentStoreShape,
} from "../agentMachines/RemoteAgentStore.ts";
import { isReachSentId, keepsReachSend, reachSentId } from "../reach/reachOutbox.ts";
import { appendDeliveryReport } from "./deliveryReport.ts";
import { resumingTurn } from "./projectQuestions.ts";
import type { OrchestrationEngineShape } from "./Services/OrchestrationEngine.ts";
import { sessionStopReason } from "./sessionStop.ts";
import { quoteMessage } from "./undeliveredSends.ts";

export interface SendRow {
  readonly sendId: string;
  readonly senderId: ThreadId;
  readonly turnId: TurnId | null;
  readonly targetId: ThreadId;
  readonly label: string;
  /** Null once no report from here can need it. A repeat is known by `digest`. */
  readonly text: string | null;
  /** `instructionDigest` of sender, agent, turn and text, as in the claim of the send. */
  readonly digest: string;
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
    target_id AS "targetId", target_label AS label, text, digest, created_at AS "createdAt",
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

/** How long the words of a message that did arrive are refused once after a restart. */
export const REPEAT_WINDOW_MS = 60 * 60_000;

/** Whether the registry still keeps this message, so its queue or its request settles it. */
export const keepsMessage = (record: RemoteAgentRecord, id: string) =>
  record.queuedSends.some(({ messageId }) => messageId === id) ||
  record.inFlight?.messageId === id ||
  record.inFlight?.answers?.some(({ messageId }) => messageId === id) === true ||
  record.peerReceipts?.some(({ messageId }) => messageId === id) === true;

/**
 * Forgets the cut sends nobody needs any more: those of a deleted sender, and those that
 * owe no report once the time to refuse a repeat is over. While its queue keeps a message,
 * a repeat has to find it.
 */
export const pruneCutSends = Effect.fn("pruneCutSends")(function* (
  sql: SqlClient.SqlClient,
  store: Pick<RemoteAgentStoreShape, "get"> | undefined,
) {
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  for (const row of yield* sendRows(sql)) {
    if (row.cutAt === null || isRemoteAgentLocked(lockOf(row.sendId))) continue;
    const [sender] = yield* sql`SELECT 1 FROM projection_threads t
      JOIN projection_projects p ON p.project_id=t.project_id AND p.deleted_at IS NULL
      WHERE t.thread_id=${row.senderId} AND t.deleted_at IS NULL`;
    if (sender) {
      if (owesReport(row) || now - Date.parse(row.cutAt) <= REPEAT_WINDOW_MS) continue;
      if (row.messageId !== null && isReachSentId(row.messageId)) {
        if (yield* keepsReachSend(sql, row.messageId)) continue;
      }
      const record = store && Option.getOrUndefined(yield* store.get(row.targetId));
      if (record && row.messageId !== null && keepsMessage(record, row.messageId)) continue;
    }
    yield* removeSend(sql, row.sendId);
  }
});

/** Whether the outcome of a cut send still has to be reported from here. */
export const owesReport = (row: SendRow) =>
  row.cutAt !== null && (row.messageId === null || row.entry !== null);

const lockOf = (sendId: string) => `open-send:${sendId}`;

/**
 * A repeat and the report about the first attempt exclude each other. Only per cut send:
 * a repeat asks the agent's machine meanwhile, and nothing else may wait for that.
 */
export const withCutSendLock = <A, E, R>(sendId: string, effect: Effect.Effect<A, E, R>) =>
  withRemoteAgentLock(lockOf(sendId), effect);

/**
 * Whether the sender of the row `o` is in a turn. Its session also reports ready for a
 * moment before a cut off turn goes on. Only this server's own attempts count for that,
 * so a turn that never goes on holds no report back for longer.
 */
const isWorking = (sql: SqlClient.SqlClient) =>
  sql`(EXISTS (SELECT 1 FROM projection_thread_sessions busy WHERE busy.thread_id=o.sender_id
    AND (busy.status IN ('starting','running') OR busy.active_turn_id IS NOT NULL))
    OR EXISTS (${resumingTurn(sql, sql`o.sender_id`, sql`o.resumes_after`)}))`;

/** Call at a start, before any cut off turn goes on: what was tried until here has ended. */
export const beginResumes = (sql: SqlClient.SqlClient) =>
  sql`UPDATE open_sends SET resumes_after=(
    SELECT COALESCE(MAX(rowid),0) FROM provider_restart_attempts)`.pipe(Effect.asVoid);

/** Projects with a report about a cut send that can be written now. */
export const cutSendProjects = (sql: SqlClient.SqlClient, sender?: ThreadId) =>
  sql<{ projectId: ProjectId }>`SELECT DISTINCT t.project_id AS "projectId" FROM open_sends o
    JOIN projection_threads t ON t.thread_id=o.sender_id
    WHERE o.cut_at IS NOT NULL AND (o.message_id IS NULL OR o.queue_entry IS NOT NULL)
      AND (${sender ?? null} IS NULL OR o.sender_id=${sender ?? null})
      AND NOT ${isWorking(sql)}`;

const working = (sql: SqlClient.SqlClient, sendId: string) =>
  sql`SELECT 1 FROM open_sends o WHERE o.send_id=${sendId} AND ${isWorking(sql)}`.pipe(
    Effect.map((found) => found.length > 0),
  );

/** Whether a report about these queued messages waits, because their sender may repeat one. */
export const mayBeRepeated = Effect.fn("mayBeRepeated")(function* (
  sql: SqlClient.SqlClient,
  messageIds: ReadonlyArray<string>,
) {
  const cut = (yield* sendRows(sql)).find(
    (row) => row.cutAt !== null && row.messageId !== null && messageIds.includes(row.messageId),
  );
  return cut !== undefined && (yield* working(sql, cut.sendId));
});

/**
 * Reports a message sent through a linked machine, whose outcome that machine gave. If a
 * restart cut it off, only once its sender's turn is over and no repeat is settling it.
 * Returns whether it was reported. The row goes after the report, which has a fixed id.
 */
export const reportReachSend = Effect.fn("reportReachSend")(function* <E, R>(
  sql: SqlClient.SqlClient,
  requestId: string,
  report: Effect.Effect<void, E, R>,
) {
  const find = sendRows(sql).pipe(
    Effect.map((rows) =>
      rows.find((row) => row.cutAt !== null && row.messageId === reachSentId(requestId)),
    ),
  );
  const row = yield* find;
  if (!row) return yield* report.pipe(Effect.as(true));
  if (isRemoteAgentLocked(lockOf(row.sendId))) return false;
  return yield* withCutSendLock(
    row.sendId,
    Effect.gen(function* () {
      if (!(yield* find) || (yield* working(sql, row.sendId))) return false;
      yield* report;
      yield* removeSend(sql, row.sendId);
      return true;
    }),
  );
});

/**
 * Reports the cut sends of one Project whose sender is no longer in a turn. The row goes
 * last and the report has a fixed id, so a crash in between repeats nothing. A send that
 * is being repeated right now is left for a later pass.
 */
export const reportCutSends = Effect.fn("reportCutSends")(function* (
  sql: SqlClient.SqlClient,
  engine: Pick<OrchestrationEngineShape, "dispatch">,
  projectId: string,
) {
  for (const { sendId, senderId } of (yield* sendRows(sql)).filter(owesReport)) {
    if (isRemoteAgentLocked(lockOf(sendId))) continue;
    yield* withCutSendLock(
      sendId,
      Effect.gen(function* () {
        const [sender] = yield* sql<{ quiet: number; archived: number }>`
          SELECT (t.settled_at IS NOT NULL OR ${sessionStopReason(sql, "s")} IS 'requested') AS quiet,
            t.archived_at IS NOT NULL AS archived
          FROM projection_threads t
          LEFT JOIN projection_thread_sessions s ON s.thread_id=t.thread_id
          WHERE t.thread_id=${senderId} AND t.project_id=${projectId} AND t.deleted_at IS NULL`;
        if (!sender || (yield* working(sql, sendId))) return;
        const row = (yield* sendRows(sql)).find((latest) => latest.sendId === sendId);
        if (!row || !owesReport(row)) return;
        if (!sender.archived)
          yield* appendDeliveryReport(engine, {
            threadId: senderId,
            sendId,
            quiet: sender.quiet === 1,
            text: `Delivery report for your earlier message to "${row.label}"${row.label === row.targetId ? "" : ` (threadId ${row.targetId})`}, sent ${row.createdAt}: ${
              row.messageId === null
                ? "it did not arrive, because Control Plane restarted before it was sent. Send it again only if it still applies."
                : "it may have arrived. Control Plane restarted while it was sent. Check with cp_agent_read before you send it again."
            }\n\nMessage: ${quoteMessage(row.text ?? "")}`,
          });
        yield* removeSend(sql, sendId);
      }),
    );
  }
});
