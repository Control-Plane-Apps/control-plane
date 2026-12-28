"use client";

import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@cp/client-runtime/environment";
import type {
  DesktopPreviewSharedReport,
  DesktopPreviewSharedRequest,
  DesktopPreviewSharedThreads,
  EnvironmentId,
  ScopedThreadRef,
  ThreadId,
} from "@cp/contracts";
import { Atom } from "effect/unstable/reactivity";
import { useEffect, useEffectEvent, useMemo, useState } from "react";

import { closePreviewSession } from "~/components/preview/closePreviewSession";
import { openPreviewSession } from "~/components/preview/openPreviewSession";
import { usePreviewSession } from "~/components/preview/usePreviewSession";
import {
  previewStateAtom,
  readThreadPreviewState,
  type ThreadPreviewState,
} from "~/previewStateStore";
import { previewEnvironment } from "~/state/preview";
import { useAtomCommand } from "~/state/use-atom-command";

import { useBrowserDefaults, type BrowserDefaults } from "./browserDefaults";
import { previewRuntimeTabId } from "./previewRuntimeTabId";

/** What this machine's app tells about the tabs people elsewhere watch. */
export function sharedTabsReport(
  environmentId: EnvironmentId,
  threads: ReadonlyArray<{ readonly threadId: ThreadId; readonly state: ThreadPreviewState }>,
  defaults: Pick<BrowserDefaults, "profiles" | "profileId">,
): DesktopPreviewSharedReport {
  return {
    environmentId,
    profiles: defaults.profiles,
    defaultProfileId: defaults.profileId,
    threads: threads.flatMap(({ threadId, state }) => {
      const { serverEpoch } = state;
      // Its list has not arrived. That is not the same as no tabs.
      if (serverEpoch === null) return [];
      const tabs = Object.values(state.sessions).map((snapshot) => ({
        runtimeTabId: previewRuntimeTabId({ environmentId, threadId }, serverEpoch, snapshot.tabId),
        snapshot,
      }));
      return [{ threadId, tabs }];
    }),
  };
}

function KeepThreadTabs({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  usePreviewSession(threadRef);
  return null;
}

/**
 * The app window's part in sharing this machine's browser: keeps the server's
 * list of tabs for every watched thread, and opens and closes tabs in it.
 */
export function SharedBrowserHost() {
  const [{ environmentId, threadIds }, setThreads] = useState<DesktopPreviewSharedThreads>({
    environmentId: null,
    threadIds: [],
  });
  useEffect(() => window.desktopBridge?.preview?.sharing?.onThreads(setThreads), []);
  useTabRequests();
  if (environmentId === null || threadIds.length === 0) return null;
  return (
    <>
      {threadIds.map((threadId) => (
        <KeepThreadTabs key={threadId} threadRef={{ environmentId, threadId }} />
      ))}
      <ShareTabs environmentId={environmentId} threadIds={threadIds} />
    </>
  );
}

function ShareTabs({
  environmentId,
  threadIds,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadIds: ReadonlyArray<ThreadId>;
}) {
  const threads = useAtomValue(
    useMemo(
      () =>
        Atom.make((get) =>
          threadIds.map((threadId) => ({
            threadId,
            state: get(previewStateAtom(scopedThreadKey({ environmentId, threadId }))),
          })),
        ).pipe(Atom.withLabel("preview:shared-threads")),
      [environmentId, threadIds],
    ),
  );
  const defaults = useBrowserDefaults();
  const report = useMemo(
    () => sharedTabsReport(environmentId, threads, defaults),
    [environmentId, threads, defaults],
  );
  useEffect(() => {
    void window.desktopBridge?.preview?.sharing?.report(report).catch(() => undefined);
  }, [report]);
  return null;
}

/**
 * Opens and closes tabs for people elsewhere. Listens all the time: someone's
 * first request arrives together with the news that they are there.
 */
function useTabRequests() {
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const closePreview = useAtomCommand(previewEnvironment.close, { reportFailure: false });

  const perform = useEffectEvent(
    async (request: DesktopPreviewSharedRequest): Promise<string | null> => {
      const threadRef = { environmentId: request.environmentId, threadId: request.threadId };
      if (request.type === "open") {
        const result = await openPreviewSession({
          openPreview,
          threadRef,
          ...(request.url === null ? {} : { url: request.url }),
          ...(request.profileId === null ? {} : { profileId: request.profileId }),
        });
        return result._tag === "Success" ? result.value.tabId : null;
      }
      const { tabId } = request;
      const result = await closePreviewSession({
        closePreview,
        snapshot: readThreadPreviewState(threadRef).sessions[tabId] ?? null,
        tabId,
        threadRef,
      });
      return result._tag === "Success" ? tabId : null;
    },
  );
  useEffect(() => {
    const sharing = window.desktopBridge?.preview?.sharing;
    return sharing?.onRequest((request) => {
      void perform(request)
        .catch(() => null)
        .then((tabId) => sharing.answer({ requestId: request.requestId, tabId }))
        .catch(() => undefined);
    });
  }, []);
}
