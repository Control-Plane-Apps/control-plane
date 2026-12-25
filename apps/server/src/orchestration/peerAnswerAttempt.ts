import type { RemoteAgentRecord } from "@cp/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import { peerAnswerId } from "./agentPeers.ts";
import { agentDeliveryStartId } from "./agentProtocol.ts";
import { supersededId } from "./resultHandover.ts";

const linkedId = (target: string, id: string) => `cp-remote-send:${target}:peer:${id}`;

/** Whether the home already took answer `id` for a linked agent: it still waits there, or was sent on. */
export const heldPeerAnswer = (
  record: Pick<RemoteAgentRecord, "threadId" | "peerReceipts" | "queuedSends">,
  id: string,
) => {
  const messageId = linkedId(record.threadId, id);
  if (record.queuedSends.some((send) => send.messageId === messageId)) return "waiting";
  return record.peerReceipts?.some((r) => r.messageId === messageId && r.refusal === undefined)
    ? "sent"
    : null;
};

/**
 * Which attempt at `sender`'s one answer to `question` is current. A new attempt
 * starts only once durable state proves the previous one can never be read: the
 * recipient refused it for good, or a settle or Stop dropped it while it waited.
 * An attempt with an unknown outcome stays current, so its retry keeps the same
 * id and is delivered at most once. `record` is the recipient's, when linked.
 * Every read is by key.
 */
export const peerAnswerAttempt = Effect.fn("peerAnswerAttempt")(function* (
  sql: SqlClient.SqlClient,
  target: string,
  sender: string,
  question: string,
  record?: Pick<RemoteAgentRecord, "peerReceipts">,
) {
  for (let attempt = 0; ; attempt++) {
    const id = peerAnswerId(target, sender, question, attempt);
    if (record) {
      const linked = linkedId(target, id);
      if (record.peerReceipts?.some((r) => r.messageId === linked && r.refusal !== undefined))
        continue;
      const [dropped] = yield* sql`
        SELECT 1 FROM projection_thread_activities
        WHERE activity_id = ${supersededId(linked)} AND kind = 'agent-send.dropped'`;
      if (!dropped) return attempt;
      continue;
    }
    // Starting and dropping a waiting message take the same id, so a dropped one never starts.
    const [refused] = yield* sql`
      SELECT 1 FROM orchestration_command_receipts WHERE command_id = ${id} AND status = 'rejected'
      UNION ALL
      SELECT 1 FROM orchestration_command_receipts drop_receipt
      JOIN orchestration_events event ON event.sequence = drop_receipt.result_sequence
      WHERE drop_receipt.command_id = ${agentDeliveryStartId(id)}
        AND drop_receipt.status = 'accepted' AND event.event_type = 'thread.activity-appended'`;
    if (!refused) return attempt;
  }
});
