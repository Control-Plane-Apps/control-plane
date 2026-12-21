import * as DateTime from "effect/DateTime";
import {
  assistantSlug,
  isArchivedAssistant,
  isRetiredAssistant,
  isGlobalAssistant,
  isRunningAgent,
  type EnvironmentId,
  type ProjectAssistant,
  type ProjectId,
  type StatusRemoteAgent,
  type ThreadId,
} from "@t3tools/contracts";

import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import { remoteAgentCreator, remoteProjectAgentRow } from "./remoteProjectAgent.ts";
export {
  describeRemoteAgent,
  isRemoteAgentOffline,
  remoteAgentConnectionHint,
} from "./remoteProjectAgent.ts";
import { derivePhysicalProjectKey } from "./projectGrouping.ts";
import { compareProjectOrder } from "./projectOrder.ts";
import { effectiveSnoozed, type ThreadSnoozeShell } from "./threadSettled.ts";
import {
  resolveSettledThreadTimestamp,
  sortActiveThreadsByOrderKey,
  sortPinnedThreadsByOrderKey,
  sortThreads,
  toSortableTimestamp,
  type SettledThreadTimestampInput,
  type ThreadSortInput,
} from "./threadSort.ts";
import { rollupSidebarThreadStatus, type SidebarThreadStatus } from "./threadStatus.ts";

// Fork-owned. Pure helpers behind the Projects UI (the `assistant` marker on a
// workspace project). Hermes-safe: no toSorted/toSpliced, sort copies instead.

export interface AssistantEntry<P, T> {
  readonly project: P;
  /**
   * The settings and sidebar group key. Projects never join repository
   * groups, so this is always the project's physical key.
   */
  readonly projectKey: string;
  /** Null until the coordinator's shell reaches this client. */
  readonly coordinator: T | null;
  /** Unarchived threads in the Project folder other than the coordinator. */
  readonly agents: readonly T[];
  /** The home lost the placement, but a connected worker still has an unarchived thread. */
  readonly searchOnlyAgents?: readonly T[];
}

/** Search and Recent Threads keep the worker's history, including settled agents. */
export function searchableAssistantAgents<P, T>(entry: AssistantEntry<P, T>): readonly T[] {
  return entry.searchOnlyAgents?.length
    ? [...entry.agents, ...entry.searchOnlyAgents]
    : entry.agents;
}

export interface AssistantPartition<P, T> {
  /** Unarchived Projects: arranged ones by synced key, then primary environment first, then by title. */
  readonly assistants: readonly AssistantEntry<P, T>[];
  readonly archivedAssistants: readonly AssistantEntry<P, T>[];
  readonly workspaceProjects: readonly P[];
  /** Threads outside every Project, archived Projects included. */
  readonly workspaceThreads: readonly T[];
  /**
   * The cross-Project Assistant, listed above every Project and never among
   * them. Its threads are its channels and appear nowhere else.
   */
  readonly globalAssistant?: AssistantEntry<P, T> | null;
}

const EMPTY_ENTRIES: readonly never[] = Object.freeze([]);

/** Plain workspaces only. Returns the input array itself when it holds no Project. */
export function selectWorkspaceProjects<
  P extends { readonly assistant?: ProjectAssistant | null | undefined },
>(projects: readonly P[]): readonly P[] {
  return projects.some((project) => project.assistant != null)
    ? projects.filter((project) => project.assistant == null)
    : projects;
}

/**
 * Projects a task can be filed under: live, non-global Projects, one per
 * Project identity. The global Assistant (and its archived predecessors, e.g.
 * after moving it between machines) is the user's agent, not a place to file
 * tasks, so it never appears in a Tasks project picker.
 */
export function selectTaskProjectOptions<
  P extends { readonly id: ProjectId; readonly assistant?: ProjectAssistant | null | undefined },
>(projects: readonly P[]): readonly P[] {
  const seen = new Set<string>();
  const options: P[] = [];
  for (const project of projects) {
    if (project.assistant == null) continue;
    if (isGlobalAssistant(project) || isArchivedAssistant(project)) continue;
    if (seen.has(project.id)) continue;
    seen.add(project.id);
    options.push(project);
  }
  return options;
}

/**
 * Splits the shell into Projects and plain workspaces. Threads of a Project,
 * archived or not, never reach `workspaceThreads`, so they cannot land in a
 * Tasks folder or the global lists.
 */
