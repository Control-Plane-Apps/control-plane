import type { MessageId, ThreadId, TurnId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import { agentDeliveryStartId, agentPeerMessageId } from "./agentProtocol.ts";

export interface ManagedAnswer {
  readonly sender: ThreadId;
  readonly target: ThreadId;
  readonly question: MessageId;
  readonly assignment: MessageId;
  readonly answeringTurn: TurnId;
  readonly askingTurn: TurnId | null;
}

export const answerClaim = (target: ThreadId, question: MessageId) =>
  `cp-clarification:${target}:${question}`;

// Called under the engine's writer lock. Both sides must still be on the
// original exchange. A continuation is not adoption of the question.
export const verifyManagedAnswer = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  proof: ManagedAnswer,
) {
  const { sender, target, question, assignment, answeringTurn, askingTurn } = proof;
  if (!question.startsWith(agentPeerMessageId(sender, target, ""))) return false;
  const [row] = yield* sql`
    SELECT 1 FROM projection_threads owner
    JOIN projection_projects p ON p.project_id = owner.project_id
    JOIN projection_threads worker ON worker.project_id = p.project_id
    JOIN projection_thread_sessions os ON os.thread_id = owner.thread_id
    JOIN projection_thread_sessions ws ON ws.thread_id = worker.thread_id
    JOIN projection_turns answer ON answer.thread_id = owner.thread_id AND answer.turn_id = os.active_turn_id
    JOIN projection_turns ask ON ask.thread_id = worker.thread_id AND ask.pending_message_id = ${assignment}
    JOIN orchestration_events q ON q.aggregate_kind='thread' AND q.stream_id = owner.thread_id
      AND q.event_type = 'thread.message-sent' AND json_extract(q.payload_json, '$.messageId') = ${question}
    JOIN orchestration_command_receipts qr ON qr.command_id=q.command_id AND qr.status='accepted'
      AND qr.aggregate_kind='thread' AND qr.aggregate_id=owner.thread_id
    JOIN orchestration_events a ON a.aggregate_kind='thread' AND a.stream_id = worker.thread_id
      AND a.event_type = 'thread.message-sent' AND json_extract(a.payload_json, '$.messageId') = ${assignment}
    JOIN orchestration_command_receipts ar ON ar.command_id=a.command_id AND ar.status='accepted'
      AND ar.aggregate_kind='thread' AND ar.aggregate_id=worker.thread_id
    WHERE owner.thread_id=${sender} AND worker.thread_id=${target}
      AND p.deleted_at IS NULL AND json_extract(p.assistant_json,'$.archivedAt') IS NULL
      AND json_extract(p.assistant_json,'$.scope') IS NOT 'global'
      AND json_extract(p.assistant_json,'$.coordinatorThreadId') <> worker.thread_id
      AND (json_extract(p.assistant_json,'$.coordinatorThreadId') = owner.thread_id
        OR (owner.pinned_at IS NOT NULL AND worker.pinned_at IS NULL AND owner.thread_id = (
          SELECT json_extract(payload_json,'$.createdByThreadId') FROM orchestration_events
          WHERE stream_id=worker.thread_id AND aggregate_kind='thread' AND event_type='thread.created'
          ORDER BY sequence DESC LIMIT 1)))
      AND owner.archived_at IS NULL AND owner.deleted_at IS NULL AND owner.settled_at IS NULL
      AND worker.archived_at IS NULL AND worker.deleted_at IS NULL AND worker.settled_at IS NULL
      AND os.status='running' AND os.active_turn_id=${answeringTurn}
      AND answer.pending_message_id=${question} AND answer.state='running'
      AND ((${askingTurn} IS NULL AND ask.state='completed' AND ws.status IN ('ready','idle')
            AND ws.active_turn_id IS NULL AND ws.last_error IS NULL)
        OR (ask.state='running' AND ws.status='running' AND ws.active_turn_id=${askingTurn}
            AND ask.turn_id=ws.active_turn_id))
      AND q.command_id IN (${question},${agentDeliveryStartId(question)})
      AND json_extract(q.metadata_json,'$.localAgentSender')=worker.thread_id
      AND json_extract(q.payload_json,'$.threadId')=owner.thread_id
      AND json_extract(q.payload_json,'$.role')='user'
      AND json_extract(q.payload_json,'$.source.kind')='agent'
      AND json_extract(q.payload_json,'$.source.threadId')=worker.thread_id
      AND json_extract(q.payload_json,'$.source.clarificationOf')=${assignment}
      AND json_extract(q.payload_json,'$.source.replyPath')=json_array(owner.thread_id,worker.thread_id)
      AND json_extract(a.metadata_json,'$.localAgentSender')=owner.thread_id
      AND json_extract(a.payload_json,'$.threadId')=worker.thread_id
      AND json_extract(a.payload_json,'$.role')='user'
      AND json_extract(a.payload_json,'$.source.kind')='agent'
      AND json_extract(a.payload_json,'$.source.threadId')=owner.thread_id
      AND json_extract(a.payload_json,'$.source.replyTo')=owner.thread_id
      AND json_extract(a.payload_json,'$.source.handoffWorkerId') IS NULL
      AND a.sequence < q.sequence
      AND EXISTS (SELECT 1 FROM orchestration_events adoption
        WHERE adoption.aggregate_kind='thread' AND adoption.stream_id=worker.thread_id
          AND adoption.event_type='thread.session-set' AND adoption.sequence BETWEEN a.sequence AND q.sequence
          AND json_extract(adoption.payload_json,'$.session.status')='running'
          AND json_extract(adoption.payload_json,'$.session.activeTurnId')=ask.turn_id)
      AND NOT EXISTS (SELECT 1 FROM orchestration_events later
        WHERE later.aggregate_kind='thread' AND later.stream_id IN (worker.thread_id,owner.thread_id)
          AND later.sequence > CASE WHEN later.stream_id=worker.thread_id THEN a.sequence ELSE q.sequence END
          AND (later.event_type IN ('thread.session-stop-requested','thread.turn-interrupt-requested',
            'thread.settled','thread.archived','thread.deleted','thread.unpinned')
            OR (later.event_type='thread.session-set' AND json_extract(later.payload_json,'$.session.status')
              IN ('stopped','error','interrupted'))
            OR (later.stream_id=worker.thread_id AND (
              (later.event_type='thread.message-sent' AND json_extract(later.payload_json,'$.role')='user')
              OR (later.event_type='thread.turn-start-requested' AND json_extract(later.payload_json,'$.messageId')<>${assignment})
              OR (later.event_type='thread.session-set' AND json_extract(later.payload_json,'$.session.activeTurnId')<>ask.turn_id)))))
      AND NOT EXISTS (SELECT 1 FROM orchestration_command_receipts WHERE command_id=${answerClaim(target, question)})
    LIMIT 1`;
  return !!row;
});
