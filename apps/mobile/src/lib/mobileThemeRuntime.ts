import { resolveTextScaleVariables } from "./appearancePreferences";
import { resolveUiFontCssVariables, type UiFont } from "./uiFont";
import type { MobileThemeAppearance, MobileThemeMode } from "./mobileTheme";

export interface MobileThemeRuntimeState {
  readonly baseFontSize: number;
  readonly uiFont: UiFont;
  readonly os: string;
  readonly themeAppearance: MobileThemeAppearance;
  readonly themeMode: MobileThemeMode;
}

export type MobileThemeRuntimeOperation =
  | {
      readonly kind: "update-text-variables";
      readonly themeName: MobileThemeAppearance;
      readonly variables: Readonly<Record<string, number | string>>;
    }
  | {
      readonly kind: "set-appearance-mode";
      readonly appearance: MobileThemeAppearance;
      readonly themeMode: MobileThemeMode;
    };

const UNIWIND_THEME_NAMES = ["light", "dark"] as const;

export function createMobileThemeRuntimeOperations(
  previous: MobileThemeRuntimeState | null,
  next: MobileThemeRuntimeState,
): ReadonlyArray<MobileThemeRuntimeOperation> {
  const operations: MobileThemeRuntimeOperation[] = [];

  if (
    previous === null ||
    previous.baseFontSize !== next.baseFontSize ||
    previous.uiFont !== next.uiFont
  ) {
    const variables = {
      ...resolveTextScaleVariables(next.baseFontSize),
      ...resolveUiFontCssVariables(next.uiFont, next.os),
    };
    for (const themeName of UNIWIND_THEME_NAMES) {
      operations.push({ kind: "update-text-variables", themeName, variables });
    }
  }

  if (previous === null || previous.themeMode !== next.themeMode) {
    operations.push({
      kind: "set-appearance-mode",
      appearance: next.themeAppearance,
      themeMode: next.themeMode,
    });
  }

  return operations;
}
