"use client";

import { scopedThreadKey } from "@cp/client-runtime/environment";
import { squashAtomCommandFailure } from "@cp/client-runtime/state/runtime";
import {
  DEFAULT_BROWSER_PROFILE_ID,
  FILL_PREVIEW_VIEWPORT,
  type PreviewViewportSetting,
  type ProjectId,
  type ProjectScript,
  type ScopedThreadRef,
} from "@cp/contracts";
import {
  browserSearchQueryFromUrl,
  browserSearchUrl,
  resolveBrowserAddress,
} from "@cp/shared/browserAddress";
import { useCallback, useEffect, useRef, useState } from "react";

import { useBookmarkPages } from "~/browser/browserBookmarksStore";
import { browserResponsiveViewportForToggle, useBrowserDefaults } from "~/browser/browserDefaults";
import {
  commitBrowserViewportChange,
  subscribeBrowserViewportChange,
} from "~/browser/browserViewportActions";
import { viewportForDeviceSizeChoice } from "~/browser/deviceSizeChoice";
import {
  useExistingSharedBrowser,
  useSharedBrowserConnection,
} from "~/browser/sharedBrowser/connections";
import {
  connectionText,
  controlNote,
  otherInControl,
  refusedText,
} from "~/browser/sharedBrowser/controlText";
import { SharedBrowserSurface } from "~/browser/sharedBrowser/SharedBrowserSurface";
import { useShownPreviewState } from "~/browser/sharedBrowser/useShownPreviewState";
import {
  BROWSER_HISTORY_MAX_ENTRIES_PER_PROJECT,
  recordVisitForThread,
  removeUrlForThread,
  setTitleForThreadUrl,
  useThreadRecentHistory,
} from "~/browserHistoryStore";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useClientSettings } from "~/hooks/useSettings";
import { dispatchSnapShotComposerFocus } from "~/lib/desktopSnapShot";
import { cn } from "~/lib/utils";
import { ensureLocalApi } from "~/localApi";
import {
  browserMiniPlayerSource,
  selectThreadPreviewMiniPlayerTabId,
  usePreviewMiniPlayerStore,
} from "~/previewMiniPlayerStore";
import { updatePreviewServerSnapshot, useThreadPreviewState } from "~/previewStateStore";
import { useRightPanelStore } from "~/rightPanelStore";
import { previewEnvironment } from "~/state/preview";
import { useAtomCommand } from "~/state/use-atom-command";

import { appendAskText, buildAddressSuggestions } from "./addressSuggestions";
import { BookmarkStar, bookmarkCurrentPage } from "./bookmarks/BookmarkStar";
import { BookmarkTiles, BookmarksBar } from "./bookmarks/BookmarkTiles";
import { NewTabDeviceFrame } from "./NewTabDeviceFrame";
import { PreviewChromeRow } from "./PreviewChromeRow";
import { PreviewEmptyState } from "./PreviewEmptyState";
import { PreviewFaviconIcon } from "./PreviewFaviconIcon";
import { PreviewMoreMenu } from "./PreviewMoreMenu";
import { PreviewUnreachable } from "./PreviewUnreachable";
import { subscribePreviewAction } from "./previewActionBus";
import { shouldShowPreviewEmptyState } from "./previewEmptyStateLogic";
import { useSearchSuggestionsLoader } from "./searchSuggestions";
import { SharedBrowserDownloadCard, SharedBrowserPromptCard } from "./SharedBrowserPrompts";
import { SharedBrowserStatus } from "./SharedBrowserStatus";
import { usePreviewSession } from "./usePreviewSession";

/** A refusal is about what was just tried, so it does not stay. */
const REFUSED_SHOWN_MS = 6_000;

interface Props {
  readonly threadRef: ScopedThreadRef;
  /** As this app names the machine, until it introduces itself. */
  readonly machine: string;
  readonly tabId?: string | null;
  readonly configuredUrls?: ReadonlyArray<string> | undefined;
  readonly visible: boolean;
  readonly projectId?: ProjectId | null | undefined;
  readonly onRunScript?: ((script: ProjectScript) => void) | undefined;
}

/**
 * The browser panel for a thread on another machine. Same panel and buttons as
 * `PreviewView`, but the page runs there: this shows its picture and sends
 * what the person does. No page is loaded on this machine.
 */
