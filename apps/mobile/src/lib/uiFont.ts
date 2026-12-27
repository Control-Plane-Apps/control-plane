export const UI_FONTS = ["inter", "system", "dm-sans"] as const;
export type UiFont = (typeof UI_FONTS)[number];

export const INTER_FAMILIES = {
  regular: "Inter-Regular",
  medium: "Inter-Medium",
  bold: "Inter-Bold",
} as const;

export const MONO_FONT_FAMILY = "GeistMono-Regular";

const DM_SANS_FAMILIES = {
  regular: "DMSans-Regular",
  medium: "DMSans-Medium",
  bold: "DMSans-Medium",
} as const;

// The ChatGPT look uses the platform font (SF on iOS) by default. A stored
// Inter or DM Sans choice is kept.
export function normalizeUiFont(value: unknown): UiFont {
  return value === "dm-sans" || value === "inter" ? value : "system";
}

export function resolveUiFontFamilies(
  uiFont: UiFont,
  os: string,
): {
  readonly regular: string;
  readonly medium: string;
  readonly bold: string;
} {
  if (uiFont === "inter") return INTER_FAMILIES;
  if (uiFont === "dm-sans") return DM_SANS_FAMILIES;
  if (os === "android") {
    return {
      regular: "sans-serif",
      medium: "sans-serif-medium",
      bold: "sans-serif",
    };
  }
  return { regular: "System", medium: "System", bold: "System" };
}

export function resolveUiFontCssVariables(uiFont: UiFont, os: string): Record<string, string> {
  const families = resolveUiFontFamilies(uiFont, os);
  return {
    "--font-sans": families.regular,
    "--font-medium": families.medium,
    "--font-bold": families.bold,
  };
}
