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
});
