import { visibleAssistantAgentRows } from "@t3tools/client-runtime/state/assistant-lists";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { AssistantAgentSections } from "@t3tools/client-runtime/state/assistants";
import {
  assistantThreadRole,
  type EnvironmentId,
  type ProjectAssistant,
  type ThreadId,
} from "@t3tools/contracts";

import { orderItemsByPreferredIds } from "../Sidebar.logic";

// Fork-owned. Web-only helpers behind the sidebar's Projects section. The list
// helpers shared with mobile live in client-runtime and are re-exported here.

export {
  assistantExpansionKey,
  isAssistantExpanded,
  rollupAssistantsStatus,
  rollupThreadGroupStatus,
  visibleAssistantAgentRows,
  type AssistantAgentRow,
  type SidebarRollupStatus,
} from "@t3tools/client-runtime/state/assistant-lists";

/**
 * Applies the saved manual order of the Projects section. Projects without a
 * saved place (new ones) keep their default order after the ordered ones, and
 * saved keys with no Project are ignored.
 */
export function orderAssistantsByPreference<T extends { readonly key: string }>(
  models: readonly T[],
  order: readonly string[],
): readonly T[] {
  return order.length === 0
    ? models
    : orderItemsByPreferredIds({ items: models, preferredIds: order, getId: (model) => model.key });
}

/**
 * The Projects section order: arranged Projects (synced `orderKey`, already first and in key
 * order) lead, then this client's saved order applies to the rest, so a client that has not
 * seeded the synced order yet (or talks to an older server) still shows its own arrangement.
 */
export function orderAssistantModels<
  T extends {
    readonly key: string;
    readonly entry: { readonly project: { readonly orderKey?: string | null | undefined } };
  },
>(models: readonly T[], legacyOrder: readonly string[]): readonly T[] {
  const arranged = models.filter((model) => model.entry.project.orderKey != null);
  if (arranged.length === 0) return orderAssistantsByPreference(models, legacyOrder);
  const rest = models.filter((model) => model.entry.project.orderKey == null);
  return [...arranged, ...orderAssistantsByPreference(rest, legacyOrder)];
}

/** Assistant channels are pinned agents rendered separately from Project folders. */
export function assistantChannelRows(agents: readonly EnvironmentThreadShell[]) {
  const channels = agents
    .filter((thread) => thread.pinnedAt != null && thread.archivedAt == null)
    .toSorted((a, b) => (a.pinnedAt ?? "").localeCompare(b.pinnedAt ?? ""));
  return {
    active: channels.filter((thread) => thread.settledOverride !== "settled"),
    settled: channels.filter((thread) => thread.settledOverride === "settled"),
  };
}

interface ScopedThreadLike {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
}

export interface AssistantJumpEntry<T> {
  /** `assistantExpansionKey` of the Project. */
  readonly key: string;
  readonly coordinator: T | null;
  readonly sections: AssistantAgentSections<T>;
}

/**
 * Jump and traversal order for the Projects section: each coordinator, then
 * its visible agents in rendered order. Collapsed Projects contribute only
 * their coordinator.
 */
export function flattenAssistantJumpOrder<T extends ScopedThreadLike>(
  entries: readonly AssistantJumpEntry<T>[],
  expandedKeys: ReadonlySet<string>,
  routeThreadKey: string | null = null,
): T[] {
  const ordered: T[] = [];
  for (const entry of entries) {
    if (entry.coordinator !== null) ordered.push(entry.coordinator);
    if (!expandedKeys.has(entry.key)) continue;
    const { rows } = visibleAssistantAgentRows(entry.sections, {
      settledCount: 0,
      routeThreadKey,
    });
    for (const row of rows) ordered.push(row.thread);
  }
  return ordered;
}

/**
 * Range selection runs over the rendered order minus coordinators: a
 * coordinator is never selected, so bulk actions can never reach it.
 */
export function selectableThreadKeys(
  orderedKeys: readonly string[],
  coordinatorKeys: ReadonlySet<string>,
): string[] {
  return coordinatorKeys.size === 0
    ? [...orderedKeys]
    : orderedKeys.filter((key) => !coordinatorKeys.has(key));
}

/** The part of a selection that "Settle (k)" acts on: all except coordinators. */
export function settleableSelection<
  T extends {
    readonly environmentId: string;
    readonly projectId: string;
    readonly id: ThreadId;
  },
>(
  threads: readonly T[],
  projectByKey: ReadonlyMap<
    string,
    { readonly assistant?: ProjectAssistant | null | undefined } | undefined
  >,
): T[] {
  return threads.filter(
    (thread) =>
      assistantThreadRole(
        projectByKey.get(`${thread.environmentId}:${thread.projectId}`),
        thread.id,
      ) !== "coordinator",
  );
}

