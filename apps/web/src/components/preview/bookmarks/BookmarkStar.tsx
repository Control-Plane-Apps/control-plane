import { findBookmarkByUrl, normalizeBookmarkUrl } from "@t3tools/shared/browserBookmarks";

import { bookmarkPage, useBrowserBookmarksLoaded } from "~/browser/browserBookmarksStore";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { StarIcon } from "~/icons";
import { cn } from "~/lib/utils";

import { BookmarkEditor } from "./BookmarkParts";

/**
 * Saves the page (one click, or Cmd+D) and opens the editor for it. A page
 * that is already saved just opens the editor.
 */
export function bookmarkCurrentPage(page: { url: string; title: string }): boolean {
  return bookmarkPage(page) !== null;
}

/**
 * The star inside the address bar. Filled blue while the page is saved.
 * `open` is owned by the caller so Cmd+D and the "..." menu can open the same
 * editor.
 */
export function BookmarkStar(props: {
  url: string;
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const bookmarks = useBrowserBookmarksLoaded();
  const node = findBookmarkByUrl(bookmarks, props.url);
  if (normalizeBookmarkUrl(props.url) === null) return null;
  const saved = node !== undefined;

  return (
    <Popover
      open={props.open && saved}
      onOpenChange={(open) => {
        if (!open) props.onOpenChange(false);
      }}
    >
      <PopoverTrigger
        type="button"
        aria-label={saved ? "Edit bookmark" : "Bookmark this page"}
        aria-pressed={saved}
        className="flex size-6 shrink-0 items-center justify-center rounded-full text-ink-50 hover:text-foreground"
        onClick={(event) => {
          event.preventDefault();
          if (!saved && !bookmarkCurrentPage({ url: props.url, title: props.title })) return;
          props.onOpenChange(true);
        }}
      >
        <StarIcon
          className={cn("size-4", saved && "text-[var(--agent)]")}
          fill={saved ? "currentColor" : "none"}
        />
      </PopoverTrigger>
      {node ? (
        <PopoverPopup align="end" sideOffset={8} className="rounded-[20px]">
          <BookmarkEditor
            bookmarks={bookmarks}
            node={node}
            onClose={() => props.onOpenChange(false)}
          />
        </PopoverPopup>
      ) : null}
    </Popover>
  );
}
