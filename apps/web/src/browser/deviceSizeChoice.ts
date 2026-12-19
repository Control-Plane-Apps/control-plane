import type { PreviewViewportSetting } from "@t3tools/contracts";
import {
  PREVIEW_VIEWPORT_PRESETS,
  resolvePreviewViewport,
  type PreviewViewportPreset,
} from "@t3tools/shared/previewViewport";

/** Menu value for "fill the panel": no device size. */
export const DEVICE_SIZE_OFF = "off";
/** Menu value for a freely resizable viewport. */
export const DEVICE_SIZE_RESPONSIVE = "responsive";

export interface DeviceSizeGroup {
  readonly label: string;
  readonly presets: ReadonlyArray<PreviewViewportPreset>;
}

/** Presets grouped for the "..." menu: phones first, then tablets and the rest. */
export const DEVICE_SIZE_GROUPS: ReadonlyArray<DeviceSizeGroup> = [
  { label: "Phones", presets: PREVIEW_VIEWPORT_PRESETS.filter((p) => p.category === "Phone") },
  { label: "Tablets", presets: PREVIEW_VIEWPORT_PRESETS.filter((p) => p.category !== "Phone") },
].filter((group) => group.presets.length > 0);

/** The menu value that matches a tab's current viewport. */
export function deviceSizeChoiceValue(viewport: PreviewViewportSetting): string {
  if (viewport._tag === "fill") return DEVICE_SIZE_OFF;
  if (
    viewport._tag === "preset" &&
    PREVIEW_VIEWPORT_PRESETS.some((preset) => preset.id === viewport.presetId)
  ) {
    return viewport.presetId;
  }
  return DEVICE_SIZE_RESPONSIVE;
}

/** Short label for the current choice, shown beside "Device size" in the menu. */
export function deviceSizeChoiceLabel(viewport: PreviewViewportSetting): string {
  const value = deviceSizeChoiceValue(viewport);
  if (value === DEVICE_SIZE_OFF) return "Off";
  if (value === DEVICE_SIZE_RESPONSIVE) return "Responsive";
  return PREVIEW_VIEWPORT_PRESETS.find((preset) => preset.id === value)?.label ?? "Responsive";
}

/**
 * The viewport a menu choice switches to, or null when it changes nothing.
 * `responsive` is the size to use when turning Responsive on from fill.
 */
export function viewportForDeviceSizeChoice(
  value: string,
  current: PreviewViewportSetting,
  responsive: () => PreviewViewportSetting,
): PreviewViewportSetting | null {
  if (value === deviceSizeChoiceValue(current)) return null;
  if (value === DEVICE_SIZE_OFF) return { _tag: "fill" };
  if (value === DEVICE_SIZE_RESPONSIVE) {
    if (current._tag !== "fill") {
      return { _tag: "freeform", width: current.width, height: current.height };
    }
    const next = responsive();
    return next._tag === "fill"
      ? null
      : { _tag: "freeform", width: next.width, height: next.height };
  }
  const preset = PREVIEW_VIEWPORT_PRESETS.find((candidate) => candidate.id === value);
  if (!preset) return null;
  // A device opens in its own orientation, rotated only if the current device is rotated.
  const currentPreset =
    current._tag === "preset"
      ? PREVIEW_VIEWPORT_PRESETS.find((candidate) => candidate.id === current.presetId)
      : undefined;
  const rotated =
    current._tag === "preset" &&
    currentPreset !== undefined &&
    current.width > current.height !== currentPreset.width > currentPreset.height;
  const nativeLandscape = preset.width > preset.height;
  return resolvePreviewViewport({
    mode: "preset",
    preset: preset.id,
    orientation: nativeLandscape !== rotated ? "landscape" : "portrait",
  });
}
