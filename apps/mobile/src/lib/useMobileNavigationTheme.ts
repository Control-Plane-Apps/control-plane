import { DarkTheme, DefaultTheme, type Theme } from "@react-navigation/native";
import { useMemo } from "react";
import { Platform } from "react-native";

import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";
import { resolveUiFontFamilies } from "./uiFont";
import { useUniwindTheme } from "./useUniwindTheme";

/**
 * React Navigation requires a JS theme object. Derive it from the same palette
 * source as Uniwind instead of subscribing the app root to CSS variables. The
 * preferences provider applies the registered Uniwind theme first, then
 * publishes this matching navigation palette through React.
 */
export function useMobileNavigationTheme(): Theme {
  const {
    themeAppearance: appearance,
    appearance: { uiFont },
  } = useAppearancePreferences();
  const variables = useUniwindTheme();
  return useMemo(() => {
    const base = appearance === "dark" ? DarkTheme : DefaultTheme;
    const families = resolveUiFontFamilies(uiFont, Platform.OS);
    return {
      ...base,
      fonts: {
        regular: { ...base.fonts.regular, fontFamily: families.regular },
        medium: { ...base.fonts.medium, fontFamily: families.medium },
        bold: { ...base.fonts.bold, fontFamily: families.bold },
        heavy: { ...base.fonts.heavy, fontFamily: families.bold },
      },
      colors: {
        ...base.colors,
        primary: variables["--color-primary"],
        background: variables["--color-screen"],
        card: variables["--color-sheet-solid"],
        text: variables["--color-foreground"],
        border: variables["--color-header-border"],
        notification: variables["--color-danger-foreground"],
      },
    };
  }, [appearance, uiFont, variables]);
}
