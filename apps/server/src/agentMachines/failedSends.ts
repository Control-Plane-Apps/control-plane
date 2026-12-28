/**
 * Queued messages that can never be delivered. They are marked in one registry
 * write, reported to their sender under one fixed id, and only then removed, so
 * a crash at any point neither loses nor repeats the report. Marked messages
 * move behind the others and block nothing while their report is owed.
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import { instructionRefusal, managerTurnUndone } from "../orchestration/coordinatorInstruction.ts";
import { answerPrefix } from "../orchestration/agentProtocol.ts";
import { holdEndedAt, outdatedReason, type ServerStart } from "../orchestration/instructionAge.ts";
import { undeliveredReport, writtenBody } from "../orchestration/undeliveredSends.ts";
import { sessionHalt } from "../orchestration/sessionStop.ts";
import { isThreadBusy, type PeerThreadView } from "./remoteAgentState.ts";
import type { RemoteAgentQueuedSend, RemoteAgentRecord } from "./RemoteAgentStore.ts";

const sendPrefix = (record: RemoteAgentRecord) => `cp-remote-send:${record.threadId}:`;

/** The coordinator's claim behind an instruction, or null for any other message. */
export const instructionClaim = (record: RemoteAgentRecord, send: RemoteAgentQueuedSend) => {
  const prefix = sendPrefix(record) + "instruction-";
  return send.messageId.startsWith(prefix) ? send.messageId.slice(prefix.length) : null;
};

/** The claim behind an answer, or behind anything a manager on this machine sent. */
export const managerClaim = (record: RemoteAgentRecord, send: RemoteAgentQueuedSend) => {
  const prefix = sendPrefix(record) + "answer-";
  return send.messageId.startsWith(prefix) ? send.messageId.slice(prefix.length) : null;
};

/**
 * New work from the agent's manager. Results, reports and answers never age, and
 * neither does a message the user wrote (`decision`).
 */
const isInstruction = (record: RemoteAgentRecord, send: RemoteAgentQueuedSend) =>
  !send.messageId.startsWith(sendPrefix(record) + "result:") &&
  !send.messageId.startsWith(sendPrefix(record) + "peer:") &&
  !send.decision &&
  !send.text.startsWith(answerPrefix);

/**
 * When the agent last became able to take work, or null when it cannot now.
 * The turn's end is the agent machine's own time. Everything else is home time.
 */
export const ableSince = (
  record: RemoteAgentRecord,
  view: PeerThreadView & { readonly settledAt?: string | null },
) => {
  if (
    record.waitId ||
    record.handoff ||
    record.stoppingAt ||
    record.unreachableSince ||
    view.settledAt != null ||
    isThreadBusy(view) ||
    sessionHalt(view)
  )
    return null;
  return Math.max(
    ...[
      record.createdAt,
      record.availableSince,
      view.latestTurn?.completedAt,
      view.latestTurn?.requestedAt,
      view.latestUserMessageAt,
    ].map((at) => (at ? Date.parse(at) || 0 : 0)),
  );
};

/** Whether an attempt went out whose outcome is not known. */
export const mayHaveArrived = (send: RemoteAgentQueuedSend) =>
  send.baselineTurnId !== undefined && !send.decisionPrepared;

const leftNoTrace = new WeakMap<object, Set<string>>();
/**
 * Messages of this store whose attempt mark was taken off because their machine had no
 * trace of them. It may still have the start in hand, so nobody is told that they did
 * not arrive. A restart forgets them.
 */
export const attemptsLeft = (store: object) => {
  const known = leftNoTrace.get(store) ?? new Set<string>();
  leftNoTrace.set(store, known);
  return {
    add: (id: string) => known.add(id),
    delete: (id: string) => known.delete(id),
    /** Whether a report on it must leave open that it arrived. */
    inDoubt: (send: RemoteAgentQueuedSend) => mayHaveArrived(send) || known.has(send.messageId),
  };
};

export interface SendFailure {
  readonly reason: string;
  /** An attempt may have arrived. */
  readonly uncertain?: true;
}

