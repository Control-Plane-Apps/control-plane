import { describe, expect, it } from "vite-plus/test";
import {
  nativeEndVisible,
  shouldShowThreadFeedFillSkeleton,
  threadFeedHeaderVisible,
} from "./thread-feed-header-reveal";

describe("Assistant overview positioning", () => {
  const waiting = {
    empty: false,
    awaitingSync: false,
    loaded: false,
    fits: false,
    landed: false,
    userScroll: false,
  };
  const scroll = (y: number, content = 3000) =>
    nativeEndVisible({
      contentSize: { height: content },
      layoutMeasurement: { height: 800 },
      contentOffset: { y },
    });

  it("does not expose Tasks on load at the origin, even for a slow list", () => {
    for (const landed of [scroll(-90), scroll(0), scroll(0, 0), scroll(0, 200), scroll(1600)]) {
      expect(threadFeedHeaderVisible({ ...waiting, loaded: true, landed })).toBe(false);
    }
  });
  it("requires both a native landing and rows in either order", () => {
    const landed = scroll(2200);
    expect(threadFeedHeaderVisible({ ...waiting, landed })).toBe(false);
    expect(threadFeedHeaderVisible({ ...waiting, loaded: true })).toBe(false);
    expect(threadFeedHeaderVisible({ ...waiting, loaded: true, landed })).toBe(true);
    expect(scroll(2300)).toBe(true);
    expect(scroll(40, 770)).toBe(true);
  });
  it("shows a short chat after measurement and an empty chat immediately", () => {
    expect(threadFeedHeaderVisible({ ...waiting, fits: true, loaded: true })).toBe(true);
    expect(threadFeedHeaderVisible({ ...waiting, empty: true })).toBe(true);
  });
  it("does not treat an empty cache awaiting replay as an empty conversation", () => {
    expect(
      threadFeedHeaderVisible({
        ...waiting,
        empty: true,
        awaitingSync: true,
        loaded: true,
        fits: true,
      }),
    ).toBe(false);
  });
  it("lets a deliberate scroll reach Tasks even without a native landing", () => {
    expect(threadFeedHeaderVisible({ ...waiting, userScroll: true })).toBe(true);
  });
});

