import type { EnvironmentThreadShell } from "@cp/client-runtime/state/shell";
import type { EnvironmentProject } from "@cp/client-runtime/state/models";
import {
  type EnvironmentThreadState,
  selectCoordinatorThreads,
} from "@cp/client-runtime/state/threads";
import type { EnvironmentId, ThreadId } from "@cp/contracts";

import { scopedThreadKey } from "../../lib/scopedEntities";

// Fork-owned. Keeps the threads Nick is likely to open warm, so opening one
// shows current messages at once instead of waiting on the catch-up.
//
// Warming mounts the thread's ordinary state atom for a moment: it reads the
// disk cache, catches up from the cached cursor (or loads the snapshot when
// there is no cache), persists the result, and keeps it in the in-memory
// resume cache for back navigation. Nothing here talks to the server itself.

export const PREFETCH_THREAD_LIMIT = 8;
/** Recently opened threads make the list ahead of activity. */
const RECENT_VISIT_LIMIT = 4;
/**
 * Slots each group gets before any group takes more, so many coordinators or
 * running agents cannot push the others out.
 */
const RESERVED = { coordinators: 3, running: 2, pinned: 1, visited: 1 } as const;
export const PREFETCH_CONCURRENCY = 2;
/** Give up on a thread that cannot reach live in this long (offline host). */
export const PREFETCH_TIMEOUT_MS = 20_000;
/** Stay mounted past live so the debounced cache write lands. */
export const PREFETCH_PERSIST_GRACE_MS = 1_000;
/** A foreground within this long of the last full pass skips it. */
export const PREFETCH_FOREGROUND_COOLDOWN_MS = 60_000;

export interface PrefetchTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

function waitsOnUser(thread: EnvironmentThreadShell): boolean {
  return (
    thread.hasPendingApprovals || thread.hasPendingUserInput || thread.hasActionableProposedPlan
  );
}

function isSnoozed(thread: EnvironmentThreadShell, nowMs: number): boolean {
  if (thread.snoozedUntil === null || thread.snoozedUntil === undefined) return false;
  return Date.parse(thread.snoozedUntil) > nowMs;
}

/**
 * The threads worth warming, most likely to be opened first: ones waiting on
 * Nick, the Assistant and coordinators, running ones, pinned ones, the last few
 * he opened, then the most recently active. Each group gets a few slots first,
 * then the rest fill up in that order. Archived, settled and snoozed threads are
 * left cold.
 */
export function selectPrefetchTargets(input: {
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly lastVisitedAtByKey: Readonly<Record<string, string>>;
  readonly connectedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly nowMs: number;
  readonly limit?: number;
}): ReadonlyArray<PrefetchTarget> {
  const limit = input.limit ?? PREFETCH_THREAD_LIMIT;
  const candidates = input.threads.filter(
    (thread) =>
      input.connectedEnvironmentIds.has(thread.environmentId) &&
      thread.archivedAt === null &&
      thread.settledAt === null &&
      !isSnoozed(thread, input.nowMs),
  );
  const visitedAt = (thread: EnvironmentThreadShell) =>
    input.lastVisitedAtByKey[scopedThreadKey(thread.environmentId, thread.id)] ?? "";
  const byRecentActivity = (left: EnvironmentThreadShell, right: EnvironmentThreadShell) =>
    right.updatedAt.localeCompare(left.updatedAt);

  const waiting = candidates.filter(waitsOnUser).sort(byRecentActivity);
  const coordinators = selectCoordinatorThreads(input.projects, candidates);
  const running = candidates
    .filter((thread) => thread.session?.status === "running")
    .sort(byRecentActivity);
  const pinned = candidates.filter((thread) => thread.pinnedAt != null).sort(byRecentActivity);
  const visited = candidates
    .filter((thread) => visitedAt(thread) !== "")
    .sort((left, right) => visitedAt(right).localeCompare(visitedAt(left)))
    .slice(0, RECENT_VISIT_LIMIT);

  const seen = new Set<string>();
  const targets: PrefetchTarget[] = [];
  const take = (threads: ReadonlyArray<EnvironmentThreadShell>, count = limit) => {
    let left = count;
    for (const thread of threads) {
      if (left === 0 || targets.length >= limit) return;
      const key = scopedThreadKey(thread.environmentId, thread.id);
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push({ environmentId: thread.environmentId, threadId: thread.id });
      left -= 1;
    }
  };
  take(waiting);
  take(coordinators, RESERVED.coordinators);
  const isCoordinator = new Set(coordinators);
  const others = (group: ReadonlyArray<EnvironmentThreadShell>) =>
    group.filter((thread) => !isCoordinator.has(thread));
  take(others(running), RESERVED.running);
  take(others(pinned), RESERVED.pinned);
  take(others(visited), RESERVED.visited);
  for (const group of [coordinators, running, pinned, visited]) take(group);
  take([...candidates].sort(byRecentActivity));
  return targets;
}

