import {
  parseStatusReply,
  type RemoteAgentRecord,
  type RemoteAgentQueuedSend,
} from "@cp/contracts";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import * as Effect from "effect/Effect";

import { formatPeerMessage } from "../orchestration/agentPeers.ts";
import { withWaitingResults } from "../orchestration/agentProtocol.ts";
import { isWaitingResult } from "../waitingResult.ts";

type Decision = NonNullable<RemoteAgentQueuedSend["decision"]>;

// Bind priority to the coordinator turn that actually adopted a user's
// versioned answer. Neither the agent's wording nor approvalRefs are authority.
export const currentDecision = (
  sql: SqlClient.SqlClient,
  record: RemoteAgentRecord,
  message: Pick<RemoteAgentQueuedSend, "text" | "sender" | "messageId">,
  expected?: Decision,
) =>
  Effect.gen(function* () {
    const assignment = record.assignment;
    if (
      !record.manager ||
      !record.firstMessageAccepted ||
      !record.firstMessageId ||
      !assignment ||
      assignment.transferred ||
      assignment.context?.dependencies.length ||
      assignment.outcome === "stopped" ||
      (expected && !decisionScopeMatches(record, expected))
    )
      return;
    const [row] = yield* sql<{ answer: string; opened: string; status: string; text: string }>`
      SELECT m.text, m.message_id AS answer, json_extract(s.value,'$.decision.openedAt') AS opened,
             json_extract(s.value,'$.id') AS status
      FROM projection_projects p
      JOIN projection_threads t ON t.thread_id=json_extract(p.assistant_json,'$.coordinatorThreadId')
        AND t.project_id=p.project_id AND t.deleted_at IS NULL AND t.archived_at IS NULL
      JOIN json_each(p.assistant_json,'$.statuses') s
      JOIN projection_thread_messages m ON m.message_id=json_extract(s.value,'$.decision.answerMessageId')
        AND m.thread_id=t.thread_id AND m.role='user' AND m.is_streaming=0
      WHERE p.project_id=${record.homeProjectId} AND t.thread_id=${record.creatorThreadId}
        AND p.deleted_at IS NULL AND json_extract(p.assistant_json,'$.archivedAt') IS NULL
        AND json_extract(p.assistant_json,'$.retiredAt') IS NULL
        AND json_extract(p.assistant_json,'$.scope') IS NOT 'global'
        AND json_extract(s.value,'$.kind')='decide' AND json_extract(s.value,'$.dismissedAt') IS NULL
        AND json_extract(s.value,'$.decision.heldAt') IS NULL
        AND json_extract(s.value,'$.decision.answeredAt')=m.created_at
        AND (json_extract(s.value,'$.decision.openedAt')>=${assignment.since} OR m.message_id=${record.deliveredDecision ?? null})
        AND json_extract(s.value,'$.decision.deadlineHandled.outcome') IS NOT 'accepted'
        AND EXISTS(SELECT 1 FROM json_each(s.value,'$.agents') WHERE value=${record.threadId})
        AND (m.source_json IS NULL OR json_extract(m.source_json,'$.kind')='remote-user')
        AND NOT EXISTS(SELECT 1 FROM manager_phases q WHERE q.project_id=p.project_id
          AND q.manager_id=${record.threadId} AND q.request_id=${assignment.requestId}
          AND (q.stopped IS NOT NULL OR q.hold IS NOT NULL OR q.scope_version<>${assignment.version ?? 1}))
        AND CASE WHEN ${expected?.answer ?? null} IS NULL THEN EXISTS(
          SELECT 1 FROM projection_thread_sessions session JOIN projection_turns turn
          ON turn.thread_id=session.thread_id AND turn.turn_id=session.active_turn_id
          WHERE session.thread_id=t.thread_id AND session.status='running'
            AND turn.state='running' AND turn.pending_message_id=m.message_id)
        ELSE m.message_id=${expected?.answer ?? null} AND json_extract(s.value,'$.id')=${expected?.status ?? null}
          AND json_extract(s.value,'$.decision.openedAt')=${expected?.opened ?? null} END`;
    if (!row) return;
    const reply = parseStatusReply(row.text);
    if (reply?.statusId !== row.status || reply.revision !== Date.parse(row.opened)) return;
    if (!message.sender || message.sender.id !== record.creatorThreadId) return;
    const peer = message.messageId.startsWith("cp-remote-send:" + record.threadId + ":peer:");
    const exact = (body: string) =>
      peer
        ? formatPeerMessage({
            senderTitle: message.sender!.title,
            senderThreadId: record.creatorThreadId,
            senderIsCoordinator: true,
            resultReturns: true,
            message: body,
          })
        : body;
    if (message.text !== exact(reply.body) && message.text !== exact(row.text)) return;
    return {
      answer: row.answer,
      status: row.status,
      opened: row.opened,
      assignment: assignment.requestId,
      version: assignment.version ?? 1,
      machine: record.machineId,
      project: record.peerProjectId,
      created: record.createdAt,
      peerCreated: record.peerCreatedAt ?? record.createdAt,
    };
  });

