import { captureRefreshDrafts, draftsReadyForRefresh } from "./composerDraftStore";
import { pendingDraftWork } from "./components/chat/pendingDraftWork";
import { captureTimelinePositions } from "./components/chat/timelineScrollAnchoring";
import { toastManager } from "./components/ui/toast";
import { activateUi, readingHistory, refreshIdle } from "./desktopUiRefresh";
import { useQueuedMessageStore } from "./queuedMessageStore";

function canRefresh() {
  return (
    !pendingDraftWork.hasAny() &&
    !Object.values(useQueuedMessageStore.getState().queuesByThreadKey).some(
      (queue) => queue.length,
    ) &&
    draftsReadyForRefresh()
  );
}

function capture() {
  return canRefresh()
    ? {
        drafts: captureRefreshDrafts(),
        positions: captureTimelinePositions(),
      }
    : null;
}

export function watchDesktopUi(authenticated = true) {
  const bridge = window.desktopUiUpdates;
  if (!bridge) return;
  let disposed = false;
  let checking = false;
  let offered: string | null = null;
  let toast: ReturnType<typeof toastManager.add> | undefined;
  let deferred: string | null = null;
  function defer(revision: string) {
    if (deferred === revision) return;
    deferred = revision;
    if (toast !== undefined) toastManager.close(toast);
    toast = toastManager.add({
      type: "info",
      title: "Refresh deferred",
      description:
        "Refresh will resume when messages are saved, the selection is clear and you’re at the latest message.",
      timeout: 0,
      actionProps: {
        children: "Cancel",
        onClick: () => {
          deferred = offered = null;
          if (toast !== undefined) toastManager.close(toast);
        },
      },
    });
  }
  async function refresh(revision: string) {
    if (disposed || offered !== revision) return;
    if (!refreshIdle() || !canRefresh() || readingHistory()) {
      defer(revision);
      return;
    }
    deferred = null;
    if (toast !== undefined) toastManager.close(toast);
    const accepted = await activateUi(revision, capture, canRefresh);
    if (!accepted && !disposed) {
      if (!canRefresh()) {
        defer(revision);
        return;
      }
      offered = null;
      toastManager.add({
        type: "warning",
        title: "Refresh failed",
        description: "Check available storage and try again.",
      });
    }
  }
  async function check() {
    if (checking || disposed || !bridge || !refreshIdle(true) || !canRefresh()) return;
    checking = true;
    try {
      const revision = await bridge.check();
      if (disposed || !canRefresh()) return;
      if (revision && typeof revision !== "string") {
        await activateUi(revision, capture, canRefresh);
        return;
      }
      if (!authenticated || !refreshIdle()) return;
      if (revision === offered) {
        if (revision && deferred === revision) await refresh(revision);
        return;
      }
      deferred = null;
      offered = revision;
      if (toast !== undefined) toastManager.close(toast);
      if (!revision) {
        toast = undefined;
        return;
      }
      toast = toastManager.add({
        type: "info",
        title: "A desktop update is ready",
        description: "Refresh this window to use it. Running agents will continue.",
        timeout: 0,
        actionProps: {
          children: "Refresh",
          onClick: () => refresh(revision),
        },
      });
    } finally {
      checking = false;
    }
  }
  const unsubscribe = bridge.onStaged?.(check);
  void check();
  window.addEventListener("focus", check);
  const timer = window.setInterval(check, 15_000);
  return () => {
    disposed = true;
    unsubscribe?.();
    window.clearInterval(timer);
    window.removeEventListener("focus", check);
    if (toast !== undefined) toastManager.close(toast);
  };
}
