import defaultThemeVariables from "../../generated-uniwind-default-theme-variables.json";
import {
  themeColorWithAlpha,
  type MobileThemeAppearance,
  type MobileThemeVariables,
} from "./mobileTheme";

const defaults = defaultThemeVariables as Readonly<
  Record<MobileThemeAppearance, MobileThemeVariables>
>;

export function getMobileThemeRuntimeVariables(
  appearance: MobileThemeAppearance,
  platform: string,
): MobileThemeVariables {
  const variables = defaults[appearance];
  if (platform !== "android") return variables;

  // Rounded panes share one opaque frame. The default dark drawer matches the
  // settings body, so use its card tone to keep the rounded edge visible.
  return {
    ...variables,
    "--color-header": themeColorWithAlpha(variables["--color-card"], 1),
  };
}
