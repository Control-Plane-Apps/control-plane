// Fork-owned. Pure presentation for the phone Project menu's Managers section
// (boards Clean-Phone-1 to 4).

import {
  partitionAssistants,
  sectionAssistantAgents,
  type AssistantAgentSectionInput,
} from "@cp/client-runtime/state/assistants";

import type { EnvironmentProject, EnvironmentThreadShell } from "@cp/client-runtime/state/shell";
import {
  resolveSidebarTitleState,
  type SidebarTitleState,
} from "@cp/client-runtime/state/thread-status";

export function projectMenuAgents(
  selected: Pick<EnvironmentProject, "environmentId" | "id">,
  projects: readonly EnvironmentProject[],
  threads: readonly EnvironmentThreadShell[],
) {
  const project = projects.find(
    (p) => p.environmentId === selected.environmentId && p.id === selected.id,
  );
  // Keep linked shells for unread turns. The partition matches placements by machine and thread.
  return project ? (partitionAssistants([project], threads, null).assistants[0]?.agents ?? []) : [];
}

export type AgentRunState = Exclude<SidebarTitleState, "idle"> | null;

export function menuRunState(
  thread: Parameters<typeof resolveSidebarTitleState>[0],
  lastVisitedAt: string | undefined,
  project: Parameters<typeof resolveSidebarTitleState>[3],
): AgentRunState {
  const state = resolveSidebarTitleState(thread, lastVisitedAt, false, project);
  return state === "idle" ? null : state;
}

/** Keep the disclosure in place when the list expands below it. */
export function managerRows<T>(
  groups: ReadonlyArray<ManagerGroup<T>>,
  stateOf: (thread: T) => AgentRunState,
  idleOpen = false,
): ReadonlyArray<ManagerGroup<T> | { idleCount: number }> {
  const active: ManagerGroup<T>[] = [];
  const idle: ManagerGroup<T>[] = [];
  for (const group of groups) {
    const visible =
      stateOf(group.manager) !== null || group.workers.some((worker) => stateOf(worker) !== null);
    (visible ? active : idle).push(group);
  }
  if (!idle.length) return active;
  return [...active, { idleCount: idle.length }, ...(idleOpen ? idle : [])];
}

export interface ManagerGroup<T> {
  readonly manager: T;
  /** Attention first, then finished, working, then the rest, each in the order given. */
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

const RUN_ORDER = { failed: 0, "needs-you": 0, finished: 1, working: 2 } as const;

function runRank(state: AgentRunState): number {
  return state === null ? 3 : RUN_ORDER[state];
}

/**
 * A Project's agents as managers with their workers. An agent started by
 * another agent in the list belongs to that agent's top manager; everything
 * else (started by the coordinator, by the user, or with no record) is a
 * top-level row. Without `createdByThreadId` every agent is top-level.
 *
 * Hidden agents (settled ones, in the menu) are never listed, but the creator
 * chain still runs through them: a worker belongs to its highest visible
 * ancestor, and one whose only ancestors are hidden becomes a top-level row.
 */
export function groupProjectManagers<T extends ManagedThread>(
  agents: ReadonlyArray<T>,
  stateOf: (thread: T) => AgentRunState,
  isHidden: (thread: T) => boolean = () => false,
): ReadonlyArray<ManagerGroup<T>> {
  const byId = new Map(agents.map((agent) => [String(agent.id), agent]));
  const topOf = (agent: T): T => {
    const seen = new Set<string>();
    let current = agent;
    let top = agent;
    for (;;) {
      seen.add(String(current.id));
      const parentId = readCreatedByThreadId(current);
      const parent = parentId === null ? undefined : byId.get(String(parentId));
      if (parent === undefined) return top;
      // A creator loop has no top; each agent in it stays a top-level row.
      if (seen.has(String(parent.id))) return agent;
      current = parent;
      if (!isHidden(current)) top = current;
    }
  };
  const workers = new Map<string, T[]>();
  const managers: T[] = [];
  for (const agent of agents) {
    if (isHidden(agent)) continue;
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

/**
 * Manager attention takes priority over worker activity in both the row and its spoken label.
 */
export function managerRunState<T>(
  own: AgentRunState,
  workers: ReadonlyArray<T>,
  stateOf: (thread: T) => AgentRunState,
): AgentRunState {
  if (own === "needs-you" || own === "failed" || own === "working") return own;
  return workers.some((worker) => stateOf(worker) === "working") ? "working" : own;
}

/**
 * The Project menu's agents: settled ones are hidden, decided exactly as Home
 * and the Settled screen decide it, so the menu never lists what Home calls
 * settled. Reopening an agent clears its settled state, so it lists again.
 * The capability flags belong to the Project's environment.
 */
export function settledProjectMenuAgents<T extends AssistantAgentSectionInput>(
  agents: ReadonlyArray<T>,
  options: {
    readonly now: string;
    readonly supportsSnooze: boolean;
    readonly supportsSettlement: boolean;
  },
): ReadonlySet<T> {
  return new Set(sectionAssistantAgents(agents, options).settled);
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