/**
 * The thread that created `thread`: the manager that started an agent, from
 * the thread shell's `createdByThreadId` (null for threads a person started,
 * or from servers that predate it). Kept as one reader, shared by name with
 * mobile, so it can move to client-runtime.
 */
export function readCreatedByThreadId(thread: {
  readonly createdByThreadId?: ThreadId | null | undefined;
}): ThreadId | null {
  return thread.createdByThreadId ?? null;
}

/**
 * The top manager above `threadId`, following `parentOf` up the chain, or
 * null when it has none. A reply cycle has no top, so it also returns null.
 */
export function resolveTopManagerId(
  threadId: ThreadId,
  parentOf: (threadId: ThreadId) => ThreadId | null,
): ThreadId | null {
  let managerId = parentOf(threadId);
  const seen = new Set<ThreadId>([threadId]);
  while (managerId !== null) {
    if (seen.has(managerId)) return null;
    seen.add(managerId);
    const next = parentOf(managerId);
    if (next === null) return managerId;
    managerId = next;
  }
  return null;
}

/**
 * The manager an agent's breadcrumb names: its top manager in the same
 * Project, as the sidebar nests it. The coordinator is never one, and a
 * creator whose shell isn't loaded or lives in another Project ends the chain.
 */
export function resolveThreadManagerId(input: {
  readonly threadId: ThreadId;
  readonly projectId: string;
  readonly coordinatorId: ThreadId | null;
  readonly readShell: (
    threadId: ThreadId,
  ) => (Parameters<typeof readCreatedByThreadId>[0] & { readonly projectId: string }) | null;
}): ThreadId | null {
  return resolveTopManagerId(input.threadId, (id) => {
    const shell = input.readShell(id);
    const creator = shell ? readCreatedByThreadId(shell) : null;
    if (creator === null || creator === id || creator === input.coordinatorId) return null;
    return input.readShell(creator)?.projectId === input.projectId ? creator : null;
  });
}

/**
 * Nests a Project's agents under the manager that created them, so a manager
 * row can open to its workers. Only managers listed in `rows` count, the
 * coordinator is never one (it manages the whole Project), and a worker of a
 * worker joins the top manager, keeping one level of nesting.
 */
export function groupAgentRowsByManager<
  R extends {
    readonly thread: Parameters<typeof readCreatedByThreadId>[0] & { readonly id: ThreadId };
  },
>(
  rows: readonly R[],
  coordinatorId: ThreadId | null,
): { readonly rows: R[]; readonly workersByManagerId: ReadonlyMap<ThreadId, R[]> } {
  const rowById = new Map(rows.map((row) => [row.thread.id, row]));
  const parentOf = (row: R): ThreadId | null => {
    const creator = readCreatedByThreadId(row.thread);
    if (creator === null || creator === row.thread.id || creator === coordinatorId) return null;
    return rowById.has(creator) ? creator : null;
  };
  const top: R[] = [];
  const workersByManagerId = new Map<ThreadId, R[]>();
  for (const row of rows) {
    const managerId = resolveTopManagerId(row.thread.id, (id) => {
      const managerRow = rowById.get(id);
      return managerRow ? parentOf(managerRow) : null;
    });
    if (managerId === null) {
      top.push(row);
      continue;
    }
    const workers = workersByManagerId.get(managerId);
    if (workers) workers.push(row);
    else workersByManagerId.set(managerId, [row]);
  }
  return { rows: top, workersByManagerId };
}

/**
 * Whether any of a manager's workers is actively working, so the manager row
 * can carry the working dot while it is folded or its own turn is idle.
 * Finished, waiting and idle workers do not count.
 */
export function hasWorkingWorker<T>(
  workers: readonly T[],
  stateOf: (worker: T) => string | undefined,
): boolean {
  return workers.some((worker) => stateOf(worker) === "working");
}

/** Rows an open manager shows before its "N more" row. */
export const MANAGER_WORKER_PREVIEW_COUNT = 5;

/**
 * An open manager's workers: finished first, then working, then the rest,
 * each in list order. Past the preview only the open worker stays visible,
 * and `hiddenCount` feeds the "N more" row.
 */
export function visibleManagerWorkers<T>(
  workers: readonly T[],
  options: {
    readonly stateOf: (worker: T) => string | undefined;
    readonly isRoute: (worker: T) => boolean;
    readonly showAll: boolean;
  },
): { readonly visible: T[]; readonly hiddenCount: number } {
  const rank = (worker: T) => {
    const state = options.stateOf(worker);
    return state === "finished" ? 0 : state === "working" ? 1 : 2;
  };
  const ordered = workers
    .map((worker, index) => ({ worker, index, rank: rank(worker) }))
    .toSorted((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.worker);
  if (options.showAll) return { visible: ordered, hiddenCount: 0 };
  const visible = ordered.filter(
    (worker, index) => index < MANAGER_WORKER_PREVIEW_COUNT || options.isRoute(worker),
  );
  return { visible, hiddenCount: ordered.length - visible.length };
}
