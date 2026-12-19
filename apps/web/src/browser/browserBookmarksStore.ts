/**
 * The in-app browser's bookmarks in the renderer. One set for the whole
 * desktop app: it is not keyed by Project, thread or environment. The desktop
 * main process owns the file (`DesktopBrowserBookmarks`); this store loads it
 * once, applies edits with the pure helpers in `@t3tools/shared/browserBookmarks`
 * and saves the whole set after each change.
 *
 * Outside the desktop app there is no in-app browser, so the store stays empty.
 */
import type {
  BrowserBookmarkImportInput,
  BrowserBookmarkNode,
  BrowserBookmarks,
} from "@t3tools/contracts";
import {
  EMPTY_BROWSER_BOOKMARKS,
  addBrowserBookmark,
  addBrowserBookmarkFolder,
  findBookmarkByUrl,
  mergeImportedBrowserBookmarks,
  normalizeBrowserBookmarks,
  removeBrowserBookmark,
  updateBrowserBookmark,
} from "@t3tools/shared/browserBookmarks";
import { useEffect, useMemo } from "react";
import { create } from "zustand";

import { previewBridge } from "~/components/preview/previewBridge";
import { randomUUID } from "~/lib/utils";

type BookmarksBridge = Pick<
  NonNullable<typeof previewBridge>,
  "getBookmarks" | "setBookmarks" | "importBookmarks"
>;

interface BrowserBookmarksState {
  bookmarks: BrowserBookmarks;
  loaded: boolean;
}

export const useBrowserBookmarksStore = create<BrowserBookmarksState>(() => ({
  bookmarks: EMPTY_BROWSER_BOOKMARKS,
  loaded: false,
}));

let bridge: BookmarksBridge | null = previewBridge;
let loading: Promise<void> | null = null;
let saving: Promise<void> = Promise.resolve();

/** Test seam: swap the desktop bridge and reset the store. */
export function resetBrowserBookmarksForTest(next: BookmarksBridge | null): void {
  bridge = next;
  loading = null;
  saving = Promise.resolve();
  useBrowserBookmarksStore.setState({ bookmarks: EMPTY_BROWSER_BOOKMARKS, loaded: false });
}

/** Loads the saved set once. Safe to call from every component that shows bookmarks. */
export function ensureBrowserBookmarksLoaded(): Promise<void> {
  if (loading) return loading;
  const current = bridge;
  if (!current) {
    useBrowserBookmarksStore.setState({ loaded: true });
    loading = Promise.resolve();
    return loading;
  }
  loading = current
    .getBookmarks()
    .then((saved) => {
      // Edits made before the file finished loading would be lost otherwise,
      // so they are applied on top of what was saved.
      const { bookmarks, loaded } = useBrowserBookmarksStore.getState();
      const merged = loaded
        ? bookmarks
        : bookmarks.nodes.length === 0
          ? normalizeBrowserBookmarks(saved)
          : {
              nodes: [
                ...normalizeBrowserBookmarks(saved).nodes,
                ...bookmarks.nodes.filter(
                  (node) => !saved.nodes.some((existing) => existing.id === node.id),
                ),
              ],
            };
      useBrowserBookmarksStore.setState({ bookmarks: merged, loaded: true });
    })
    .catch(() => {
      useBrowserBookmarksStore.setState({ loaded: true });
    });
  return loading;
}

function commit(next: BrowserBookmarks): void {
  const { bookmarks } = useBrowserBookmarksStore.getState();
  if (next === bookmarks) return;
  useBrowserBookmarksStore.setState({ bookmarks: next });
  const current = bridge;
  if (!current) return;
  // Saves run one after another so an older set never lands after a newer one.
  saving = saving
    .then(() => ensureBrowserBookmarksLoaded())
    .then(() => current.setBookmarks(useBrowserBookmarksStore.getState().bookmarks))
    .catch(() => undefined);
}

const read = () => useBrowserBookmarksStore.getState().bookmarks;

/** Saves a page, or returns the existing bookmark's id if it is already saved. */
export function bookmarkPage(input: { url: string; title: string }): string | null {
  const result = addBrowserBookmark(read(), {
    id: randomUUID(),
    url: input.url,
    title: input.title,
    now: Date.now(),
  });
  commit(result.bookmarks);
  return result.id;
}

export function createBookmarkFolder(title: string, parentId: string | null = null): string {
  const id = randomUUID();
  commit(addBrowserBookmarkFolder(read(), { id, title, parentId, now: Date.now() }));
  return id;
}

export function updateBookmark(
  id: string,
  patch: { readonly title?: string; readonly parentId?: string | null },
): void {
  commit(updateBrowserBookmark(read(), id, patch));
}

export function removeBookmark(id: string): void {
  commit(removeBrowserBookmark(read(), id));
}

/** Imports another browser's bookmarks and returns how many were new. */
export async function importBookmarks(input: BrowserBookmarkImportInput): Promise<number> {
  const current = bridge;
  if (!current) return 0;
  const [imported] = await Promise.all([
    current.importBookmarks(input),
    ensureBrowserBookmarksLoaded(),
  ]);
  const result = mergeImportedBrowserBookmarks(read(), imported, {
    newId: randomUUID,
    now: Date.now(),
  });
  commit(result.bookmarks);
  return result.added;
}

export function useBrowserBookmarks(): BrowserBookmarks {
  return useBrowserBookmarksStore((state) => state.bookmarks);
}

/** The bookmark saved for this URL, if any. */
export function useBookmarkForUrl(url: string | null | undefined): BrowserBookmarkNode | undefined {
  return useBrowserBookmarksStore((state) =>
    url ? findBookmarkByUrl(state.bookmarks, url) : undefined,
  );
}

export function useBrowserBookmarksLoaded(): BrowserBookmarks {
  useEffect(() => {
    void ensureBrowserBookmarksLoaded();
  }, []);
  return useBrowserBookmarks();
}

/** Every saved page as `{ url, title }`, for the address bar's suggestions. */
export function useBookmarkPages(): ReadonlyArray<{ url: string; title: string }> {
  const bookmarks = useBrowserBookmarksLoaded();
  return useMemo(
    () =>
      bookmarks.nodes.flatMap((node) =>
        node.url === undefined ? [] : [{ url: node.url, title: node.title }],
      ),
    [bookmarks],
  );
}
