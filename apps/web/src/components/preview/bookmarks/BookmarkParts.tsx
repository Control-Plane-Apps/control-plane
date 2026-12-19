import type { BrowserBookmarkNode, BrowserBookmarks, ScopedThreadRef } from "@t3tools/contracts";
import {
  bookmarkChildren,
  bookmarkDisplayTitle,
  isBookmarkFolder,
  listBrowserBookmarkFolders,
} from "@t3tools/shared/browserBookmarks";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { useFaviconForThreadUrl } from "~/browserFaviconStore";
import { removeBookmark, updateBookmark } from "~/browser/browserBookmarksStore";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { FolderIcon } from "~/icons";
import { cn } from "~/lib/utils";

import { FaviconImage } from "../PreviewFaviconIcon";

// Letter tiles for sites without a known favicon. Picked by host so a site
// keeps its color everywhere it shows.
const LETTER_COLORS = [
  "#24292f",
  "#635bff",
  "#111111",
  "#0284c7",
  "#3d4bb8",
  "#16a34a",
  "#a855f7",
  "#b45309",
  "#0f766e",
  "#475569",
  "#ea580c",
  "#0ea5e9",
] as const;

export function bookmarkHost(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return url;
  }
}

export function letterColor(seed: string): string {
  let hash = 0;
  for (let index = 0; index < seed.length; index += 1) {
    hash = (hash * 31 + seed.charCodeAt(index)) | 0;
  }
  return LETTER_COLORS[Math.abs(hash) % LETTER_COLORS.length]!;
}

/** The site's favicon when this Project has seen it, otherwise a colored letter. */
export function BookmarkSiteIcon(props: {
  threadRef: ScopedThreadRef;
  node: BrowserBookmarkNode;
  /** Pixel size of the square: 15 in the bar, 16 in lists, 26 on new tab tiles. */
  size: 15 | 16 | 26;
}) {
  const url = props.node.url ?? "";
  const favicon = useFaviconForThreadUrl(props.threadRef, url);
  const title = bookmarkDisplayTitle(props.node);
  const sizeClass =
    props.size === 26 ? "size-[26px]" : props.size === 16 ? "size-4" : "size-[15px]";
  const letter = (
    <span
      aria-hidden="true"
      className={cn(
        "flex shrink-0 items-center justify-center font-semibold leading-none text-white",
        sizeClass,
        props.size === 26
          ? "rounded-[7px] text-base"
          : props.size === 16
            ? "rounded-[4px] text-[10px]"
            : "rounded-[4px] text-[9px]",
      )}
      style={{ backgroundColor: letterColor(bookmarkHost(url)) }}
    >
      {title.slice(0, 1).toUpperCase()}
    </span>
  );
  return (
    <FaviconImage
      sources={[favicon]}
      fallback={letter}
      className={cn("shrink-0 rounded object-contain", sizeClass)}
    />
  );
}

/** A folder tile: the colors of its first four bookmarks in a 2 by 2 grid. */
export function BookmarkFolderGlyph(props: { bookmarks: BrowserBookmarks; folderId: string }) {
  const colors = bookmarkChildren(props.bookmarks, props.folderId)
    .filter((node) => node.url !== undefined)
    .slice(0, 4)
    .map((node) => ({ id: node.id, color: letterColor(bookmarkHost(node.url ?? "")) }));
  if (colors.length === 0) return <FolderIcon className="size-[26px] text-ink-65" />;
  return (
    <span aria-hidden="true" className="grid grid-cols-[13px_13px] gap-1">
      {colors.map(({ id, color }) => (
        <span key={id} className="size-[13px] rounded-[4px]" style={{ backgroundColor: color }} />
      ))}
    </span>
  );
}

const TOP_LEVEL = "__top__";

/**
 * Name and folder for one bookmark or folder, with Remove and Done. The
 * name is saved on Done, Return, or when the popover closes.
 */
