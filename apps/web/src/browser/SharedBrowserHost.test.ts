import { EnvironmentId, ThreadId, type PreviewSessionSnapshot } from "@cp/contracts";
import { describe, expect, it } from "vite-plus/test";

import { readThreadPreviewState, reconcilePreviewServerSessions } from "~/previewStateStore";

import { previewRuntimeTabId } from "./previewRuntimeTabId";
import { sharedTabsReport } from "./SharedBrowserHost";

const environmentId = EnvironmentId.make("environment-1");
const threadId = ThreadId.make("thread-1");
const waiting = ThreadId.make("thread-2");
const defaults = {
  profiles: [{ id: "default", name: "Default", kind: "persistent" as const }],
  profileId: "default",
};
const snapshot: PreviewSessionSnapshot = {
  threadId,
  tabId: "tab_1",
  navStatus: { _tag: "Idle" },
  canGoBack: false,
  canGoForward: false,
  updatedAt: "2026-01-01T00:00:00.000Z",
};
const report = () =>
  sharedTabsReport(
    environmentId,
    [threadId, waiting].map((id) => ({
      threadId: id,
      state: readThreadPreviewState({ environmentId, threadId: id }),
    })),
    defaults,
  );

describe("the tabs this app reports for people elsewhere", () => {
  it("leaves a thread out until its list has arrived, then reports it even when empty", () => {
    expect(report().threads).toEqual([]);
    const threadRef = { environmentId, threadId };
    reconcilePreviewServerSessions(threadRef, { sessions: [], serverEpoch: "a", revision: 1 });
    expect(report().threads).toEqual([{ threadId, tabs: [] }]);
    reconcilePreviewServerSessions(threadRef, {
      sessions: [snapshot],
      serverEpoch: "b",
      revision: 1,
    });
    expect(report()).toEqual({
      environmentId,
      profiles: defaults.profiles,
      defaultProfileId: "default",
      threads: [
        {
          threadId,
          tabs: [{ runtimeTabId: previewRuntimeTabId(threadRef, "b", "tab_1"), snapshot }],
        },
      ],
    });
  });
});
