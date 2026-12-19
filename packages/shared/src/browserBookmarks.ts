/**
 * Pure operations on the browser bookmark set. The renderer applies them and
 * saves the result; the desktop main process uses `normalizeBrowserBookmarks`
 * on whatever it reads from disk or from another browser.
 *
 * Every operation returns a new set and never mutates its input.
 */
import {
  BROWSER_BOOKMARKS_MAX_COUNT,
  BROWSER_BOOKMARK_TITLE_MAX_LENGTH,
  BROWSER_BOOKMARK_URL_MAX_LENGTH,
  type BrowserBookmarkNode,
  type BrowserBookmarks,
} from "@t3tools/contracts";

export const EMPTY_BROWSER_BOOKMARKS: BrowserBookmarks = { nodes: [] };

const ALLOWED_PROTOCOLS = new Set(["http:", "https:", "file:"]);

export const isBookmarkFolder = (node: BrowserBookmarkNode): boolean => node.url === undefined;

/**
 * A URL that can be bookmarked, in canonical form, or `null`. Credentials are
 * dropped so a saved link never carries a password.
 */
export function normalizeBookmarkUrl(raw: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return null;
  }
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) return null;
  parsed.username = "";
  parsed.password = "";
  return parsed.href.length > BROWSER_BOOKMARK_URL_MAX_LENGTH ? null : parsed.href;
}

/** Identity used to decide two URLs are the same bookmark: ignores the fragment and a trailing slash. */
function bookmarkUrlKey(url: string): string {
  const normalized = normalizeBookmarkUrl(url);
  if (normalized === null) return url;
  const parsed = new URL(normalized);
  parsed.hash = "";
  if (parsed.pathname.length > 1 && parsed.pathname.endsWith("/")) {
    parsed.pathname = parsed.pathname.slice(0, -1);
  }
  return parsed.href;
}

const cleanTitle = (title: string): string =>
  title.replace(/\s+/g, " ").trim().slice(0, BROWSER_BOOKMARK_TITLE_MAX_LENGTH);

/** What a bookmark shows when it has no title of its own. */
export function bookmarkDisplayTitle(node: BrowserBookmarkNode): string {
  if (node.title.length > 0) return node.title;
  if (node.url === undefined) return "Untitled folder";
  try {
    return new URL(node.url).hostname || node.url;
  } catch {
    return node.url;
  }
}

/**
 * Repairs a set read from disk or another browser: drops malformed nodes,
 * duplicate ids and bookmarks with unusable URLs, moves nodes whose parent is
 * missing (or is a bookmark, or forms a cycle) to the top level, and caps the
 * total.
 */
export function normalizeBrowserBookmarks(raw: unknown): BrowserBookmarks {
  if (!raw || typeof raw !== "object") return EMPTY_BROWSER_BOOKMARKS;
  const candidates = (raw as { nodes?: unknown }).nodes;
  if (!Array.isArray(candidates)) return EMPTY_BROWSER_BOOKMARKS;

  const nodes: BrowserBookmarkNode[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (nodes.length >= BROWSER_BOOKMARKS_MAX_COUNT) break;
    if (!candidate || typeof candidate !== "object") continue;
    const { id, parentId, title, url, createdAt } = candidate as Record<string, unknown>;
    if (typeof id !== "string" || id.trim().length === 0 || seen.has(id)) continue;
    let normalizedUrl: string | undefined;
    if (url !== undefined && url !== null) {
      if (typeof url !== "string") continue;
      const normalized = normalizeBookmarkUrl(url);
      if (normalized === null) continue;
      normalizedUrl = normalized;
    }
    seen.add(id);
    nodes.push({
      id,
      parentId: typeof parentId === "string" && parentId.trim().length > 0 ? parentId : null,
      title: typeof title === "string" ? cleanTitle(title) : "",
      ...(normalizedUrl === undefined ? {} : { url: normalizedUrl }),
      createdAt: typeof createdAt === "number" && Number.isFinite(createdAt) ? createdAt : 0,
    });
  }

  const byId = new Map(nodes.map((node) => [node.id, node]));
  const hasValidAncestry = (node: BrowserBookmarkNode): boolean => {
    const visited = new Set<string>([node.id]);
    let parentId = node.parentId;
    while (parentId !== null) {
      const parent = byId.get(parentId);
      if (!parent || !isBookmarkFolder(parent) || visited.has(parentId)) return false;
      visited.add(parentId);
      parentId = parent.parentId;
    }
    return true;
  };
  return {
    nodes: nodes.map((node) => (hasValidAncestry(node) ? node : { ...node, parentId: null })),
  };
}

export function bookmarkChildren(
  bookmarks: BrowserBookmarks,
  parentId: string | null,
): BrowserBookmarkNode[] {
  return bookmarks.nodes.filter((node) => node.parentId === parentId);
}