/**
 * Whether an item may go ahead of waiting reports: a user's decision, or an
 * instruction whose ID the server built from the owner's claim. The text is
 * never consulted. `startQueued` checks that claim again before anything is sent.
 */
const goesFirst = (record: RemoteAgentRecord, item: RemoteAgentQueuedSend) =>
  item.decision !== undefined ||
  (item.messageId.startsWith("cp-remote-send:" + record.threadId + ":instruction-") &&
    item.sender?.id === record.creatorThreadId &&
    item.replyTo === record.creatorThreadId);

/** A worker's result that nothing has tried to deliver, defer, replace or hand over. */
const untouchedResult = (record: RemoteAgentRecord, send: RemoteAgentQueuedSend) =>
  isWaitingResult(record.threadId, send) &&
  !send.capacityDeferred &&
  !send.superseded &&
  !send.handover;

/**
 * Queues a message for a linked agent. An instruction or decision goes right
 * after the last item that is not routine, so it passes only untouched results
 * and unrelated peer messages. Everything else goes last. The saved queue is the
 * order, so a restart keeps it.
 */
export function enqueueSend(record: RemoteAgentRecord, item: RemoteAgentQueuedSend) {
  const queue = record.queuedSends;
  if (!goesFirst(record, item)) return [...queue, item];
  const barrier = queue.findLastIndex(
    (q) => !untouchedResult(record, q) && !independentPeer(record, item, q),
  );
  return queue.toSpliced(barrier + 1, 0, item);
}

/** `text` as sent for `item`, saying how many results a prioritized item leaves waiting. */
export const textWithWaitingResults = (
  record: RemoteAgentRecord,
  item: RemoteAgentQueuedSend,
  text: string,
) =>
  withWaitingResults(
    text,
    goesFirst(record, item)
      ? record.queuedSends.filter((q) => isWaitingResult(record.threadId, q) && !q.handover).length
      : 0,
  );

export function independentPeer(
  record: RemoteAgentRecord,
  item: RemoteAgentQueuedSend,
  q: RemoteAgentQueuedSend,
) {
  const prefix = "cp-remote-send:" + record.threadId + ":peer:";
  // Preserve every causal or uncertain barrier, including another decision.
  return !!(
    q.messageId.startsWith(prefix) &&
    !q.messageId.startsWith(prefix + "reply:") &&
    q.sender &&
    q.sender.id !== item.sender?.id &&
    q.baselineTurnId === undefined &&
    !q.capacityDeferred &&
    !q.decision &&
    !q.revisionOf &&
    !q.assignmentContext &&
    !q.managedOneOff &&
    !q.replyPath?.some((id) => id === item.sender?.id) &&
    !item.replyPath?.some((id) => id === q.sender?.id)
  );
}

export function decisionScopeMatches(record: RemoteAgentRecord, decision: Decision) {
  return (
    record.assignment?.requestId === decision.assignment &&
    (record.assignment.version ?? 1) === decision.version &&
    !record.assignment.transferred &&
    record.assignment.outcome !== "stopped" &&
    !record.assignment.context?.dependencies.length &&
    decision.machine === record.machineId &&
    decision.project === record.peerProjectId &&
    decision.created === record.createdAt &&
    decision.peerCreated === (record.peerCreatedAt ?? record.createdAt)
  );
}
