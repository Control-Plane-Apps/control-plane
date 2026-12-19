import { Path, Svg } from "react-native-svg";
import { withUniwind } from "uniwind";

/**
 * The ChatGPT look icon set (design Icons.dc.html, 2026-12-18): 24 unit
 * outlines, round caps and joins, 1.3 pen at 24px. Web exports the same
 * paths from apps/web/src/icons.tsx under matching names, so both clients
 * draw the same glyph. Use this where the design shows one of these glyphs;
 * AppSymbol stays for platform symbols that are not part of the set.
 */
export const APP_GLYPH_PATHS = {
  "agent-messages":
    "M15.25 9.75a5.5 5.5 0 1 1-2.45 10.43l-2.95.67.7-2.75a5.5 5.5 0 0 1 4.7-8.35ZM7.2 14.85l-3.7.9 1-3.5a6 6 0 1 1 10.9-5",
  questions: "M5 17.5A9 8.6 0 1 1 9 20L3.5 21Z",
  read: "M2 12Q6 5 12 5T22 12Q18 19 12 19T2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z",
  edit: "M12 4H7Q3.5 4 3.5 7.5V17Q3.5 20.5 7 20.5H16.5Q20 20.5 20 17V12M9 15 10 11.5 18 3.5Q19 2.5 20.5 4T21 6.5L13 14Z",
  commands: "M4 5.5 9.6 11Q10.6 12 9.6 13L4 18.5M12.5 18.5H20.5",
  search: "M17 10.5a6.75 6.75 0 1 1-13.5 0 6.75 6.75 0 1 1 13.5 0ZM15.2 15.4 20.5 20.7",
  web: "M21.25 12a9.25 9.25 0 1 1-18.5 0 9.25 9.25 0 1 1 18.5 0Z M3 12H21M12 2.75C6.5 6 6.5 18 12 21.25 17.5 18 17.5 6 12 2.75Z",
  browser:
    "M8.5 19H7.2C4.4 19 3 17.5 3 14.6V7.4C3 4.5 4.5 3 7.4 3h8.2C18.5 3 20 4.5 20 7.4v2.4M11.2 7.2h4.3M12.4 11.4l7.5 2.6-3.4 1.6-1.5 3.6z",
  tools: "M9 3.5v4M15 3.5v4M6.5 7.5h11v3a5.5 5.5 0 0 1-11 0ZM12 16v4.5",
  "fast-mode": "M14 2 4 14H11L10 22 20 10H13Z",
  "pull-request":
    "M6 7V17M8 5a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM8 19a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM20 19a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM18 17V9Q18 5 14 5H11",
  phone:
    "M5.5 6Q5.5 2.5 9 2.5H15Q18.5 2.5 18.5 6V18Q18.5 21.5 15 21.5H9Q5.5 21.5 5.5 18ZM10.5 18H13.5",
  computer: "M3 7Q3 4 6 4H18Q21 4 21 7V14Q21 17 18 17H6Q3 17 3 14ZM12 17V20.5M8 20.5H16",
  "picked-element": "M9 9 21 13 16 15 14 21ZM3 3 5 5M10 2V5M2 10H5M15 5 17 3M3 17 5 15",
  annotation: "M9 13 18 3Q21 2 21 5L12 16ZM9 13Q5 12 5 16L3 21Q12 21 12 16",
  problem: "M21.25 12a9.25 9.25 0 1 1-18.5 0 9.25 9.25 0 1 1 18.5 0Z M12 7.5V13M12 16.5v.15",
  schedule: "M21.25 12a9.25 9.25 0 1 1-18.5 0 9.25 9.25 0 1 1 18.5 0ZM12 6.5V12L16 14.5",
  copy: "M8 11Q8 8 11 8H17.5Q20.5 8 20.5 11V17.5Q20.5 20.5 17.5 20.5H11Q8 20.5 8 17.5ZM4 15Q3.5 14.4 3.5 13V6.5Q3.5 3.5 6.5 3.5H13Q14.5 3.5 15 4",
  reply: "M10 5 3 11 10 17V13Q18 13 21 19 21 8.5 10 8.5Z",
  undo: "M3 5V12H10M3 12Q6 7 12 7 20 7 21 18",
  "provider-switched": "M3 8H21L16 3M21 16H3L8 21",
  compacted: "M3.5 20.5 10 14M4 14H10V20M20.5 3.5 14 10M20 10H14V4",
  download:
    "M12 3V15M7.5 10.5 12 15 16.5 10.5M3.5 15.5V17Q3.5 20.5 7 20.5H17Q20.5 20.5 20.5 17V15.5",
  file: "M5 6Q5 2.5 8.5 2.5H14L19.5 8V18Q19.5 21.5 16 21.5H8.5Q5 21.5 5 18ZM14 3V6Q14 8 16 8H19",
  diff: "M5 6Q5 2.5 8.5 2.5H14L19.5 8V18Q19.5 21.5 16 21.5H8.5Q5 21.5 5 18ZM14 3V6Q14 8 16 8H19M8.5 10H12.5M10.5 8V12M11.5 16H16",
  status: "M3 7 4.8 8.8 8 5.5M3 16 4.8 17.8 8 14.5M12 7H21M12 16H21",
  tasks: "M3 7 4.8 8.8 8 5.5M3 14H8V19H3ZM12 7H21M12 16.5H21",
  memory: "M12 3.75l8.5 4.5L12 12.75l-8.5-4.5ZM3.5 12.25l8.5 4.5 8.5-4.5M3.5 16.25l8.5 4.5 8.5-4.5",
  settings:
    "M9.5 4 10 2.5H14L14.5 4Q15 6 17 5.5L19 5 21 8.5 19.6 10Q18 12 19.6 14L21 15.5 19 19 17 18.5Q15 18 14.5 20L14 21.5H10L9.5 20Q9 18 7 18.5L5 19 3 15.5 4.4 14Q6 12 4.4 10L3 8.5 5 5 7 5.5Q9 6 9.5 4ZM15.3 12a3.3 3.3 0 1 1-6.6 0 3.3 3.3 0 1 1 6.6 0Z",
  add: "M4 12H20M12 4V20",
  send: "M12 20.5V4M5 11 12 4 19 11",
  done: "M4.5 12.2 9 16.7 19.5 6.7",
  close: "M5.8 5.8 18.2 18.2M18.2 5.8 5.8 18.2",
  refresh: "M20 5V10H15M4 19V14H9M19.5 10A8 8 0 0 0 5.5 7.5M4.5 14A8 8 0 0 0 18.5 16.5",
  "side-panel": "M3 8Q3 4 7 4H17Q21 4 21 8V16.5Q21 20.5 17 20.5H7Q3 20.5 3 16.5ZM14.7 4V20.5",
  "composer-options":
    "M3 5H7M11 5H21M3 12H14M18 12H21M3 19H7M11 19H21M11 5a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM18 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM11 19a2 2 0 1 1-4 0 2 2 0 1 1 4 0Z",
  /** Main screen Accounts tile (icons/panel/accounts.svg): an open ring and a small one. */
  accounts: "M19.16 9.78A7.5 7.5 0 1 1 14.22 4.84M19.8 6.7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Z",
} as const;