// Built once per set, so the star in the address bar stays cheap with
// thousands of imported bookmarks.
const urlIndexCache = new WeakMap<BrowserBookmarks, Map<string, BrowserBookmarkNode>>();

export function findBookmarkByUrl(
  bookmarks: BrowserBookmarks,
  url: string,
): BrowserBookmarkNode | undefined {
  let index = urlIndexCache.get(bookmarks);
  if (!index) {
    index = new Map();
    for (const node of bookmarks.nodes) {
      if (node.url === undefined) continue;
      const key = bookmarkUrlKey(node.url);
      if (!index.has(key)) index.set(key, node);
    }
    urlIndexCache.set(bookmarks, index);
  }
  return index.get(bookmarkUrlKey(url));
}

function descendantIds(bookmarks: BrowserBookmarks, id: string): Set<string> {
  const ids = new Set([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const node of bookmarks.nodes) {
      if (node.parentId !== null && ids.has(node.parentId) && !ids.has(node.id)) {
        ids.add(node.id);
        grew = true;
      }
    }
  }
  return ids;
}

function isFolderId(bookmarks: BrowserBookmarks, id: string | null): boolean {
  if (id === null) return true;
  const node = bookmarks.nodes.find((candidate) => candidate.id === id);
  return node !== undefined && isBookmarkFolder(node);
}

/**
 * Saves a page. A URL that is already bookmarked is not saved twice: the
 * existing bookmark is returned unchanged.
 */
export function addBrowserBookmark(
  bookmarks: BrowserBookmarks,
  input: {
    readonly id: string;
    readonly url: string;
    readonly title: string;
    readonly parentId?: string | null;
    readonly now: number;
  },
): { readonly bookmarks: BrowserBookmarks; readonly id: string | null } {
  const url = normalizeBookmarkUrl(input.url);
  if (url === null) return { bookmarks, id: null };
  const existing = findBookmarkByUrl(bookmarks, url);
  if (existing) return { bookmarks, id: existing.id };
  if (bookmarks.nodes.length >= BROWSER_BOOKMARKS_MAX_COUNT) return { bookmarks, id: null };
  const parentId = input.parentId ?? null;
  const node: BrowserBookmarkNode = {
    id: input.id,
    parentId: isFolderId(bookmarks, parentId) ? parentId : null,
    title: cleanTitle(input.title),
    url,
    createdAt: input.now,
  };
  return { bookmarks: { nodes: [...bookmarks.nodes, node] }, id: node.id };
}

export function addBrowserBookmarkFolder(
  bookmarks: BrowserBookmarks,
  input: {
    readonly id: string;
    readonly title: string;
    readonly parentId?: string | null;
    readonly now: number;
  },
): BrowserBookmarks {
  if (bookmarks.nodes.length >= BROWSER_BOOKMARKS_MAX_COUNT) return bookmarks;
  const parentId = input.parentId ?? null;
  return {
    nodes: [
      ...bookmarks.nodes,
      {
        id: input.id,
        parentId: isFolderId(bookmarks, parentId) ? parentId : null,
        title: cleanTitle(input.title),
        createdAt: input.now,
      },
    ],
  };
}

/**
 * Renames and/or moves a bookmark or folder. A move into a bookmark, into the
 * node itself or into one of its own subfolders is ignored. A moved node goes
 * to the end of its new folder.
 */
export function updateBrowserBookmark(
  bookmarks: BrowserBookmarks,
  id: string,
  patch: { readonly title?: string; readonly parentId?: string | null },
): BrowserBookmarks {
  const node = bookmarks.nodes.find((candidate) => candidate.id === id);
  if (!node) return bookmarks;
  const title = patch.title === undefined ? node.title : cleanTitle(patch.title);
  const wantsMove = patch.parentId !== undefined && patch.parentId !== node.parentId;
  const canMove =
    wantsMove &&
    isFolderId(bookmarks, patch.parentId ?? null) &&
    (patch.parentId === null || !descendantIds(bookmarks, id).has(patch.parentId ?? ""));
  if (title === node.title && !canMove) return bookmarks;
  const updated: BrowserBookmarkNode = {
    ...node,
    title,
    parentId: canMove ? (patch.parentId ?? null) : node.parentId,
  };
  if (!canMove) {
    return {
      nodes: bookmarks.nodes.map((candidate) => (candidate.id === id ? updated : candidate)),
    };
  }
  return { nodes: [...bookmarks.nodes.filter((candidate) => candidate.id !== id), updated] };
}

