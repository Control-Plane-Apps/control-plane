import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import { MANAGER_PHASE_PREFIX } from "./agentProtocol.ts";
import type { PhaseClaim } from "./managerPhaseProvenance.ts";

const encodeScope = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

interface PhaseRoute {
  readonly requestId: string;
  readonly projectId: string;
  readonly decisionId: string;
  readonly destinationId: string;
  readonly targetId: string;
}

// Read the same candidate under the writer lock for discovery and issuance.
// Only issuance may consume an ordinal or change acceptance.
const claimCandidate = (sql: SqlClient.SqlClient, route: PhaseRoute) =>
  Effect.gen(function* () {
    const { requestId, projectId, decisionId, destinationId, targetId } = route;
    yield* sql`UPDATE manager_phase_claims SET attempt=attempt WHERE 0`;
    const [row] = yield* sql<{
      assignment_id: string;
      phase_id: string;
      manager_id: string;
      accepted: number;
    }>`SELECT assignment_id,phase_id,manager_id,accepted FROM manager_phases q
        WHERE request_id=${requestId} AND project_id=${projectId}
          AND decision_id=${decisionId} AND destination_id=${destinationId}
          AND COALESCE(next_worker_id,manager_id)=${targetId}
          AND source_json IS NOT NULL AND stopped IS NULL AND hold IS NULL
          AND NOT EXISTS (SELECT 1 FROM project_move_fences WHERE project_id=q.project_id)
          AND NOT EXISTS (SELECT 1 FROM orchestration_events e WHERE e.aggregate_kind='thread'
            AND e.stream_id IN (q.manager_id,q.coordinator_id,q.next_worker_id)
            AND e.sequence>q.approved_sequence
            AND e.event_type IN ('thread.session-stop-requested','thread.turn-interrupt-requested'))`;
    if (!row) return null;
    const { assignment_id: assignmentId, phase_id: phaseId, manager_id: owner } = row;
    const scope = yield* encodeScope([projectId, assignmentId, phaseId]).pipe(Effect.orDie);
    if (requestId !== MANAGER_PHASE_PREFIX + scope) return null;
    const [history] = yield* sql<{
      n: number;
      last: number;
      open: number | null;
      mismatch: number;
    }>`
        SELECT COUNT(*) AS n, COALESCE(MAX(attempt),0) AS last,
          MAX(CASE WHEN not_delivered IS NULL THEN attempt END) AS open,
          COUNT(*) FILTER (WHERE project_id<>${projectId} OR assignment_id<>${assignmentId}
            OR phase_id<>${phaseId} OR manager_id<>${owner} OR decision_id<>${decisionId}
            OR destination_id<>${destinationId} OR target_id<>${targetId}) AS mismatch
        FROM manager_phase_claims WHERE request_id=${requestId}`;
    if (!history || history.mismatch || history.n !== history.last) return null;
    const attempt = history.open ?? history.last + 1;
    const claim: PhaseClaim = {
      requestId,
      projectId,
      assignmentId,
      phaseId,
      owner,
      decisionId,
      destinationId,
      attempt,
    };
    if (history.open !== null)
      return row.accepted === 1 && attempt === history.last ? { claim, fresh: false } : null;
    if (row.accepted !== 0 || !Number.isSafeInteger(attempt)) return null;
    const eligible = yield* sql`SELECT request_id FROM manager_phases
        WHERE request_id=${requestId} AND accepted=0 AND attempt IS NULL AND attempt_sequence IS NULL
          AND adopted_sequence IS NULL AND adopted_at IS NULL AND adopted_turn_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM orchestration_command_receipts WHERE command_id=${requestId})
          AND NOT EXISTS (SELECT 1 FROM orchestration_events WHERE command_id=${requestId})
          AND NOT EXISTS (SELECT 1 FROM projection_thread_messages WHERE message_id=${requestId})
          AND NOT EXISTS (SELECT 1 FROM projection_turns WHERE pending_message_id=${requestId})
      `;
    if (!eligible.length) return null;
    return { claim, fresh: true };
  });

export const pendingPhaseClaim = (sql: SqlClient.SqlClient, route: PhaseRoute) =>
  Effect.map(claimCandidate(sql, route), (candidate) =>
    candidate?.fresh ? candidate.claim : undefined,
  );

// Call after live admission. Revalidate even when discovery just succeeded.
export const issuePhaseClaim = (sql: SqlClient.SqlClient, route: PhaseRoute) =>
  sql.withTransaction(
    Effect.gen(function* () {
      const candidate = yield* claimCandidate(sql, route);
      if (!candidate?.fresh) return candidate;
      const { claim } = candidate;
      const {
        requestId,
        projectId,
        assignmentId,
        phaseId,
        owner,
        decisionId,
        destinationId,
        attempt,
      } = claim;
      const { targetId } = route;
      yield* sql`UPDATE manager_phases SET accepted=1,blocker='Awaiting manager start proof'
        WHERE request_id=${requestId} AND accepted=0`;
      yield* sql`INSERT INTO manager_phase_claims
        (request_id,attempt,project_id,assignment_id,phase_id,manager_id,decision_id,destination_id,target_id)
        VALUES (${requestId},${attempt},${projectId},${assignmentId},${phaseId},${owner},${decisionId},${destinationId},${targetId})`;
      return candidate;
    }),
  );
