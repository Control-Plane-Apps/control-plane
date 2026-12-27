"use client";

import { FILL_PREVIEW_VIEWPORT } from "@cp/contracts";
import { useEffect, useMemo } from "react";
import { useShallow } from "zustand/react/shallow";

import { isElectron } from "~/env";
import { useTheme } from "~/hooks/useTheme";
import { useActivePreviewSessions } from "~/previewStateStore";

import { readPreviewAnnotationTheme } from "./annotationTheme";
import { createAgentClickFocusGuard } from "./agentClickFocusGuard";
import { useBrowserPointerStore } from "./browserPointerStore";
import { useActiveBrowserRecordingTabIds } from "./browserRecording";
import { useBrowserSurfaceStore } from "./browserSurfaceStore";
import { HostedBrowserWebview } from "./HostedBrowserWebview";
import { hostedBrowserSessions } from "./hostedBrowserSessions";
import { setHostedTabs, useHostedTabs } from "./hostedTabs";
import { mayHostHere, useSharedBrowserEnvironments } from "./sharedBrowser/mode";

export function ElectronBrowserHost() {
  const { resolvedTheme } = useTheme();
  const environments = useSharedBrowserEnvironments();
  const previewByThreadKey = useActivePreviewSessions();
  const visibleTabIdList = useBrowserSurfaceStore(
    useShallow((state) =>
      Object.entries(state.byTabId)
        .filter(([, presentation]) => presentation.visible)
        .map(([tabId]) => tabId)
        .toSorted(),
    ),
  );
  const activeAutomationTabIdList = useBrowserSurfaceStore(
    useShallow((state) =>
      Object.entries(state.activityByTabId)
        .filter(([, count]) => count > 0)
        .map(([tabId]) => tabId)
        .toSorted(),
    ),
  );
  const lastActiveAtByTabId = useBrowserSurfaceStore((state) => state.lastActiveAtByTabId);
  const activeRecordingTabIds = useActiveBrowserRecordingTabIds();
  const hostedTabs = useHostedTabs((state) => state.byTabId);

  const visibleTabIds = useMemo(() => new Set(visibleTabIdList), [visibleTabIdList]);
  const activeAutomationTabIds = useMemo(
    () => new Set(activeAutomationTabIdList),
    [activeAutomationTabIdList],
  );

  const sessions = useMemo(
    () =>
      hostedBrowserSessions(previewByThreadKey, {
        visibleTabIds,
        recordingTabIds: activeRecordingTabIds,
        activeAutomationTabIds,
        watchedTabIds: new Set(Object.keys(hostedTabs)),
        lastActiveAtByTabId,
      }).filter(({ threadRef }) => mayHostHere(environments, threadRef.environmentId)),
    [
      environments,
      previewByThreadKey,
      visibleTabIds,
      activeRecordingTabIds,
      activeAutomationTabIds,
      hostedTabs,
      lastActiveAtByTabId,
    ],
  );

  useEffect(() => {
    const preview = window.desktopBridge?.preview;
    if (!preview) return;

    let lastSerializedTheme = "";
    const syncTheme = () => {
      const theme = readPreviewAnnotationTheme();
      const serializedTheme = JSON.stringify(theme);
      if (serializedTheme === lastSerializedTheme) return;
      lastSerializedTheme = serializedTheme;
      void preview.setAnnotationTheme(theme).catch(() => {
        lastSerializedTheme = "";
      });
    };
    const frameId = window.requestAnimationFrame(syncTheme);
    const observer = new MutationObserver(syncTheme);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style"],
    });
    const headObserver = new MutationObserver(syncTheme);
    headObserver.observe(document.head, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    return () => {
      window.cancelAnimationFrame(frameId);
      observer.disconnect();
      headObserver.disconnect();
    };
  }, [resolvedTheme]);

  useEffect(() => {
    const preview = window.desktopBridge?.preview;
    if (!preview) return;
    const focusGuard = createAgentClickFocusGuard();
    return preview.onPointerEvent((event) => {
      focusGuard.handle(event);
      if (event.phase === "release" || event.by === "person") return;
      useBrowserPointerStore.getState().apply(event);
    });
  }, []);

  useEffect(() => window.desktopBridge?.preview?.onHostedTabs?.(setHostedTabs), []);

  if (!isElectron) return null;
  return (
    <div className="contents" data-electron-browser-host>
      {sessions.map(({ threadRef, snapshot, runtimeTabId, pictureInPicture, zoomFactor }) => {
        const url = snapshot.navStatus._tag === "Idle" ? null : snapshot.navStatus.url;
        return (
          <HostedBrowserWebview
            key={runtimeTabId}
            threadRef={threadRef}
            tabId={snapshot.tabId}
            runtimeTabId={runtimeTabId}
            initialUrl={url}
            viewport={snapshot.viewport ?? FILL_PREVIEW_VIEWPORT}
            pictureInPicture={pictureInPicture}
            profileId={snapshot.profileId}
            zoomFactor={zoomFactor}
          />
        );
      })}
    </div>
  );
}