export type AppGlyphName = keyof typeof APP_GLYPH_PATHS;

export type AppGlyphProps = {
  readonly name: AppGlyphName;
  /** Rendered width and height in points. Defaults to 24. */
  readonly size?: number;
  readonly color?: string;
  /** Stroke in 24 unit space. Defaults to a 1.3pt visible pen at any size. */
  readonly strokeWidth?: number;
  readonly accessibilityLabel?: string;
};

function AppGlyphView({
  name,
  size = 24,
  color = "#000000",
  strokeWidth,
  accessibilityLabel,
}: AppGlyphProps) {
  // Keep the visible pen at 1.3pt: 1.3 units at 24, 1.84 at 17, as drawn.
  const pen = strokeWidth ?? Math.max(1.3, (1.3 * 24) / size);
  return (
    <Svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      accessible={accessibilityLabel !== undefined}
      accessibilityLabel={accessibilityLabel}
    >
      <Path
        d={APP_GLYPH_PATHS[name]}
        stroke={color}
        strokeWidth={pen}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}

/** Accepts `colorClassName="accent-foreground-muted"` like other Uniwind wrapped views. */
export const AppGlyph = withUniwind(AppGlyphView, {
  color: { fromClassName: "colorClassName", styleProperty: "accentColor" },
});
