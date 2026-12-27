import type { DiscoveredLocalServer, ScopedThreadRef } from "@cp/contracts";
import { mapAtomCommandResult, type AtomCommandResult } from "@cp/client-runtime/state/runtime";

import { resolveDiscoveredServerUrl } from "~/browser/browserTargetResolver";
import { readSharedBrowserEnvironment } from "~/browser/sharedBrowser/mode";
import type { BrowserSettingsReadError, OpenPreviewMutation } from "~/browser/openFileInPreview";
import { recordVisitForThread } from "~/browserHistoryStore";
import { useRightPanelStore } from "~/rightPanelStore";
import { openPreviewSession } from "./openPreviewSession";

export async function openDiscoveredPort<E>(input: {
  readonly threadRef: ScopedThreadRef;
  readonly port: DiscoveredLocalServer;
  readonly openPreview: OpenPreviewMutation<E>;
}): Promise<AtomCommandResult<void, E | BrowserSettingsReadError>> {
  const { environmentId } = input.threadRef;
  // A shared page runs on the same machine as the server, so localhost is right there.
  const resolvedUrl =
    readSharedBrowserEnvironment(environmentId).mode === "shared"
      ? input.port.url
      : resolveDiscoveredServerUrl(environmentId, input.port.url);
  const result = await openPreviewSession({
    openPreview: input.openPreview,
    threadRef: input.threadRef,
    url: resolvedUrl,
  });
  return mapAtomCommandResult(result, (snapshot) => {
    recordVisitForThread(input.threadRef, input.port.url);
    useRightPanelStore.getState().openBrowser(input.threadRef, snapshot.tabId);
  });
}
