/**
 * Queued messages that can never be delivered. They are marked in one registry
 * write, reported to their sender under one fixed id, and only then removed, so
 * a crash at any point neither loses nor repeats the report. Marked messages
 * move behind the others and block nothing while their report is owed.
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import { instructionRefusal } from "../orchestration/coordinatorInstruction.ts";
import { peerMessageBody } from "../orchestration/agentPeers.ts";
import { answerPrefix } from "../orchestration/agentProtocol.ts";
import { sessionHalt } from "../orchestration/sessionStop.ts";
import { isThreadBusy, type PeerThreadView } from "./remoteAgentState.ts";
import type { RemoteAgentQueuedSend, RemoteAgentRecord } from "./RemoteAgentStore.ts";

/** How long an idle agent's queue may be blocked before its waiting instructions are outdated. */
export const OUTDATED_AFTER_MS = 15 * 60_000;

const sendPrefix = (record: RemoteAgentRecord) => `cp-remote-send:${record.threadId}:`;

/** The coordinator's claim behind an instruction, or null for any other message. */
export const instructionClaim = (record: RemoteAgentRecord, send: RemoteAgentQueuedSend) => {
  const prefix = sendPrefix(record) + "instruction-";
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
const ableSince = (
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
 * report covers them all. Runs once per refusal: one keyed read per waiting
 * instruction, nothing per poll.
 */
export const failuresBehind = Effect.fn("failuresBehind")(function* (
  sql: SqlClient.SqlClient,
  record: RemoteAgentRecord,
  view: PeerThreadView & { readonly settledAt?: string | null },
) {
  const reasons = new Map<string, SendFailure>();
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  const able = ableSince(record, view);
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
    const waited = able === null ? 0 : now - Math.max(able, Date.parse(send.queuedAt) || now);
    if (isInstruction(record, send) && waited > OUTDATED_AFTER_MS)
      reasons.set(send.messageId, {
        reason: `It waited ${Math.floor(waited / 60_000)} minutes behind a message that could not be delivered while the agent was idle, so it is out of date.`,
      });
  }
  return reasons;
});

/** The message as its sender wrote it. */
export const writtenText = (send: RemoteAgentQueuedSend) =>
  send.text.startsWith(answerPrefix)
    ? send.text.slice(answerPrefix.length)
    : peerMessageBody(send.text);

const quote = (send: RemoteAgentQueuedSend, limit: number) => {
  const text = writtenText(send);
  return text.length > limit
    ? `${text.slice(0, limit)}... [${(text.length - limit).toLocaleString("en-US")} more characters]`
    : text;
};

const NOTICE_MESSAGE_CHARS = 2_000;
const NOTICE_RESULT_CHARS = 4_000;
const NOTICE_TOTAL_CHARS = 60_000;

/**
 * What one sender reads about its failed messages and about those that still go.
 * It quotes enough of each to decide whether to send it again.
 */
export const failedNotice = (
  record: RemoteAgentRecord,
  failed: readonly RemoteAgentQueuedSend[],
) => {
  const waiting = record.queuedSends.filter(
    (send) => !send.superseded && !send.handover && send.replyTo === failed[0]?.replyTo,
  );
  const share = Math.floor(NOTICE_TOTAL_CHARS / failed.length);
  const list = (sends: readonly RemoteAgentQueuedSend[]) =>
    sends.map((send) => {
      const result = send.messageId.startsWith(sendPrefix(record) + "result:");
      const limit = Math.min(share, result ? NOTICE_RESULT_CHARS : NOTICE_MESSAGE_CHARS);
      return `- Queued ${send.queuedAt}. ${send.failure?.reason ?? ""}\n  Message: ${quote(send, limit)}`;
    });
  const unrun = failed.filter((send) => !send.failure?.uncertain);
  const uncertain = failed.filter((send) => send.failure?.uncertain);
  return [
    ...(unrun.length
      ? [
          unrun.length === 1
            ? "This message did not run. Send it again only if it still applies:"
            : `None of these ${unrun.length} messages ran. Decide for each one whether it still applies, and send only those again:`,
          ...list(unrun),
        ]
      : []),
    ...(uncertain.length
      ? [
          "These may have arrived. Check with cp_agent_read before you send one again:",
          ...list(uncertain),
        ]
      : []),
    ...(waiting.length
      ? [
          "\nStill in line and delivered in order. Do not send these again:",
          ...waiting.map((send) => `- ${quote(send, 200)}`),
        ]
      : ["\nNothing else from you is waiting for this agent."]),
  ].join("\n");
};

/** What the user reads in their chat when a message they wrote cannot be delivered. */
export const userNotice = (record: RemoteAgentRecord, send: RemoteAgentQueuedSend) => ({
  summary: send.failure?.uncertain
    ? `Your message to ${record.title} may not have arrived`
    : `Your message to ${record.title} was not delivered`,
  detail: `${send.failure?.reason ?? ""}\n\nYour message: ${writtenText(send)}`,
});
