import { AgentMachineTurnover } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  buildTurnoverEvidence,
  type TurnoverAttempt,
  type TurnoverCompletion,
  type TurnoverRow,
  type TurnoverStart,
} from "./turnoverEvidence.ts";

interface ProjectPair {
  readonly projectId: string;
  readonly peerProjectId: string;
}

export interface TurnoverSnapshot {
  readonly destinationId: string;
  readonly sampledAt: number;
  // Current ownership comes from the backlog, independently of historical events.
  readonly owners: readonly (ProjectPair & { readonly owner: string })[];
  readonly capacityObservations?: readonly CapacityObservation[];
  readonly rows: readonly TurnoverRow[];
  readonly completions: readonly TurnoverCompletion[];
  readonly starts: readonly TurnoverStart[];
}

/** Read one consistent, destination-scoped journal snapshot. Omit it if coverage is incomplete. */
export class TurnoverReader extends Context.Service<
  TurnoverReader,
  {
    readonly read: (query: {
      readonly destinationId: string;
      readonly projects: readonly ProjectPair[];
      readonly asOf: number;
    }) => Effect.Effect<TurnoverSnapshot | undefined, string>;
  }
>()("t3/agentMachines/turnoverReport/TurnoverReader") {}

const valid = Schema.is(AgentMachineTurnover);

interface CapacityObservation extends TurnoverAttempt {
  readonly peerProjectId: string;
  readonly observationId: string;
  readonly sequence: number;
  readonly observedAt: string;
  readonly validUntil: string;
  readonly supersededBy?: string | null;
  readonly release?: {
    readonly observationId: string;
    readonly decisionId: string;
    readonly receiptId: string;
    readonly sequence: number;
    readonly releasedAt: string;
  } | null;
}

function currentCapacity(
  sample: TurnoverSnapshot,
  peers: Map<string, string>,
  owners: Set<string>,
  asOf: number,
) {
  // Pending phases have no native start or predecessor event ID. Keep them
  // separate from completed rows, even when the Project and manager match.
  const observations = sample.capacityObservations;
  if (!observations?.length) return [];
  const phase = (r: TurnoverAttempt) =>
    JSON.stringify([r.projectId, r.owner, r.assignmentId, r.phaseId]);
  const claimed = new Set(
    [
      ...sample.starts,
      ...sample.completions,
      ...sample.completions.flatMap((c) => (c.next ? [c.next] : [])),
    ].map(phase),
  );
  const ids = Map.groupBy(observations, (r) => r.observationId);
  const releases = Map.groupBy(observations, (r) => r.release?.receiptId);
  return Array.from(Map.groupBy(observations, phase), ([key, entries]) => {
    const r = entries[0];
    if (
      !r ||
      entries.length !== 1 ||
      claimed.has(key) ||
      r.supersededBy != null ||
      r.destinationId !== sample.destinationId ||
      peers.get(r.projectId) !== r.peerProjectId ||
      !owners.has(JSON.stringify([r.projectId, r.owner])) ||
      ids.get(r.observationId)?.length !== 1 ||
      ![
        r.projectId,
        r.peerProjectId,
        r.owner,
        r.assignmentId,
        r.phaseId,
        r.decisionId,
        r.observationId,
      ].every((id) => id?.trim()) ||
      !Number.isSafeInteger(r.attempt) ||
      r.attempt < 1 ||
      !Number.isSafeInteger(r.sequence) ||
      r.sequence < 1 ||
      !(Date.parse(r.observedAt) <= sample.sampledAt && asOf < Date.parse(r.validUntil))
    )
      return;
    const { projectId, owner, assignmentId, phaseId, attempt, observedAt, validUntil, release } = r;
    const row = {
      projectId,
      owner,
      assignmentId,
      phaseId,
      attempt,
      observedAt,
      expiresAt: validUntil,
      duplicateReceipts: 0,
      delayedReceipts: 0,
    };
    if (!release) return { ...row, state: "waiting" as const, reason: "capacity" };
    if (
      release.observationId !== r.observationId ||
      release.receiptId === r.observationId ||
      release.decisionId !== r.decisionId ||
      !release.receiptId?.trim() ||
      releases.get(release.receiptId)?.length !== 1 ||
      !Number.isSafeInteger(release.sequence) ||
      release.sequence <= r.sequence ||
      !(
        Date.parse(observedAt) <= Date.parse(release.releasedAt) &&
        Date.parse(release.releasedAt) <= sample.sampledAt
      )
    )
      return;
    return { ...row, state: "released" as const, releasedAt: release.releasedAt };
  }).filter((r) => r !== undefined);
}

export function turnoverForReport(
  reader: typeof TurnoverReader.Service,
  destinationId: string,
  projects: readonly ProjectPair[],
  asOf: number,
) {
  return Effect.suspend(() => reader.read({ destinationId, projects, asOf })).pipe(
    Effect.timeout("1 second"),
    Effect.map((sample) => {
      if (
        !sample ||
        sample.destinationId !== destinationId ||
        !Number.isSafeInteger(sample.sampledAt) ||
        sample.sampledAt > asOf ||
        asOf - sample.sampledAt > 60_000
      )
        return undefined;

      const peers = new Map(projects.map((p) => [p.projectId, p.peerProjectId]));
      if (peers.size !== projects.length || new Set(peers.values()).size !== projects.length)
        return undefined;
      // Event IDs are local to one owner's Project journal on this destination.
      const journal = (row: Pick<TurnoverRow, "projectId" | "owner">) =>
        JSON.stringify([row.projectId, row.owner]);
      const owners = new Set(
        sample.owners
          .filter(
            (scope) =>
              peers.has(scope.projectId) && peers.get(scope.projectId) === scope.peerProjectId,
          )
          .map(journal),
      );
      const partition = <T extends Pick<TurnoverRow, "projectId" | "owner" | "destinationId">>(
        entries: readonly T[],
      ) =>
        Map.groupBy<string, T>(
          entries.filter((row) => row.destinationId === destinationId && owners.has(journal(row))),
          journal,
        );
      const completions = partition(sample.completions);
      if (sample.completions.length && !completions.size) return undefined;
      const rows = partition(sample.rows);
      const starts = partition(sample.starts);
      const evidence = Array.from(completions, ([key, events]) =>
        buildTurnoverEvidence(rows.get(key) ?? [], events, starts.get(key) ?? []),
      ).flat();
      // Never advance the journal clock to the time of the check.
      if (
        evidence.some(
          (row) =>
            !valid(row) ||
            !row.completedAt ||
            Date.parse(row.completedAt) > sample.sampledAt ||
            (row.startedAt && Date.parse(row.startedAt) > sample.sampledAt),
        )
      )
        return undefined;
      const current = currentCapacity(sample, peers, owners, asOf);
      return [...evidence, ...current.filter(valid)];
    }),
    Effect.catchCause(() => Effect.succeed(undefined)),
  );
}
