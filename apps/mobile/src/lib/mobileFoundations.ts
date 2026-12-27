import { MOBILE_TYPOGRAPHY } from "./typography";

export const mobileMetrics = {
  rowHeight: 52,
  rowFontSize: MOBILE_TYPOGRAPHY.body.fontSize,
  messageFontSize: MOBILE_TYPOGRAPHY.message.fontSize,
  messageLineHeight: MOBILE_TYPOGRAPHY.message.lineHeight,
  /** Round header buttons and pill buttons (ChatGPT look). */
  controlSize: 44,
  titleFontSize: MOBILE_TYPOGRAPHY.display.fontSize,
} as const;

// ChatGPT look phone geometry (design 2026-12-18), mirrored by MOBILE_RADII
// and the rounded-* classes in global.css.
export const mobileRadii = {
  row: 9,
  panel: 16,
  composer: 24,
  button: 999,
  control: 22,
  bubble: 22,
  card: 28,
  sheet: 38,
  chip: 6,
} as const;
