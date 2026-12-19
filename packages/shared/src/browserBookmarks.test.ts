import { describe, expect, it } from "@effect/vitest";
import type { BrowserBookmarks } from "@t3tools/contracts";

import {
  EMPTY_BROWSER_BOOKMARKS,
  addBrowserBookmark,
  addBrowserBookmarkFolder,
  bookmarkChildren,
  findBookmarkByUrl,
  listBrowserBookmarkFolders,
  mergeImportedBrowserBookmarks,
  normalizeBrowserBookmarks,
  removeBrowserBookmark,
  searchBrowserBookmarks,
  updateBrowserBookmark,
} from "./browserBookmarks.ts";

const add = (
  bookmarks: BrowserBookmarks,
  id: string,
  url: string,
  title = id,
  parentId: string | null = null,
) => addBrowserBookmark(bookmarks, { id, url, title, parentId, now: 1 }).bookmarks;

const folder = (
  bookmarks: BrowserBookmarks,
  id: string,
  title: string,
  parentId: string | null = null,
) => addBrowserBookmarkFolder(bookmarks, { id, title, parentId, now: 1 });

const ids = (bookmarks: BrowserBookmarks, parentId: string | null) =>
  bookmarkChildren(bookmarks, parentId).map((node) => node.id);

describe("addBrowserBookmark", () => {
  it("saves a page at the top level by default", () => {
    const result = addBrowserBookmark(EMPTY_BROWSER_BOOKMARKS, {
      id: "a",
      url: "https://example.com/docs",
      title: "  Example   docs ",
      now: 5,
    });
    expect(result.id).toBe("a");
    expect(result.bookmarks.nodes).toEqual([
      {
        id: "a",
        parentId: null,
        title: "Example docs",
        url: "https://example.com/docs",
        createdAt: 5,
      },
    ]);
  });

  it("does not save the same page twice", () => {
    const once = add(EMPTY_BROWSER_BOOKMARKS, "a", "https://example.com/docs");
    const twice = addBrowserBookmark(once, {
      id: "b",
      url: "https://example.com/docs/#intro",
      title: "Again",
      now: 2,
    });
    expect(twice.id).toBe("a");
    expect(twice.bookmarks).toBe(once);
  });

  it("refuses URLs that cannot be opened and drops credentials", () => {
    expect(
      addBrowserBookmark(EMPTY_BROWSER_BOOKMARKS, {
        id: "a",
        url: "javascript:alert(1)",
        title: "x",
        now: 1,
      }).id,
    ).toBeNull();
    const withCredentials = add(EMPTY_BROWSER_BOOKMARKS, "a", "https://me:secret@example.com/");
    expect(withCredentials.nodes[0]?.url).toBe("https://example.com/");
  });

  it("puts a bookmark whose folder is missing at the top level", () => {
    const bookmarks = add(EMPTY_BROWSER_BOOKMARKS, "a", "https://a.test/", "a", "missing");
    expect(bookmarks.nodes[0]?.parentId).toBeNull();
  });
});

describe("updateBrowserBookmark", () => {
  const base = add(
    folder(folder(EMPTY_BROWSER_BOOKMARKS, "reading", "Reading"), "deep", "Deep", "reading"),
    "a",
    "https://a.test/",
  );

  it("renames", () => {
    const renamed = updateBrowserBookmark(base, "a", { title: "Alpha" });
    expect(renamed.nodes.find((node) => node.id === "a")?.title).toBe("Alpha");
  });

  it("moves into a folder and back out", () => {
    const moved = updateBrowserBookmark(base, "a", { parentId: "reading" });
    expect(ids(moved, "reading")).toEqual(["deep", "a"]);
    const back = updateBrowserBookmark(moved, "a", { parentId: null });
    expect(ids(back, null)).toEqual(["reading", "a"]);
  });

  it("ignores moves into a bookmark or into a folder's own subfolder", () => {
    const withB = add(base, "b", "https://b.test/");
    expect(updateBrowserBookmark(withB, "a", { parentId: "b" })).toBe(withB);
    expect(updateBrowserBookmark(withB, "reading", { parentId: "deep" })).toBe(withB);
    expect(updateBrowserBookmark(withB, "reading", { parentId: "reading" })).toBe(withB);
  });
});

describe("removeBrowserBookmark", () => {
  it("removes a folder with everything inside it", () => {
    let bookmarks = folder(EMPTY_BROWSER_BOOKMARKS, "f", "Folder");
    bookmarks = folder(bookmarks, "g", "Inner", "f");
    bookmarks = add(bookmarks, "a", "https://a.test/", "a", "g");
    bookmarks = add(bookmarks, "b", "https://b.test/");
    expect(removeBrowserBookmark(bookmarks, "f").nodes.map((node) => node.id)).toEqual(["b"]);
  });

  it("leaves the set alone for an unknown id", () => {
    const bookmarks = add(EMPTY_BROWSER_BOOKMARKS, "a", "https://a.test/");
    expect(removeBrowserBookmark(bookmarks, "nope")).toBe(bookmarks);
  });
});

