// Fork-owned. Where the iPhone tab bar's highlight pill sits and how it moves.
// Each tab screen draws its own tab bar, so the pill starts where the last
// shown bar left it and springs to the current tab, like iOS 26's tab bar.

export type PhoneTab = "assistant" | "main";

/** Tabs in their order on screen. */
export const PHONE_TABS: ReadonlyArray<PhoneTab> = ["assistant", "main"];

/** Each tab's width, matching the pill. */
export const PHONE_TAB_WIDTH = 72;

/** Space between tabs (gap-5). */
export const PHONE_TAB_GAP = 20;

/** iOS-like spring: settles in about 0.4s with a hint of overshoot. */
export const PHONE_TAB_PILL_SPRING = { damping: 19, stiffness: 220, mass: 1 } as const;

/** The pill's left edge inside the tab row. */
export function phoneTabPillX(tab: PhoneTab): number {
  return PHONE_TABS.indexOf(tab) * (PHONE_TAB_WIDTH + PHONE_TAB_GAP);
}

/**
 * Where the pill should start when a tab bar is shown: the tab the previous
 * bar highlighted, or the current tab when there was none or motion is reduced.
 */
export function phoneTabPillStart(input: {
  readonly lastShown: PhoneTab | null;
  readonly current: PhoneTab;
  readonly reduceMotion: boolean;
}): PhoneTab {
  if (input.reduceMotion || input.lastShown === null) return input.current;
  return input.lastShown;
}

let lastShownTab: PhoneTab | null = null;

/** The tab the most recently shown tab bar highlighted. */
export function lastShownPhoneTab(): PhoneTab | null {
  return lastShownTab;
}

export function rememberShownPhoneTab(tab: PhoneTab): void {
  lastShownTab = tab;
}
