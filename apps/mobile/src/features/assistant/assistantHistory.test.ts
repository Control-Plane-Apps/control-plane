import type { EnvironmentThreadState } from "@cp/client-runtime/state/threads";
import {
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationMessage,
  type OrchestrationThread,
} from "@cp/contracts";
import * as Option from "effect/Option";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { buildThreadFeed } from "../../lib/threadActivity";
import { quietConversation } from "../threads/quietThread";
import {
  awaitsEmptyFeedSync,
  shouldShowThreadFeedFillSkeleton,
  threadFeedHeaderVisible,
} from "../threads/thread-feed-header-reveal";
import { assistantHistoryLoader } from "./assistantHistory";

const at = "2026-12-26T19:00:00.000Z";
const HOUR = 3_600_000;
const TEXT = "x".repeat(1_000);

function turn(id: number, from: "agent" | "person"): OrchestrationMessage[] {
  const base = {
    text: TEXT,
    turnId: TurnId.make(`turn-${id}`),
    streaming: false,
    createdAt: at,
    updatedAt: at,
  };
  return [
    {
      ...base,
      id: MessageId.make(`ask-${id}`),
      role: "user",
      ...(from === "agent"
        ? {
            source: {
              kind: "agent" as const,
              quietOrigin: true as const,
              threadId: ThreadId.make("w"),
            },
          }
        : {}),
    },
    {
      ...base,
      id: MessageId.make(`reply-${id}`),
      role: "assistant",
      ...(from === "agent" ? { quiet: true } : {}),
    },
  ];
}

function thread(messages: readonly OrchestrationMessage[]): OrchestrationThread {
  return {
    id: ThreadId.make("assistant"),
    projectId: ProjectId.make("assistant"),
    title: "Assistant",
    modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "claude" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    latestTurn: null,
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    pullRequests: [],
    deletedAt: null,
    messages: [...messages],
    proposedPlans: [],
    activities: [],
    checkpoints: [],
    session: null,
    quietThread: {
      revision: 1,
      updatedAt: at,
      activity: [],
      decisions: [],
      items: [],
      readRevision: 1,
      activeCount: 0,
      alertIds: [],
      history: [],
    },
  };
}

// 4,532 turns, about the size of a real long-lived Assistant (9,064 messages).
// The newest 30 are all agent reports.
const TURNS = 4_532;
const HISTORY = Array.from({ length: TURNS }, (_, id) =>
  turn(id, id >= TURNS - 30 || id % 3 === 0 ? "agent" : "person"),
);

function windowed(
  from: number,
  status: EnvironmentThreadState["status"],
  page: { loadingOlder?: boolean } = {},
): EnvironmentThreadState {
  return {
    data: Option.some(thread(HISTORY.slice(from).flat())),
    status,
    error: Option.none(),
    page: Option.some({
      beforeCursor: from > 0 ? String(from) : null,
      hasMore: from > 0,
      loadingOlder: page.loadingOlder ?? false,
    }),
  };
}

function screen(state: EnvironmentThreadState, homeCoversChat = false) {
  const detail = Option.getOrThrow(state.data);
  const conversation = quietConversation(detail, detail.quietThread, true);
  const feed = homeCoversChat ? [] : buildThreadFeed(conversation);
  const listHeaderVisible = threadFeedHeaderVisible({
    empty: feed.length === 0,
    awaitingSync: awaitsEmptyFeedSync({
      syncStatus: state.status,
      connection: "connected",
      savedAssistantChat: detail.messages.length > 0,
    }),
    loaded: true,
    fits: false,
    landed: false,
    userScroll: false,
  });
  return {
    rows: feed.length,
    loading: shouldShowThreadFeedFillSkeleton({
      loadingLines: null,
      contentKind: "ready",
      presentedFeedLength: feed.length,
      listLoaded: true,
      hasListHeader: true,
      listHeaderVisible,
    }),
  };
}

