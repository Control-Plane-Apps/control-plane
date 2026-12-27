import { create } from "zustand";

/**
 * Browser tabs of this machine where an agent action waits for its turn. The
 * desktop app says when a person is using a tab, which is also true when no
 * agent wants anything from it.
 */
export const useWaitingAgents = create<{ readonly countByTabId: Record<string, number> }>()(() => ({
  countByTabId: {},
}));

const add = (tabId: string, change: 1 | -1) =>
  useWaitingAgents.setState(({ countByTabId }) => {
    const { [tabId]: count = 0, ...others } = countByTabId;
    const next = count + change;
    return { countByTabId: next > 0 ? { ...others, [tabId]: next } : others };
  });

export async function whileAgentWaits(tabId: string, wait: () => Promise<void>): Promise<void> {
  add(tabId, 1);
  try {
    await wait();
  } finally {
    add(tabId, -1);
  }
}
