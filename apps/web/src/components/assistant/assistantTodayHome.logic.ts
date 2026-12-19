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

/** No Assistant activity for this long and the home greets the user again. */
export const TODAY_HOME_AWAY_MS = 6 * 60 * 60 * 1000;

/**
 * The home covers the Today conversation only when it is empty or the user
 * has been away: no activity for TODAY_HOME_AWAY_MS before it opened.
 * Activity is the later of the newest message (either side) from before the
 * open and the user's last view of the Assistant in this client. Any message
 * after opening, or Show earlier chats, gives way to the conversation.
 */
export function showsTodayHome(input: {
  readonly today: boolean;
  readonly dismissed: boolean;
  readonly openedAt: number;
  /** When this client last had the Assistant open and visible, if known. */
  readonly lastViewedAt: number | null;
  readonly messages: ReadonlyArray<{ readonly createdAt: string }>;
}): boolean {
  if (!input.today || input.dismissed) return false;
  let lastActivity = input.lastViewedAt ?? Number.NEGATIVE_INFINITY;
  let before = 0;
  for (const message of input.messages) {
    const at = Date.parse(message.createdAt);
    if (at > input.openedAt) return false;
    before += 1;
    if (at > lastActivity) lastActivity = at;
  }
  if (before === 0) return true;
  return input.openedAt - lastActivity >= TODAY_HOME_AWAY_MS;
}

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
