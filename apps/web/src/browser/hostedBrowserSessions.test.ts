import { scopedThreadKey } from "@cp/client-runtime/environment";
import type { PreviewSessionSnapshot, ScopedThreadRef } from "@cp/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  __testing,
  type DesktopPreviewOverlay,
  type ThreadPreviewState,
} from "~/previewStateStore";

import { hostedBrowserSessions, MAX_LIVE_WEBVIEWS } from "./hostedBrowserSessions";
import { previewRuntimeTabId } from "./previewRuntimeTabId";

const threadA = {
  environmentId: "local" as ScopedThreadRef["environmentId"],
  threadId: "thread-a" as ScopedThreadRef["threadId"],
};
const threadB = { ...threadA, threadId: "thread-b" as ScopedThreadRef["threadId"] };

const threadRefFor = (index: number): ScopedThreadRef => ({
  environmentId: "local" as ScopedThreadRef["environmentId"],
  threadId: `thread-${String(index).padStart(2, "0")}` as ScopedThreadRef["threadId"],
});

const snapshot = (
  threadRef: ScopedThreadRef,
  tabId: string,
  updatedAt: string,
): PreviewSessionSnapshot => ({
  threadId: threadRef.threadId,
  tabId,
  navStatus: { _tag: "Success", url: `http://localhost:3000/${tabId}`, title: tabId },
  canGoBack: false,
  canGoForward: false,
  updatedAt,
});

const defaultOverlay = (overrides: Partial<DesktopPreviewOverlay> = {}): DesktopPreviewOverlay => ({
  hasWebContents: true,
  canGoBack: false,
  canGoForward: false,
  loading: false,
  zoomFactor: 1,
  pictureInPicture: false,
  colorScheme: "system",
  audioMuted: false,
  audible: false,
  controller: "none",
  favicon: null,
  ...overrides,
});

const threadState = (
  sessions: PreviewSessionSnapshot[],
  desktopByTabId: Record<string, DesktopPreviewOverlay> = {},
): ThreadPreviewState => ({
  ...__testing.EMPTY_THREAD_PREVIEW_STATE,
  sessions: Object.fromEntries(sessions.map((session) => [session.tabId, session])),
  desktopByTabId,
  serverEpoch: "epoch-1",
});

