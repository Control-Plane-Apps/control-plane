import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { turnoverForReport, type TurnoverSnapshot } from "./turnoverReport.ts";

const observedAt = "2026-12-16T12:00:00.000Z";
const done = Date.parse(observedAt);
const scope = {
  projectId: "home",
  peerProjectId: "peer",
  destinationId: "host",
  owner: "manager",
  assignmentId: "build",
  phaseId: "verify",
  attempt: 1,
  decisionId: "decision",
};
const observation = {
  ...scope,
  observationId: "wait",
  sequence: 10,
  observedAt,
  validUntil: "2026-12-16T12:00:00.500Z",
};
const release = {
  observationId: "wait",
  decisionId: "decision",
  receiptId: "receipt",
  sequence: 11,
  releasedAt: "2026-12-16T12:00:00.100Z",
};
const snapshot = {
  destinationId: "host",
  sampledAt: done + 300,
  owners: [scope],
  rows: [],
  completions: [],
  starts: [],
};
function report(
  capacityObservations: NonNullable<TurnoverSnapshot["capacityObservations"]>,
  asOf = done + 300,
) {
  return turnoverForReport(
    { read: () => Effect.succeed({ ...snapshot, capacityObservations }) },
    "host",
    [scope],
    asOf,
  );
}
it.effect(
  "shows the exact pending attempt and only its own release without inventing a completion",
  () =>
    Effect.gen(function* () {
      expect(yield* report([observation])).toMatchObject([
        { state: "waiting", reason: "capacity", phaseId: "verify", observedAt },
      ]);
      const rows = yield* report([{ ...observation, release }]);
      expect(rows).toMatchObject([{ state: "released", releasedAt: release.releasedAt }]);
      for (const name of ["completedAt", "startedAt", "elapsedMs", "decisionId", "receiptId"])
        expect(rows?.[0]).not.toHaveProperty(name);
      expect(yield* report([observation], done + 500)).toEqual([]);
    }),
);
it.effect("withholds conflicting, expired, superseded and mispaired evidence", () =>
  Effect.gen(function* () {
    for (const change of [
      { destinationId: "other" },
      { peerProjectId: "other" },
      { owner: "other" },
      { projectId: "other" },
      { attempt: 0 },
      { assignmentId: "" },
      { phaseId: "" },
      { decisionId: "" },
      { observationId: "" },
      { supersededBy: "new" },
      { observedAt: observation.validUntil },
      { validUntil: observedAt },
    ])
      expect(yield* report([{ ...observation, ...change }])).toEqual([]);
    for (const change of [
      { decisionId: "other" },
      { observationId: "other" },
      { receiptId: "" },
      { sequence: 10 },
      { releasedAt: observation.validUntil },
      { releasedAt: "2026-12-16T11:59:59.000Z" },
    ])
      expect(yield* report([{ ...observation, release: { ...release, ...change } }])).toEqual([]);
    expect(
      yield* report([observation, { ...observation, attempt: 2, observationId: "other" }]),
    ).toEqual([]);
  }),
);