export function SharedBrowserView({
  threadRef,
  machine: machineLabel,
  tabId: requestedTabId,
  configuredUrls,
  visible,
  projectId,
  onRunScript,
}: Props) {
  useSharedBrowserConnection(threadRef);
  usePreviewSession(threadRef);
  const { client, state } = useExistingSharedBrowser(threadRef);
  const preview = useShownPreviewState(threadRef, useThreadPreviewState(threadRef));
  const threadKey = scopedThreadKey(threadRef);
  const threadRefRef = useRef(threadRef);
  useEffect(() => {
    threadRefRef.current = threadRef;
  }, [threadRef]);

  const machine = state?.machine ?? machineLabel;
  const connected = state?.connection.kind === "connected";
  const tabId = requestedTabId ?? preview.activeTabId;
  const snapshot = tabId ? (preview.sessions[tabId] ?? null) : null;
  const navStatus = snapshot?.navStatus ?? { _tag: "Idle" as const };
  const url = navStatus._tag === "Idle" ? "" : navStatus.url;
  const pageTitle = navStatus._tag === "Success" ? navStatus.title : null;
  const isUnreachable = navStatus._tag === "LoadFailed";
  // After access ended only the message is left, not even an empty page.
  const cleared = state?.cleared ?? false;
  const showEmptyState = !cleared && shouldShowPreviewEmptyState(snapshot);
  const viewport = snapshot?.viewport ?? FILL_PREVIEW_VIEWPORT;
  const viewportKey = `shared:${threadKey}:${tabId ?? ""}`;
  const control = tabId ? state?.controlByTabId[tabId] : undefined;
  const viewerId = state?.viewerId ?? null;
  const other = otherInControl(control, viewerId, machine);
  const note = controlNote(control, viewerId, machine);
  const hasPicture = state?.page?.tabId === tabId && state?.page != null;
  const status = connectionText(
    state?.connection ?? { kind: "connecting" },
    machine,
    hasPicture && !showEmptyState,
  );

  const profiles = state?.profiles ?? [];
  const profileId = snapshot?.profileId ?? DEFAULT_BROWSER_PROFILE_ID;
  const profile = profiles.find((candidate) => candidate.id === profileId);
  const profileName = profile?.name ?? "Removed profile";
  // Suggestions are asked for from this machine. Without the profile's kind it
  // could be incognito, so nothing is sent then.
  const loadSuggestions = useSearchSuggestionsLoader(profiles, profileId);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const areaRef = useRef<HTMLDivElement | null>(null);
  const [focusUrlNonce, setFocusUrlNonce] = useState<number | undefined>(undefined);
  const [bookmarkEditorOpen, setBookmarkEditorOpen] = useState(false);
  const [newTabAspectRatio, setNewTabAspectRatio] = useState<number | null>(null);
  const [addressError, setAddressError] = useState<{
    readonly message: string;
    readonly pageUrl: string;
  } | null>(null);
  const searchEngine = useClientSettings((settings) => settings.browserSearchEngine);
  const browserDefaults = useBrowserDefaults();
  const bookmarkPages = useBookmarkPages();
  const recentHistory = useThreadRecentHistory(threadRef, BROWSER_HISTORY_MAX_ENTRIES_PER_PROJECT);
  const miniPlayerTabId = usePreviewMiniPlayerStore((store) =>
    selectThreadPreviewMiniPlayerTabId(store.byThreadKey, threadRef),
  );
  const resize = useAtomCommand(previewEnvironment.resize, "preview viewport resize");

  const refused = state?.refused ?? null;
  const [hiddenRefusal, setHiddenRefusal] = useState(0);
  const refusal = refused && refused.sequence !== hiddenRefusal ? refused : null;
  const refusalSequence = refusal?.sequence;
  useEffect(() => {
    if (refusalSequence === undefined) return;
    const timer = setTimeout(() => setHiddenRefusal(refusalSequence), REFUSED_SHOWN_MS);
    return () => clearTimeout(timer);
  }, [refusalSequence]);

  // A pop-up shows as its own tab, and closing it goes back to its page.
  useEffect(
    () =>
      client?.onMoveToTab((next, previous) => {
        if (visible && previous === tabId) {
          useRightPanelStore.getState().openBrowser(threadRefRef.current, next);
        }
      }),
    [client, tabId, visible],
  );

  useEffect(() => {
    if (pageTitle) setTitleForThreadUrl(threadRefRef.current, url, pageTitle, null);
  }, [pageTitle, url]);

  const openUrl = async (next: string): Promise<boolean> => {
    if (!client) return false;
    if (tabId && snapshot) return client.navigate(tabId, { kind: "url", url: next });
    try {
      const opened = await client.openTab(next, null);
      useRightPanelStore.getState().openBrowser(threadRef, opened);
      return true;
    } catch {
      setAddressError({ message: "The page could not be opened. Try again.", pageUrl: url });
      return false;
    }
  };

  const submitAddress = async (text: string) => {
    const target = resolveBrowserAddress(text, searchEngine);
    if (target === null) return;
    if (target._tag === "Invalid") {
      setAddressError({ message: target.message, pageUrl: url });
      return;
    }
    setAddressError(null);
    // Searches stay out of the Recently used list.
    if ((await openUrl(target.url)) && target._tag === "Open") {
      recordVisitForThread(threadRef, target.url);
    }
  };

  /** Localhost means the machine the page runs on, so these stay as they are. */
  const openKnownUrl = async (next: string) => {
    setAddressError(null);
    if (await openUrl(next)) recordVisitForThread(threadRef, next);
  };

  const navigate = useCallback(
    (action: Parameters<NonNullable<typeof client>["navigate"]>[1]) => {
      if (client && tabId) client.navigate(tabId, action);
    },
    [client, tabId],
  );
  const reload = useCallback(() => navigate({ kind: "reload", ignoreCache: false }), [navigate]);

  const page =
    url && !isUnreachable && navStatus._tag === "Success" ? { url, title: pageTitle ?? "" } : null;
  const bookmarkPage = () => {
    if (page && bookmarkCurrentPage(page)) setBookmarkEditorOpen(true);
  };
  const openBookmarks = () => useRightPanelStore.getState().open(threadRef, "bookmarks");

  const changeViewport = useCallback(
    async (next: PreviewViewportSetting) => {
      if (!tabId) return;
      const { environmentId, threadId } = threadRefRef.current;
      const result = await resize({ environmentId, input: { threadId, tabId, viewport: next } });
      if (result._tag === "Failure") {
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: "Unable to resize browser viewport",
          description: error instanceof Error ? error.message : "An error occurred.",
        });
        throw error;
      }
      updatePreviewServerSnapshot(threadRefRef.current, result.value);
    },
    [resize, tabId],
  );
  useEffect(
    () => subscribeBrowserViewportChange(viewportKey, changeViewport),
    [changeViewport, viewportKey],
  );

  const selectDeviceSize = (value: string) => {
    const next = viewportForDeviceSizeChoice(value, viewport, () => {
      const area = areaRef.current?.getBoundingClientRect();
      return browserResponsiveViewportForToggle({
        defaults: browserDefaults,
        panelRect: area ? { width: area.width, height: area.height } : null,
        zoomFactor: 1,
      });
    });
    if (next) void commitBrowserViewportChange(viewportKey, next).catch(() => undefined);
  };

  const saveScreenshot = () => {
    canvasRef.current?.toBlob((image) => {
      // Access can end while the picture is made.
      if (client?.getState().cleared !== false) return;
      if (!image) {
        toastManager.add({ type: "error", title: "Unable to capture screenshot" });
        return;
      }
      const address = URL.createObjectURL(image);
      const anchor = document.createElement("a");
      anchor.href = address;
      anchor.download = "screenshot.png";
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(address), 30_000);
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: "Screenshot saved",
          actionProps: {
            children: "Copy image",
            onClick: () =>
              void navigator.clipboard
                .write([new ClipboardItem({ "image/png": image })])
                .catch(() =>
                  toastManager.add({ type: "error", title: "Unable to copy screenshot" }),
                ),
          },
        }),
      );
    }, "image/png");
  };

  const toggleFloating = () => {
    if (!tabId) return;
    const store = usePreviewMiniPlayerStore.getState();
    if (miniPlayerTabId === tabId) return store.close(threadRef);
    store.open(threadRef, browserMiniPlayerSource(tabId));
    useRightPanelStore.getState().close(threadRef);
  };

  const actionsRef = useRef({ bookmarkPage, openBookmarks, reload });
  useEffect(() => {
    actionsRef.current = { bookmarkPage, openBookmarks, reload };
  });
  useEffect(() => {
    if (!visible) return;
    return subscribePreviewAction((action) => {
      if (action === "refresh") actionsRef.current.reload();
      else if (action === "focus-url") setFocusUrlNonce((value) => (value ?? 0) + 1);
      else if (action === "bookmark") actionsRef.current.bookmarkPage();
      else if (action === "bookmarks") actionsRef.current.openBookmarks();
    });
  }, [visible]);

  const errorShown = addressError?.pageUrl === url ? addressError.message : null;
  const addressLine = errorShown ?? (refusal ? refusedText(refusal.code, other) : null);
  const prompts = connected
    ? (state?.prompts ?? []).filter((prompt) => prompt.tabId === tabId)
    : [];
  // Without a connection only the ones that did not finish are left.
  const downloads = state?.downloads ?? [];
  const pageShown =
    client !== null && tabId !== null && snapshot !== null && !cleared && !showEmptyState;
  const emptyState = (
    <PreviewEmptyState
      threadRef={threadRef}
      environmentId={threadRef.environmentId}
      configuredUrls={configuredUrls}
      recentEntries={recentHistory}
      onRemoveRecent={(next) => removeUrlForThread(threadRef, next)}
      onOpenUrl={(next) => void openKnownUrl(next)}
      onSubmitInput={(next) => void submitAddress(next)}
      tiles={<BookmarkTiles threadRef={threadRef} onOpenUrl={(next) => void submitAddress(next)} />}
    />
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background" data-thread-key={threadKey}>
      <PreviewChromeRow
        url={browserSearchQueryFromUrl(url) ?? url}
        loading={connected && navStatus._tag === "Loading"}
        canGoBack={connected && (snapshot?.canGoBack ?? false)}
        canGoForward={connected && (snapshot?.canGoForward ?? false)}
        refreshDisabled={!connected || navStatus._tag === "Idle"}
        inputDisabled={!connected}
        focusUrlNonce={focusUrlNonce}
        onBack={() => navigate({ kind: "back" })}
        onForward={() => navigate({ kind: "forward" })}
        onRefresh={reload}
        onSubmit={(next) => void submitAddress(next)}
        getSuggestions={(text) =>
          buildAddressSuggestions({
            text,
            engine: searchEngine,
            history: recentHistory,
            bookmarks: bookmarkPages,
          })
        }
        loadSearchSuggestions={profile ? loadSuggestions : undefined}
        onAsk={(text) => {
          const store = useComposerDraftStore.getState();
          store.setPrompt(
            threadRef,
            appendAskText(store.getComposerDraft(threadRef)?.prompt ?? "", text),
          );
          dispatchSnapShotComposerFocus();
        }}
        renderPageIcon={(pageUrl) => (
          <PreviewFaviconIcon
            threadRef={threadRef}
            url={pageUrl}
            label={URL.canParse(pageUrl) ? new URL(pageUrl).hostname : pageUrl}
            className="size-4"
          />
        )}
        error={addressLine}
        onEdit={() => {
          setAddressError(null);
          if (refusal) setHiddenRefusal(refusal.sequence);
        }}
        addressActions={
          page ? (
            <BookmarkStar
              url={page.url}
              title={page.title}
              open={bookmarkEditorOpen}
              onOpenChange={setBookmarkEditorOpen}
            />
          ) : null
        }
        onOpenInBrowser={
          tabId
            ? () => {
                if (url)
                  void ensureLocalApi()
                    .shell.openExternal(url)
                    .catch(() => undefined);
              }
            : undefined
        }
        onPickElement={tabId ? () => undefined : undefined}
        pickDisabled
        pickDisabledReason={`Annotate on ${machine}, where this page runs`}
        leadingActions={
          profile && profile.id !== browserDefaults.profileId ? (
            <Tooltip>
              <TooltipTrigger render={<Badge variant="outline" className="max-w-28 shrink-0" />}>
                <span className="truncate">{profileName}</span>
              </TooltipTrigger>
              <TooltipPopup side="top">{profileName}</TooltipPopup>
            </Tooltip>
          ) : null
        }
        trailingActions={
          <PreviewMoreMenu
            shared={{
              onHardReload:
                connected && !showEmptyState
                  ? () => navigate({ kind: "reload", ignoreCache: true })
                  : undefined,
            }}
            environmentId={threadRef.environmentId}
            profileId={profileId}
            profileName={profile?.name}
            tabId={tabId}
            hasWebContents={false}
            zoomFactor={1}
            colorScheme="system"
            viewport={viewport}
            onSelectDeviceSize={selectDeviceSize}
            nativePictureInPicture={false}
            onNativePictureInPicture={() => undefined}
            onCapture={saveScreenshot}
            captureDisabled={!pageShown || !hasPicture || isUnreachable}
            recording={false}
            onFloat={toggleFloating}
            floating={miniPlayerTabId !== null && miniPlayerTabId === tabId}
            floatDisabled={!pageShown || isUnreachable}
            onBookmarkPage={page ? bookmarkPage : undefined}
            onOpenBookmarks={openBookmarks}
          />
        }
      />

      {/* Only when the browser fills the window. */}
      <div className="hidden in-data-[preview-panel-maximized=true]:block">
        <BookmarksBar threadRef={threadRef} onOpenUrl={(next) => void submitAddress(next)} />
      </div>

      <div ref={areaRef} className="relative min-h-0 flex-1 overflow-hidden">
        {pageShown && state && visible ? (
          <SharedBrowserSurface
            key={tabId}
            client={client}
            state={state}
            tabId={tabId}
            viewportKey={viewportKey}
            viewport={viewport}
            canvasRef={canvasRef}
          />
        ) : null}
        {showEmptyState && viewport._tag !== "fill" ? (
          <NewTabDeviceFrame
            viewport={viewport}
            aspectRatio={newTabAspectRatio}
            onAspectRatioChange={setNewTabAspectRatio}
            onChange={(next) => commitBrowserViewportChange(viewportKey, next)}
          >
            {emptyState}
          </NewTabDeviceFrame>
        ) : showEmptyState ? (
          emptyState
        ) : null}
        {navStatus._tag === "LoadFailed" ? (
          <div className="absolute inset-0 z-10 bg-background">
            <PreviewUnreachable
              url={navStatus.url}
              description={navStatus.description}
              code={navStatus.code}
              environmentId={threadRef.environmentId}
              threadProjectId={projectId ?? null}
              onReload={reload}
              onSearch={(query) => void openUrl(browserSearchUrl(query, searchEngine))}
              onRunScript={onRunScript}
            />
          </div>
        ) : null}
        {connected && prompts.length > 0 ? (
          <div className="pointer-events-none absolute inset-x-0 top-12 z-40 flex justify-center px-4">
            {prompts.slice(0, 1).map((prompt) => (
              <SharedBrowserPromptCard
                key={prompt.promptId}
                client={client!}
                prompt={prompt}
                answeredBy={other}
              />
            ))}
          </div>
        ) : null}
        {client && downloads.length > 0 ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-4 z-40 flex flex-col items-center gap-2 px-4">
            {downloads.map((download) => (
              <SharedBrowserDownloadCard
                key={download.transferId}
                client={client}
                download={download}
              />
            ))}
          </div>
        ) : null}
        {note || (state?.connection.kind === "reconnecting" && !status) ? (
          <div
            className={cn(
              "pointer-events-none absolute left-3 z-40 flex items-center gap-2 rounded-full border border-border/70 bg-background/90 px-2.5 py-1 text-[0.6875rem] font-medium shadow-sm backdrop-blur",
              // Below the line that says to use its button.
              addressLine ? "top-12" : "top-3",
            )}
          >
            <span role="status">{note ? note.text : `Reconnecting to ${machine}`}</span>
            {note?.action && client && tabId ? (
              <Button
                variant="ghost"
                size="xs"
                type="button"
                className="pointer-events-auto -my-1 -mr-2 rounded-full"
                onClick={() =>
                  note.action === "take-control"
                    ? client.takeControl(tabId)
                    : client.letAgentContinue(tabId)
                }
              >
                {note.action === "take-control" ? "Take control" : "Let agent continue"}
              </Button>
            ) : null}
          </div>
        ) : null}
        {status ? (
          <div className="absolute inset-0 z-50 bg-background">
            <SharedBrowserStatus
              heading={status.heading}
              detail={status.detail}
              busy={status.busy}
              // The first attempt has nothing to try again yet.
              onRetry={
                state && state.connection.kind !== "connecting"
                  ? () => client?.retryNow()
                  : undefined
              }
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
