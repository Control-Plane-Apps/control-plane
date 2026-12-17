import * as NodeUtil from "node:util";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import { evaluateCapacity } from "../agentMachines/admission.ts";
import { isCapacityShortage } from "../agentMachines/admissionRefill.ts";
import type { PhaseClaim } from "./managerPhaseProvenance.ts";

type Publication = Parameters<typeof evaluateCapacity>[0];
export type PhaseCapacityScope = PhaseClaim & {
  readonly peerProjectId: string;
  readonly workerId: string;
};

function matches(expected: PhaseCapacityScope, actual: PhaseCapacityScope) {
  return (
    Number.isSafeInteger(expected.attempt) &&
    expected.attempt > 0 &&
    expected.attempt === actual.attempt &&
    (
      [
        "destinationId",
        "projectId",
        "peerProjectId",
        "owner",
        "assignmentId",
        "phaseId",
        "decisionId",
        "requestId",
        "workerId",
      ] as const
    ).every((key) => expected[key]?.trim() && expected[key] === actual[key])
  );
}

export interface CapacityObservation extends Omit<PhaseCapacityScope, "workerId" | "requestId"> {
  readonly observationId: string;
  readonly observedAt: string;
  readonly validUntil: string;
  readonly sequence: number;
  readonly supersededBy?: string | null;
  readonly release?: {
    readonly observationId: string;
    readonly decisionId: string;
    readonly receiptId: string;
    readonly releasedAt: string;
    readonly sequence: number;
  } | null;
}

interface Inspection {
  readonly observationId: string;
  readonly sequence: number;
  readonly supersededBy?: string | null;
  readonly scope: PhaseCapacityScope;
  readonly sample: Publication;
  readonly claims: Parameters<typeof evaluateCapacity>[4];
  readonly inspectedAt: number;
}

// The admission owner supplies the decoded inspection and independently rechecks
// the current authority. A cached blocker or a refill signal cannot supply either.
export function observePhaseCapacity(
  expected: PhaseCapacityScope,
  inspection: Inspection | undefined,
  current: Publication | undefined,
  asOf: number,
) {
  if (!inspection?.scope || !inspection.sample || !current || !matches(expected, inspection.scope))
    return;
  const { sample, claims, inspectedAt } = inspection;
  if (
    !inspection.observationId?.trim() ||
    !Number.isSafeInteger(inspection.sequence) ||
    inspection.sequence <= 0 ||
    inspection.supersededBy != null ||
    !sample.boot?.trim() ||
    !sample.generation?.trim() ||
    current.environmentId !== expected.destinationId ||
    !NodeUtil.isDeepStrictEqual(sample, current) ||
    !Array.isArray(claims) ||
    ![sample.sampledAt, sample.expiresAt, inspectedAt, asOf].every(Number.isSafeInteger) ||
    sample.sampledAt < 0 ||
    inspectedAt > asOf ||
    asOf >= sample.expiresAt
  )
    return;
  const result = evaluateCapacity(
    sample,
    expected.destinationId,
    expected.projectId,
    inspectedAt,
    claims,
    undefined,
    "discovery",
  );
  if (
    !("reason" in result) ||
    !(
      isCapacityShortage(result.reason) ||
      result.reason === "capacity controller: hold" ||
      result.reason === "capacity controller: unsafe" ||
      result.reason === "capacity controller: drain"
    )
  )
    return;
  return {
    ...expected,
    observationId: inspection.observationId,
    sequence: inspection.sequence,
    boot: sample.boot,
    generation: sample.generation,
    sampledAt: sample.sampledAt,
    observedAt: inspectedAt,
    expiresAt: sample.expiresAt,
    reason: result.reason,
  };
}

// Supply only the latest unique inspection for this handoff. The authority
// must read its release in the same snapshot. A refill signal has no identity.
export interface PhaseCapacitySource {
  readonly inspection?: Inspection;
  readonly current?: Publication;
  readonly release?:
    | (NonNullable<CapacityObservation["release"]> & {
        readonly scope: PhaseCapacityScope;
      })
    | null;
}

