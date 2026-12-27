/**
 * Agent sends whose tool call has not ended. A claim keeps only a hash of the text, and
 * the message exists nowhere else until a queue or its recipient has it, so a server that
 * is killed in between would lose it without a word.
 *
 * Each send has a row from before its claim until its call ends. What a start finds here
 * is therefore exactly what the last exit cut off, and is settled once: a message that may
 * have left goes back to the queue, which looks it up on its machine before anything else,
 * and one that never left is reported to its sender.
 */
import {
  CommandId,
  EventId,
  RemoteAgentQueuedSend,
  type ThreadId,
  type TurnId,
} from "@cp/contracts";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";

import type {
  RemoteAgentRecord,
  RemoteAgentStoreShape,
} from "../../../agentMachines/RemoteAgentStore.ts";
import { writeDeliveryReport } from "../../../orchestration/deliveryReport.ts";
import { failedSendId } from "../../../orchestration/resultHandover.ts";
import type { OrchestrationEngineShape } from "../../../orchestration/Services/OrchestrationEngine.ts";
import type { ProjectionSnapshotQueryShape } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { quoteMessage } from "../../../orchestration/undeliveredSends.ts";
import { instructionDigest, releaseInstruction } from "./instructionClaim.ts";

const QueueEntry = Schema.fromJsonString(RemoteAgentQueuedSend);
const encodeEntry = Schema.encodeSync(QueueEntry);
const decodeEntry = Schema.decodeUnknownOption(QueueEntry);

/** How long the words of a message that did arrive are refused once after a restart. */
const REPEAT_WINDOW_MS = 60 * 60_000;

export interface OpenSend {
  /** Call it right before the message can be saved or sent under `messageId`. */
  readonly leaving: (
    messageId: string,
    entry?: RemoteAgentQueuedSend,
  ) => Effect.Effect<void, SqlError>;
  /** Marks a send that goes on after its call, which then has to run `close` itself. */
  readonly detach: () => void;
  readonly close: Effect.Effect<void>;
}

export const untrackedSend: OpenSend = {
  leaving: () => Effect.void,
  detach: () => {},
  close: Effect.void,
};

interface SendRow {
  readonly sendId: string;
  readonly senderId: ThreadId;
  readonly turnId: TurnId | null;
  readonly targetId: ThreadId;
  readonly label: string;
  readonly text: string;
  readonly createdAt: string;
  readonly messageId: string | null;
  readonly entry: string | null;
  readonly cutAt: string | null;
}

const rows = (sql: SqlClient.SqlClient) => sql<SendRow>`
  SELECT send_id AS "sendId", sender_id AS "senderId", turn_id AS "turnId",
    target_id AS "targetId", target_label AS label, text, created_at AS "createdAt",
    message_id AS "messageId", queue_entry AS entry, cut_at AS "cutAt"
  FROM open_sends`;

const remove = (sql: SqlClient.SqlClient, sendId: string) =>
  sql`DELETE FROM open_sends WHERE send_id=${sendId}`.pipe(Effect.asVoid);

/**
 * Opens the row of one send for as long as the scope lives. The words of a send that a
 * restart cut off are refused while it is unsettled, and once more if it did arrive: its
 * sender never got an answer and would send them a second time.
 */
