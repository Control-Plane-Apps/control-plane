import { statusKindOf, visibleProjectStatuses, type ProjectStatus } from "@t3tools/contracts";

// Fork-owned. Pure presentation for the phone Project menu's Managers section
// (boards Clean-Phone-1 to 4) and the Summary badge in a thread header.

/** What a menu row's dot says: running now, finished and unseen, or nothing. */
export type AgentRunState = "working" | "finished" | null;

export interface ManagerGroup<T> {
  readonly manager: T;
  /** Finished first, then working, then the rest, each in the order given. */
  readonly workers: ReadonlyArray<T>;
}

interface ManagedThread {
  readonly id: string;
  /** Who started this agent. Optional: older servers do not send it. */
  readonly createdByThreadId?: string | null | undefined;
}

/**
 * Who started this agent, or null when the server does not send it (clients
 * then show flat rows). Same name as the desktop sidebar's reader, so both can
 * move to client-runtime together.
 */
export function readCreatedByThreadId(thread: ManagedThread): string | null {
  return thread.createdByThreadId ?? null;
}

/** How many workers an open manager shows before "N more". */
export const MANAGER_WORKER_LIMIT = 4;

const RUN_ORDER = { finished: 0, working: 1 } as const;

function runRank(state: AgentRunState): number {
  return state === null ? 2 : RUN_ORDER[state];
}

/**
 * A Project's agents as managers with their workers. An agent started by
 * another agent in the list belongs to that agent's top manager; everything
 * else (started by the coordinator, by the user, or with no record) is a
 * top-level row. Without `createdByThreadId` every agent is top-level.
 */
export function groupProjectManagers<T extends ManagedThread>(
  agents: ReadonlyArray<T>,
  stateOf: (thread: T) => AgentRunState,
): ReadonlyArray<ManagerGroup<T>> {
  const byId = new Map(agents.map((agent) => [String(agent.id), agent]));
  const topOf = (agent: T): T => {
    const seen = new Set<string>();
    let current = agent;
    for (;;) {
      seen.add(String(current.id));
      const parentId = readCreatedByThreadId(current);
      const parent = parentId === null ? undefined : byId.get(String(parentId));
      if (parent === undefined) return current;
      // A creator loop has no top; each agent in it stays a top-level row.
      if (seen.has(String(parent.id))) return agent;
      current = parent;
    }
  };
  const workers = new Map<string, T[]>();
  const managers: T[] = [];
  for (const agent of agents) {
    const top = topOf(agent);
    if (top === agent) {
      managers.push(agent);
      continue;
    }
    const list = workers.get(String(top.id));
    if (list) list.push(agent);
    else workers.set(String(top.id), [agent]);
  }
  return managers.map((manager) => {
    const ranked = (workers.get(String(manager.id)) ?? []).map((thread, index) => ({
      thread,
      index,
      rank: runRank(stateOf(thread)),
    }));
    ranked.sort((left, right) => left.rank - right.rank || left.index - right.index);
    return { manager, workers: ranked.map((entry) => entry.thread) };
  });
}

/** The workers an open manager shows, and how many sit behind "N more". */
export function visibleWorkers<T>(
  workers: ReadonlyArray<T>,
  showAll: boolean,
  limit = MANAGER_WORKER_LIMIT,
): { readonly shown: ReadonlyArray<T>; readonly more: number } {
  if (showAll || workers.length <= limit) return { shown: workers, more: 0 };
  return { shown: workers.slice(0, limit), more: workers.length - limit };
}

/** Unanswered decisions in a Project: the count on its Summary badge. */
export function countWaitingDecisions(statuses: ReadonlyArray<ProjectStatus> | undefined): number {
  if (statuses === undefined) return 0;
  return visibleProjectStatuses(statuses).filter(
    (status) =>
      statusKindOf(status) === "decide" &&
      status.decision !== undefined &&
      status.decision.answeredAt === undefined,
  ).length;
}

/** The Summary button's spoken label, with the badge count when there is one. */
export function summaryButtonLabel(decisions: number): string {
  if (decisions <= 0) return "Summary";
  return `Summary, ${decisions} ${decisions === 1 ? "decision" : "decisions"} waiting`;
}
