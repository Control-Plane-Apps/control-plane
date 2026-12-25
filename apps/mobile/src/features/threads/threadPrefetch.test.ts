import type { EnvironmentProject } from "@cp/client-runtime/state/models";
import type { EnvironmentThreadShell } from "@cp/client-runtime/state/shell";
import { EnvironmentId, ThreadId } from "@cp/contracts";
import { describe, expect, it, vi, afterEach } from "vite-plus/test";

import { scopedThreadKey } from "../../lib/scopedEntities";
import {
  createForegroundPrefetch,
  createPrefetchQueue,
  isWarm,
  type PrefetchTarget,
  selectPrefetchTargets,
} from "./threadPrefetch";

const MACBOOK = EnvironmentId.make("macbook");
const MINI = EnvironmentId.make("mini");
const NOW = Date.parse("2026-11-24T12:00:00.000Z");

function thread(
  id: string,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  return {
    id: ThreadId.make(id),
    environmentId: MACBOOK,
    updatedAt: "2026-11-24T10:00:00.000Z",
    archivedAt: null,
    settledAt: null,
    snoozedUntil: null,
    pinnedAt: null,
    session: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    ...overrides,
  } as unknown as EnvironmentThreadShell;
}

const ids = (targets: ReadonlyArray<PrefetchTarget>) => targets.map((target) => target.threadId);

describe("selectPrefetchTargets", () => {
  const connected = new Set([MACBOOK, MINI]);

  it("orders waiting and running threads, then pinned, then recently opened, then activity", () => {
    const targets = selectPrefetchTargets({
      projects: [],
      threads: [
        thread("recent-activity", { updatedAt: "2026-11-24T11:59:00.000Z" }),
        thread("visited"),
        thread("pinned", { pinnedAt: "2026-11-20T00:00:00.000Z" }),
        thread("approval", { hasPendingApprovals: true }),
        thread("running", { session: { status: "running" } as EnvironmentThreadShell["session"] }),
      ],
      lastVisitedAtByKey: {
        [scopedThreadKey(MACBOOK, ThreadId.make("visited"))]: "2026-11-24T11:00:00.000Z",
      },
      connectedEnvironmentIds: connected,
      nowMs: NOW,
    });
    expect(ids(targets)).toEqual(["approval", "running", "pinned", "visited", "recent-activity"]);
  });

  it("keeps the Assistant and coordinators ahead of a crowd of running agents", () => {
    const project = (id: string, coordinator: string, scope?: "global") =>
      ({
        id,
        environmentId: MACBOOK,
        assistant: {
          coordinatorThreadId: ThreadId.make(coordinator),
          ...(scope === undefined ? {} : { scope }),
        },
      }) as unknown as EnvironmentProject;
    const running = { status: "running" } as EnvironmentThreadShell["session"];
    const targets = selectPrefetchTargets({
      projects: [project("p1", "coordinator"), project("p2", "assistant", "global")],
      threads: [
        ...Array.from({ length: 12 }, (_, index) =>
          thread(`agent-${index}`, { session: running, updatedAt: "2026-11-24T11:59:00.000Z" }),
        ),
        thread("coordinator"),
        thread("assistant"),
        thread("approval", { hasPendingApprovals: true }),
      ],
      lastVisitedAtByKey: {},
      connectedEnvironmentIds: connected,
      nowMs: NOW,
    });
    expect(ids(targets).slice(0, 3)).toEqual(["approval", "assistant", "coordinator"]);
    expect(targets).toHaveLength(8);
  });

  it("keeps room for running, pinned and recently opened threads beside many coordinators", () => {
    const coordinators = Array.from({ length: 10 }, (_, index) => `coordinator-${index}`);
    const targets = selectPrefetchTargets({
      projects: coordinators.map(
        (id) =>
          ({
            id: `project-${id}`,
            environmentId: MACBOOK,
            assistant: { coordinatorThreadId: ThreadId.make(id) },
          }) as unknown as EnvironmentProject,
      ),
      threads: [
        ...coordinators.map((id) =>
          thread(id, { session: { status: "running" } as EnvironmentThreadShell["session"] }),
        ),
        thread("running", { session: { status: "running" } as EnvironmentThreadShell["session"] }),
        thread("pinned", { pinnedAt: "2026-11-20T00:00:00.000Z" }),
        thread("visited"),
      ],
      lastVisitedAtByKey: {
        [scopedThreadKey(MACBOOK, ThreadId.make("visited"))]: "2026-11-24T11:00:00.000Z",
      },
      connectedEnvironmentIds: connected,
      nowMs: NOW,
    });
    expect(targets).toHaveLength(8);
    expect(ids(targets)).toEqual(expect.arrayContaining(["running", "pinned", "visited"]));
  });

  it("leaves archived, settled, snoozed and disconnected threads cold", () => {
    const targets = selectPrefetchTargets({
      projects: [],
      threads: [
        thread("archived", { archivedAt: "2026-11-23T00:00:00.000Z" }),
        thread("settled", { settledAt: "2026-11-23T00:00:00.000Z" }),
        thread("snoozed", { snoozedUntil: "2026-11-25T00:00:00.000Z" }),
        thread("snooze-over", { snoozedUntil: "2026-11-24T00:00:00.000Z" }),
        thread("offline", { environmentId: EnvironmentId.make("offline") }),
      ],
      lastVisitedAtByKey: {},
      connectedEnvironmentIds: connected,
      nowMs: NOW,
    });
    expect(ids(targets)).toEqual(["snooze-over"]);
  });

  it("caps the list and lists each thread once", () => {
    const threads = Array.from({ length: 20 }, (_, index) =>
      thread(`t${index}`, { pinnedAt: index < 3 ? "2026-11-20T00:00:00.000Z" : null }),
    );
    const targets = selectPrefetchTargets({
      projects: [],
      threads,
      lastVisitedAtByKey: {},
      connectedEnvironmentIds: connected,
      nowMs: NOW,
      limit: 5,
    });
    expect(targets).toHaveLength(5);
    expect(new Set(ids(targets)).size).toBe(5);
  });
});

