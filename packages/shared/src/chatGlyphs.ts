/**
 * The ChatGPT look glyphs (design `Icons.dc.html` and the side panel and
 * browser boards, 2026-12-18), shared by web and mobile so both clients draw
 * the same outline from one copy.
 *
 * Every path is a 24 unit outline with round caps and joins, drawn with
 * `fill="none"` and `stroke="currentColor"`. The design keeps the visible pen
 * at about 1.3px on desktop whatever the size (1.30 units at 24, 1.84 at 17,
 * 1.95 at 16) and draws phone chat rows at 18pt with a 1.47 unit pen (1.1pt).
 * Use {@link glyphStrokeWidth} to turn a visible pen into a stroke width.
 */

/** The 36 glyph set from the Icons board ("The set"), keyed by design name. */
export const CHAT_GLYPH_PATHS = {
  add: "M4 12H20M12 4V20",
  "agent-messages":
    "M15.25 9.75a5.5 5.5 0 1 1-2.45 10.43l-2.95.67.7-2.75a5.5 5.5 0 0 1 4.7-8.35ZM7.2 14.85l-3.7.9 1-3.5a6 6 0 1 1 10.9-5",
  annotation: "M9 13 18 3Q21 2 21 5L12 16ZM9 13Q5 12 5 16L3 21Q12 21 12 16",
  browser:
    "M8.5 19H7.2C4.4 19 3 17.5 3 14.6V7.4C3 4.5 4.5 3 7.4 3h8.2C18.5 3 20 4.5 20 7.4v2.4M11.2 7.2h4.3M12.4 11.4l7.5 2.6-3.4 1.6-1.5 3.6z",
  close: "M5.8 5.8 18.2 18.2M18.2 5.8 5.8 18.2",
  commands: "M4 5.5 9.6 11Q10.6 12 9.6 13L4 18.5M12.5 18.5H20.5",
  compacted: "M3.5 20.5 10 14M4 14H10V20M20.5 3.5 14 10M20 10H14V4",
  "composer-options":
    "M3 5H7M11 5H21M3 12H14M18 12H21M3 19H7M11 19H21M11 5a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM18 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM11 19a2 2 0 1 1-4 0 2 2 0 1 1 4 0Z",
  computer: "M3 7Q3 4 6 4H18Q21 4 21 7V14Q21 17 18 17H6Q3 17 3 14ZM12 17V20.5M8 20.5H16",
  copy: "M8 11Q8 8 11 8H17.5Q20.5 8 20.5 11V17.5Q20.5 20.5 17.5 20.5H11Q8 20.5 8 17.5ZM4 15Q3.5 14.4 3.5 13V6.5Q3.5 3.5 6.5 3.5H13Q14.5 3.5 15 4",
  diff: "M5 6Q5 2.5 8.5 2.5H14L19.5 8V18Q19.5 21.5 16 21.5H8.5Q5 21.5 5 18ZM14 3V6Q14 8 16 8H19M8.5 10H12.5M10.5 8V12M11.5 16H16",
  done: "M4.5 12.2 9 16.7 19.5 6.7",
  download:
    "M12 3V15M7.5 10.5 12 15 16.5 10.5M3.5 15.5V17Q3.5 20.5 7 20.5H17Q20.5 20.5 20.5 17V15.5",
  edit: "M12 4H7Q3.5 4 3.5 7.5V17Q3.5 20.5 7 20.5H16.5Q20 20.5 20 17V12M9 15 10 11.5 18 3.5Q19 2.5 20.5 4T21 6.5L13 14Z",
  "fast-mode": "M14 2 4 14H11L10 22 20 10H13Z",
  file: "M5 6Q5 2.5 8.5 2.5H14L19.5 8V18Q19.5 21.5 16 21.5H8.5Q5 21.5 5 18ZM14 3V6Q14 8 16 8H19",
  memory: "M12 3.75l8.5 4.5L12 12.75l-8.5-4.5ZM3.5 12.25l8.5 4.5 8.5-4.5M3.5 16.25l8.5 4.5 8.5-4.5",
  phone:
    "M5.5 6Q5.5 2.5 9 2.5H15Q18.5 2.5 18.5 6V18Q18.5 21.5 15 21.5H9Q5.5 21.5 5.5 18ZM10.5 18H13.5",
  "picked-element": "M9 9 21 13 16 15 14 21ZM3 3 5 5M10 2V5M2 10H5M15 5 17 3M3 17 5 15",
  problem: "M21.25 12a9.25 9.25 0 1 1-18.5 0 9.25 9.25 0 1 1 18.5 0Z M12 7.5V13M12 16.5v.15",
  "provider-switched": "M3 8H21L16 3M21 16H3L8 21",
  "pull-request":
    "M6 7V17M8 5a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM8 19a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM20 19a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM18 17V9Q18 5 14 5H11",
  questions: "M5 17.5A9 8.6 0 1 1 9 20L3.5 21Z",
  read: "M2 12Q6 5 12 5T22 12Q18 19 12 19T2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z",
  refresh: "M20 5V10H15M4 19V14H9M19.5 10A8 8 0 0 0 5.5 7.5M4.5 14A8 8 0 0 0 18.5 16.5",
  reply: "M10 5 3 11 10 17V13Q18 13 21 19 21 8.5 10 8.5Z",
  schedule: "M21.25 12a9.25 9.25 0 1 1-18.5 0 9.25 9.25 0 1 1 18.5 0ZM12 6.5V12L16 14.5",
  search: "M17 10.5a6.75 6.75 0 1 1-13.5 0 6.75 6.75 0 1 1 13.5 0ZM15.2 15.4 20.5 20.7",
  send: "M12 20.5V4M5 11 12 4 19 11",
  settings:
    "M9.5 4 10 2.5H14L14.5 4Q15 6 17 5.5L19 5 21 8.5 19.6 10Q18 12 19.6 14L21 15.5 19 19 17 18.5Q15 18 14.5 20L14 21.5H10L9.5 20Q9 18 7 18.5L5 19 3 15.5 4.4 14Q6 12 4.4 10L3 8.5 5 5 7 5.5Q9 6 9.5 4ZM15.3 12a3.3 3.3 0 1 1-6.6 0 3.3 3.3 0 1 1 6.6 0Z",
  "side-panel": "M3 8Q3 4 7 4H17Q21 4 21 8V16.5Q21 20.5 17 20.5H7Q3 20.5 3 16.5ZM14.7 4V20.5",
  status: "M3 7 4.8 8.8 8 5.5M3 16 4.8 17.8 8 14.5M12 7H21M12 16H21",
  tasks: "M3 7 4.8 8.8 8 5.5M3 14H8V19H3ZM12 7H21M12 16.5H21",
  tools: "M9 3.5v4M15 3.5v4M6.5 7.5h11v3a5.5 5.5 0 0 1-11 0ZM12 16v4.5",
  undo: "M3 5V12H10M3 12Q6 7 12 7 20 7 21 18",
  web: "M21.25 12a9.25 9.25 0 1 1-18.5 0 9.25 9.25 0 1 1 18.5 0Z M3 12H21M12 2.75C6.5 6 6.5 18 12 21.25 17.5 18 17.5 6 12 2.75Z",
} as const;