export const openSend = Effect.fn("openSend")(function* <E, F>(
  sql: SqlClient.SqlClient,
  find: (target: ThreadId) => Effect.Effect<Option.Option<RemoteAgentRecord>, E>,
  refuse: (detail: string) => F,
  send: {
    readonly sender: ThreadId;
    readonly turnId: TurnId | null;
    readonly target: ThreadId;
    readonly label: string;
    readonly text: string;
  },
) {
  const text = send.text.trim();
  const now = yield* DateTime.now;
  for (const row of yield* rows(sql)) {
    if (row.cutAt === null || row.senderId !== send.sender) continue;
    if (row.targetId !== send.target || row.text !== text) continue;
    const waiting = Option.getOrUndefined(yield* find(send.target))?.queuedSends.some(
      ({ messageId }) => messageId === row.messageId,
    );
    if (waiting)
      return yield* Effect.fail(
        refuse(
          `Control Plane restarted while it sent these words to "${send.label}", and still delivers that message. You get its result, or one report if it did not arrive. Nothing was sent now.`,
        ),
      );
    yield* remove(sql, row.sendId);
    if (DateTime.toEpochMillis(now) - Date.parse(row.cutAt) > REPEAT_WINDOW_MS) continue;
    const [ended] = yield* sql`SELECT 1 WHERE EXISTS (SELECT 1 FROM orchestration_command_receipts
        WHERE command_id=${failedSendId(row.messageId ?? "")} AND status='accepted')
      OR EXISTS (SELECT 1 FROM projection_thread_activities WHERE thread_id=${send.target}
        AND kind IN ('agent-send.dropped','provider.turn.start.failed')
        AND ${row.messageId} IN (json_extract(payload_json,'$.messageId'),
          json_extract(payload_json,'$.requestId')))`;
    if (!ended)
      return yield* Effect.fail(
        refuse(
          `These words already reached "${send.label}" before Control Plane restarted. Nothing was sent now. Send them again only if you want it done twice.`,
        ),
      );
  }
  const sendId = yield* (yield* Crypto.Crypto).randomUUIDv4.pipe(Effect.orDie);
  let detached = false;
  const close = remove(sql, sendId).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("finished send not closed", { cause: String(cause) }),
    ),
  );
  yield* Effect.acquireRelease(
    sql`INSERT INTO open_sends (send_id,sender_id,turn_id,target_id,target_label,text,created_at)
      VALUES (${sendId},${send.sender},${send.turnId},${send.target},${send.label},${text},
        ${DateTime.formatIso(now)})`,
    () => Effect.suspend(() => (detached ? Effect.void : close)),
  );
  return {
    leaving: (messageId, entry) =>
      sql`UPDATE open_sends SET message_id=${messageId},
        queue_entry=${entry ? encodeEntry(entry) : null} WHERE send_id=${sendId}`.pipe(
        Effect.asVoid,
      ),
    detach: () => {
      detached = true;
    },
    close,
  } satisfies OpenSend;
});

/** Whether the registry already keeps this message, so its queue or its request settles it. */
const keeps = (record: RemoteAgentRecord, id: string) =>
  record.queuedSends.some(({ messageId }) => messageId === id) ||
  record.inFlight?.messageId === id ||
  record.inFlight?.answers?.some(({ messageId }) => messageId === id) === true ||
  record.peerReceipts?.some(({ messageId }) => messageId === id) === true;

/**
 * Settles what the last exit cut off. Runs before anything polls, starts or sends, and
 * asks no other machine itself. The row goes last and every notice has a fixed id, so a
 * crash in here repeats nothing.
 */
