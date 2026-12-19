export const MOBILE_TYPOGRAPHY = {
  micro: { fontSize: 11, lineHeight: 14 },
  caption: { fontSize: 12, lineHeight: 16 },
  label: { fontSize: 13, lineHeight: 17 },
  footnote: { fontSize: 14, lineHeight: 19 },
  body: { fontSize: 16, lineHeight: 25 },
  headline: { fontSize: 18, lineHeight: 23 },
  title: { fontSize: 21, lineHeight: 28 },
  largeTitle: { fontSize: 26, lineHeight: 32 },
  display: { fontSize: 30, lineHeight: 36 },
  // ChatGPT look phone scale (Type.dc.html). Mirrors the text-message,
  // text-title, text-detail and text-greeting classes in global.css.
  message: { fontSize: 17, lineHeight: 25 },
  chatTitle: { fontSize: 17, lineHeight: 23, fontWeight: "600" },
  row: { fontSize: 17, lineHeight: 23 },
  detail: { fontSize: 15, lineHeight: 20 },
  greeting: { fontSize: 20, lineHeight: 28 },
} as const;

/** Phone geometry from the ChatGPT look design. */
export const MOBILE_RADII = {
  row: 9,
  control: 22,
  bubble: 22,
  composer: 24,
  card: 28,
  sheet: 38,
} as const;

/** Raised card shadow (light 0 6 24 / 6%, dark 0 6 24 / 40%). */
export const MOBILE_CARD_SHADOW = {
  shadowOffset: { width: 0, height: 6 },
  shadowRadius: 12,
  light: { shadowColor: "#000000", shadowOpacity: 0.06 },
  dark: { shadowColor: "#000000", shadowOpacity: 0.4 },
} as const;

/** Shared geometry for dense, horizontally scrolling code surfaces. */
export const MOBILE_CODE_SURFACE = {
  rowHeight: 22,
  gutterWidth: 46,
  codePadding: 7,
  textVerticalInset: 2,
  fontSize: MOBILE_TYPOGRAPHY.caption.fontSize,
  lineNumberFontSize: MOBILE_TYPOGRAPHY.micro.fontSize,
} as const;