describe("opening the Assistant from a saved copy", () => {
  it("never covers a saved copy that holds only hidden agent reports", () => {
    expect(screen(windowed(TURNS - 10, "synchronizing"))).toEqual({ rows: 0, loading: false });
  });
  it("never covers visible turns hidden behind the home after six hours away", () => {
    const saved = windowed(TURNS - 60, "synchronizing");
    expect(screen(saved)).toMatchObject({ loading: false });
    expect(screen(saved).rows).toBeGreaterThan(0);
    expect(screen(saved, true)).toEqual({ rows: 0, loading: false });
  });
  it("still waits for sync when nothing is saved", () => {
    const empty = { ...windowed(TURNS, "synchronizing"), page: Option.none() };
    expect(screen(empty).loading).toBe(true);
    expect(screen({ ...empty, status: "live" }).loading).toBe(false);
  });
});

describe("assistantHistoryLoader", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("pages back until the caught-up Assistant has messages to show, then stops", () => {
    let from = TURNS - 10;
    const loadOlder = vi.fn();
    const history = assistantHistoryLoader(loadOlder);
    history.next(windowed(from, "synchronizing"));
    expect(loadOlder).not.toHaveBeenCalled();
    history.next(windowed(from, "live"));
    // Without another page, catching up leaves the conversation empty for good.
    expect(screen(windowed(from, "live")).rows).toBe(0);
    for (let served = 0; served < loadOlder.mock.calls.length; served++) {
      history.next(windowed(from, "live", { loadingOlder: true }));
      from -= 20;
      history.next(windowed(from, "live"));
    }
    expect(loadOlder).toHaveBeenCalledTimes(2);
    expect(screen(windowed(from, "live")).rows).toBeGreaterThan(0);
    vi.advanceTimersByTime(60_000);
    expect(loadOlder).toHaveBeenCalledTimes(2);
    // A reconnect can replace the window with hidden reports again.
    history.next(windowed(TURNS - 10, "live"));
    expect(loadOlder).toHaveBeenCalledTimes(3);
    history.stop();
  });

  it("retries a failed page on its own, at most every ten seconds", () => {
    const loadOlder = vi.fn();
    const history = assistantHistoryLoader(loadOlder);
    const hidden = windowed(TURNS - 10, "live");
    history.next(hidden);
    history.next(windowed(TURNS - 10, "live", { loadingOlder: true }));
    for (let i = 0; i < 50; i++) history.next(hidden);
    expect(loadOlder).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(10_000);
    expect(loadOlder).toHaveBeenCalledTimes(2);
    history.stop();
    vi.advanceTimersByTime(60_000);
    expect(loadOlder).toHaveBeenCalledTimes(2);
  });

  it("stops after ten pages and at the start of history", () => {
    const loadOlder = vi.fn();
    const history = assistantHistoryLoader(loadOlder);
    const hidden = Option.some(thread(turn(1, "agent")));
    for (let i = 0; i < 40; i++) {
      const state = windowed(TURNS - 10, "live");
      history.next({
        ...state,
        data: hidden,
        page: Option.some({ beforeCursor: `page-${i}`, hasMore: true, loadingOlder: false }),
      });
    }
    expect(loadOlder).toHaveBeenCalledTimes(10);
    history.stop();

    const start = vi.fn();
    const first = assistantHistoryLoader(start);
    first.next({
      ...windowed(0, "live"),
      data: hidden,
    });
    expect(start).not.toHaveBeenCalled();
    first.stop();
  });

  /** A server where no page request ever succeeds, with the time of each request. */
  function failingServer() {
    const start = Date.now();
    const asked: number[] = [];
    let inFlight = 0;
    let mostInFlight = 0;
    const live = windowed(TURNS - 10, "live");
    const history = assistantHistoryLoader(() => {
      asked.push((Date.now() - start) / 1_000);
      inFlight += 1;
      mostInFlight = Math.max(mostInFlight, inFlight);
      setTimeout(() => history.next(windowed(TURNS - 10, "live", { loadingOlder: true })), 0);
      setTimeout(() => {
        inFlight -= 1;
        history.next(live);
      }, 1_000);
    });
    return {
      asked,
      history,
      live,
      mostInFlight: () => mostInFlight,
      reconnect: () => {
        history.next(windowed(TURNS - 10, "synchronizing"));
        history.next(live);
      },
    };
  }

  it("waits longer after each failure of a page and gives up after five tries", () => {
    const server = failingServer();
    server.history.next(server.live);
    vi.advanceTimersByTime(HOUR);
    expect(server.asked).toEqual([0, 10, 40, 100, 160]);
    expect(server.mostInFlight()).toBe(1);
    // Later updates to the thread are not a reason to ask again.
    for (let i = 0; i < 50; i++) server.history.next(server.live);
    expect(server.asked).toHaveLength(5);
    expect(vi.getTimerCount()).toBe(0);
    server.history.stop();
  });

  it("does not repeat a request that outlasts its wait until it has failed", () => {
    const loadOlder = vi.fn();
    const history = assistantHistoryLoader(loadOlder);
    const loading = windowed(TURNS - 10, "live", { loadingOlder: true });
    for (let tries = 1; tries <= 5; tries++) {
      history.next(windowed(TURNS - 10, "live"));
      history.next(loading);
      vi.advanceTimersByTime(5 * 60_000);
      expect(loadOlder).toHaveBeenCalledTimes(tries);
    }
    history.next(windowed(TURNS - 10, "live"));
    vi.advanceTimersByTime(HOUR);
    expect(loadOlder).toHaveBeenCalledTimes(5);
    history.stop();
  });

  it("starts the tries over once a page arrives", () => {
    const start = Date.now();
    const asked: number[] = [];
    const history = assistantHistoryLoader(() => asked.push((Date.now() - start) / 1_000));
    const hidden = windowed(TURNS - 10, "live");
    history.next(hidden);
    vi.advanceTimersByTime(110_000);
    expect(asked).toEqual([0, 10, 40, 100]);
    // Still only agent reports, so the next page is needed at once.
    history.next({
      ...hidden,
      page: Option.some({ beforeCursor: "next", hasMore: true, loadingOlder: false }),
    });
    vi.advanceTimersByTime(HOUR);
    expect(asked.slice(4)).toEqual([110, 120, 150, 210, 270]);
    history.stop();
  });

  it("tries again after a reconnect once it has given up", () => {
    const server = failingServer();
    server.history.next(server.live);
    vi.advanceTimersByTime(600_000);
    expect(server.asked).toHaveLength(5);
    server.reconnect();
    vi.advanceTimersByTime(600_000);
    expect(server.asked.slice(5)).toEqual([600, 610, 640, 700, 760]);
    server.history.stop();
  });

  it.each([1, 7, 60, 240])(
    "asks at most twenty times an hour when the connection drops every %i s",
    (seconds) => {
      const server = failingServer();
      server.history.next(server.live);
      for (let at = 0; at < 6 * 3_600; at += seconds) {
        vi.advanceTimersByTime(seconds * 1_000);
        server.reconnect();
      }
      for (const from of server.asked) {
        const hour = server.asked.filter((at) => at >= from && at < from + 3_600);
        expect(hour.length).toBeLessThanOrEqual(20);
      }
      // It keeps recovering rather than giving up for good.
      expect(server.asked.at(-1)).toBeGreaterThan(5 * 3_600);
      server.history.stop();
    },
  );

  it("waits for a resumed thread to be confirmed, then asks at once", () => {
    const loadOlder = vi.fn();
    const history = assistantHistoryLoader(loadOlder);
    const live = windowed(TURNS - 10, "live");
    history.next({ ...live, resumePending: true });
    vi.advanceTimersByTime(60_000);
    expect(loadOlder).not.toHaveBeenCalled();
    history.next({ ...live, resumePending: false });
    expect(loadOlder).toHaveBeenCalledTimes(1);
    history.stop();
  });

  it("leaves no timer behind when stopped, also while over the hourly limit", () => {
    const loadOlder = vi.fn();
    const history = assistantHistoryLoader(loadOlder);
    const hidden = windowed(TURNS - 10, "live");
    history.next(hidden);
    expect(vi.getTimerCount()).toBe(1);
    // Every drop swaps the window between visible and hidden messages.
    for (let i = 0; i < 30; i++) {
      history.next(windowed(TURNS - 60, "live"));
      history.next(hidden);
    }
    expect(loadOlder).toHaveBeenCalledTimes(20);
    expect(vi.getTimerCount()).toBe(1);
    history.stop();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(2 * HOUR);
    expect(loadOlder).toHaveBeenCalledTimes(20);
  });
});
