import { captureRefreshDrafts, draftsReadyForRefresh } from "./composerDraftStore";
import { captureTimelinePositions } from "./components/chat/timelineScrollAnchoring";
import { toastManager } from "./components/ui/toast";
import { activateUi, refreshIdle } from "./desktopUiRefresh";
import { useQueuedMessageStore } from "./queuedMessageStore";

function canRefresh() {
  return (
    !Object.values(useQueuedMessageStore.getState().queuesByThreadKey).some(
      (queue) => queue.length,
    ) && draftsReadyForRefresh()
  );
}

export function watchDesktopUi() {
  const bridge = window.desktopUiUpdates;
  if (!bridge) return;
  let disposed = false;
  let checking = false;
  let offered: string | null = null;
  let toast: ReturnType<typeof toastManager.add> | undefined;
  async function check() {
    if (checking || disposed || !bridge || !refreshIdle() || !canRefresh()) return;
    checking = true;
    try {
      const revision = await bridge.check();
      if (disposed || !revision || revision === offered || !refreshIdle() || !canRefresh()) return;
      offered = revision;
      if (toast !== undefined) toastManager.close(toast);
      toast = toastManager.add({
        type: "info",
        title: "A desktop update is ready",
        description: "Refresh this window to use it. Running agents will continue.",
        timeout: 0,
        actionProps: {
          children: "Refresh",
          onClick: async () => {
            if (toast !== undefined) toastManager.close(toast);
            const accepted = await activateUi(revision, () =>
              canRefresh()
                ? {
                    drafts: captureRefreshDrafts(),
                    positions: captureTimelinePositions(),
                  }
                : null,
            );
            if (!accepted) {
              offered = null;
              toastManager.add({
                type: "warning",
                title: "Refresh deferred",
                description: "Check pending messages, attachments and available storage.",
              });
            }
          },
        },
      });
    } finally {
      checking = false;
    }
  }
  void check();
  window.addEventListener("focus", check);
  const timer = window.setInterval(check, 60_000);
  return () => {
    disposed = true;
    window.clearInterval(timer);
    window.removeEventListener("focus", check);
    if (toast !== undefined) toastManager.close(toast);
  };
}
