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

// Supplied only by the trusted claim owner for this exact dispatch. A
// not-delivered claim consumes an ordinal without producing a native event.
export interface PhaseClaim {
  readonly requestId: string;
  readonly projectId: string;
  readonly assignmentId: string;
  readonly phaseId: string;
  readonly owner: string;
  readonly decisionId: string;
  readonly destinationId: string;
  readonly attempt: number;
}

export const recordPhaseAttempt = (
  sql: SqlClient.SqlClient,
  event: Extract<OrchestrationEvent, { type: "thread.turn-start-requested" }>,
  claim: PhaseClaim,
) => {
  const { messageId, threadId } = event.payload;
  return sql`UPDATE manager_phases AS q SET attempt=${claim.attempt},attempt_sequence=${event.sequence}
    WHERE q.request_id=${messageId} AND q.accepted=1 AND q.source_json IS NOT NULL
      AND q.request_id=${claim.requestId} AND q.project_id=${claim.projectId}
      AND q.assignment_id=${claim.assignmentId} AND q.phase_id=${claim.phaseId}
      AND q.manager_id=${claim.owner} AND q.decision_id=${claim.decisionId}
      AND q.destination_id=${claim.destinationId}
      AND q.stopped IS NULL AND q.hold IS NULL AND q.attempt IS NULL AND q.attempt_sequence IS NULL
      AND COALESCE(q.next_worker_id,q.manager_id)=${threadId} AND q.approved_sequence<${event.sequence}
      AND NOT EXISTS (SELECT 1 FROM orchestration_events other WHERE other.command_id=${messageId}
        AND other.event_type='thread.turn-start-requested' AND other.sequence<>${event.sequence})
      AND EXISTS (SELECT 1 FROM orchestration_events e WHERE e.sequence=${event.sequence}
        AND e.command_id=${messageId} AND e.event_type='thread.turn-start-requested'
        AND e.event_id=${event.eventId} AND e.aggregate_kind='thread' AND e.stream_id=${threadId}
        AND json_extract(e.payload_json,'$.messageId')=q.request_id
        AND json_extract(e.metadata_json,'$.historyImport') IS NULL)
      AND NOT EXISTS (SELECT 1 FROM orchestration_command_receipts WHERE command_id=q.request_id)
      AND EXISTS (SELECT 1 FROM projection_turns WHERE thread_id=${threadId}
        AND pending_message_id=q.request_id AND state='pending' AND turn_id IS NULL)`;
};
