import type { BrowserBookmarkNode, ScopedThreadRef } from "@t3tools/contracts";
import {
  bookmarkChildren,
  bookmarkDisplayTitle,
  isBookmarkFolder,
} from "@t3tools/shared/browserBookmarks";
import { useState } from "react";

import { useBrowserBookmarksLoaded } from "~/browser/browserBookmarksStore";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "~/components/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { FolderIcon } from "~/icons";

import { BookmarkFolderGlyph, BookmarkFolderList, BookmarkSiteIcon } from "./BookmarkParts";

/** Two rows of six, like the board; the rest are on the Bookmarks page. */
const MAX_TILES = 12;

const TILE_SQUARE =
  "flex size-[52px] items-center justify-center rounded-2xl bg-[var(--surface-3)] dark:bg-[var(--selected)]";

/** Top-level bookmarks and folders as tiles on the new tab page. */
export function BookmarkTiles(props: {
  threadRef: ScopedThreadRef;
  onOpenUrl: (url: string) => void;
}) {
  const bookmarks = useBrowserBookmarksLoaded();
  const [openFolderId, setOpenFolderId] = useState<string | null>(null);
  const tiles = bookmarkChildren(bookmarks, null).slice(0, MAX_TILES);
  if (tiles.length === 0) return null;

  return (
    <div className="grid grid-cols-6 justify-items-center gap-y-4">
      {tiles.map((node) => {
        const label = (
          <span className="w-[72px] truncate text-center text-xs leading-4 text-ink-65">
            {bookmarkDisplayTitle(node)}
          </span>
        );
        if (!isBookmarkFolder(node)) {
          return (
            <button
              key={node.id}
              type="button"
              className="flex w-[72px] flex-col items-center gap-2"
              onClick={() => node.url && props.onOpenUrl(node.url)}
            >
              <span className={TILE_SQUARE}>
                <BookmarkSiteIcon threadRef={props.threadRef} node={node} size={26} />
              </span>
              {label}
            </button>
          );
        }
        return (
          <Popover
            key={node.id}
            open={openFolderId === node.id}
            onOpenChange={(open) => setOpenFolderId(open ? node.id : null)}
          >
            <PopoverTrigger type="button" className="flex w-[72px] flex-col items-center gap-2">
              <span className={TILE_SQUARE}>
                <BookmarkFolderGlyph bookmarks={bookmarks} folderId={node.id} />
              </span>
              {label}
            </PopoverTrigger>
            <PopoverPopup
              align="center"
              sideOffset={8}
              className="rounded-[18px]"
              viewportClassName="py-1.5 [--viewport-inline-padding:--spacing(1.5)]"
            >
              <BookmarkFolderList
                threadRef={props.threadRef}
                bookmarks={bookmarks}
                folderId={node.id}
                onOpenUrl={(url) => {
                  setOpenFolderId(null);
                  props.onOpenUrl(url);
                }}
              />
            </PopoverPopup>
          </Popover>
        );
      })}
    </div>
  );
}

/**
 * The bookmarks bar under the address bar. Shown only when the browser fills
 * the window (the panel is maximized); the caller decides.
 */
export function BookmarksBar(props: {
  threadRef: ScopedThreadRef;
  onOpenUrl: (url: string) => void;
}) {
  const bookmarks = useBrowserBookmarksLoaded();
  const items = bookmarkChildren(bookmarks, null);
  if (items.length === 0) return null;

  const renderMenuItems = (parentId: string) =>
    bookmarkChildren(bookmarks, parentId).map((child: BrowserBookmarkNode) =>
      isBookmarkFolder(child) ? (
        <MenuSub key={child.id}>
          <MenuSubTrigger>
            <FolderIcon className="size-4 text-ink-80" />
            <span className="truncate">{bookmarkDisplayTitle(child)}</span>
          </MenuSubTrigger>
          <MenuSubPopup>{renderMenuItems(child.id)}</MenuSubPopup>
        </MenuSub>
      ) : (
        <MenuItem key={child.id} onClick={() => child.url && props.onOpenUrl(child.url)}>
          <BookmarkSiteIcon threadRef={props.threadRef} node={child} size={16} />
          <span className="truncate">{bookmarkDisplayTitle(child)}</span>
        </MenuItem>
      ),
    );

  const itemClass =
    "flex h-7 max-w-48 shrink-0 items-center gap-[7px] rounded-[14px] px-2.5 text-xs leading-4 text-ink-80 hover:bg-[var(--hover)]";

  return (
    <div
      aria-label="Bookmarks bar"
      className="flex h-[34px] shrink-0 items-center gap-0.5 overflow-hidden px-3 pb-1.5"
    >
      {items.map((node) =>
        isBookmarkFolder(node) ? (
          <Menu key={node.id}>
            <MenuTrigger type="button" className={itemClass}>
              <FolderIcon className="size-[15px] shrink-0" />
              <span className="truncate">{bookmarkDisplayTitle(node)}</span>
            </MenuTrigger>
            <MenuPopup align="start">{renderMenuItems(node.id)}</MenuPopup>
          </Menu>
        ) : (
          <button
            key={node.id}
            type="button"
            className={itemClass}
            onClick={() => node.url && props.onOpenUrl(node.url)}
          >
            <BookmarkSiteIcon threadRef={props.threadRef} node={node} size={15} />
            <span className="truncate">{bookmarkDisplayTitle(node)}</span>
          </button>
        ),
      )}
    </div>
  );
}
