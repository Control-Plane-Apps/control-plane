import type { PreviewViewportSetting, PreviewViewportSize } from "@cp/contracts";

import type { SharedBrowserViewport } from "./client";

export interface PageBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly fillsPanel: boolean;
}

/**
 * Where the page goes in the panel. It is made smaller to fit, never larger.
 * In control the page is about to take the panel's size, so it stays in the
 * corner instead of jumping.
 */
export function pageBox(
  panel: PreviewViewportSize,
  page: PreviewViewportSize | null,
  inControl: boolean,
): PageBox {
  if (!page || panel.width === 0 || panel.height === 0) {
    return { x: 0, y: 0, ...panel, fillsPanel: true };
  }
  const scale = Math.min(1, panel.width / page.width, panel.height / page.height);
  const width = page.width * scale;
  const height = page.height * scale;
  return {
    x: inControl ? 0 : Math.round((panel.width - width) / 2),
    y: inControl ? 0 : Math.round((panel.height - height) / 2),
    width,
    height,
    fillsPanel: panel.width - width < 1 && panel.height - height < 1,
  };
}

const between = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** The page size to ask for: a picked device size, or the whole panel. */
export function viewportFor(
  panel: PreviewViewportSize,
  setting: PreviewViewportSetting,
  shownScale: number,
  pixelRatio = window.devicePixelRatio || 1,
): SharedBrowserViewport | null {
  if (panel.width === 0 || panel.height === 0) return null;
  const size = setting._tag === "fill" ? panel : setting;
  const scale = setting._tag === "fill" ? pixelRatio : pixelRatio * shownScale;
  return {
    width: between(Math.round(size.width), 1, 3840),
    height: between(Math.round(size.height), 1, 3840),
    scale: between(Math.round(scale * 100) / 100, 0.25, 4),
  };
}
