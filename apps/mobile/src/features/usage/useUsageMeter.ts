import { useAtomValue } from "@effect/atom-react";
import { collectLimitAccounts } from "@t3tools/shared/usageLimits";
import { useEffect, useMemo, useState } from "react";

import { environmentPresentations } from "../../state/presentation";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { selectedClaudeLimitAccounts } from "../claude-plans/mobileClaudePlans";
import { useMobileClaudePlans } from "../claude-plans/useMobileClaudePlans";
import { makeWindow } from "@t3tools/shared/usageFormat";

import { useUsage } from "../../state/usage";
import { buildUsageMeter, meterRingLabel, pickMeterRing } from "./usageMeter";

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
      /** The header ring's track (Dark-Main-Tiles draws it solid). */
      ringTrack: dark ? "#333333" : "#e2e2e2",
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
    () =>
      buildUsageMeter(
        // While the plans load, no host Claude read stands in for the account in use.
        selectedClaudeLimitAccounts(collectLimitAccounts(presentations), {
          supported: plans.accounts.length >= 2,
          state: plans.state,
        }),
        plans.state,
      ),
    [presentations, plans.state, plans.accounts.length],
  );
  return { providers, plans };
}

/** Token totals for the last 7 days, from the cached query the Usage page also reads. */
function useUsageLast7Days() {
  const today = new Date().toDateString();
  const window = useMemo(() => makeWindow(7, new Date(today)), [today]);
  const { merged, isPending } = useUsage(window);
  return isPending ? null : merged.providers;
}

/**
 * The single header ring: the meter, the provider the ring follows (most used
 * in the last 7 days, else Claude) and its VoiceOver label.
 */
export function useUsageRing() {
  const { providers } = useUsageMeter();
  const usage7d = useUsageLast7Days();
  const pick = useMemo(() => pickMeterRing(providers, usage7d), [providers, usage7d]);
  return { providers, pick, label: meterRingLabel(pick) };
}
