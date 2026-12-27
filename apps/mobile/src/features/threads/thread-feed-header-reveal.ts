import type { EnvironmentConnectionPhase } from "@cp/client-runtime/connection";
import type { EnvironmentThreadStatus } from "@cp/client-runtime/state/threads";

import type { ChatLoadingLinesVariant } from "../connection/chatLoadingPresentation";
import type { ThreadContentPresentation } from "./threadContentPresentation";

/**
 * LegendList can report onLoad before UIKit displays its end offset. Keep
 * measuring the overview, but never reveal it on a clock. An overflowing
 * conversation needs a native end landing as well as rows. A deliberate
 * scroll must always let the reader reach the overview.
 */
export function threadFeedHeaderVisible(input: {
  readonly empty: boolean;
  readonly awaitingSync: boolean;
  readonly loaded: boolean;
  readonly fits: boolean;
  readonly landed: boolean;
  readonly userScroll: boolean;
}): boolean {
  if (input.userScroll) return true;
  if (input.empty) return !input.awaitingSync;
  return input.loaded && (input.fits || input.landed);
}

/**
 * An empty feed waits for sync only when nothing is saved. The Assistant can
 * have a saved conversation and still show no rows: its window holds only
 * hidden agent reports, or its home covers the chat. Sync has no time limit,
 * so waiting there leaves the reader on loading lines.
 */
export function awaitsEmptyFeedSync(input: {
  readonly syncStatus: EnvironmentThreadStatus | undefined;
  readonly connection: EnvironmentConnectionPhase;
  readonly savedAssistantChat: boolean;
}): boolean {
  return (
    !input.savedAssistantChat &&
    input.syncStatus === "synchronizing" &&
    (input.connection === "connected" ||
      input.connection === "connecting" ||
      input.connection === "reconnecting")
  );
}

/**
 * Covers the feed with fill loading lines whenever nothing visible is painted
 * yet: uncached loads, non-empty mounts while LegendList holds readyToRender
 * at opacity 0 before onLoad, and cached empty feeds whose listHeader is still
 * hidden while awaiting sync. Dismisses immediately on onLoad for non-empty
 * feeds even when an above-the-fold listHeader stays hidden.
 */
export function shouldShowThreadFeedFillSkeleton(input: {
  readonly loadingLines: ChatLoadingLinesVariant | null;
  readonly contentKind: ThreadContentPresentation["kind"];
  readonly presentedFeedLength: number;
  readonly listLoaded: boolean;
  readonly hasListHeader: boolean;
  readonly listHeaderVisible: boolean;
}): boolean {
  if (input.loadingLines === "fill") return true;
  if (input.contentKind !== "ready") return false;
  if (input.presentedFeedLength > 0) return !input.listLoaded;
  return input.hasListHeader && !input.listHeaderVisible;
}

export function nativeEndVisible(event: {
  readonly contentSize: { readonly height: number };
  readonly layoutMeasurement: { readonly height: number };
  readonly contentOffset: { readonly y: number };
}): boolean {
  const height = event.layoutMeasurement.height;
  // Ignore initial zero-size and origin events. A composer inset can make
  // the list scroll even when the raw content is shorter than the viewport.
  return (
    height > 0 &&
    event.contentSize.height > 0 &&
    event.contentOffset.y > 0 &&
    event.contentOffset.y + height >= event.contentSize.height - 1
  );
}