/** Marks sends as failed under one notice and moves them behind the messages that still go. */
export const markFailed = (
  record: RemoteAgentRecord,
  notice: string,
  reasons: ReadonlyMap<string, SendFailure>,
  refusal?: string,
): RemoteAgentRecord => {
  const failed = record.queuedSends
    .filter((send) => reasons.has(send.messageId) && !send.superseded)
    .map((send) => ({
      ...send,
      superseded: true as const,
      failure: { ...reasons.get(send.messageId)!, notice },
    }));
  if (!failed.length) return record;
  const ids = new Set(failed.map((send) => send.messageId));
  const receipts = record.peerReceipts?.filter((item) => !ids.has(item.messageId));
  const head = failed.find((send) => send.messageId === notice);
  return {
    ...record,
    queuedSends: [...record.queuedSends.filter((send) => !ids.has(send.messageId)), ...failed],
    // A message that never arrived neither spends the peer budget nor makes a resend a duplicate.
    ...(receipts
      ? {
          peerReceipts:
            refusal !== undefined && head && record.peerReceipts!.length > receipts.length
              ? [
                  ...receipts,
                  {
                    messageId: head.messageId,
                    senderThreadId: head.sender?.id ?? head.replyTo,
                    text: head.text,
                    refusal,
                  },
                ]
              : receipts,
        }
      : {}),
  };
};

/**
 * Why each message behind a refused head can no longer be delivered, so one
 * report covers them all. Runs once per refusal: two keyed reads per waiting
 * instruction, nothing per poll.
 */
export const failuresBehind = Effect.fn("failuresBehind")(function* (
  sql: SqlClient.SqlClient,
  record: RemoteAgentRecord,
  view: PeerThreadView & { readonly settledAt?: string | null },
  /** The linked manager that sent the head, if one did. */
  manager: RemoteAgentRecord | null,
  server: ServerStart,
) {
  const reasons = new Map<string, SendFailure>();
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  const able: Array<number | null> = [
    ableSince(record, view),
    manager === null
      ? 0
      : manager.waitId || manager.stoppingAt || manager.unreachableSince
        ? null
        : Date.parse(manager.availableSince ?? "") || 0,
  ];
  const senders = new Map<string, number | null>();
  const senderAble = Effect.fnUntraced(function* (id: string, since: string) {
    const known = senders.get(id);
    if (known !== undefined) return known;
    const at = yield* holdEndedAt(sql, id, since).pipe(Effect.orElseSucceed(() => null));
    senders.set(id, at);
    return at;
  });
  for (const send of record.queuedSends.slice(1)) {
    // An attempt may have arrived, so its own check decides.
    if (send.superseded || send.handover || send.baselineTurnId !== undefined) continue;
    const claim = instructionClaim(record, send);
    if (claim !== null) {
      const refusal = yield* instructionRefusal(
        sql,
        claim,
        send.replyTo,
        record.threadId,
        true,
        record.homeProjectId,
      ).pipe(Effect.orElseSucceed(() => null));
      if (refusal?.final) {
        reasons.set(send.messageId, { reason: refusal.detail });
        continue;
      }
    }
    const own = managerClaim(record, send);
    const undone =
      own === null
        ? null
        : yield* managerTurnUndone(sql, own, send.replyTo).pipe(Effect.orElseSucceed(() => null));
    if (undone) {
      reasons.set(send.messageId, { reason: undone.detail });
      continue;
    }
    if (!isInstruction(record, send)) continue;
    const reason = outdatedReason({
      now,
      queuedAt: send.queuedAt,
      able: [...able, yield* senderAble(send.replyTo, record.queuedSends[0]!.queuedAt)],
      server,
    });
    if (reason) reasons.set(send.messageId, { reason });
  }
  return reasons;
});

/** What one sender reads about its failed messages and about those that still go. */
export const failedNotice = (record: RemoteAgentRecord, failed: readonly RemoteAgentQueuedSend[]) =>
  undeliveredReport(
    { title: `${record.title} (on ${record.machineLabel})`, threadId: record.threadId },
    failed.map((send) => ({
      queuedAt: send.queuedAt,
      text: send.text,
      reason: send.failure?.reason ?? "",
      uncertain: send.failure?.uncertain,
      resultOf: send.messageId.startsWith(sendPrefix(record) + "result:")
        ? send.sender?.id
        : undefined,
    })),
    record.queuedSends
      .filter((send) => !send.superseded && !send.handover && send.replyTo === failed[0]?.replyTo)
      .map((send) => send.text),
  );

/** What the user reads in their chat when a message they wrote cannot be delivered. */
export const userNotice = (record: RemoteAgentRecord, send: RemoteAgentQueuedSend) => {
  const summary = send.failure?.uncertain
    ? `Your message to ${record.title} may not have arrived`
    : `Your message to ${record.title} was not delivered`;
  return {
    summary,
    // Web and mobile show only the detail of an activity that has one.
    detail: `${summary}. ${send.failure?.reason ?? ""}\n\nYour message: ${writtenBody(send.text)}`,
  };
};