/** Live or deleted means the thread has caught up as far as it can. */
export function isWarm(state: Pick<EnvironmentThreadState, "status" | "resumePending">): boolean {
  return (state.status === "live" && !state.resumePending) || state.status === "deleted";
}

export interface ThreadWarmer {
  /** Mounts the thread's state, resolves once it is warm or gives up. */
  readonly warm: (target: PrefetchTarget) => Promise<void>;
}

/**
 * Warms targets a few at a time. One warm at a time per thread: a thread
 * already warming (say from a push while the foreground pass runs) is skipped.
 */
export function createPrefetchQueue(warmer: ThreadWarmer, concurrency = PREFETCH_CONCURRENCY) {
  const inFlight = new Set<string>();
  const queue: PrefetchTarget[] = [];
  let running = 0;

  const pump = () => {
    while (running < concurrency && queue.length > 0) {
      const target = queue.shift()!;
      const key = scopedThreadKey(target.environmentId, target.threadId);
      running += 1;
      void warmer
        .warm(target)
        .catch(() => undefined)
        .finally(() => {
          running -= 1;
          inFlight.delete(key);
          pump();
        });
    }
  };

  return {
    /** Adds targets; `front` puts them ahead of anything already waiting. */
    enqueue(targets: ReadonlyArray<PrefetchTarget>, options?: { readonly front?: boolean }) {
      const fresh = targets.filter((target) => {
        const key = scopedThreadKey(target.environmentId, target.threadId);
        if (inFlight.has(key)) {
          if (!options?.front) return false;
          // Promote a waiting notification target without restarting an active one.
          const index = queue.findIndex(
            (item) =>
              item.environmentId === target.environmentId && item.threadId === target.threadId,
          );
          if (index < 0) return false;
          queue.splice(index, 1);
          return true;
        }
        inFlight.add(key);
        return true;
      });
      if (options?.front) queue.unshift(...fresh);
      else queue.push(...fresh);
      pump();
    },
    get pending(): number {
      return queue.length + running;
    },
  };
}

/**
 * Both an active transition and a newly available shell can start a pass.
 * A surviving socket never changes the connected key. Leave the first paint
 * to the selected thread, then on resume start immediately, limiting frequent
 * returns to one pair of likely threads instead of another full batch.
 */
export function createForegroundPrefetch(warm: (connected: string, limit: number) => void) {
  let connected = "";
  let active = false;
  const warmed = new Set<string>();
  let lastFull: number | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function schedule() {
    clearTimeout(timer);
    if (!active || !connected) return;
    const ready = connected.split(",").filter((id) => !warmed.has(id));
    if (ready.length === 0) return;
    const run = () => {
      // A late host gets a small catch-up pass, never another full batch.
      const first = warmed.size === 0;
      for (const id of ready) warmed.add(id);
      const now = Date.now();
      const full =
        first && (lastFull === null || now - lastFull >= PREFETCH_FOREGROUND_COOLDOWN_MS);
      if (full) lastFull = now;
      warm(ready.join(","), full ? PREFETCH_THREAD_LIMIT : PREFETCH_CONCURRENCY);
    };
    if (lastFull === null) timer = setTimeout(run, 1500);
    else run();
  }

  return {
    setActive(next: boolean) {
      if (active === next) return;
      active = next;
      warmed.clear();
      schedule();
    },
    setReady(key: string) {
      const hosts = new Set(key.split(","));
      for (const id of warmed) {
        if (!hosts.has(id)) warmed.delete(id);
      }
      connected = key;
      schedule();
    },
  };
}
