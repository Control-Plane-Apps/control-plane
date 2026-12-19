import {
  BrowserBookmarkImportInput,
  BrowserBookmarkImportSource,
  BrowserBookmarks,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  listBookmarkImportSources,
  readBookmarkImport,
} from "../../preview/BrowserImport/BookmarkImport.ts";
import * as DesktopBrowserBookmarks from "../../settings/DesktopBrowserBookmarks.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const getBrowserBookmarks = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_GET_BOOKMARKS_CHANNEL,
  payload: Schema.Void,
  result: BrowserBookmarks,
  handler: Effect.fn("desktop.ipc.browserBookmarks.get")(function* () {
    const store = yield* DesktopBrowserBookmarks.DesktopBrowserBookmarks;
    return yield* store.get;
  }),
});

export const setBrowserBookmarks = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_SET_BOOKMARKS_CHANNEL,
  payload: BrowserBookmarks,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.browserBookmarks.set")(function* (bookmarks) {
    const store = yield* DesktopBrowserBookmarks.DesktopBrowserBookmarks;
    yield* store.set(bookmarks);
  }),
});

export const listBrowserBookmarkImportSources = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_BOOKMARK_IMPORT_SOURCES_CHANNEL,
  payload: Schema.Void,
  result: Schema.Array(BrowserBookmarkImportSource),
  handler: Effect.fn("desktop.ipc.browserBookmarks.listImportSources")(function* () {
    return yield* listBookmarkImportSources();
  }),
});

export const importBrowserBookmarks = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_IMPORT_BOOKMARKS_CHANNEL,
  payload: BrowserBookmarkImportInput,
  result: BrowserBookmarks,
  handler: Effect.fn("desktop.ipc.browserBookmarks.import")(function* (input) {
    return yield* readBookmarkImport(input);
  }),
});