export function partitionAssistants(
  projects: readonly EnvironmentProject[],
  threads: readonly EnvironmentThreadShell[],
  primaryEnvironmentId: EnvironmentId | null,
  nowMs = DateTime.toEpochMillis(DateTime.nowUnsafe()),
): AssistantPartition<EnvironmentProject, EnvironmentThreadShell> {
  const workspaceProjects = selectWorkspaceProjects(projects);
  if (workspaceProjects === projects) {
    return {
      assistants: EMPTY_ENTRIES,
      archivedAssistants: EMPTY_ENTRIES,
      workspaceProjects: projects,
      workspaceThreads: threads,
    };
  }

  const draftByProject = new Map<
    string,
    {
      project: EnvironmentProject;
      coordinatorThreadId: ThreadId;
      coordinator: EnvironmentThreadShell | null;
      agents: EnvironmentThreadShell[];
      searchOnlyAgents: EnvironmentThreadShell[];
    }
  >();
  const globalKeys = new Set<string>();
  let globalAssistant: AssistantEntry<EnvironmentProject, EnvironmentThreadShell> | null = null;
  for (const project of projects) {
    if (project.assistant == null) continue;
    if (isGlobalAssistant(project)) {
      globalKeys.add(`${project.environmentId}:${project.id}`);
      if (!isArchivedAssistant(project) && globalAssistant === null) {
        globalAssistant = {
          project,
          projectKey: derivePhysicalProjectKey(project),
          coordinator: null,
          agents: [],
        };
      }
      continue;
    }
    draftByProject.set(`${project.environmentId}:${project.id}`, {
      project,
      coordinatorThreadId: project.assistant.coordinatorThreadId,
      coordinator: null,
      agents: [],
      searchOnlyAgents: [],
    });
  }

  // Membership comes from the coordinator's placements. A repo match is insufficient.
  const claims = new Map<string, { agent: StatusRemoteAgent; project: EnvironmentProject }>();
  for (const { project } of draftByProject.values()) {
    if (isRetiredAssistant(project)) continue;
    for (const agent of project.remoteAgents ?? []) {
      const key = `${agent.machineId}:${agent.threadId}`;
      if (!claims.has(key)) claims.set(key, { agent, project });
    }
  }
  const workerShells = new Map<string, EnvironmentThreadShell>();
  const workspaceThreads: EnvironmentThreadShell[] = [];
  for (const thread of threads) {
    const workerKey = `${thread.environmentId}:${thread.id}`;
    if (claims.has(workerKey)) {
      workerShells.set(workerKey, thread);
      continue;
    }
    const key = `${thread.environmentId}:${thread.projectId}`;
    if (globalKeys.has(key)) {
      if (globalAssistant !== null && globalAssistant.project.id === thread.projectId) {
        if (thread.id === globalAssistant.project.assistant?.coordinatorThreadId) {
          globalAssistant = { ...globalAssistant, coordinator: thread };
        } else if (thread.archivedAt === null) {
          (globalAssistant.agents as EnvironmentThreadShell[]).push(thread);
        }
      }
      continue;
    }
    const draft = draftByProject.get(key);
    if (draft === undefined) {
      workspaceThreads.push(thread);
    } else if (thread.id === draft.coordinatorThreadId) {
      draft.coordinator = thread;
    } else if (thread.archivedAt === null) {
      draft.agents.push(thread);
    }
  }

  for (const [key, { project, agent }] of claims) {
    const worker = workerShells.get(key);
    const draft = draftByProject.get(`${project.environmentId}:${project.id}`);
    if (!draft || worker?.archivedAt != null) continue;
    if (agent.state === "lost") {
      if (!worker) continue;
      const row = { ...worker, remoteAgent: agent, ...remoteAgentCreator(agent, worker) };
      if (worker.settledOverride === "settled") {
        draft.agents.push({ ...row, snoozedUntil: null });
      } else {
        draft.searchOnlyAgents.push(row);
      }
    } else {
      draft.agents.push(remoteProjectAgentRow(project, agent, worker, nowMs));
    }
  }

  const assistants: AssistantEntry<EnvironmentProject, EnvironmentThreadShell>[] = [];
  const archivedAssistants: AssistantEntry<EnvironmentProject, EnvironmentThreadShell>[] = [];
  for (const draft of draftByProject.values()) {
    // A copy a move left on this machine is a hidden rollback snapshot: listed nowhere.
    if (isRetiredAssistant(draft.project)) continue;
    const entry: AssistantEntry<EnvironmentProject, EnvironmentThreadShell> = {
      project: draft.project,
      projectKey: derivePhysicalProjectKey(draft.project),
      coordinator: draft.coordinator,
      agents: draft.agents,
      ...(draft.searchOnlyAgents.length ? { searchOnlyAgents: draft.searchOnlyAgents } : {}),
    };
    (isArchivedAssistant(draft.project) ? archivedAssistants : assistants).push(entry);
  }
  const compare = (
    left: AssistantEntry<EnvironmentProject, EnvironmentThreadShell>,
    right: AssistantEntry<EnvironmentProject, EnvironmentThreadShell>,
  ) => {
    // Arranged Projects (synced `orderKey`) lead; the rest keep the default order below.
    const arranged = compareProjectOrder(left.project, right.project);
    if (arranged !== 0) return arranged;
    const leftPrimary = left.project.environmentId === primaryEnvironmentId ? 0 : 1;
    const rightPrimary = right.project.environmentId === primaryEnvironmentId ? 0 : 1;
    return (
      leftPrimary - rightPrimary ||
      left.project.title.localeCompare(right.project.title) ||
      left.project.environmentId.localeCompare(right.project.environmentId) ||
      left.project.id.localeCompare(right.project.id)
    );
  };
  assistants.sort(compare);
  archivedAssistants.sort(compare);

  return { assistants, archivedAssistants, workspaceProjects, workspaceThreads, globalAssistant };
}

