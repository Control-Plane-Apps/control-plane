import type { OrchestrationThreadShell, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import { agentDeliveryStartId, capacityWaitId } from "./agentProtocol.ts";
import { makeAgentPushQueries } from "./agentPushes.ts";

export const recoveredDelivery = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  messageId: string,
) {
  const [match] = yield* sql`
    SELECT 1 FROM orchestration_command_receipts waited
    JOIN orchestration_command_receipts admitted ON admitted.aggregate_id=waited.aggregate_id
    WHERE waited.command_id=${capacityWaitId(messageId)} AND waited.aggregate_id=${threadId}
      AND admitted.command_id=${agentDeliveryStartId(messageId)}
      AND waited.aggregate_kind='thread' AND admitted.aggregate_kind='thread'
      AND waited.status='accepted' AND admitted.status='accepted'
      AND admitted.result_sequence>waited.result_sequence`;
  return !!match;
});

export const completedAssignment = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  owner: ThreadId,
  target: OrchestrationThreadShell,
  request: string,
) {
  const latest = target.latestTurn;
  if (
    !latest ||
    latest.state !== "completed" ||
    target.archivedAt ||
    target.settledAt ||
    target.hasPendingApprovals ||
    target.hasPendingUserInput ||
    target.backgroundLiveness ||
    target.session?.status !== "ready" ||
    target.session.activeTurnId ||
    (yield* makeAgentPushQueries(sql).hasHeldDelivery(target.id))
  )
    return false;
  const [match] = yield* sql`
    SELECT 1 FROM projection_turns t
    JOIN orchestration_events e ON e.stream_id=t.thread_id AND e.aggregate_kind='thread'
      AND e.event_type='thread.message-sent' AND json_extract(e.payload_json,'$.messageId')=t.pending_message_id
    JOIN orchestration_command_receipts r ON r.command_id=e.command_id AND r.status='accepted' AND r.aggregate_id=t.thread_id
    WHERE t.thread_id=${target.id} AND t.turn_id=${latest.turnId} AND t.state='completed'
      AND t.pending_message_id=${request} AND json_extract(e.payload_json,'$.source.threadId')=${owner}
      AND json_extract(e.payload_json,'$.source.replyTo')=${owner}
      AND NOT EXISTS (SELECT 1 FROM orchestration_events later WHERE later.aggregate_kind='thread'
        AND later.stream_id IN (${owner},${target.id}) AND later.sequence>e.sequence AND (
          later.event_type IN ('thread.session-stop-requested','thread.turn-interrupt-requested','thread.settled',
            'thread.archived','thread.deleted','thread.unpinned','thread.created')
          OR (later.stream_id=t.thread_id AND later.event_type='thread.message-sent'
            AND json_extract(later.payload_json,'$.role')='user')))`;
  return !!match;
});
