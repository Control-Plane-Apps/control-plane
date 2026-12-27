import type { DesktopPreviewHostedTab, PreviewViewportSetting } from "@cp/contracts";
import { create } from "zustand";

type HostedTabs = Readonly<Record<string, DesktopPreviewHostedTab>>;

/** Tabs that people watch from another device, by runtime tab id. */
export const useHostedTabs = create<{ readonly byTabId: HostedTabs }>()(() => ({ byTabId: {} }));

export const setHostedTabs = (tabs: ReadonlyArray<DesktopPreviewHostedTab>): void =>
  useHostedTabs.setState({ byTabId: Object.fromEntries(tabs.map((tab) => [tab.tabId, tab])) });

/**
 * The size a tab renders at while it is watched. A fixed size chosen for the
 * tab wins over the space the person in control has.
 */
export const resolveHostedViewport = (
  hosted: DesktopPreviewHostedTab | undefined,
  savedViewport: PreviewViewportSetting,
  viewport: PreviewViewportSetting,
): PreviewViewportSetting =>
  hosted?.size && savedViewport._tag === "fill"
    ? { _tag: "freeform", width: hosted.size.width, height: hosted.size.height }
    : viewport;

export const useHostedViewport = (
  runtimeTabId: string,
  savedViewport: PreviewViewportSetting,
  viewport: PreviewViewportSetting,
): PreviewViewportSetting => {
  const hosted = useHostedTabs((state) => state.byTabId[runtimeTabId]);
  return resolveHostedViewport(hosted, savedViewport, viewport);
};

/** Chromium paints an embedded page 30% beyond the part inside the window. */
const PAINTED_BEYOND_WINDOW = 1.25;

/**
 * How much a watched page has to shrink on this screen so that all of it is
 * painted. Pictures of a larger page would repeat parts of it.
 */
export const hostedPaintScale = (
  size: { readonly width: number; readonly height: number },
  window: { readonly width: number; readonly height: number },
): number =>
  Math.min(
    1,
    (window.width * PAINTED_BEYOND_WINDOW) / size.width,
    (window.height * PAINTED_BEYOND_WINDOW) / size.height,
  );