describe("isWarm", () => {
  it("holds a retained live label until cursor confirmation", () => {
    expect(isWarm({ status: "live", resumePending: true })).toBe(false);
    expect(isWarm({ status: "synchronizing" })).toBe(false);
    expect(isWarm({ status: "live", resumePending: false })).toBe(true);
    expect(isWarm({ status: "deleted" })).toBe(true);
  });
});

describe("createPrefetchQueue", () => {
  const target = (id: string): PrefetchTarget => ({
    environmentId: MACBOOK,
    threadId: ThreadId.make(id),
  });

  it("promotes an already queued notification without duplicating active work", async () => {
    const started: string[] = [];
    const queue = createPrefetchQueue(
      {
        warm: async (next) => {
          started.push(next.threadId);
        },
      },
      1,
    );
    queue.enqueue([target("a"), target("b"), target("c")]);
    queue.enqueue([target("c"), target("a"), target("c")], { front: true });
    expect(queue.pending).toBe(3);
    await vi.waitFor(() => expect(queue.pending).toBe(0));
    expect(started).toEqual(["a", "c", "b"]);
  });

  it("runs at most `concurrency` warms, puts pushes first and skips threads already warming", async () => {
    const started: string[] = [];
    const releases = new Map<string, () => void>();
    const queue = createPrefetchQueue(
      {
        warm: (next) =>
          new Promise<void>((resolve) => {
            started.push(next.threadId);
            releases.set(next.threadId, resolve);
          }),
      },
      2,
    );

    queue.enqueue([target("a"), target("b"), target("c")]);
    queue.enqueue([target("push")], { front: true });
    queue.enqueue([target("a")]);
    expect(started).toEqual(["a", "b"]);
    expect(queue.pending).toBe(4);

    releases.get("a")!();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(started).toEqual(["a", "b", "push"]);
  });
});

describe("foreground prefetch", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("warms immediately after suspension even if the socket never disconnected", () => {
    vi.useFakeTimers();
    const warm = vi.fn();
    const pass = createForegroundPrefetch(warm);
    pass.setActive(true);
    pass.setReady("macbook");
    vi.advanceTimersByTime(1499);
    expect(warm).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(warm).toHaveBeenCalledWith("macbook", 8);
    pass.setActive(false);
    vi.advanceTimersByTime(5000);
    pass.setActive(true);
    pass.setActive(true);
    expect(warm.mock.calls).toEqual([
      ["macbook", 8],
      ["macbook", 2],
    ]);
    pass.setActive(false);
    vi.advanceTimersByTime(60000);
    pass.setActive(true);
    expect(warm.mock.calls[2]).toEqual(["macbook", 8]);
  });

  it("warms a late shell once, then again after that host reconnects", () => {
    vi.useFakeTimers();
    const warm = vi.fn();
    const pass = createForegroundPrefetch(warm);
    pass.setActive(true);
    pass.setReady("macbook");
    vi.advanceTimersByTime(1500);
    pass.setReady("macbook,mini");
    pass.setReady("macbook,mini");
    pass.setReady("macbook");
    pass.setReady("macbook,mini");
    expect(warm.mock.calls).toEqual([
      ["macbook", 8],
      ["mini", 2],
      ["mini", 2],
    ]);
  });

  it("cancels a pending launch batch and waits for a connected shell", () => {
    vi.useFakeTimers();
    const warm = vi.fn();
    const pass = createForegroundPrefetch(warm);
    pass.setReady("macbook");
    pass.setActive(true);
    pass.setActive(false);
    vi.advanceTimersByTime(2000);
    pass.setReady("");
    pass.setActive(true);
    vi.advanceTimersByTime(2000);
    expect(warm).not.toHaveBeenCalled();
    pass.setReady("mini");
    vi.advanceTimersByTime(1500);
    expect(warm.mock.calls).toEqual([["mini", 8]]);
  });
});
