import { useAtomValue } from "@effect/atom-react";
import { collectLimitAccounts } from "@t3tools/shared/usageLimits";
import { useEffect, useMemo, useState } from "react";

import { environmentPresentations } from "../../state/presentation";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { useMobileClaudePlans } from "../claude-plans/useMobileClaudePlans";
import { buildUsageMeter } from "./usageMeter";

/**
 * Ring and bar colours for the usage meter. Each provider keeps one hue in
 * both themes; only the empty track and the "out" red follow the theme.
 */
export function useMeterColors() {
  const { themeAppearance } = useAppearancePreferences();
  const dark = themeAppearance === "dark";
  return useMemo(
    () => ({
      provider: (driver: string): string =>
        driver === "claudeAgent"
          ? "#d97757"
          : driver === "codex"
            ? "#4185de"
            : driver === "antigravity"
              ? "#3f9b76"
              : driver === "grok"
                ? "#8c74cc"
                : dark
                  ? "#b4b4b4"
                  : "#5d5d5d",
      track: dark ? "rgba(255,255,255,0.14)" : "#e2e2e2",
      out: dark ? "#f2645c" : "#d93636",
    }),
    [dark],
  );
}

/** A clock that ticks once a minute, enough for "resets in" labels. */
export function useMinuteClock(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/**
 * Usage across every connected environment, with Claude plans folded in.
 * Must render inside the navigator: Claude plans refresh on screen focus.
 */
export function useUsageMeter() {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const plans = useMobileClaudePlans();
  const providers = useMemo(
    () => buildUsageMeter(collectLimitAccounts(presentations), plans.state),
    [presentations, plans.state],
  );
  return { providers, plans };
}
