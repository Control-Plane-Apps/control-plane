import type { ScopedThreadRef } from "@cp/contracts";
import { useMemo } from "react";

import type { DesktopPreviewOverlay, ThreadPreviewState } from "~/previewStateStore";

import { useSharedBrowserTabs } from "./connections";
import { useSharedBrowserEnvironment } from "./mode";
import { sharedBrowserSessions, withoutPages } from "./tabs";

const AGENT_AT_WORK: DesktopPreviewOverlay = {
  hasWebContents: false,
  canGoBack: false,
  canGoForward: false,
  loading: false,
  zoomFactor: 1,
  pictureInPicture: false,
  colorScheme: "system",
  audioMuted: false,
  audible: false,
  controller: "agent",
  favicon: null,
};

/**
 * The browser tabs to show for a thread. The same object for a browser on this
 * machine. For one on another machine, the tabs that machine has open, or the
 * server's saved list while they are not known.
 */
export function useShownPreviewState(
  threadRef: ScopedThreadRef | null,
  previewState: ThreadPreviewState,
): ThreadPreviewState {
  const { mode } = useSharedBrowserEnvironment(threadRef?.environmentId);
  const sharedThreadRef = mode === "shared" ? threadRef : null;
  const { tabs, cleared, agentTabIds } = useSharedBrowserTabs(sharedThreadRef);
  const threadId = sharedThreadRef?.threadId;
  return useMemo(() => {
    if (threadId === undefined) return previewState;
    if (tabs === null) return cleared ? withoutPages(previewState) : previewState;
    const sessions = sharedBrowserSessions(threadId, tabs, previewState.sessions);
    const activeTabId =
      previewState.activeTabId !== null && sessions[previewState.activeTabId]
        ? previewState.activeTabId
        : (tabs.at(-1)?.tabId ?? null);
    return {
      ...previewState,
      sessions,
      activeTabId,
      snapshot: activeTabId === null ? null : (sessions[activeTabId] ?? null),
      desktopByTabId: Object.fromEntries([...agentTabIds].map((tabId) => [tabId, AGENT_AT_WORK])),
    };
  }, [agentTabIds, cleared, previewState, tabs, threadId]);
}
