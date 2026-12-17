import type { OrchestrationEvent } from "@t3tools/contracts";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

// Read the attestation from the exact journal append. Command deduplication
// alone cannot distinguish a delayed result from an original delivery.
export const phaseDelivery = (sql: SqlClient.SqlClient, event: OrchestrationEvent) =>
  sql`(SELECT json_extract(e.metadata_json,'$.delivery') FROM orchestration_events e
    WHERE e.sequence=${event.sequence} AND e.event_id=${event.eventId}
      AND e.aggregate_kind='thread' AND e.stream_id=${event.aggregateId}
      AND e.event_type=${event.type} AND e.command_id IS ${event.commandId}
      AND json_extract(e.metadata_json,'$.historyImport') IS NULL
      AND json_extract(e.metadata_json,'$.delivery') IN ('original','delayed','stale','replay'))`;

// The guarded command is single-use per phase. Its transaction has appended
// the start and projected the pending request but has not written its receipt.
// A retry of admission never reaches this point. A second start with this
// identity would be ambiguous, not evidence of a new authorized attempt.
export const recordPhaseAttempt = (
  sql: SqlClient.SqlClient,
  event: Extract<OrchestrationEvent, { type: "thread.turn-start-requested" }>,
) => {
  const { messageId, threadId } = event.payload;
  return sql`UPDATE manager_phases AS q SET attempt=n.ordinal,attempt_sequence=${event.sequence}
    FROM (SELECT count(*) AS ordinal, max(sequence) AS seq FROM orchestration_events
      WHERE command_id=${messageId} AND event_type='thread.turn-start-requested') n
    WHERE q.request_id=${messageId} AND q.accepted=1 AND q.source_json IS NOT NULL
      AND q.stopped IS NULL AND q.hold IS NULL AND q.attempt IS NULL AND q.attempt_sequence IS NULL
      AND COALESCE(q.next_worker_id,q.manager_id)=${threadId} AND q.approved_sequence<n.seq
      AND n.ordinal=1 AND n.seq=${event.sequence}
      AND EXISTS (SELECT 1 FROM orchestration_events e WHERE e.sequence=n.seq
        AND e.event_id=${event.eventId} AND e.aggregate_kind='thread' AND e.stream_id=${threadId}
        AND json_extract(e.payload_json,'$.messageId')=q.request_id
        AND json_extract(e.metadata_json,'$.historyImport') IS NULL)
      AND NOT EXISTS (SELECT 1 FROM orchestration_command_receipts WHERE command_id=q.request_id)
      AND EXISTS (SELECT 1 FROM projection_turns WHERE thread_id=${threadId}
        AND pending_message_id=q.request_id AND state='pending' AND turn_id IS NULL)`;
};
