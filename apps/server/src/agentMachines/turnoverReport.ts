import { AgentMachineTurnover } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  buildTurnoverEvidence,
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
      return evidence;
    }),
    Effect.catchCause(() => Effect.succeed(undefined)),
  );
}
