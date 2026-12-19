import type { AgentCapacityWait } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { isCapacityShortage } from "../agentMachines/launchCheck.ts";
import type { RemoteAgentRecord } from "../agentMachines/RemoteAgentStore.ts";

/** True when a `manager_phases.blocker` value represents an active capacity wait. */
export function isCapacityWaitBlocker(blocker: string | null | undefined): boolean {
  if (!blocker) return false;
  return (
    blocker === "No free worker capacity" ||
    blocker === "capacity controller: hold" ||
    blocker === "capacity controller: unsafe" ||
    blocker === "capacity controller: drain" ||
    isCapacityShortage(blocker)
  );
}

interface LocalCapacityWaitRow {
  readonly project_id: string | null;
  readonly assignment_id: string | null;
  readonly phase_id: string | null;
  readonly blocker: string | null;
}

/**
 * Read local guarded phases currently held back for host capacity.
 * When `waitProjects` is provided, only waits belonging to those project ids are returned.
 */
export const readLocalCapacityWaits = (
  sql: SqlClient.SqlClient,
  waitProjects?: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<AgentCapacityWait>> =>
  Effect.gen(function* () {
    if (waitProjects !== undefined && waitProjects.length === 0) {
      return [];
    }
    const rows = yield* sql<LocalCapacityWaitRow>`
      SELECT project_id, assignment_id, phase_id, blocker
      FROM manager_phases
      WHERE linked_grant IS NULL
        AND accepted = 0
        AND stopped IS NULL
        AND hold IS NULL
        AND source_json IS NOT NULL
        AND blocker IS NOT NULL
      ORDER BY rowid
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<LocalCapacityWaitRow>));

    const allowedProjects = waitProjects !== undefined ? new Set(waitProjects) : null;
    const waits: AgentCapacityWait[] = [];
    for (const row of rows) {
      const projectId = row.project_id?.trim() ?? "";
      const assignmentId = row.assignment_id?.trim() ?? "";
      const phaseId = row.phase_id?.trim() ?? "";
      const blocker = row.blocker?.trim() ?? "";
      if (!projectId || !assignmentId || !phaseId || !isCapacityWaitBlocker(blocker)) continue;
      if (allowedProjects !== null && !allowedProjects.has(projectId)) continue;
      waits.push({
        projectId,
        assignmentId,
        phaseId,
        measurement: blocker,
      });
    }
    return waits;
  });

interface LinkedCapacityWaitRow {
  readonly next_worker_id: string | null;
  readonly linked_grant: string | null;
  readonly linked_route: string | null;
  readonly linked_sent: number | null;
  readonly blocker: string | null;
}

function parseJsonObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Count home-side linked agents currently waiting on capacity for each linked machine id.
 * Combines queued sends deferred for capacity in `RemoteAgentStore` with linked
 * `manager_phases` rows parked on capacity for a specific destination machine.
 */
export const readLinkedCapacityWaitCountsByMachine = (
  sql: SqlClient.SqlClient,
  remoteAgents: ReadonlyArray<RemoteAgentRecord>,
): Effect.Effect<ReadonlyMap<string, number>> =>
  Effect.gen(function* () {
    const counts = new Map<string, number>();
    const countedWorkerIds = new Set<string>();
    const bump = (machineId: string) => {
      counts.set(machineId, (counts.get(machineId) ?? 0) + 1);
    };

    for (const record of remoteAgents) {
      if (
        record.state !== "open" ||
        record.stoppingAt !== undefined ||
        record.handoff !== undefined
      ) {
        continue;
      }
      const nextQueued = record.queuedSends[0];
      if (nextQueued?.capacityDeferred === true) {
        bump(record.machineId);
        countedWorkerIds.add(record.threadId);
      }
    }

    const rows = yield* sql<LinkedCapacityWaitRow>`
      SELECT next_worker_id, linked_grant, linked_route, linked_sent, blocker
      FROM manager_phases
      WHERE linked_grant IS NOT NULL
        AND linked_completed IS NULL
        AND accepted = 0
        AND stopped IS NULL
        AND hold IS NULL
        AND source_json IS NOT NULL
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<LinkedCapacityWaitRow>));

    for (const row of rows) {
      if (row.next_worker_id && countedWorkerIds.has(row.next_worker_id)) {
        continue;
      }
      const route = parseJsonObject(row.linked_route);
      if (row.linked_sent === 2 && typeof route?.machineId === "string" && route.machineId) {
        bump(route.machineId);
        continue;
      }
      if (
        route === null &&
        (row.blocker === "Waiting for fresh eligible linked capacity" ||
          isCapacityWaitBlocker(row.blocker))
      ) {
        const grant = parseJsonObject(row.linked_grant);
        const destinationId = typeof grant?.destinationId === "string" ? grant.destinationId : null;
        const alternates = Array.isArray(grant?.alternateDestinationIds)
          ? grant.alternateDestinationIds
          : [];
        // Only attribute to a specific machine when the grant targets that single destination.
        if (destinationId && alternates.length === 0) {
          bump(destinationId);
        }
      }
    }

    return counts;
  });
