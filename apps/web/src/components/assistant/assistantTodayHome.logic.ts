// Fork-owned. The Assistant home (Desk-Assistant board): up to three cards
// under the greeting, and when the home covers the Today conversation.

export const HOME_CARD_LIMIT = 3;

export interface HomeProjectItem {
  readonly key: string;
}

export type HomeCard<T extends HomeProjectItem> =
  | { readonly kind: "project"; readonly item: T }
  | { readonly kind: "questions"; readonly count: number }
  | { readonly kind: "brief" };

/**
 * Project decisions first, the Assistant's own card last. The Assistant card
 * shows waiting questions; with none it shows the morning brief, but only when
 * a slot is free so a decision never gives way to it. With nothing waiting at
 * all there are no cards (the "Nothing needs you" board), so the brief never
 * stands alone under the greeting.
 */
export function homeCards<T extends HomeProjectItem>(
  items: ReadonlyArray<T>,
  questions: number,
): ReadonlyArray<HomeCard<T>> {
  if (questions > 0) {
    return [
      ...items.slice(0, HOME_CARD_LIMIT - 1).map((item) => ({ kind: "project" as const, item })),
      { kind: "questions", count: questions },
    ];
  }
  if (items.length === 0) return [];
  const projects = items
    .slice(0, HOME_CARD_LIMIT)
    .map((item) => ({ kind: "project" as const, item }));
  return projects.length < HOME_CARD_LIMIT ? [...projects, { kind: "brief" }] : projects;
}

// Shared with the iPhone Assistant (F6): one rule for when the welcome covers Today.
export { TODAY_HOME_AWAY_MS, showsTodayHome } from "@t3tools/client-runtime/state/assistant-home";

/**
 * The "Show earlier chats" pill: whenever the welcome stands in front of
 * earlier conversation. That is the home covering Today, or a welcome shown
 * because nothing is loaded yet while older turns exist on the server.
 */
export function showsEarlierChatsPill(input: {
  readonly homeCoversChat: boolean;
  readonly loadedMessages: number;
  readonly hasOlderTurns: boolean;
}): boolean {
  return input.homeCoversChat || (input.loadedMessages === 0 && input.hasOlderTurns);
}

/** "1d", "3h", "now": the card's age label. */
export function cardAge(iso: string, nowMs: number): string {
  const diff = nowMs - Date.parse(iso);
  if (!Number.isFinite(diff) || diff < 60_000) return "now";
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}