describe("shouldShowThreadFeedFillSkeleton", () => {
  it("shows fill skeleton for uncached loading threads", () => {
    expect(
      shouldShowThreadFeedFillSkeleton({
        loadingLines: "fill",
        contentKind: "loading",
        presentedFeedLength: 0,
        listLoaded: false,
        hasListHeader: false,
        listHeaderVisible: false,
      }),
    ).toBe(true);
  });

  it("covers cached non-empty mounts before onLoad and dismisses immediately on onLoad", () => {
    // Before onLoad (LegendList holds readyToRender at opacity 0 during insetEndRevealHold)
    expect(
      shouldShowThreadFeedFillSkeleton({
        loadingLines: null,
        contentKind: "ready",
        presentedFeedLength: 12,
        listLoaded: false,
        hasListHeader: false,
        listHeaderVisible: false,
      }),
    ).toBe(true);

    // After onLoad on a regular thread without a list header
    expect(
      shouldShowThreadFeedFillSkeleton({
        loadingLines: null,
        contentKind: "ready",
        presentedFeedLength: 12,
        listLoaded: true,
        hasListHeader: false,
        listHeaderVisible: false,
      }),
    ).toBe(false);

    // After onLoad on a long Assistant chat where listHeader stays hidden above the fold
    expect(
      shouldShowThreadFeedFillSkeleton({
        loadingLines: null,
        contentKind: "ready",
        presentedFeedLength: 24,
        listLoaded: true,
        hasListHeader: true,
        listHeaderVisible: false,
      }),
    ).toBe(false);

    // Tail loading lines on an already loaded chat do not bring back the full fill skeleton
    expect(
      shouldShowThreadFeedFillSkeleton({
        loadingLines: "tail",
        contentKind: "ready",
        presentedFeedLength: 24,
        listLoaded: true,
        hasListHeader: true,
        listHeaderVisible: false,
      }),
    ).toBe(false);
  });

  it("bridges uncached empty to filled remounts without a blank frame", () => {
    // Step 1: uncached load
    expect(
      shouldShowThreadFeedFillSkeleton({
        loadingLines: "fill",
        contentKind: "loading",
        presentedFeedLength: 0,
        listLoaded: false,
        hasListHeader: true,
        listHeaderVisible: false,
      }),
    ).toBe(true);

    // Step 2: detail arrives, loadingLines drops to null, listMountKey remounts with listLoaded reset to false
    expect(
      shouldShowThreadFeedFillSkeleton({
        loadingLines: null,
        contentKind: "ready",
        presentedFeedLength: 5,
        listLoaded: false,
        hasListHeader: true,
        listHeaderVisible: false,
      }),
    ).toBe(true);

    // Step 3: fresh LegendList fires onLoad as readyToRender flips true
    expect(
      shouldShowThreadFeedFillSkeleton({
        loadingLines: null,
        contentKind: "ready",
        presentedFeedLength: 5,
        listLoaded: true,
        hasListHeader: true,
        listHeaderVisible: false,
      }),
    ).toBe(false);
  });

  it("covers cached empty feeds while listHeader is hidden awaiting sync and clears on sync or drag", () => {
    const hiddenEmptyHeader = threadFeedHeaderVisible({
      empty: true,
      awaitingSync: true,
      loaded: false,
      fits: false,
      landed: false,
      userScroll: false,
    });
    expect(hiddenEmptyHeader).toBe(false);
    expect(
      shouldShowThreadFeedFillSkeleton({
        loadingLines: null,
        contentKind: "ready",
        presentedFeedLength: 0,
        listLoaded: false,
        hasListHeader: true,
        listHeaderVisible: hiddenEmptyHeader,
      }),
    ).toBe(true);

    // Sync completes with an empty feed: header becomes visible and skeleton clears
    const syncedEmptyHeader = threadFeedHeaderVisible({
      empty: true,
      awaitingSync: false,
      loaded: false,
      fits: false,
      landed: false,
      userScroll: false,
    });
    expect(syncedEmptyHeader).toBe(true);
    expect(
      shouldShowThreadFeedFillSkeleton({
        loadingLines: null,
        contentKind: "ready",
        presentedFeedLength: 0,
        listLoaded: false,
        hasListHeader: true,
        listHeaderVisible: syncedEmptyHeader,
      }),
    ).toBe(false);

    // User drags to reveal while still syncing: header becomes visible and skeleton clears
    const draggedEmptyHeader = threadFeedHeaderVisible({
      empty: true,
      awaitingSync: true,
      loaded: false,
      fits: false,
      landed: false,
      userScroll: true,
    });
    expect(draggedEmptyHeader).toBe(true);
    expect(
      shouldShowThreadFeedFillSkeleton({
        loadingLines: null,
        contentKind: "ready",
        presentedFeedLength: 0,
        listLoaded: false,
        hasListHeader: true,
        listHeaderVisible: draggedEmptyHeader,
      }),
    ).toBe(false);
  });

  it("does not cover empty ready feeds without a list header", () => {
    expect(
      shouldShowThreadFeedFillSkeleton({
        loadingLines: null,
        contentKind: "ready",
        presentedFeedLength: 0,
        listLoaded: false,
        hasListHeader: false,
        listHeaderVisible: false,
      }),
    ).toBe(false);
  });

  it("never shows fill skeleton for unavailable threads", () => {
    expect(
      shouldShowThreadFeedFillSkeleton({
        loadingLines: null,
        contentKind: "unavailable",
        presentedFeedLength: 3,
        listLoaded: false,
        hasListHeader: true,
        listHeaderVisible: false,
      }),
    ).toBe(false);
    expect(
      shouldShowThreadFeedFillSkeleton({
        loadingLines: null,
        contentKind: "unavailable",
        presentedFeedLength: 0,
        listLoaded: false,
        hasListHeader: true,
        listHeaderVisible: false,
      }),
    ).toBe(false);
  });
});
