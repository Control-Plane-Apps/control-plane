/**
 * Browser bookmarks - one set for the whole desktop app, shared by every
 * Project and environment.
 *
 * Stored flat: each node names its parent, and siblings keep the order they
 * have in the array. A node with a `url` is a bookmark, one without is a
 * folder. Top-level nodes (`parentId: null`) are what the bookmarks bar and
 * the new tab tiles show.
 *
 * @module BrowserBookmarks
 */
import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { BrowserImportSourceId, BrowserImportSourceProfile } from "./browserImport.ts";

export const BROWSER_BOOKMARK_TITLE_MAX_LENGTH = 512;
export const BROWSER_BOOKMARK_URL_MAX_LENGTH = 4096;
export const BROWSER_BOOKMARKS_MAX_COUNT = 20_000;

export const BrowserBookmarkNode = Schema.Struct({
  id: TrimmedNonEmptyString,
  parentId: Schema.NullOr(TrimmedNonEmptyString),
  title: Schema.String,
  /** Absent for folders. */
  url: Schema.optional(Schema.String),
  createdAt: Schema.Number,
});
export type BrowserBookmarkNode = typeof BrowserBookmarkNode.Type;

export const BrowserBookmarks = Schema.Struct({
  nodes: Schema.Array(BrowserBookmarkNode),
});
export type BrowserBookmarks = typeof BrowserBookmarks.Type;

/** A browser on this machine whose bookmarks can be imported. */
export const BrowserBookmarkImportSource = Schema.Struct({
  id: BrowserImportSourceId,
  name: TrimmedNonEmptyString,
  profiles: Schema.Array(BrowserImportSourceProfile),
});
export type BrowserBookmarkImportSource = typeof BrowserBookmarkImportSource.Type;

export const BrowserBookmarkImportInput = Schema.Struct({
  sourceId: BrowserImportSourceId,
  sourceProfileDirectory: TrimmedNonEmptyString,
});
export type BrowserBookmarkImportInput = typeof BrowserBookmarkImportInput.Type;