export type AssistantAgentSectionInput = ThreadSnoozeShell &
  SettledThreadTimestampInput & {
    readonly id: string;
    readonly environmentId?: string | undefined;
    readonly createdAt: string;
    readonly remoteAgent?: StatusRemoteAgent;
    readonly settledOverride: "settled" | "active" | null;
    readonly pinnedAt?: string | null | undefined;
    readonly pinOrderKey?: string | null | undefined;
    readonly activeOrderKey?: string | null | undefined;
    readonly unsettledAt?: string | null | undefined;
  };

export interface AssistantAgentSections<T> {
  /** Pinned agents: reusable roles that are currently awake. */
  readonly standing: readonly T[];
  readonly active: readonly T[];
  /** Soonest wake first. */
  readonly snoozed: readonly T[];
  /** Most recently settled first. */
  readonly settled: readonly T[];
}

/**
 * Sections a Project's agents the way the sidebar sections threads:
 * snoozed outranks settled, which outranks pinned. The capability flags
 * belong to the Project's environment.
 */
export function sectionAssistantAgents<T extends AssistantAgentSectionInput>(
  agents: readonly T[],
  options: {
    readonly now: string;
    readonly supportsSnooze: boolean;
    readonly supportsSettlement: boolean;
  },
): AssistantAgentSections<T> {
  const standing: T[] = [];
  const active: T[] = [];
  const snoozed: T[] = [];
  const settled: T[] = [];
  for (const agent of agents) {
    if (
      (options.supportsSnooze || agent.remoteAgent) &&
      effectiveSnoozed(agent, { now: options.now })
    ) {
      snoozed.push(agent);
    } else if (
      (options.supportsSettlement || agent.remoteAgent) &&
      agent.settledOverride === "settled"
    ) {
      settled.push(agent);
    } else if (agent.pinnedAt != null) {
      standing.push(agent);
    } else {
      active.push(agent);
    }
  }
  const wakeMs = (agent: T) => toSortableTimestamp(agent.snoozedUntil ?? undefined) ?? 0;
  const settledMs = (agent: T) =>
    toSortableTimestamp(resolveSettledThreadTimestamp(agent) ?? undefined) ?? 0;
  return {
    standing: sortPinnedThreadsByOrderKey(standing),
    active: sortActiveThreadsByOrderKey(active),
    snoozed: snoozed.sort(
      (left, right) => wakeMs(left) - wakeMs(right) || left.id.localeCompare(right.id),
    ),
    settled: settled.sort(
      (left, right) => settledMs(right) - settledMs(left) || left.id.localeCompare(right.id),
    ),
  };
}

