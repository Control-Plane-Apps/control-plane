import { parseScopedThreadKey } from "@cp/client-runtime/environment";
import type { PreviewSessionSnapshot, ScopedThreadRef } from "@cp/contracts";

import type { ThreadPreviewState } from "~/previewStateStore";

import { previewRuntimeTabId } from "./previewRuntimeTabId";

/**
 * Maximum number of live Electron webview guests kept mounted simultaneously.
 * Pinned tabs (visible, recording, active agent automation, watched from another
 * device, Picture-in-Picture, or unmuted audible tabs) are always kept live even if they exceed this budget;
 * excess hidden tabs are evicted in least-recently-used order while their
 * session metadata stays in previewStateStore for seamless remounting.
 */
export const MAX_LIVE_WEBVIEWS = 4;

export interface HostedBrowserSession {
  readonly threadRef: ScopedThreadRef;
  readonly snapshot: PreviewSessionSnapshot;
  readonly runtimeTabId: string;
  readonly pictureInPicture: boolean;
  readonly zoomFactor: number;
}

export interface HostedBrowserSessionOptions {
  readonly maxLiveWebviews?: number;
  readonly visibleTabIds?: ReadonlySet<string>;
  readonly recordingTabIds?: ReadonlySet<string>;
  readonly activeAutomationTabIds?: ReadonlySet<string>;
  readonly watchedTabIds?: ReadonlySet<string>;
  readonly lastActiveAtByTabId?: Readonly<Record<string, number>>;
}

interface CandidateSession {
  readonly session: HostedBrowserSession;
  readonly pinned: boolean;
  readonly recencyMs: number;
}

function parseTimestampMs(value: string | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function compareByRuntimeTabId(left: HostedBrowserSession, right: HostedBrowserSession): number {
  return left.runtimeTabId < right.runtimeTabId
    ? -1
    : left.runtimeTabId > right.runtimeTabId
      ? 1
      : 0;
}

/**
 * Live preview tabs bounded by an LRU cap, in a fixed render order. Electron
 * destroys a webview's guest when its element moves in the DOM, so following
 * the server's list order (which changes as tabs update) would blank tabs and
 * drop their debugger sessions mid-automation. Any stable order works; this is
 * not a display order.
 */
export function hostedBrowserSessions(
  previewByThreadKey: Readonly<Record<string, ThreadPreviewState>>,
  options?: HostedBrowserSessionOptions,
): HostedBrowserSession[] {
  const maxLiveWebviews = Math.max(0, options?.maxLiveWebviews ?? MAX_LIVE_WEBVIEWS);
  const visibleTabIds = options?.visibleTabIds;
  const recordingTabIds = options?.recordingTabIds;
  const activeAutomationTabIds = options?.activeAutomationTabIds;
  const lastActiveAtByTabId = options?.lastActiveAtByTabId;

  const pinned: HostedBrowserSession[] = [];
  const hidden: CandidateSession[] = [];

  for (const [threadKey, previewState] of Object.entries(previewByThreadKey)) {
    const threadRef = parseScopedThreadKey(threadKey);
    if (!threadRef) continue;
    for (const snapshot of Object.values(previewState.sessions)) {
      const runtimeTabId = previewRuntimeTabId(threadRef, previewState.serverEpoch, snapshot.tabId);
      const overlay = previewState.desktopByTabId[snapshot.tabId];
      const pictureInPicture = overlay?.pictureInPicture ?? false;
      const audible = overlay?.audible === true && overlay?.audioMuted !== true;
      const agentControlled = overlay?.controller === "agent";
      const session: HostedBrowserSession = {
        threadRef,
        snapshot,
        runtimeTabId,
        pictureInPicture,
        zoomFactor: overlay?.zoomFactor ?? 1,
      };
      const isPinned =
        pictureInPicture ||
        audible ||
        agentControlled ||
        visibleTabIds?.has(runtimeTabId) === true ||
        recordingTabIds?.has(runtimeTabId) === true ||
        activeAutomationTabIds?.has(runtimeTabId) === true ||
        options?.watchedTabIds?.has(runtimeTabId) === true;

      if (isPinned) {
        pinned.push(session);
      } else {
        const localActivityMs = lastActiveAtByTabId?.[runtimeTabId] ?? 0;
        const snapshotUpdatedMs = parseTimestampMs(snapshot.updatedAt);
        hidden.push({
          session,
          pinned: false,
          recencyMs: Math.max(localActivityMs, snapshotUpdatedMs),
        });
      }
    }
  }

  const hiddenBudget = Math.max(0, maxLiveWebviews - pinned.length);
  const keptHidden =
    hidden.length <= hiddenBudget
      ? hidden.map((entry) => entry.session)
      : hidden
          .toSorted((left, right) => {
            if (left.recencyMs !== right.recencyMs) return right.recencyMs - left.recencyMs;
            return compareByRuntimeTabId(right.session, left.session);
          })
          .slice(0, hiddenBudget)
          .map((entry) => entry.session);

  return [...pinned, ...keptHidden].toSorted(compareByRuntimeTabId);
}
