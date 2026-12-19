import type { EnvironmentId } from "@t3tools/contracts";
import { useEffect, useSyncExternalStore } from "react";

/**
 * Sidebar rows show git status for their branch or worktree. Each unique
 * (environment, cwd) pair is one server-side git status stream. Letting every
 * visible row subscribe at once means a reconnect resubscribes all of them in
 * the same tick and the server spawns that many git processes together.
 *
 * Rows ask this queue for admission instead. Rows that share a cwd share one
 * entry. The active row is admitted at once; the rest are admitted one at a
 * time, spaced by the interval, and only while their environment is connected.
 * When an environment drops, its background entries go back to waiting so the
 * next reconnect is staggered again.
 */
export const SIDEBAR_VCS_STATUS_ADMISSION_INTERVAL_MS = 250;

export interface VcsStatusAdmissionRequest {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly immediate: boolean;
}

export interface VcsStatusAdmissionQueue {
  /** Returns a release function. Rows with the same cwd share one entry. */
  readonly request: (input: VcsStatusAdmissionRequest) => () => void;
  readonly isAdmitted: (environmentId: EnvironmentId, cwd: string) => boolean;
  readonly setConnectedEnvironments: (environmentIds: Iterable<EnvironmentId>) => void;
  readonly subscribe: (listener: () => void) => () => void;
}

interface AdmissionEntry {
  readonly environmentId: EnvironmentId;
  refs: number;
  immediateRefs: number;
  admitted: boolean;
}

export function vcsStatusAdmissionKey(environmentId: EnvironmentId, cwd: string): string {
  return JSON.stringify([environmentId, cwd]);
}

export function createVcsStatusAdmissionQueue(options: {
  readonly intervalMs: number;
  readonly setTimer?: (callback: () => void, ms: number) => unknown;
  readonly defer?: (callback: () => void) => void;
}): VcsStatusAdmissionQueue {
  const setTimer =
    options.setTimer ?? ((callback: () => void, ms: number) => globalThis.setTimeout(callback, ms));
  const defer = options.defer ?? ((callback: () => void) => queueMicrotask(callback));

  const entries = new Map<string, AdmissionEntry>();
  // Insertion order is admission order.
  const waiting = new Set<string>();
  const listeners = new Set<() => void>();
  let connected = new Set<EnvironmentId>();
  let timer: unknown = null;

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const nextEligible = (): string | null => {
    for (const key of waiting) {
      const entry = entries.get(key);
      if (entry && connected.has(entry.environmentId)) return key;
    }
    return null;
  };

  const pump = () => {
    if (timer !== null || nextEligible() === null) return;
    timer = setTimer(() => {
      timer = null;
      const key = nextEligible();
      if (key === null) return;
      waiting.delete(key);
      const entry = entries.get(key);
      if (entry) entry.admitted = true;
      notify();
      pump();
    }, options.intervalMs);
  };

  const admitNow = (key: string, entry: AdmissionEntry) => {
    waiting.delete(key);
    if (entry.admitted) return;
    entry.admitted = true;
    notify();
  };

  const request = (input: VcsStatusAdmissionRequest) => {
    const key = vcsStatusAdmissionKey(input.environmentId, input.cwd);
    let entry = entries.get(key);
    if (!entry) {
      entry = { environmentId: input.environmentId, refs: 0, immediateRefs: 0, admitted: false };
      entries.set(key, entry);
    }
    entry.refs += 1;
    if (input.immediate) entry.immediateRefs += 1;
    if (entry.immediateRefs > 0) {
      admitNow(key, entry);
    } else if (!entry.admitted) {
      waiting.add(key);
      pump();
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = entries.get(key);
      if (!current) return;
      current.refs -= 1;
      if (input.immediate) current.immediateRefs -= 1;
      if (current.refs > 0) return;
      // A row that switches between active and background releases and
      // re-requests in the same commit; keep its admission across that.
      defer(() => {
        const later = entries.get(key);
        if (!later || later.refs > 0) return;
        entries.delete(key);
        waiting.delete(key);
        if (later.admitted) notify();
      });
    };
  };

  const setConnectedEnvironments = (environmentIds: Iterable<EnvironmentId>) => {
    const next = new Set(environmentIds);
    let changed = false;
    for (const [key, entry] of entries) {
      if (next.has(entry.environmentId) || entry.immediateRefs > 0 || !entry.admitted) continue;
      entry.admitted = false;
      waiting.add(key);
      changed = true;
    }
    connected = next;
    if (changed) notify();
    pump();
  };

  return {
    request,
    isAdmitted: (environmentId, cwd) =>
      entries.get(vcsStatusAdmissionKey(environmentId, cwd))?.admitted === true,
    setConnectedEnvironments,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export const sidebarVcsStatusAdmission = createVcsStatusAdmissionQueue({
  intervalMs: SIDEBAR_VCS_STATUS_ADMISSION_INTERVAL_MS,
});

/**
 * Whether a sidebar row may hold a live git status subscription now. `wanted`
 * is the row's own lease (visible, has a branch or worktree); `immediate`
 * skips the queue for the active thread.
 */
export function useSidebarVcsStatusAdmission(input: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | null;
  readonly wanted: boolean;
  readonly immediate: boolean;
  readonly queue?: VcsStatusAdmissionQueue;
}): boolean {
  const queue = input.queue ?? sidebarVcsStatusAdmission;
  const { environmentId, cwd, wanted, immediate } = input;
  useEffect(() => {
    if (!wanted || cwd === null) return;
    return queue.request({ environmentId, cwd, immediate });
  }, [cwd, environmentId, immediate, queue, wanted]);
  const admitted = useSyncExternalStore(
    queue.subscribe,
    () => (cwd === null ? false : queue.isAdmitted(environmentId, cwd)),
    () => false,
  );
  return wanted && admitted;
}