/** Removes a bookmark, or a folder with everything inside it. */
export function removeBrowserBookmark(bookmarks: BrowserBookmarks, id: string): BrowserBookmarks {
  const removed = descendantIds(bookmarks, id);
  const nodes = bookmarks.nodes.filter((node) => !removed.has(node.id));
  return nodes.length === bookmarks.nodes.length ? bookmarks : { nodes };
}

export interface BrowserBookmarkFolderEntry {
  readonly id: string;
  readonly title: string;
  /** Names of the folders above it, outermost first. */
  readonly path: ReadonlyArray<string>;
}

/** Every folder, in tree order, for pickers and the Bookmarks page. */
export function listBrowserBookmarkFolders(
  bookmarks: BrowserBookmarks,
): BrowserBookmarkFolderEntry[] {
  const result: BrowserBookmarkFolderEntry[] = [];
  const walk = (parentId: string | null, path: ReadonlyArray<string>) => {
    for (const node of bookmarks.nodes) {
      if (node.parentId !== parentId || !isBookmarkFolder(node)) continue;
      const title = bookmarkDisplayTitle(node);
      result.push({ id: node.id, title, path });
      walk(node.id, [...path, title]);
    }
  };
  walk(null, []);
  return result;
}

/**
 * Bookmarks whose title or URL contains every word of the query, case
 * ignored. Title matches rank before URL-only matches.
 */
export function searchBrowserBookmarks(
  bookmarks: BrowserBookmarks,
  query: string,
  limit = Number.POSITIVE_INFINITY,
): BrowserBookmarkNode[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const titleMatches: BrowserBookmarkNode[] = [];
  const urlMatches: BrowserBookmarkNode[] = [];
  for (const node of bookmarks.nodes) {
    if (node.url === undefined) continue;
    const title = node.title.toLowerCase();
    const url = node.url.toLowerCase();
    if (!words.every((word) => title.includes(word) || url.includes(word))) continue;
    (words.some((word) => title.includes(word)) ? titleMatches : urlMatches).push(node);
  }
  return [...titleMatches, ...urlMatches].slice(0, limit);
}

/**
 * Adds bookmarks read from another browser. Folders merge with a folder of the
 * same name in the same place, and URLs that are already bookmarked anywhere
 * are skipped, so importing twice changes nothing. Folders that would end up
 * empty are not created.
 */
export function mergeImportedBrowserBookmarks(
  bookmarks: BrowserBookmarks,
  imported: BrowserBookmarks,
  options: { readonly newId: () => string; readonly now: number },
): { readonly bookmarks: BrowserBookmarks; readonly added: number } {
  const nodes = [...bookmarks.nodes];
  const urlKeys = new Set(
    nodes.flatMap((node) => (node.url === undefined ? [] : [bookmarkUrlKey(node.url)])),
  );
  const folderKey = (parentId: string | null, title: string) => `${parentId ?? ""}\u0000${title}`;
  const folders = new Map(
    nodes.filter(isBookmarkFolder).map((node) => [folderKey(node.parentId, node.title), node.id]),
  );
  const importedChildren = new Map<string | null, BrowserBookmarkNode[]>();
  for (const node of imported.nodes) {
    const siblings = importedChildren.get(node.parentId) ?? [];
    siblings.push(node);
    importedChildren.set(node.parentId, siblings);
  }
  let added = 0;
  const hasRoom = () => nodes.length < BROWSER_BOOKMARKS_MAX_COUNT;

  const merge = (
    importedParentId: string | null,
    resolveTarget: () => string | null,
    depth: number,
  ): void => {
    if (depth > 64) return;
    for (const node of importedChildren.get(importedParentId) ?? []) {
      if (!hasRoom()) return;
      if (node.url !== undefined) {
        const url = normalizeBookmarkUrl(node.url);
        if (url === null) continue;
        const key = bookmarkUrlKey(url);
        if (urlKeys.has(key)) continue;
        urlKeys.add(key);
        nodes.push({
          id: options.newId(),
          parentId: resolveTarget(),
          title: cleanTitle(node.title),
          url,
          createdAt: node.createdAt || options.now,
        });
        added += 1;
        continue;
      }
      const title = cleanTitle(node.title);
      // The folder is created lazily, the first time something lands in it.
      let folderId: string | null = null;
      merge(
        node.id,
        () => {
          if (folderId !== null) return folderId;
          const parentId = resolveTarget();
          const key = folderKey(parentId, title);
          const existing = folders.get(key);
          if (existing !== undefined) {
            folderId = existing;
            return existing;
          }
          const id = options.newId();
          nodes.push({ id, parentId, title, createdAt: node.createdAt || options.now });
          folders.set(key, id);
          folderId = id;
          return id;
        },
        depth + 1,
      );
    }
  };
  merge(null, () => null, 0);
  return { bookmarks: added === 0 ? bookmarks : { nodes }, added };
}
