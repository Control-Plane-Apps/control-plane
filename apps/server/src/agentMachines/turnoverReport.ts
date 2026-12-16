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
    }) => Effect.Effect<TurnoverSnapshot | undefined, unknown>;
  }
>()("control-plane/TurnoverReader") {}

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
      const owners = new Set<string>();
      for (const scope of sample.owners) {
        if (!peers.has(scope.projectId) || peers.get(scope.projectId) !== scope.peerProjectId)
          continue;
        owners.add(JSON.stringify([scope.projectId, scope.owner]));
      }
      const inScope = (row: Pick<TurnoverRow, "projectId" | "owner" | "destinationId">) =>
        row.destinationId === destinationId &&
        owners.has(JSON.stringify([row.projectId, row.owner]));
      const completions = sample.completions.filter(inScope);
      if (sample.completions.length && !completions.length) return undefined;
      // Filtering must not turn a conflicting foreign event into unique proof.
      const starts = sample.starts.filter(inScope);
      const ids = new Set([...completions, ...starts].map((event) => event.eventId));
      if (
        sample.completions.some((c) => !inScope(c) && ids.has(c.eventId)) ||
        sample.starts.some((s) => !inScope(s) && (ids.has(s.eventId) || ids.has(s.completionId)))
      )
        return undefined;
      const evidence = buildTurnoverEvidence(sample.rows.filter(inScope), completions, starts);
      // Never advance the journal clock to the time of the check.
      if (
        evidence.some(
          (row) =>
            !valid(row) ||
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