export type ChatGlyphName = keyof typeof CHAT_GLYPH_PATHS;

/**
 * Glyphs the side panel tabs, browser and Accounts tile boards draw that are
 * not in the 36 glyph set. Pull request, Diff (Changes), Schedules, Status,
 * Search, Download, Add, Close, Send, Settings, Side panel and Tasks reuse
 * {@link CHAT_GLYPH_PATHS}. The panel keeps the Bot (Subagents) and Brain
 * (Memory); those stay with the panel owners.
 */
export const PANEL_GLYPH_PATHS = {
  accounts: "M19.16 9.78A7.5 7.5 0 1 1 14.22 4.84M19.8 6.7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Z",
  back: "M20.5 12H4M11 5 4 12 11 19",
  "browser-settings":
    "M3 7H13M18 7H21M3 17H6M11 17H21M18 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0ZM11 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Z",
  "chevron-down": "M5.8 9 11 14.2Q12 15.2 13 14.2L18.2 9",
  "chevron-right": "M9 5.8 14.2 11Q15.2 12 14.2 13L9 18.2",
  comment:
    "M3 8Q3 4 7 4H17Q21 4 21 8V14Q21 18 17 18H10L5 21Q4 21.5 4 20V16.7Q3 15.8 3 14ZM12 8V14M9 11H15",
  "developer-tools": "M7 6 2 12 7 18M17 6 22 12 17 18M14 3 10 21",
  device: "M7 5.5Q7 2.5 10 2.5H14Q17 2.5 17 5.5V18.5Q17 21.5 14 21.5H10Q7 21.5 7 18.5ZM11 18.5H13",
  favorite: "M12 2.8 15 9 21.5 9.7 16.7 14.4 17.8 21 12 17.8 6.2 21 7.3 14.4 2.5 9.7 9 9Z",
  files: "M8 6Q8 3 11 3H16L21 8V14Q21 17 18 17H11Q8 17 8 14ZM4 8V18Q4 21 7 21H16",
  float: "M3 8Q3 4 7 4H17Q21 4 21 8V16.5Q21 20.5 17 20.5H7Q3 20.5 3 16.5ZM12 11H18V16.5H12Z",
  forward: "M3.5 12H20M13 5 20 12 13 19",
  "full-view": "M3.5 20.5 10 14M3.5 14.5V20.5H9.5M20.5 3.5 14 10M20.5 9.5V3.5H14.5",
  globe:
    "M21.25 12a9.25 9.25 0 1 1-18.5 0 9.25 9.25 0 1 1 18.5 0ZM3 12H21M12 2.75C6.5 6 6.5 18 12 21.25 17.5 18 17.5 6 12 2.75Z",
  history: "M3 4V10H9M3.5 10A8.6 8.6 0 1 1 5 17M12 7.5V12L15.5 14",
  more: "M5 12h.45M11.8 12h.45M18.6 12h.45",
  "open-external":
    "M10.5 4H7Q3.5 4 3.5 7.5V17Q3.5 20.5 7 20.5H16.5Q20 20.5 20 17V13.5M13.5 3.5H20.5V10.5M20 4 10.5 13.5",
  "password-manager":
    "M14.5 9.5a5 5 0 1 1-10 0 5 5 0 0 1 10 0ZM13 13 20.5 20.5M17 17 19.5 14.5M9.5 9.5h.1",
  reload: "M20 5V10H15M19.5 10A8 8 0 1 0 20 13.5",
  screenshot:
    "M3 10Q3 7 6 7H7L9 4H15L17 7H18Q21 7 21 10V17Q21 20 18 20H6Q3 20 3 17ZM15.5 13a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0Z",
  "sidebar-left": "M3 8Q3 4 7 4H17Q21 4 21 8V16.5Q21 20.5 17 20.5H7Q3 20.5 3 16.5ZM9.3 4V20.5",
  terminal:
    "M3 8Q3 4 7 4H17Q21 4 21 8V16.5Q21 20.5 17 20.5H7Q3 20.5 3 16.5ZM7 8.5 10.5 12 7 15.5M13 15.5H17",
} as const;