export const recoverOpenSends = Effect.fn("recoverOpenSends")(function* (
  sql: SqlClient.SqlClient,
  engine: OrchestrationEngineShape,
  snapshots: Pick<ProjectionSnapshotQueryShape, "getThreadShellById">,
  store: Pick<RemoteAgentStoreShape, "get" | "update">,
) {
  const now = yield* DateTime.now;

  /** Frees what the send claimed, so its sender may say or answer the same again. */
  const release = Effect.fnUntraced(function* (row: SendRow) {
    if (!row.turnId) return;
    const key = yield* instructionDigest([row.senderId, row.targetId, row.turnId, row.text]);
    const claims = yield* sql<{
      id: EventId;
      kind: string;
      question: string | null;
      assignment: string | null;
    }>`SELECT a.activity_id AS id, a.kind, m.message_id AS question,
        json_extract(m.source_json,'$.clarificationOf') AS assignment
      FROM projection_thread_activities a
      LEFT JOIN projection_thread_messages m
        ON m.message_id=json_extract(a.payload_json,'$.question')
      WHERE a.thread_id=${row.senderId} AND a.turn_id=${row.turnId}
        AND a.created_at>=${row.createdAt}
        AND a.kind IN ('agent-instruction.claim','agent-instruction.sent','agent-reply.revision',
          'agent-reply.resume','agent-reply.clarification')
        AND json_extract(a.payload_json,'$.target')=${row.targetId}
        AND coalesce(json_extract(a.payload_json,'$.key'),json_extract(a.payload_json,'$.step'),
          ${key})=${key}`;
    for (const claim of claims) {
      if (claim.kind === "agent-instruction.claim") {
        yield* releaseInstruction(engine, row.senderId, claim.id, row.turnId);
        continue;
      }
      const clarification = claim.kind === "agent-reply.clarification";
      const id = `${clarification ? "cp-clarification-refused:" : "cp-reply-refused:"}${claim.id}`;
      const createdAt = DateTime.formatIso(now);
      yield* engine.dispatch({
        type: "thread.activity.append",
        threadId: row.senderId,
        commandId: CommandId.make(id),
        createdAt,
        activity: {
          id: EventId.make(id),
          kind: clarification ? "agent-reply.clarification-refused" : "agent-reply.refused",
          tone: "info",
          summary: "Answer not sent before a restart",
          payload: clarification
            ? { target: row.targetId, question: claim.question, assignment: claim.assignment }
            : { claim: claim.id },
          turnId: row.turnId,
          createdAt,
        },
      });
    }
  });

  const report = (row: SendRow, arrived: "no" | "unknown") =>
    writeDeliveryReport(engine, snapshots, {
      threadId: row.senderId,
      sendId: row.sendId,
      text: `Delivery report for your earlier message to "${row.label}" (threadId ${row.targetId}), sent ${row.createdAt}: ${
        arrived === "no"
          ? "it did not arrive, because Control Plane restarted before it was sent. Send it again only if it still applies."
          : "it may have arrived. Control Plane restarted while it was sent. Check with cp_agent_read before you send it again."
      }\n\nMessage: ${quoteMessage(row.text)}`,
    }).pipe(Effect.andThen(remove(sql, row.sendId)));

  const settle = Effect.fnUntraced(function* (row: SendRow) {
    if (row.cutAt !== null) {
      if (DateTime.toEpochMillis(now) - Date.parse(row.cutAt) > REPEAT_WINDOW_MS)
        yield* remove(sql, row.sendId);
      return;
    }
    const { messageId } = row;
    if (messageId === null) {
      yield* release(row);
      return yield* report(row, "no");
    }
    const keep = sql`UPDATE open_sends SET cut_at=${DateTime.formatIso(now)}
      WHERE send_id=${row.sendId}`.pipe(Effect.asVoid);
    const record = Option.getOrUndefined(yield* store.get(row.targetId));
    if (record === undefined) {
      const [stored] = yield* sql`SELECT 1 FROM projection_thread_messages
        WHERE message_id=${messageId}`;
      if (stored) return yield* keep;
      // One transaction stores a message on this server, so nothing of it exists.
      const [here] = yield* sql`SELECT 1 FROM projection_threads WHERE thread_id=${row.targetId}`;
      if (here) yield* release(row);
      return yield* report(row, here ? "no" : "unknown");
    }
    if (keeps(record, messageId)) return yield* keep;
    const entry = Option.getOrUndefined(decodeEntry(row.entry));
    const saved =
      entry &&
      Option.getOrUndefined(
        yield* store.update(row.targetId, (current) =>
          current.stoppingAt ||
          current.handoff ||
          current.inFlight ||
          (current.state !== "open" && !entry.wakes)
            ? current
            : {
                ...current,
                // Its sender woke a settled agent with this message.
                state: "open",
                endedAt: null,
                queuedSends: [entry, ...current.queuedSends],
              },
        ),
      );
    return yield* saved && keeps(saved, messageId) ? keep : report(row, "unknown");
  });

  for (const row of yield* rows(sql))
    yield* settle(row).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("cut off send not settled", { cause: String(cause) }),
      ),
    );
});
