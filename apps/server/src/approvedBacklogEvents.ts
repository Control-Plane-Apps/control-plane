export type BacklogEvent = {
  kind: "receipt" | "capacity-released" | "unblocked" | "restart";
  projectId: string | null;
};

type BacklogProject = {
  projectId: string;
  hasPending: boolean;
  stopped: boolean;
};

// Stable across event delivery order and project enumeration order.
export function reconsiderProjects(
  events: readonly BacklogEvent[],
  projects: readonly BacklogProject[],
): string[] {
  const affected = new Set<string>();
  let global = false;
  for (const { kind, projectId } of events) {
    if (projectId !== null) {
      affected.add(projectId);
    } else if (kind === "restart" || kind === "capacity-released") {
      global = true;
      break;
    }
  }

  const eligible = new Set<string>();
  for (const { projectId, hasPending, stopped } of projects) {
    if (hasPending && !stopped && (global || affected.has(projectId))) {
      eligible.add(projectId);
    }
  }
  return [...eligible].sort();
}
