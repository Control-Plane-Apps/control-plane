import type { ColorValue } from "react-native";
import { Path, Svg } from "react-native-svg";
import { withUniwind } from "uniwind";

import { CHAT_GLYPH_PATHS, PANEL_GLYPH_PATHS, QUIET_GLYPH_PATHS } from "@t3tools/shared/chatGlyphs";

/**
 * The ChatGPT look icon set (design Icons.dc.html, 2026-12-18): 24 unit
 * outlines, round caps and joins, 1.3 pen at 24px. The paths live once in
 * `@t3tools/shared/chatGlyphs`; web builds its design exports from the same
 * map, so both clients draw the same glyph. Use this where the design shows
 * one of these glyphs; AppSymbol stays for platform symbols that are not part
 * of the set.
 */
export const APP_GLYPH_PATHS = {
  ...CHAT_GLYPH_PATHS,
  ...QUIET_GLYPH_PATHS,
  /** Main screen Accounts tile (icons/panel/accounts.svg): an open ring and a small one. */
  accounts: PANEL_GLYPH_PATHS.accounts,
} as const;

export type AppGlyphName = keyof typeof APP_GLYPH_PATHS;

export function isAppGlyphName(name: string): name is AppGlyphName {
  return Object.hasOwn(APP_GLYPH_PATHS, name);
}

export type AppGlyphProps = {
  readonly name: AppGlyphName;
  /** Rendered width and height in points. Defaults to 24. */
  readonly size?: number;
  readonly color?: ColorValue;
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