function iso(ms: number) {
  const time = DateTime.make(ms);
  return Option.isSome(time) ? DateTime.formatIso(time.value) : undefined;
}

export function capacityObservation(
  checked: NonNullable<ReturnType<typeof observePhaseCapacity>>,
  release: PhaseCapacitySource["release"],
  asOf: number,
): CapacityObservation | undefined {
  if (!Number.isSafeInteger(asOf) || checked.observedAt > asOf || asOf >= checked.expiresAt) return;
  const { observationId, sequence } = checked;
  const {
    destinationId,
    projectId,
    peerProjectId,
    owner,
    assignmentId,
    phaseId,
    decisionId,
    attempt,
  } = checked;
  const observedAt = iso(checked.observedAt);
  const validUntil = iso(checked.expiresAt);
  if (!observedAt || !validUntil) return;
  const wait = {
    destinationId,
    projectId,
    peerProjectId,
    owner,
    assignmentId,
    phaseId,
    decisionId,
    attempt,
    observedAt,
    validUntil,
    observationId,
    sequence,
  };
  if (release == null) return wait;
  const time = DateTime.make(release.releasedAt);
  if (
    !release.scope ||
    !matches(checked, release.scope) ||
    release.observationId !== observationId ||
    release.decisionId !== decisionId ||
    !release.receiptId?.trim() ||
    !Number.isSafeInteger(release.sequence) ||
    release.sequence <= sequence ||
    Option.isNone(time) ||
    DateTime.formatIso(time.value) !== release.releasedAt ||
    DateTime.toEpochMillis(time.value) < checked.observedAt ||
    DateTime.toEpochMillis(time.value) > asOf
  )
    return;
  return {
    ...wait,
    release: {
      observationId,
      decisionId,
      receiptId: release.receiptId,
      releasedAt: release.releasedAt,
      sequence: release.sequence,
    },
  };
}

// The check owner supplies the pending ordinal. Verify it against the full
// failed-delivery chain without issuing a claim or writing the ledger.
export const readPhaseObservation = (
  sql: SqlClient.SqlClient,
  pending: Omit<PhaseCapacityScope, "attempt">,
  source: PhaseCapacitySource,
  asOf: number,
) =>
  Effect.gen(function* () {
    const attempt = source.inspection?.scope?.attempt;
    if (!attempt) return;
    const observation = observePhaseCapacity(
      { ...pending, attempt },
      source.inspection,
      source.current,
      asOf,
    );
    if (!observation) return;
    if (isCapacityShortage(observation.reason)) {
      const claims = yield* sql<
        Inspection["claims"][number]
      >`SELECT thread_id,request_id,peak_bytes,peak_millicores FROM agent_admission`;
      const pendingClaims = new Map(claims.map((claim) => [claim.thread_id, claim]));
      if (
        !source.inspection ||
        claims.length !== source.inspection.claims.length ||
        !source.inspection.claims.every(
          (claim) =>
            NodeUtil.isDeepStrictEqual(claim, { ...pendingClaims.get(claim.thread_id) }) &&
            pendingClaims.delete(claim.thread_id),
        )
      )
        return;
    }
    const [history] = yield* sql`SELECT count(*) AS n FROM manager_phase_claims
    WHERE request_id=${pending.requestId}
    HAVING count(*)=${attempt - 1} AND count(*) FILTER (
      WHERE attempt<1 OR attempt>=${attempt} OR not_delivered IS NULL
        OR project_id<>${pending.projectId} OR assignment_id<>${pending.assignmentId}
        OR phase_id<>${pending.phaseId} OR manager_id<>${pending.owner}
        OR decision_id<>${pending.decisionId} OR destination_id<>${pending.destinationId}
        OR target_id<>${pending.workerId})=0`;
    if (!history) return;
    const receipt = capacityObservation(observation, source.release, asOf);
    return receipt
      ? { receipt, reason: observation.reason, observedAt: observation.observedAt }
      : undefined;
  });
