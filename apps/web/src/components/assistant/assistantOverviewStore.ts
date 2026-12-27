import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "../../lib/storage";

/** Seeded threads kept; the Assistant has a handful of channels, so this never trims in practice. */
const SEEDED_LIMIT = 100;

/**
 * What another surface asked the Assistant's Summary to show: the Make
 * decisions round, or one of your moves on its own page (keyed as
 * `JSON.stringify([environmentId, projectId, statusId])`).
 */
export type AssistantSummaryRequest =
  | { readonly kind: "decisions" }
  | { readonly kind: "move"; readonly key: string };

interface AssistantOverviewState {
  /**
   * Scoped thread keys whose right panel already got the Summary tab once.
   * The tab opens by default only the first time, so closing it sticks.
   */
  readonly seededThreadKeys: ReadonlyArray<string>;
  /** `environmentId:projectId` of the Project the Status tab last showed. */
  readonly statusProjectKey: string | null;
  /** Not persisted: consumed by the Summary as soon as it shows. */
  readonly summaryRequest: AssistantSummaryRequest | null;
  readonly markSeeded: (threadKey: string) => void;
  readonly setStatusProjectKey: (key: string) => void;
  readonly requestSummary: (request: AssistantSummaryRequest | null) => void;
}

export const useAssistantOverviewStore = create<AssistantOverviewState>()(
  persist(
    (set) => ({
      seededThreadKeys: [],
      statusProjectKey: null,
      summaryRequest: null,
      markSeeded: (threadKey) =>
        set((state) =>
          state.seededThreadKeys.includes(threadKey)
            ? state
            : { seededThreadKeys: [...state.seededThreadKeys, threadKey].slice(-SEEDED_LIMIT) },
        ),
      setStatusProjectKey: (key) => set({ statusProjectKey: key }),
      requestSummary: (summaryRequest) => set({ summaryRequest }),
    }),
    {
      name: "cplane:assistant-rail:v1",
      version: 1,
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      partialize: (state) => ({
        seededThreadKeys: state.seededThreadKeys,
        statusProjectKey: state.statusProjectKey,
      }),
    },
  ),
);
