import { threadHasOlderTurns, type EnvironmentThreadState } from "@cp/client-runtime/state/threads";
import * as Option from "effect/Option";

import { quietConversation } from "../threads/quietThread";

// How long a page may take before it is asked for again. The last wait repeats.
const RETRY_MS = [10_000, 30_000, 60_000];
// Then the page is left alone until the connection has dropped and come back.
const MAX_TRIES = 5;
// Each page is 20 turns. Stop well before an Assistant nobody writes to
// would download its whole history.
const MAX_PAGES = 10;
// Reconnecting allows more tries, so this bounds a connection that keeps
// dropping. It leaves room for two full runs of pages.
const MAX_PER_HOUR = 20;
const HOUR_MS = 3_600_000;

/**
 * The Assistant hides agent reports, and a saved window can hold nothing else.
 * Feed every state of its thread to the returned `next`: while no message is
 * visible it asks for one older page at a time. The thread state saves what
 * arrives, so the next open has something to show.
 */
export function assistantHistoryLoader(loadOlder: () => void) {
  let cursor: string | null = null;
  let pages = 0;
  let tries = 0;
  // Whether the thread went live again since the last request.
  let reconnected = false;
  let live = false;
  // Times of the requests in the past hour, oldest first.
  let asked: number[] = [];
  let wait: ReturnType<typeof setTimeout> | undefined;
  let latest: EnvironmentThreadState | undefined;

  const stopWait = () => {
    clearTimeout(wait);
    wait = undefined;
  };
  const checkAfter = (ms: number) => {
    stopWait();
    wait = setTimeout(() => {
      wait = undefined;
      check();
    }, ms);
  };
  const check = () => {
    const state = latest;
    const thread = state && Option.getOrUndefined(state.data);
    if (!state || !thread) return;
    if (quietConversation(thread, thread.quietThread, true).messages.length > 0) {
      stopWait();
      cursor = null;
      pages = 0;
      return;
    }
    const page = Option.getOrUndefined(state.page);
    if (!live || !page || !threadHasOlderTurns(state) || page.loadingOlder) return;
    const samePage = page.beforeCursor === cursor;
    if (samePage) {
      if (wait !== undefined || (tries >= MAX_TRIES && !reconnected)) return;
    } else if (pages >= MAX_PAGES) return;

    const now = Date.now();
    asked = asked.filter((at) => now - at < HOUR_MS);
    if (asked.length >= MAX_PER_HOUR) {
      checkAfter(asked[0]! + HOUR_MS - now);
      return;
    }
    if (!samePage) pages += 1;
    if (!samePage || tries >= MAX_TRIES) tries = 0;
    cursor = page.beforeCursor;
    reconnected = false;
    asked.push(now);
    checkAfter(RETRY_MS[Math.min(tries, RETRY_MS.length - 1)]!);
    tries += 1;
    loadOlder();
  };
  return {
    next: (state: EnvironmentThreadState) => {
      latest = state;
      // Until a resumed subscription is confirmed, a request can be lost.
      const nowLive = state.status === "live" && !state.resumePending;
      if (nowLive && !live) reconnected = true;
      live = nowLive;
      check();
    },
    stop: () => {
      stopWait();
      latest = undefined;
    },
  };
}
