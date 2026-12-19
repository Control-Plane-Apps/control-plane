import { Path, Svg } from "react-native-svg";
import { withUniwind } from "uniwind";

/**
 * Settings-only glyphs from the Phone-Settings boards (24 unit outlines,
 * round caps and joins). Kept apart from APP_GLYPH_PATHS, which package B
 * owns, so the two can land in either order. Rows draw them at 23pt with a
 * 1.36 pen; the chevron at 16pt with a 2.4 pen.
 */
export const SETTINGS_GLYPH_PATHS = {
  account: "M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4.5 21Q5 14 12 14T19.5 21",
  environments: "M5 16V7Q5 4 8 4H16Q19 4 19 7V16M5 16H19L22 19Q22 20 20 20H4Q2 20 2 19Z",
  notifications:
    "M5.8 10Q5.8 4 12 4T18.2 10Q18.2 14 20 16 21 18 18 18H6Q3 18 4 16 5.8 14 5.8 10ZM10 21Q12 22 14 21M12 2V4",
  sync: "M20 10A8 8 0 0 0 5 8M20 5V10H15M4 14A8 8 0 0 0 19 16M4 19V14H9",
  schedule: "M21.25 12a9.25 9.25 0 1 1-18.5 0 9.25 9.25 0 1 1 18.5 0ZM12 6.5V12L16 14.5",
  appearance:
    "M12 3A9 9 0 0 0 12 21Q15 21 14 18T17 15Q21 15 21 11 20 3 12 3ZM7 13h.2M8 9h.2M12 7h.2M16 9h.2",
  keyboard:
    "M3 8Q3 4 7 4H17Q21 4 21 8V16.5Q21 20.5 17 20.5H7Q3 20.5 3 16.5ZM7 9h.1M12 9h.1M17 9h.1M7 12.5h.1M12 12.5h.1M17 12.5h.1M8 16H16",
  thread: "M3 8Q3 4 7 4H17Q21 4 21 8V14Q21 18 17 18H10L5 21Q4 21.5 4 20V16.7Q3 15.8 3 14Z",
  archive: "M3 4H21V8H3ZM5 8V17.5Q5 20.5 8 20.5H16Q19 20.5 19 17.5V8M10 12H14",
  "source-control":
    "M6 3V16M8.5 18.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0ZM20.5 5.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0ZM18 8Q18 13 12 13T6 16",
  "agent-behavior": "M3 5H21M3 12H18M3 19H14",
  chevron: "M9 5.8 14.2 11Q15.2 12 14.2 13L9 18.2",
  back: "M15 5.8 9.8 11Q8.8 12 9.8 13L15 18.2",
  check: "M4.5 12.2 9 16.7 19.5 6.7",
} as const;

export type SettingsGlyphName = keyof typeof SETTINGS_GLYPH_PATHS;

type SettingsGlyphProps = {
  readonly name: SettingsGlyphName;
  /** Rendered width and height in points. Defaults to 23, the row icon size. */
  readonly size?: number;
  readonly color?: string;
  /** Stroke in 24 unit space. Defaults to the board's 1.36 row pen. */
  readonly strokeWidth?: number;
};

function SettingsGlyphView({
  name,
  size = 23,
  color = "#000000",
  strokeWidth,
}: SettingsGlyphProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" accessible={false}>
      <Path
        d={SETTINGS_GLYPH_PATHS[name]}
        stroke={color}
        strokeWidth={strokeWidth ?? 1.36}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}

/** Accepts `colorClassName="accent-foreground"` like other Uniwind wrapped views. */
export const SettingsGlyph = withUniwind(SettingsGlyphView, {
  color: { fromClassName: "colorClassName", styleProperty: "accentColor" },
});
