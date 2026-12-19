import type { PreviewViewportSetting } from "@t3tools/contracts";

type BrowserViewportHandler = (setting: PreviewViewportSetting) => Promise<void>;

export const BROWSER_VIEWPORT_COMMIT_TIMEOUT_MS = 15_000;

class BrowserViewportCommitTimeoutError extends Error {
  override readonly name = "BrowserViewportCommitTimeoutError";

  constructor(readonly tabId: string) {
    super(`Timed out committing the browser viewport for tab ${tabId}`);
  }
}

const handlers = new Map<string, BrowserViewportHandler>();
const commitTails = new Map<string, Promise<void>>();

const queueBrowserViewportMutation = <A>(
  tabId: string,
  start: () => Promise<A>,
): {
  readonly started: Promise<{ readonly operation: Promise<A> }>;
  readonly execution: Promise<A>;
} => {
  const previous = commitTails.get(tabId) ?? Promise.resolve();
  const started = previous
    .catch(() => undefined)
    .then(() => ({
      operation: Promise.resolve().then(start),
    }));
  const execution = started.then(({ operation }) => operation);
  const tail = execution.then(() => undefined);
  commitTails.set(tabId, tail);
  const clear = () => {
    if (commitTails.get(tabId) === tail) commitTails.delete(tabId);
  };
  void tail.then(clear, clear);
  return { started, execution };
};

/**
 * Serializes every server-side viewport mutation for one desktop runtime tab.
 * Both visible UI commits and background automation use this queue so a
 * compensating rollback cannot overtake a newer resize.
 */
export function runBrowserViewportMutation<A>(
  tabId: string,
  mutation: () => Promise<A>,
): Promise<A> {
  return queueBrowserViewportMutation(tabId, mutation).execution;
}

const runHandlerWithTimeout = (tabId: string, operation: Promise<void>): Promise<void> => {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timeoutId = setTimeout(
      () => reject(new BrowserViewportCommitTimeoutError(tabId)),
      BROWSER_VIEWPORT_COMMIT_TIMEOUT_MS,
    );
  });
  return Promise.race([operation, timeout]).finally(() => {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  });
};

export function subscribeBrowserViewportChange(
  tabId: string,
  handler: BrowserViewportHandler,
): () => void {
  handlers.set(tabId, handler);
  return () => {
    if (handlers.get(tabId) === handler) handlers.delete(tabId);
  };
}

/**
 * A size an agent set is only for its own hidden or floating use. We remember
 * the user's size from before the agent's first resize and put it back the
 * next time the user opens the tab in the panel. Anything the user commits
 * clears this, so their own choice always sticks.
 */
interface AgentBrowserViewport {
  readonly userSetting: PreviewViewportSetting;
  stepsInFlight: number;
  restoreAfterStep: boolean;
}

const agentViewports = new Map<string, AgentBrowserViewport>();
const tabsShownInPanel = new Set<string>();

const restoreUserViewport = (tabId: string, entry: AgentBrowserViewport) => {
  void commitBrowserViewportChange(tabId, entry.userSetting).catch(() => {
    // Try again on the next open unless the user picked something meanwhile.
    if (!agentViewports.has(tabId)) {
      agentViewports.set(tabId, { ...entry, stepsInFlight: 0, restoreAfterStep: false });
    }
  });
};

/**
 * Marks the start of an agent resize. Returns the function that ends it; when
 * the user opened the tab in the panel mid-step, the restore waits until then
 * so the agent's step is never cut short.
 */
export function beginAgentBrowserViewport(
  tabId: string,
  userSetting: PreviewViewportSetting,
): () => void {
  const existing = agentViewports.get(tabId);
  const entry = existing ?? { userSetting, stepsInFlight: 0, restoreAfterStep: false };
  entry.stepsInFlight += 1;
  agentViewports.set(tabId, entry);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    if (agentViewports.get(tabId) !== entry) return;
    entry.stepsInFlight = Math.max(0, entry.stepsInFlight - 1);
    if (entry.stepsInFlight === 0 && entry.restoreAfterStep && tabsShownInPanel.has(tabId)) {
      restoreUserViewport(tabId, entry);
    }
  };
}

/** Called when a tab starts or stops being shown in the side panel. */
export function setBrowserViewportShownInPanel(tabId: string, shown: boolean): void {
  if (!shown) {
    tabsShownInPanel.delete(tabId);
    const entry = agentViewports.get(tabId);
    if (entry) entry.restoreAfterStep = false;
    return;
  }
  if (tabsShownInPanel.has(tabId)) return;
  tabsShownInPanel.add(tabId);
  const entry = agentViewports.get(tabId);
  if (!entry) return;
  if (entry.stepsInFlight > 0) {
    entry.restoreAfterStep = true;
    return;
  }
  restoreUserViewport(tabId, entry);
}

export function hasAgentBrowserViewport(tabId: string): boolean {
  return agentViewports.has(tabId);
}

/** Every commit through here is the user's own choice. */
export function commitBrowserViewportChange(
  tabId: string,
  setting: PreviewViewportSetting,
): Promise<void> {
  agentViewports.delete(tabId);
  const { started } = queueBrowserViewportMutation(tabId, () => {
    const handler = handlers.get(tabId);
    return handler
      ? handler(setting)
      : Promise.reject(new Error(`No visible browser viewport handler for tab ${tabId}`));
  });
  // The queue follows the real handler lifetime, while the caller-facing
  // timeout starts only once this commit reaches the front of that queue.
  const result = started.then(({ operation }) => runHandlerWithTimeout(tabId, operation));
  return result;
}
