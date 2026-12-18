import type { AgentCapacityWait } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import { managerPhases } from "../orchestration/managerPhases.ts";

type Observation = {
  decision: string;
  project: string;
  destination: string;
  peer?: string;
  blocker: string;
  measurement: string;
};

export function makeCapacityWaits() {
  let due: string | undefined;
  const pending = new Map<string, readonly Observation[]>();
  const sleep = (ms: number) =>
    Effect.gen(function* () {
      const until = DateTime.formatIso(
        DateTime.makeUnsafe((yield* Clock.currentTimeMillis) + Math.ceil(ms)),
      );
      due = until;
      yield* Effect.sleep(ms);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          due = undefined;
        }),
      ),
    );

  // An old blocker in SQLite is not proof of a current wait. Require both
  // an observation from this scheduler and the same live grant at read time.
  const read = (
    sql: SqlClient.SqlClient,
    destination: string,
    projects: ReadonlyMap<string, string>,
  ) =>
    Effect.gen(function* () {
      const rows: AgentCapacityWait[] = [];
      const phases = managerPhases(sql);
      // The scheduler can replace a request while the SQL read yields.
      const snapshot = Array.from(pending);
      for (const [id, observations] of snapshot) {
        const wait = observations.find(
          (w) =>
            w.destination === destination &&
            projects.has(w.project) &&
            (!w.peer || projects.get(w.project) === w.peer),
        );
        if (!wait) continue;
        const [current] = yield* sql<{
          assignment_id: string;
          phase_id: string;
        }>`SELECT assignment_id,phase_id FROM manager_phases
          WHERE request_id=${id} AND decision_id=${wait.decision} AND project_id=${wait.project}
          AND blocker=${wait.blocker} AND accepted=0 AND stopped IS NULL AND hold IS NULL AND source_json IS NOT NULL`;
        if (!current || (yield* phases.reason(id)) !== null || pending.get(id) !== observations)
          continue;
        rows.push({
          projectId: wait.project,
          assignmentId: current.assignment_id,
          phaseId: current.phase_id,
          measurement: wait.measurement,
          ...(due ? { nextCheckAt: due } : {}),
        });
      }
      return rows;
    }).pipe(Effect.orElseSucceed(() => []));
  return {
    sleep,
    read,
    record: (id: string, observations: readonly Observation[]) => {
      if (observations.length) pending.set(id, observations);
      else pending.delete(id);
    },
    retain: (ids: ReadonlySet<string>) => {
      for (const id of pending.keys()) if (!ids.has(id)) pending.delete(id);
    },
    active: () => pending.size > 0,
  };
}
