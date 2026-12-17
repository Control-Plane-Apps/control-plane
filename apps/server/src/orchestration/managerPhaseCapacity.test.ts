import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { createManagerPhaseClaims } from "./managerPhaseClaimSchema.ts";
import { expect, it } from "@effect/vitest";
import {
  observePhaseCapacity,
  capacityObservation,
  readPhaseObservation,
} from "./managerPhaseCapacity.ts";

const scope = {
  projectId: "project",
  peerProjectId: "peer",
  destinationId: "host",
  owner: "manager",
  assignmentId: "assignment",
  phaseId: "phase",
  decisionId: "decision",
  attempt: 2,
  requestId: "request",
  workerId: "worker",
};
const demand = { bytes: 1024, millicores: 500 };
const sample = {
  environmentId: "host",
  machine: "office",
  boot: "boot",
  generation: "generation",
  sampledAt: 100,
  expiresAt: 200,
  state: "admit" as const,
  execution: { worker: true, manager: true, standing: false },
  projects: { project: demand },
  available: demand,
  accounted: {},
};
const inspection = {
  observationId: "wait",
  sequence: 11,
  scope,
  sample,
  inspectedAt: 110,
  claims: [{ thread_id: "other", request_id: "other-request", peak_bytes: 1, peak_millicores: 0 }],
};
const release = {
  scope,
  observationId: "wait",
  decisionId: "decision",
  receiptId: "receipt",
  sequence: 12,
  releasedAt: "1970-01-01T00:00:00.140Z",
};
const checked = observePhaseCapacity(scope, inspection, sample, 150);
if (!checked) throw new Error("Expected demand shortage");

it("preserves the controller window and inspection time for a real pending demand shortage", () => {
  expect(observePhaseCapacity(scope, inspection, { ...sample }, 130)).toEqual({
    ...scope,
    observationId: "wait",
    sequence: 11,
    boot: "boot",
    generation: "generation",
    sampledAt: 100,
    observedAt: 110,
    expiresAt: 200,
    reason: "insufficient memory after pending demand",
  });
  expect(observePhaseCapacity(scope, { ...inspection, claims: [] }, sample, 130)).toBeUndefined();
  const drain = { ...sample, state: "drain" as const };
  expect(observePhaseCapacity(scope, { ...inspection, sample: drain }, drain, 130)?.reason).toBe(
    "capacity controller: drain",
  );
});

it("cannot renew expired, superseded or unavailable observations at read time", () => {
  for (const current of [
    undefined,
    { ...sample, boot: "other" },
    { ...sample, generation: "new" },
    { ...sample, available: { ...demand, bytes: 2048 } },
    { ...sample, environmentId: "other" },
  ]) {
    expect(observePhaseCapacity(scope, inspection, current, 130)).toBeUndefined();
  }
  for (const asOf of [109, 200, NaN])
    expect(observePhaseCapacity(scope, inspection, sample, asOf)).toBeUndefined();
  expect(observePhaseCapacity(scope, undefined, sample, 130)).toBeUndefined();
  expect(
    observePhaseCapacity(scope, { ...inspection, inspectedAt: 99 }, sample, 130),
  ).toBeUndefined();
});

it("binds both receipts to every identity including the paired Project and exact attempt", () => {
  for (const key of Object.keys(scope)) {
    const other = { ...scope, [key]: key === "attempt" ? 3 : "other" };
    expect(observePhaseCapacity(other, inspection, sample, 130)).toBeUndefined();
    expect(capacityObservation(checked, { ...release, scope: other }, 150)).toBeUndefined();
  }
});

it("emits only canonical waits and causal same-observation releases", () => {
  expect(capacityObservation(checked, undefined, 150)).not.toHaveProperty("release");
  expect(capacityObservation(checked, release, 200)).toBeUndefined();
  expect(capacityObservation(checked, release, 150)).toEqual({
    projectId: "project",
    peerProjectId: "peer",
    owner: "manager",
    assignmentId: "assignment",
    phaseId: "phase",
    attempt: 2,
    destinationId: "host",
    decisionId: "decision",
    observationId: "wait",
    sequence: 11,
    observedAt: "1970-01-01T00:00:00.110Z",
    validUntil: "1970-01-01T00:00:00.200Z",
    release: {
      observationId: "wait",
      decisionId: "decision",
      receiptId: "receipt",
      sequence: 12,
      releasedAt: release.releasedAt,
    },
  });
  for (const invalid of [
    { ...release, sequence: 11 },
    { ...release, decisionId: "other" },
    { ...release, observationId: "other" },
    { ...release, receiptId: " " },
    { ...release, releasedAt: "1970-01-01T00:00:00.109Z" },
    { ...release, releasedAt: "1970-01-01T00:00:00.151Z" },
    { ...release, releasedAt: "1970-01-01T00:00:00.14Z" },
  ])
    expect(capacityObservation(checked, invalid, 150)).toBeUndefined();
  for (const invalid of [
    { sequence: 0 },
    { sequence: 1.1 },
    { observationId: "" },
    { supersededBy: "later" },
  ]) {
    expect(observePhaseCapacity(scope, { ...inspection, ...invalid }, sample, 150)).toBeUndefined();
  }
});

it.effect("invalidates a shortage when its pending demand is released within a generation", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE manager_phases(request_id TEXT PRIMARY KEY)`;
    yield* sql`INSERT INTO manager_phases VALUES ('request')`;
    yield* createManagerPhaseClaims;
    yield* sql`INSERT INTO manager_phase_claims VALUES ('request',1,'project','assignment','phase','manager','decision','host','worker','not sent')`;
    yield* sql`CREATE TABLE agent_admission(thread_id,request_id,peak_bytes,peak_millicores)`;
    yield* sql`INSERT INTO agent_admission VALUES ('other','other-request',1,0)`;
    const read = readPhaseObservation(sql, scope, { inspection, current: sample }, 130);
    expect((yield* read)?.observedAt).toBe(110);
    yield* sql`DELETE FROM agent_admission`;
    expect(yield* read).toBeUndefined();
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);
