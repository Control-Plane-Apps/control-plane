import type { PreviewSessionSnapshot } from "@cp/contracts";
import type { BrowserStreamTab } from "@cp/shared/browserStream";

const isEmptyPage = (url: string) => url === "" || url === "about:blank";

/**
 * The machine's own tab list in the shape the panel's tab strip reads. Device
 * size comes from the server's record of the same tab.
 */
export function sharedBrowserSessions(
  threadId: string,
  tabs: ReadonlyArray<BrowserStreamTab>,
  serverSessions: Readonly<Record<string, PreviewSessionSnapshot>>,
): Record<string, PreviewSessionSnapshot> {
  return Object.fromEntries(
    tabs.map((tab) => {
      const { tabId, url, title, loadError } = tab;
      const known = serverSessions[tabId];
      const navStatus: PreviewSessionSnapshot["navStatus"] = isEmptyPage(url)
        ? { _tag: "Idle" }
        : loadError
          ? {
              _tag: "LoadFailed",
              url,
              title,
              code: loadError.code,
              description: loadError.message,
            }
          : { _tag: tab.loading ? "Loading" : "Success", url, title };
      const snapshot: PreviewSessionSnapshot = {
        threadId,
        tabId,
        navStatus,
        canGoBack: tab.canGoBack,
        canGoForward: tab.canGoForward,
        ...(known?.viewport ? { viewport: known.viewport } : {}),
        profileId: tab.profileId,
        updatedAt: known?.updatedAt ?? "",
      };
      return [tabId, snapshot];
    }),
  );
}