export function BookmarkEditor(props: {
  bookmarks: BrowserBookmarks;
  node: BrowserBookmarkNode;
  onClose: () => void;
  footer?: ReactNode;
}) {
  const { node } = props;
  const [title, setTitle] = useState(node.title);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const titleRef = useRef(title);
  const changeTitle = (next: string) => {
    titleRef.current = next;
    setTitle(next);
  };

  useEffect(() => {
    inputRef.current?.select();
    // Save the name when the popover closes without Done.
    return () => {
      if (titleRef.current !== node.title) updateBookmark(node.id, { title: titleRef.current });
    };
  }, [node.id, node.title]);

  const folders = listBrowserBookmarkFolders(props.bookmarks).filter(
    (folder) => !isInside(props.bookmarks, folder.id, node.id),
  );
  const folderValue = node.parentId ?? TOP_LEVEL;
  const folderLabel = (id: string) => {
    if (id === TOP_LEVEL) return "Bookmarks";
    const folder = folders.find((entry) => entry.id === id);
    return folder ? [...folder.path, folder.title].join(" / ") : "Bookmarks";
  };

  return (
    <div className="flex w-[268px] flex-col gap-2.5 text-[13px]">
      <label className="flex items-center gap-3">
        <span className="w-11 text-ink-65">Name</span>
        <Input
          ref={inputRef}
          size="sm"
          value={title}
          onChange={(event) => changeTitle(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              props.onClose();
            }
          }}
          className="flex-1"
        />
      </label>
      <div className="flex items-center gap-3">
        <span className="w-11 text-ink-65">Folder</span>
        <Select
          value={folderValue}
          onValueChange={(value) => {
            if (typeof value !== "string") return;
            updateBookmark(node.id, { parentId: value === TOP_LEVEL ? null : value });
          }}
        >
          <SelectTrigger size="sm" className="flex-1 min-w-0" aria-label="Folder">
            <FolderIcon className="size-4 shrink-0 text-ink-80" />
            <SelectValue>{(value: string) => folderLabel(value)}</SelectValue>
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            <SelectItem value={TOP_LEVEL}>Bookmarks</SelectItem>
            {folders.map((folder) => (
              <SelectItem key={folder.id} value={folder.id}>
                <span style={{ paddingInlineStart: `${folder.path.length * 12}px` }}>
                  {folder.title}
                </span>
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      <div className="mt-1.5 flex items-center">
        <Button
          variant="ghost"
          size="sm"
          className="-ms-1 px-1 text-ink-65"
          onClick={() => {
            removeBookmark(node.id);
            props.onClose();
          }}
        >
          Remove
        </Button>
        <span className="flex-1" />
        <Button size="sm" className="rounded-full px-3.5" onClick={props.onClose}>
          Done
        </Button>
      </div>
    </div>
  );
}

/** Whether `id` is `ancestorId` or sits somewhere below it. */
function isInside(bookmarks: BrowserBookmarks, id: string, ancestorId: string): boolean {
  let current: string | null = id;
  const seen = new Set<string>();
  while (current !== null && !seen.has(current)) {
    if (current === ancestorId) return true;
    seen.add(current);
    const parent: string | null =
      bookmarks.nodes.find((node) => node.id === current)?.parentId ?? null;
    current = parent;
  }
  return false;
}

/**
 * The list shown when a folder tile or bar folder is clicked. Subfolders open
 * in place.
 */
export function BookmarkFolderList(props: {
  threadRef: ScopedThreadRef;
  bookmarks: BrowserBookmarks;
  folderId: string;
  onOpenUrl: (url: string) => void;
}) {
  const [folderId, setFolderId] = useState(props.folderId);
  const children = bookmarkChildren(props.bookmarks, folderId);
  return (
    <div role="listbox" className="flex w-[258px] flex-col">
      {children.map((node) => (
        <button
          key={node.id}
          type="button"
          role="option"
          aria-selected="false"
          className="flex h-[38px] w-full items-center gap-[11px] rounded-[10px] px-3 text-left text-[13px] hover:bg-[var(--hover)]"
          onClick={() => {
            if (isBookmarkFolder(node)) setFolderId(node.id);
            else if (node.url) props.onOpenUrl(node.url);
          }}
        >
          <span className="flex w-[18px] shrink-0 justify-center">
            {isBookmarkFolder(node) ? (
              <FolderIcon className="size-4 text-ink-80" />
            ) : (
              <BookmarkSiteIcon threadRef={props.threadRef} node={node} size={16} />
            )}
          </span>
          <span className="min-w-0 flex-1 truncate">{bookmarkDisplayTitle(node)}</span>
        </button>
      ))}
    </div>
  );
}
