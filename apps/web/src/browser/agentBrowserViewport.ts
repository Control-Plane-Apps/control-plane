import type { PreviewViewportSetting } from "@t3tools/contracts";
import { useCallback, useSyncExternalStore } from "react";

/**
 * Sizes agents ask for, kept in memory only. They never reach the tab's saved
 * size, so a reload or a fresh client always starts from the user's choice.
 *
 * An agent size applies while the tab is hidden or floating. A tab shown in
 * the panel uses the saved size, with one exception: if the user opens the
 * tab while an agent step is running, the agent size holds until that step
 * ends, then the tab switches to the saved size once.
 */
interface AgentTabState {
  readonly viewport: PreviewViewportSetting | null;
  readonly stepsInFlight: number;
  /** Shown in the panel and settled on the saved size. */
  readonly panelOwned: boolean;
}

const EMPTY: AgentTabState = { viewport: null, stepsInFlight: 0, panelOwned: false };

const states = new Map<string, AgentTabState>();
const shownInPanel = new Set<string>();
const listeners = new Map<string, Set<() => void>>();

const read = (tabId: string): AgentTabState => states.get(tabId) ?? EMPTY;

const write = (tabId: string, next: AgentTabState) => {
  const settled: AgentTabState =
    shownInPanel.has(tabId) && !next.panelOwned && next.stepsInFlight === 0
      ? { ...next, panelOwned: true }
      : next;
  const previous = read(tabId);
  if (
    previous.viewport === settled.viewport &&
    previous.stepsInFlight === settled.stepsInFlight &&
    previous.panelOwned === settled.panelOwned
  ) {
    return;
  }
  if (settled.viewport === null && settled.stepsInFlight === 0 && !settled.panelOwned) {
    states.delete(tabId);
  } else {
    states.set(tabId, settled);
  }
  for (const listener of listeners.get(tabId) ?? []) listener();
};

/** The size an agent asked for. Pass null to drop it. */
export function setAgentBrowserViewport(
  tabId: string,
  viewport: PreviewViewportSetting | null,
): void {
  write(tabId, { ...read(tabId), viewport });
}

export function readAgentBrowserViewport(tabId: string): PreviewViewportSetting | null {
  return read(tabId).viewport;
}

/** Marks an agent step on the tab. Returns the function that ends it. */
export function beginAgentBrowserStep(tabId: string): () => void {
  write(tabId, { ...read(tabId), stepsInFlight: read(tabId).stepsInFlight + 1 });
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    const current = read(tabId);
    write(tabId, { ...current, stepsInFlight: Math.max(0, current.stepsInFlight - 1) });
  };
}

/** Called when a tab starts or stops being shown in the side panel. */
export function setBrowserViewportShownInPanel(tabId: string, shown: boolean): void {
  if (shown) {
    shownInPanel.add(tabId);
    write(tabId, read(tabId));
  } else {
    shownInPanel.delete(tabId);
    write(tabId, { ...read(tabId), panelOwned: false });
  }
}

/**
 * The size the tab renders at: the agent's size while hidden or floating, or
 * while the user opened it mid-step; otherwise the saved size.
 */
export function resolveAgentBrowserViewport(
  state: Pick<AgentTabState, "viewport" | "stepsInFlight" | "panelOwned">,
  savedViewport: PreviewViewportSetting,
  inPanel: boolean,
): PreviewViewportSetting {
  if (!state.viewport) return savedViewport;
  if (!inPanel) return state.viewport;
  return !state.panelOwned && state.stepsInFlight > 0 ? state.viewport : savedViewport;
}

/** Whether an agent size the tab was just given will actually render. */
export function agentBrowserViewportApplies(tabId: string): boolean {
  const state = read(tabId);
  return state.viewport !== null && !(shownInPanel.has(tabId) && state.panelOwned);
}

const subscribe = (tabId: string, listener: () => void) => {
  let set = listeners.get(tabId);
  if (!set) {
    set = new Set();
    listeners.set(tabId, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) listeners.delete(tabId);
  };
};

/** The viewport a tab renders at, given its saved size and whether it is in the panel. */
export function useAgentBrowserViewport(
  tabId: string,
  savedViewport: PreviewViewportSetting,
  inPanel: boolean,
): PreviewViewportSetting {
  const subscribeTab = useCallback((listener: () => void) => subscribe(tabId, listener), [tabId]);
  const state = useSyncExternalStore(
    subscribeTab,
    () => read(tabId),
    () => EMPTY,
  );
  return resolveAgentBrowserViewport(state, savedViewport, inPanel);
}
