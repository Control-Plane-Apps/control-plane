import type { TaskId } from "@cp/contracts";

/** Suggestions whose answer has been sent and not settled yet, by task. */
export type PendingProposalAnswers = ReadonlyMap<TaskId, "add" | "dismiss">;

/**
 * The answers to proposed tasks still under way. It lives outside the views, so
 * leaving Tasks and coming back keeps the state, and a second tap is caught
 * before the first one has redrawn the buttons.
 */
export function createProposalAnswers() {
  let pending: PendingProposalAnswers = new Map();
  const listeners = new Set<() => void>();
  const update = (change: (next: Map<TaskId, "add" | "dismiss">) => void) => {
    const next = new Map(pending);
    change(next);
    pending = next;
    for (const listener of listeners) listener();
  };
  return {
    getSnapshot: () => pending,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** Sends one answer per suggestion at a time; another meanwhile is dropped, as false. */
    run: async (
      taskId: TaskId,
      accept: boolean,
      send: () => Promise<boolean>,
    ): Promise<boolean> => {
      if (pending.has(taskId)) return false;
      update((next) => next.set(taskId, accept ? "add" : "dismiss"));
      try {
        return await send();
      } finally {
        update((next) => next.delete(taskId));
      }
    },
  };
}

/** The app's one set of pending answers, shared by every place that sends one. */
export const proposalAnswers = createProposalAnswers();