export type PanelGlyphName = keyof typeof PANEL_GLYPH_PATHS;

/** Every design glyph, chat set first. Names do not overlap. */
export const DESIGN_GLYPH_PATHS = { ...CHAT_GLYPH_PATHS, ...PANEL_GLYPH_PATHS } as const;

export type DesignGlyphName = keyof typeof DESIGN_GLYPH_PATHS;

/** Visible pen of phone chat rows (Phone-Coordinator: 1.47 units at 18pt). */
export const PHONE_CHAT_ROW_GLYPH_PEN = 1.1;

/** Size of the glyph in phone chat rows, in points. */
export const PHONE_CHAT_ROW_GLYPH_SIZE = 18;

/**
 * Stroke width in 24 unit space that renders a `pen` wide line when the
 * glyph is drawn `size` wide. `glyphStrokeWidth(18, 1.1)` is about 1.47.
 */
export function glyphStrokeWidth(size: number, pen: number): number {
  return (pen * 24) / size;
}

export const QUIET_GLYPH_PATHS = {
  shield: "M12 2.5Q16 5 20 5.5V11Q20 18 12 21.5 4 18 4 11V5.5Q8 5 12 2.5Z",
  pause: "M21.25 12a9.25 9.25 0 1 1-18.5 0 9.25 9.25 0 1 1 18.5 0ZM9.5 8.5V15.5M14.5 8.5V15.5",
} as const;
