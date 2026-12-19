import type { AgentCapacityWait } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { isCapacityShortage } from "../agentMachines/launchCheck.ts";
import type { RemoteAgentRecord } from "../agentMachines/RemoteAgentStore.ts";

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
      FROM manager_phases q
      WHERE linked_grant IS NULL
        AND adopted_at IS NULL AND adopted_sequence IS NULL
        AND NOT EXISTS (SELECT 1 FROM orchestration_command_receipts WHERE command_id=q.request_id)
        AND NOT EXISTS (SELECT 1 FROM orchestration_events WHERE command_id=q.request_id)
        AND NOT EXISTS (SELECT 1 FROM projection_thread_messages WHERE message_id=q.request_id)
        AND NOT EXISTS (SELECT 1 FROM projection_turns WHERE pending_message_id=q.request_id)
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
      if (!projectId || !assignmentId || !phaseId || !isCapacityShortage(blocker)) continue;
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
  readonly linked_route: string | null;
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

    // Only linked_sent=2 records an explicit capacity deferral. A machine
    // can be ineligible for other reasons, including a missing project.
    const rows = yield* sql<LinkedCapacityWaitRow>`
      SELECT next_worker_id, linked_route
      FROM manager_phases
      WHERE linked_grant IS NOT NULL AND linked_sent = 2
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
      if (typeof route?.machineId === "string" && route.machineId) {
        bump(route.machineId);
      }
    }

    return counts;
  });
