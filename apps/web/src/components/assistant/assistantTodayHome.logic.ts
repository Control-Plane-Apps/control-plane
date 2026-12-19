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
 * a slot is free so a decision never gives way to it.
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
  const projects = items
    .slice(0, HOME_CARD_LIMIT)
    .map((item) => ({ kind: "project" as const, item }));
  return projects.length < HOME_CARD_LIMIT ? [...projects, { kind: "brief" }] : projects;
}

/**
 * The home covers the Today conversation each time it is opened, until the
 * user asks for earlier chats or a new message arrives after opening.
 */
export function showsTodayHome(input: {
  readonly today: boolean;
  readonly dismissed: boolean;
  readonly openedAt: number;
  readonly messages: ReadonlyArray<{ readonly createdAt: string }>;
}): boolean {
  if (!input.today || input.dismissed) return false;
  return !input.messages.some((message) => Date.parse(message.createdAt) > input.openedAt);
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
