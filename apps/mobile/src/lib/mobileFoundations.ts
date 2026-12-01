import { MOBILE_TYPOGRAPHY } from "./typography";

export const mobileMetrics = {
  rowHeight: 52,
  rowFontSize: MOBILE_TYPOGRAPHY.body.fontSize,
  messageFontSize: MOBILE_TYPOGRAPHY.body.fontSize,
  messageLineHeight: MOBILE_TYPOGRAPHY.body.lineHeight,
  titleFontSize: MOBILE_TYPOGRAPHY.display.fontSize,
} as const;

export const mobileRadii = {
  row: 8,
  panel: 12,
  composer: 22,
  button: 999,
  bubble: 18,
  card: 16,
  chip: 6,
} as const;
