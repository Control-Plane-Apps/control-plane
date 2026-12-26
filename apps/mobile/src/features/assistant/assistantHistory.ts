import { threadHasOlderTurns, type EnvironmentThreadState } from "@cp/client-runtime/state/threads";
import * as Option from "effect/Option";

import { quietConversation } from "../threads/quietThread";

const RETRY_MS = 10_000;
// Each page is 20 turns. Stop well before an Assistant nobody writes to
// would download its whole history.
const MAX_PAGES = 10;

/**
 * The Assistant hides agent reports, and a saved window can hold nothing else.
 * Feed every state of its thread to the returned `next`: while no message is
 * visible it asks for one older page at a time. The thread state saves what
 * arrives, so the next open has something to show.
 */
export function assistantHistoryLoader(loadOlder: () => void) {
  let cursor: string | null = null;
  let pages = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let latest: EnvironmentThreadState | undefined;

  const stopRetry = () => {
    clearTimeout(retry);
    retry = undefined;
  };
  const check = () => {
    const state = latest;
    const thread = state && Option.getOrUndefined(state.data);
    if (!state || !thread) return;
    if (quietConversation(thread, thread.quietThread, true).messages.length > 0) {
      stopRetry();
      cursor = null;
      pages = 0;
      return;
    }
    const page = Option.getOrUndefined(state.page);
    if (state.status !== "live" || !page || !threadHasOlderTurns(state) || page.loadingOlder)
      return;
    if (page.beforeCursor === cursor) {
      // Already asked for this page. A failed request is asked again later.
      if (retry !== undefined) return;
    } else {
      if (pages >= MAX_PAGES) return;
      pages += 1;
    }
    cursor = page.beforeCursor;
    stopRetry();
    retry = setTimeout(() => {
      retry = undefined;
      check();
    }, RETRY_MS);
    loadOlder();
  };
  return {
    next: (state: EnvironmentThreadState) => {
      latest = state;
      check();
    },
    stop: () => {
      stopRetry();
      latest = undefined;
    },
  };
}
