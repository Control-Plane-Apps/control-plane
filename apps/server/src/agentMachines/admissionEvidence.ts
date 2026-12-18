import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import type {
  PhaseCapacityScope,
  PhaseCapacitySource,
} from "../orchestration/managerPhaseCapacity.ts";
import { isCapacityShortage } from "./admissionRefill.ts";

type Inspection = NonNullable<PhaseCapacitySource["inspection"]>;
export type CheckSnapshot = Pick<Inspection, "sample" | "claims" | "inspectedAt">;
type Pending = Omit<PhaseCapacityScope, "attempt"> & { readonly attempt?: number };
const id = Schema.NonEmptyString.check(Schema.isPattern(/\S/));
const amount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const scopeSchema = Schema.Struct({
  requestId: id,
  destinationId: id,
  projectId: id,
  peerProjectId: id,
  owner: id,
  assignmentId: id,
  phaseId: id,
  decisionId: id,
  workerId: id,
  attempt: Schema.Int.check(Schema.isGreaterThan(0)),
});
const validScope = Schema.is(scopeSchema);
const decodeInspection = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      scope: scopeSchema,
      observationId: id,
      sequence: Schema.Int.check(Schema.isGreaterThan(0)),
      inspectedAt: amount,
      sample: Schema.Unknown,
      claims: Schema.Array(
        Schema.Struct({
          thread_id: id,
          request_id: id,
          peak_bytes: amount,
          peak_millicores: amount,
        }),
      ),
    }),
  ),
);

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function identity(scope: Pending) {
  return encode([
    scope.requestId,
    scope.destinationId,
    scope.projectId,
    scope.peerProjectId,
    scope.owner,
    scope.assignmentId,
    scope.phaseId,
    scope.decisionId,
    scope.workerId,
  ]);
}

// Discovery alone does not prove the publication was still authoritative.
export function matchesAuthority(file: string, raw: string) {
  try {
    const gate = new NodeSqlite.DatabaseSync(file + ".sqlite", { readOnly: true });
    try {
      gate.exec("BEGIN");
      return (
        gate.prepare("PRAGMA journal_mode").get()?.journal_mode === "delete" &&
        gate.prepare("SELECT decision FROM authority WHERE id=1").get()?.decision === raw
      );
    } finally {
      gate.close();
    }
  } catch {
    return false;
  }
}

export function refusal(reason: string) {
  return (
    isCapacityShortage(reason) ||
    [
      "capacity controller: hold",
      "capacity controller: unsafe",
      "capacity controller: drain",
    ].includes(reason)
  );
}

// Replace a single head under the caller's writer lock. A failed or inconclusive
// recheck leaves a tombstone, so readers never search history for an older wait.
export const beginInspection = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  scope: PhaseCapacityScope,
) {
  if (!validScope(scope)) return;
  yield* sql`CREATE TABLE IF NOT EXISTS agent_phase_admission (
    request_id TEXT PRIMARY KEY, scope_json TEXT NOT NULL, attempt INTEGER NOT NULL,
    sequence INTEGER NOT NULL, observation_id TEXT NOT NULL, inspection_json TEXT
  ) STRICT`;
  const key = identity(scope);
  const [old] = yield* sql<{
    attempt: number;
    scope_json: string;
  }>`SELECT attempt, scope_json FROM agent_phase_admission WHERE request_id=${scope.requestId}`;
  if (old && (old.scope_json !== key || old.attempt > scope.attempt)) return;

  const [chain] =
    yield* sql`SELECT count(*) FROM manager_phase_claims WHERE request_id=${scope.requestId}
      HAVING count(*)=${scope.attempt - 1} AND count(*) FILTER (
        WHERE attempt<1 OR attempt>=${scope.attempt} OR not_delivered IS NULL
        OR project_id<>${scope.projectId} OR assignment_id<>${scope.assignmentId}
        OR phase_id<>${scope.phaseId} OR manager_id<>${scope.owner}
        OR decision_id<>${scope.decisionId} OR destination_id<>${scope.destinationId}
        OR target_id<>${scope.workerId})=0`;
  if (!chain) return;
  const observationId = NodeCrypto.randomUUID();
  const [row] = yield* sql<{ sequence: number }>`INSERT INTO agent_phase_admission
    (request_id,scope_json,attempt,sequence,observation_id)
    VALUES (${scope.requestId},${key},${scope.attempt},1,${observationId})
    ON CONFLICT(request_id) DO UPDATE SET attempt=excluded.attempt,
      sequence=sequence+1, observation_id=excluded.observation_id, inspection_json=NULL
    RETURNING sequence`;
  if (!row) return;
  return (snapshot: CheckSnapshot) => sql`UPDATE agent_phase_admission
    SET inspection_json=${encode({ ...snapshot, scope, observationId, sequence: row.sequence })}
    WHERE request_id=${scope.requestId} AND observation_id=${observationId}`;
});

export const readInspection = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  pending: Pending,
  current: CheckSnapshot,
) {
  const [row] = yield* sql<{
    sequence: number;
    attempt: number;
    observation_id: string;
    inspection_json: string | null;
  }>`
    SELECT sequence,attempt,observation_id,inspection_json FROM agent_phase_admission
    WHERE request_id=${pending.requestId} AND scope_json=${identity(pending)}`;
  if (!row?.inspection_json || (pending.attempt !== undefined && pending.attempt !== row.attempt))
    return;
  const stored = yield* decodeInspection(row.inspection_json);
  const { sample, inspectedAt: now } = current;
  if (
    stored.observationId !== row.observation_id ||
    stored.sequence !== row.sequence ||
    stored.scope.attempt !== row.attempt ||
    identity(stored.scope) !== identity(pending) ||
    now >= sample.expiresAt ||
    stored.inspectedAt < sample.sampledAt ||
    stored.inspectedAt > now ||
    !NodeUtil.isDeepStrictEqual(stored.sample, sample)
  )
    return;
  const claims = new Map(current.claims.map((c) => [c.thread_id, c]));
  if (
    claims.size !== stored.claims.length ||
    !stored.claims.every(
      (c) =>
        NodeUtil.isDeepStrictEqual(c, { ...claims.get(c.thread_id) }) && claims.delete(c.thread_id),
    )
  )
    return;
  return { ...stored, sample };
});
