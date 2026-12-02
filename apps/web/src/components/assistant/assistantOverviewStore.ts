import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "../../lib/storage";

/** Seeded threads kept; the Assistant has a handful of channels, so this never trims in practice. */
const SEEDED_LIMIT = 100;

interface AssistantOverviewState {
  /**
   * Scoped thread keys whose right panel already got the Overview tab once.
   * The tab opens by default only the first time, so closing it sticks.
   */
  readonly seededThreadKeys: ReadonlyArray<string>;
  /** `environmentId:projectId` of the Project the Status tab last showed. */
  readonly statusProjectKey: string | null;
  readonly markSeeded: (threadKey: string) => void;
  readonly setStatusProjectKey: (key: string) => void;
}

export const useAssistantOverviewStore = create<AssistantOverviewState>()(
  persist(
    (set) => ({
      seededThreadKeys: [],
      statusProjectKey: null,
      markSeeded: (threadKey) =>
        set((state) =>
          state.seededThreadKeys.includes(threadKey)
            ? state
            : { seededThreadKeys: [...state.seededThreadKeys, threadKey].slice(-SEEDED_LIMIT) },
        ),
      setStatusProjectKey: (key) => set({ statusProjectKey: key }),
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