/** "N running": agents with live work, including work blocked on the user. */
export function countRunningAgents(
  agents: readonly Parameters<typeof isRunningAgent>[0][],
): number {
  let count = 0;
  for (const agent of agents) {
    if (isRunningAgent(agent)) count += 1;
  }
  return count;
}

/**
 * Whether an unread agent lights its Project's dot. False: a finished agent's
 * result now reaches the coordinator, so coordinator unread is the only unread
 * source. Agents' live statuses still roll up.
 */
export const ASSISTANT_ROLLUP_AGENT_UNREAD = false;

/** One static dot for a Project: the most urgent live status, else unread. */
export function rollupAssistantStatus(input: {
  readonly statuses: Iterable<SidebarThreadStatus>;
  readonly coordinatorUnread: boolean;
  readonly agentsUnread: boolean;
  /** A missed or failed schedule reads as failed: below approval, input and working. */
  readonly scheduleAttention?: boolean | undefined;
}): SidebarThreadStatus | "unread" | null {
  const status = rollupSidebarThreadStatus(
    input.scheduleAttention === true ? [...input.statuses, "failed"] : input.statuses,
  );
  if (status !== null && status !== "ready") return status;
  return input.coordinatorUnread || (ASSISTANT_ROLLUP_AGENT_UNREAD && input.agentsUnread)
    ? "unread"
    : null;
}

export interface AssistantScaffoldFile {
  readonly relativePath: string;
  readonly contents: string;
}

const MEMORY_TEMPLATE = `# Memory

Facts, preferences and routing notes for this Project's coordinator. The coordinator keeps this file current, and you can edit it too.
`;

/**
 * The Project files a folder is missing. Existing files are never replaced;
 * names compare case-insensitively because the default macOS and Windows
 * filesystems do.
 */
export function planAssistantScaffold(input: {
  readonly existingNames: readonly string[];
  readonly instructions: string;
}): AssistantScaffoldFile[] {
  const existing = new Set(input.existingNames.map((name) => name.toLowerCase()));
  const instructions = input.instructions.trim();
  const files: AssistantScaffoldFile[] = [
    {
      relativePath: "AGENTS.md",
      contents: instructions.length > 0 ? `${instructions}\n` : "# Shared instructions\n",
    },
    { relativePath: "CLAUDE.md", contents: "@AGENTS.md\n" },
    { relativePath: "MEMORY.md", contents: MEMORY_TEMPLATE },
  ];
  return files.filter((file) => !existing.has(file.relativePath.toLowerCase()));
}

/**
 * The New Project folder: the name's slug (or "project" when nothing ASCII
 * survives) under the absolute `parentPath`, suffixed `-2`, `-3`, ... past
 * names that already exist.
 */
export function defaultProjectFolder(input: {
  readonly parentPath: string;
  readonly existingNames: readonly string[];
  readonly name: string;
}): string {
  const base = assistantSlug(input.name) || "project";
  const taken = new Set(input.existingNames.map((name) => name.toLowerCase()));
  let candidate = base;
  for (let suffix = 2; taken.has(candidate); suffix += 1) {
    candidate = `${base}-${suffix}`;
  }
  const separator = input.parentPath.includes("\\") && !input.parentPath.includes("/") ? "\\" : "/";
  return `${input.parentPath.replace(/[\\/]+$/, "")}${separator}${candidate}`;
}

/** Convert's "N threads become agents (M pinned stay standing)". */
export function convertSummary(
  threads: readonly {
    readonly id: ThreadId;
    readonly archivedAt: string | null;
    readonly pinnedAt?: string | null | undefined;
  }[],
  coordinatorThreadId: ThreadId | null,
): { readonly agents: number; readonly standing: number } {
  let agents = 0;
  let standing = 0;
  for (const thread of threads) {
    if (thread.archivedAt !== null || thread.id === coordinatorThreadId) continue;
    agents += 1;
    if (thread.pinnedAt != null) standing += 1;
  }
  return { agents, standing };
}

/**
 * Threads that may become a coordinator: live and Local. A worktree thread
 * would edit a different MEMORY.md than the one the server loads.
 */
export function localCoordinatorCandidates<
  T extends ThreadSortInput & {
    readonly id: string;
    readonly archivedAt: string | null;
    readonly worktreePath: string | null;
  },
>(threads: readonly T[]): T[] {
  return sortThreads(
    threads.filter((thread) => thread.archivedAt === null && thread.worktreePath === null),
    "updated_at",
  );
}