describe("hostedBrowserSessions", () => {
  it("keeps webview order fixed when the server reorders tabs and threads", () => {
    const first = hostedBrowserSessions({
      [scopedThreadKey(threadA)]: threadState([
        snapshot(threadA, "tab-1", "2026-10-21T10:00:00.000Z"),
        snapshot(threadA, "tab-2", "2026-10-21T10:00:01.000Z"),
      ]),
      [scopedThreadKey(threadB)]: threadState([
        snapshot(threadB, "tab-3", "2026-10-21T10:00:02.000Z"),
      ]),
    });
    // A newer update moves tab-1 to the end of the server list and thread B first.
    const reordered = hostedBrowserSessions({
      [scopedThreadKey(threadB)]: threadState([
        snapshot(threadB, "tab-3", "2026-10-21T10:00:02.000Z"),
      ]),
      [scopedThreadKey(threadA)]: threadState([
        snapshot(threadA, "tab-2", "2026-10-21T10:00:01.000Z"),
        snapshot(threadA, "tab-1", "2026-10-21T10:00:05.000Z"),
      ]),
    });

    expect(reordered.map((session) => session.runtimeTabId)).toEqual(
      first.map((session) => session.runtimeTabId),
    );
    expect(first.map((session) => session.snapshot.tabId)).toHaveLength(3);
  });

  it("adding a tab does not move the tabs already rendered before it", () => {
    const before = hostedBrowserSessions({
      [scopedThreadKey(threadA)]: threadState([
        snapshot(threadA, "tab-1", "2026-10-21T10:00:00.000Z"),
      ]),
    });
    const after = hostedBrowserSessions({
      [scopedThreadKey(threadA)]: threadState([
        snapshot(threadA, "tab-9", "2026-10-21T10:00:09.000Z"),
        snapshot(threadA, "tab-1", "2026-10-21T10:00:00.000Z"),
      ]),
    });
    const kept = after.filter((session) =>
      before.some((existing) => existing.runtimeTabId === session.runtimeTabId),
    );
    expect(kept.map((session) => session.runtimeTabId)).toEqual(
      before.map((session) => session.runtimeTabId),
    );
  });

  it("caps live hidden webviews at MAX_LIVE_WEBVIEWS using LRU recency across many threads", () => {
    const previewByThreadKey: Record<string, ThreadPreviewState> = {};
    for (let i = 1; i <= 15; i += 1) {
      const ref = threadRefFor(i);
      const sec = String(i).padStart(2, "0");
      previewByThreadKey[scopedThreadKey(ref)] = threadState([
        snapshot(ref, `tab-${sec}`, `2026-10-21T10:00:${sec}.000Z`),
      ]);
    }

    const sessions = hostedBrowserSessions(previewByThreadKey);
    expect(MAX_LIVE_WEBVIEWS).toBe(4);
    expect(sessions).toHaveLength(MAX_LIVE_WEBVIEWS);
    // Most recent 4 by updatedAt: tabs 12..15, returned in stable runtimeTabId order.
    expect(sessions.map((session) => session.snapshot.tabId)).toEqual([
      "tab-12",
      "tab-13",
      "tab-14",
      "tab-15",
    ]);
  });

  it("promotes recently interacted hidden tabs and remounts evicted tabs when selected", () => {
    const previewByThreadKey: Record<string, ThreadPreviewState> = {};
    const runtimeIds: Record<number, string> = {};
    for (let i = 1; i <= 8; i += 1) {
      const ref = threadRefFor(i);
      const tabId = `tab-0${i}`;
      runtimeIds[i] = previewRuntimeTabId(ref, "epoch-1", tabId);
      previewByThreadKey[scopedThreadKey(ref)] = threadState([
        snapshot(ref, tabId, `2026-10-21T10:00:0${i}.000Z`),
      ]);
    }

    const baseTime = Date.parse("2026-10-21T10:05:00.000Z");
    const withLocalLru = hostedBrowserSessions(previewByThreadKey, {
      lastActiveAtByTabId: {
        [runtimeIds[2]!]: baseTime + 10,
        [runtimeIds[4]!]: baseTime + 20,
      },
    });
    expect(withLocalLru.map((session) => session.snapshot.tabId)).toEqual([
      "tab-02",
      "tab-04",
      "tab-07",
      "tab-08",
    ]);

    // Switching back to previously evicted tab-01 (making it visible) immediately remounts it
    // with its preserved snapshot URL while evicting the oldest hidden tab (tab-07).
    const remounted = hostedBrowserSessions(previewByThreadKey, {
      visibleTabIds: new Set([runtimeIds[1]!]),
      lastActiveAtByTabId: {
        [runtimeIds[2]!]: baseTime + 10,
        [runtimeIds[4]!]: baseTime + 20,
      },
    });
    expect(remounted.map((session) => session.snapshot.tabId)).toEqual([
      "tab-01",
      "tab-02",
      "tab-04",
      "tab-08",
    ]);
    const restored = remounted.find((session) => session.snapshot.tabId === "tab-01");
    expect(restored?.snapshot.navStatus).toEqual({
      _tag: "Success",
      url: "http://localhost:3000/tab-01",
      title: "tab-01",
    });
  });

  it("always exempts visible, recording, agent automation, PiP, and unmuted audible tabs", () => {
    const previewByThreadKey: Record<string, ThreadPreviewState> = {};
    const runtimeIds: Record<number, string> = {};
    for (let i = 1; i <= 10; i += 1) {
      const ref = threadRefFor(i);
      const sec = String(i).padStart(2, "0");
      const tabId = `tab-${sec}`;
      runtimeIds[i] = previewRuntimeTabId(ref, "epoch-1", tabId);
      const overlay =
        i === 4
          ? { [tabId]: defaultOverlay({ controller: "agent" }) }
          : i === 5
            ? { [tabId]: defaultOverlay({ pictureInPicture: true }) }
            : i === 6
              ? { [tabId]: defaultOverlay({ audible: true, audioMuted: false }) }
              : i === 7
                ? { [tabId]: defaultOverlay({ audible: true, audioMuted: true }) }
                : {};
      previewByThreadKey[scopedThreadKey(ref)] = threadState(
        [snapshot(ref, tabId, `2026-10-21T10:00:${sec}.000Z`)],
        overlay,
      );
    }

    // 6 pinned tabs exceed MAX_LIVE_WEBVIEWS (4): all 6 pinned stay live,
    // muted tab-07 and other hidden tabs are evicted.
    const sessions = hostedBrowserSessions(previewByThreadKey, {
      visibleTabIds: new Set([runtimeIds[1]!]),
      recordingTabIds: new Set([runtimeIds[2]!]),
      activeAutomationTabIds: new Set([runtimeIds[3]!]),
    });

    expect(sessions.map((session) => session.snapshot.tabId)).toEqual([
      "tab-01",
      "tab-02",
      "tab-03",
      "tab-04",
      "tab-05",
      "tab-06",
    ]);
  });

  it("promotes an evicted tab immediately when agent automation acquires activity on it", () => {
    const previewByThreadKey: Record<string, ThreadPreviewState> = {};
    const runtimeIds: Record<number, string> = {};
    for (let i = 1; i <= 6; i += 1) {
      const ref = threadRefFor(i);
      const tabId = `tab-0${i}`;
      runtimeIds[i] = previewRuntimeTabId(ref, "epoch-1", tabId);
      previewByThreadKey[scopedThreadKey(ref)] = threadState([
        snapshot(ref, tabId, `2026-10-21T10:00:0${i}.000Z`),
      ]);
    }

    // Before automation: tab-01 is evicted (tabs 03..06 live).
    const before = hostedBrowserSessions(previewByThreadKey);
    expect(before.map((s) => s.snapshot.tabId)).toEqual(["tab-03", "tab-04", "tab-05", "tab-06"]);

    // Someone watches tab-01 from another device.
    const watched = hostedBrowserSessions(previewByThreadKey, {
      watchedTabIds: new Set([runtimeIds[1]!]),
    });
    expect(watched.map((s) => s.snapshot.tabId)).toEqual(["tab-01", "tab-04", "tab-05", "tab-06"]);

    // During agent preview_* call on tab-01: activeAutomationTabIds pins tab-01.
    const during = hostedBrowserSessions(previewByThreadKey, {
      activeAutomationTabIds: new Set([runtimeIds[1]!]),
      lastActiveAtByTabId: { [runtimeIds[1]!]: Date.parse("2026-10-21T10:05:00.000Z") },
    });
    expect(during.map((s) => s.snapshot.tabId)).toEqual(["tab-01", "tab-04", "tab-05", "tab-06"]);

    // After agent call finishes: tab-01 remains warm because its lastActiveAtByTabId was bumped.
    const after = hostedBrowserSessions(previewByThreadKey, {
      lastActiveAtByTabId: { [runtimeIds[1]!]: Date.parse("2026-10-21T10:05:00.000Z") },
    });
    expect(after.map((s) => s.snapshot.tabId)).toEqual(["tab-01", "tab-04", "tab-05", "tab-06"]);
  });
});