describe("folders", () => {
  it("lists every folder in tree order with its path", () => {
    let bookmarks = folder(EMPTY_BROWSER_BOOKMARKS, "work", "Work");
    bookmarks = folder(bookmarks, "reading", "Reading");
    bookmarks = folder(bookmarks, "docs", "Docs", "work");
    expect(listBrowserBookmarkFolders(bookmarks)).toEqual([
      { id: "work", title: "Work", path: [] },
      { id: "docs", title: "Docs", path: ["Work"] },
      { id: "reading", title: "Reading", path: [] },
    ]);
  });
});

describe("searchBrowserBookmarks", () => {
  let bookmarks = add(EMPTY_BROWSER_BOOKMARKS, "a", "https://github.com/acme/app", "Acme app");
  bookmarks = add(bookmarks, "b", "https://docs.acme.test/", "Documentation");
  bookmarks = add(bookmarks, "c", "https://stripe.com/", "Stripe");

  it("matches every word against the title or URL, title matches first", () => {
    expect(searchBrowserBookmarks(bookmarks, "acme").map((node) => node.id)).toEqual(["a", "b"]);
    expect(searchBrowserBookmarks(bookmarks, "ACME github").map((node) => node.id)).toEqual(["a"]);
    expect(searchBrowserBookmarks(bookmarks, "nothing")).toEqual([]);
    expect(searchBrowserBookmarks(bookmarks, "   ")).toEqual([]);
    expect(searchBrowserBookmarks(bookmarks, "acme", 1)).toHaveLength(1);
  });
});

describe("normalizeBrowserBookmarks", () => {
  it("drops malformed nodes and repairs broken parents", () => {
    const repaired = normalizeBrowserBookmarks({
      nodes: [
        { id: "f", parentId: "g", title: "F", createdAt: 1 },
        { id: "g", parentId: "f", title: "G", createdAt: 1 },
        { id: "a", parentId: "b", title: "A", url: "https://a.test/", createdAt: 1 },
        { id: "b", parentId: null, title: "B", url: "https://b.test/", createdAt: 1 },
        { id: "b", parentId: null, title: "dup", url: "https://c.test/", createdAt: 1 },
        { id: "x", parentId: null, title: "bad", url: "javascript:void(0)", createdAt: 1 },
        null,
        "junk",
      ],
    });
    expect(repaired.nodes.map((node) => [node.id, node.parentId])).toEqual([
      ["f", null],
      ["g", null],
      ["a", null],
      ["b", null],
    ]);
    expect(normalizeBrowserBookmarks("nope")).toEqual(EMPTY_BROWSER_BOOKMARKS);
    expect(normalizeBrowserBookmarks({ nodes: 3 })).toEqual(EMPTY_BROWSER_BOOKMARKS);
  });
});

describe("mergeImportedBrowserBookmarks", () => {
  const imported: BrowserBookmarks = {
    nodes: [
      { id: "1", parentId: null, title: "GitHub", url: "https://github.com/", createdAt: 10 },
      { id: "2", parentId: null, title: "Reading", createdAt: 10 },
      { id: "3", parentId: "2", title: "Article", url: "https://a.test/post", createdAt: 10 },
      { id: "4", parentId: "2", title: "Later", createdAt: 10 },
      { id: "5", parentId: "4", title: "Deep", url: "https://deep.test/", createdAt: 10 },
      { id: "6", parentId: null, title: "Empty", createdAt: 10 },
    ],
  };

  const counter = () => {
    let n = 0;
    return () => `n${(n += 1)}`;
  };

  it("keeps folders and nesting", () => {
    const { bookmarks, added } = mergeImportedBrowserBookmarks(EMPTY_BROWSER_BOOKMARKS, imported, {
      newId: counter(),
      now: 99,
    });
    expect(added).toBe(3);
    const folders = listBrowserBookmarkFolders(bookmarks);
    expect(folders.map((entry) => [entry.title, entry.path])).toEqual([
      ["Reading", []],
      ["Later", ["Reading"]],
    ]);
    const later = folders[1]!;
    expect(bookmarkChildren(bookmarks, later.id).map((node) => node.url)).toEqual([
      "https://deep.test/",
    ]);
  });

  it("merges into existing folders and changes nothing on a second import", () => {
    let existing = folder(EMPTY_BROWSER_BOOKMARKS, "mine", "Reading");
    existing = add(existing, "gh", "https://github.com", "My GitHub");
    const first = mergeImportedBrowserBookmarks(existing, imported, { newId: counter(), now: 1 });
    expect(first.added).toBe(2);
    expect(findBookmarkByUrl(first.bookmarks, "https://github.com/")?.title).toBe("My GitHub");
    expect(bookmarkChildren(first.bookmarks, "mine").map((node) => node.title)).toEqual([
      "Article",
      "Later",
    ]);
    const second = mergeImportedBrowserBookmarks(first.bookmarks, imported, {
      newId: counter(),
      now: 1,
    });
    expect(second.added).toBe(0);
    expect(second.bookmarks).toBe(first.bookmarks);
  });
});
