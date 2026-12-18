import { AgentWorkloadEstimate, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import type { Demand } from "./onDemandCapacity.ts";

export const PhaseRequest = Schema.Struct({
  action: Schema.Literals(["status", "reserve", "release"]),
  requestId: Schema.optionalKey(TrimmedNonEmptyString),
  phaseId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  estimate: Schema.optionalKey(AgentWorkloadEstimate),
  nested: Schema.optionalKey(Schema.Array(AgentWorkloadEstimate)),
});

type Check = (
  project: string,
  thread: string,
  estimate: AgentWorkloadEstimate,
) => Effect.Effect<{ reason: string } | { peak: Demand }, unknown>;

export function phaseReservations(
  sql: SqlClient.SqlClient,
  check: Check,
  notify: Effect.Effect<void>,
) {
  return (thread: string, input: typeof PhaseRequest.Type) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          // Take the shared writer lock before reading any outstanding claims.
          if (input.action !== "status")
            yield* sql`UPDATE agent_admission SET running=running WHERE 0`;
          const [turn] = yield* sql<{
            request_id: string;
            project_id: string;
            peak_bytes: number;
            peak_millicores: number;
          }>`
      SELECT a.request_id,t.project_id,a.peak_bytes,a.peak_millicores FROM agent_admission a
      JOIN projection_threads t USING(thread_id) WHERE a.thread_id=${thread} AND a.running=1`;
          if (!turn) return { reason: "No running reservation" };
          if (input.action === "status")
            return {
              requestId: turn.request_id,
              bytes: turn.peak_bytes,
              millicores: turn.peak_millicores,
            };
          const { requestId, phaseId, estimate } = input;
          if (!phaseId || requestId !== turn.request_id)
            return { reason: "Missing phase or changed turn" };
          const [prior] = yield* sql<{
            estimate: string;
            bytes: number;
            millicores: number;
            released: number;
          }>`
      SELECT estimate,bytes,millicores,released FROM agent_phase_demand
      WHERE thread_id=${thread} AND request_id=${requestId} AND phase_id=${phaseId}`;
          if (input.action === "release") {
            if (!prior) return { reason: "Unknown phase" };
            if (prior.released) return { released: true };
            yield* sql`UPDATE agent_phase_demand SET released=1 WHERE thread_id=${thread}
        AND request_id=${requestId} AND phase_id=${phaseId}`;
            yield* sql`UPDATE agent_admission SET peak_bytes=peak_bytes-${prior.bytes},peak_millicores=peak_millicores-${prior.millicores}
        WHERE thread_id=${thread} AND request_id=${requestId}`;
            return { released: true, changed: true };
          }
          const [active] = yield* sql<{ kind: string; message: string }>`
            SELECT event_type AS kind,json_extract(payload_json,'$.messageId') AS message
            FROM orchestration_events WHERE aggregate_kind='thread' AND stream_id=${thread}
              AND event_type IN ('thread.turn-start-requested','thread.turn-interrupt-requested','thread.session-stop-requested')
            ORDER BY sequence DESC LIMIT 1`;
          if (active?.kind !== "thread.turn-start-requested" || active.message !== requestId)
            return { reason: "Turn stopped or superseded" };
          if (!estimate) return { reason: "Missing incremental demand" };
          const parts = [estimate, ...(input.nested ?? [])];
          const key = JSON.stringify(parts.map((p) => [p.workload, p.bytes, p.millicores]));
          if (prior) {
            if (prior.released || prior.estimate !== key)
              return { reason: "Released phase or changed estimate" };
            return { reserved: true, bytes: prior.bytes, millicores: prior.millicores };
          }
          const bytes = parts.reduce((sum, p) => sum + p.bytes, 0);
          const millicores = parts.reduce((sum, p) => sum + p.millicores, 0);
          if (
            !Number.isSafeInteger(bytes + turn.peak_bytes) ||
            !Number.isSafeInteger(millicores + turn.peak_millicores)
          )
            return { reason: "Invalid phase demand" };
          const decision = yield* check(turn.project_id, thread, {
            workload: estimate.workload,
            bytes,
            millicores,
          });
          if ("reason" in decision) return { reason: decision.reason };
          const peak = decision.peak;
          yield* sql`INSERT INTO agent_phase_demand(thread_id,request_id,phase_id,estimate,bytes,millicores)
      VALUES(${thread},${requestId},${phaseId},${key},${peak.bytes},${peak.millicores})`;
          yield* sql`UPDATE agent_admission SET peak_bytes=peak_bytes+${peak.bytes},peak_millicores=peak_millicores+${peak.millicores}
      WHERE thread_id=${thread} AND request_id=${requestId}`;
          return { reserved: true, bytes: peak.bytes, millicores: peak.millicores };
        }),
      )
      .pipe(Effect.tap((result) => ("changed" in result ? notify : Effect.void)));
}
