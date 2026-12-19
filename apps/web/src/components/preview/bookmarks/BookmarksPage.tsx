import type {
  BrowserBookmarkImportSource,
  BrowserBookmarkNode,
  ScopedThreadRef,
} from "@t3tools/contracts";
import {
  bookmarkChildren,
  bookmarkDisplayTitle,
  isBookmarkFolder,
  listBrowserBookmarkFolders,
  searchBrowserBookmarks,
} from "@t3tools/shared/browserBookmarks";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useCallback, useState } from "react";

import { openUrlInPreview } from "~/browser/openFileInPreview";
import { recordVisitForThread } from "~/browserHistoryStore";
import { previewEnvironment } from "~/state/preview";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  createBookmarkFolder,
  importBookmarks,
  useBrowserBookmarksLoaded,
} from "~/browser/browserBookmarksStore";
import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { Popover, PopoverPopup } from "~/components/ui/popover";
import { toastManager } from "~/components/ui/toast";
import { SearchIcon } from "~/icons";

import { previewBridge } from "../previewBridge";
import { BookmarkEditor, BookmarkSiteIcon, bookmarkHost } from "./BookmarkParts";

/** The Bookmarks tab in the side panel. A bookmark opens in a new browser tab. */
export function BookmarksSurface(props: { threadRef: ScopedThreadRef }) {
  const { threadRef } = props;
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const openUrl = useCallback(
    (url: string) => {
      void openUrlInPreview({ threadRef, url, openPreview }).then((result) => {
        if (isAtomCommandInterrupted(result)) return;
        if (result._tag === "Success") {
          recordVisitForThread(threadRef, url);
          return;
        }
        console.error(squashAtomCommandFailure(result));
        toastManager.add({ type: "error", title: "Could not open the bookmark" });
      });
    },
    [openPreview, threadRef],
  );
  return <BookmarksPage threadRef={threadRef} onOpenUrl={openUrl} />;
}

interface Section {
  readonly id: string | null;
  readonly title: string;
  readonly rows: ReadonlyArray<BrowserBookmarkNode>;
}

/**
 * All bookmarks: search, one section per folder, New folder and Import.
 * Right-click a row or a folder heading to rename, move or remove it.
 */
export function BookmarksPage(props: {
  threadRef: ScopedThreadRef;
  onOpenUrl: (url: string) => void;
}) {
  const bookmarks = useBrowserBookmarksLoaded();
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<{ id: string; anchor: Element } | null>(null);
  const editingNode = editing && bookmarks.nodes.find((node) => node.id === editing.id);

  const sections: Section[] = query.trim()
    ? [{ id: null, title: "Results", rows: searchBrowserBookmarks(bookmarks, query) }]
    : [
        {
          id: null,
          title: "Bookmarks",
          rows: bookmarkChildren(bookmarks, null).filter((node) => !isBookmarkFolder(node)),
        },
        ...listBrowserBookmarkFolders(bookmarks).map((folder) => ({
          id: folder.id,
          title: [...folder.path, folder.title].join(" / "),
          rows: bookmarkChildren(bookmarks, folder.id).filter((node) => !isBookmarkFolder(node)),
        })),
      ];

  const edit = (id: string, anchor: Element) => setEditing({ id, anchor });

  return (
    <div className="flex h-full min-h-0 justify-center overflow-y-auto px-5 pt-7 pb-10">
      <div className="flex w-full max-w-[520px] flex-col gap-[26px]">
        <div className="flex items-center gap-2.5">
          <label className="flex h-9 flex-1 items-center gap-[9px] rounded-full bg-[var(--surface-3)] px-3.5 text-[13px] dark:bg-[var(--selected)]">
            <SearchIcon className="size-4 shrink-0 text-ink-50" />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search bookmarks"
              aria-label="Search bookmarks"
              className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-ink-50"
            />
          </label>
          <Button
            variant="secondary"
            size="sm"
            className="rounded-full px-3.5"
            onClick={(event) => {
              const anchor = event.currentTarget;
              edit(createBookmarkFolder("New folder"), anchor);
            }}
          >
            New folder
          </Button>
          <ImportButton />
        </div>

        {sections.map((section) =>
          section.rows.length === 0 && (section.id === null || query.trim()) ? null : (
            <section key={section.id ?? section.title}>
              <h2
                className="flex gap-1.5 pb-[3px] text-[13px] leading-5 font-normal text-ink-65"
                onContextMenu={(event) => {
                  if (section.id === null) return;
                  event.preventDefault();
                  edit(section.id, event.currentTarget);
                }}
              >
                <span className="truncate">{section.title}</span>
                <span className="text-ink-50">{section.rows.length}</span>
              </h2>
              {section.rows.map((node) => (
                <button
                  key={node.id}
                  type="button"
                  className="flex min-h-[34px] w-full items-center gap-2.5 text-left text-[13px] leading-5"
                  onClick={() => node.url && props.onOpenUrl(node.url)}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    edit(node.id, event.currentTarget);
                  }}
                >
                  <BookmarkSiteIcon threadRef={props.threadRef} node={node} size={16} />
                  <span className="min-w-0 flex-1 truncate">{bookmarkDisplayTitle(node)}</span>
                  <span className="shrink-0 text-ink-50 tabular-nums">
                    {bookmarkHost(node.url ?? "")}
                  </span>
                </button>
              ))}
            </section>
          ),
        )}
      </div>

      <Popover
        open={editingNode != null}
        onOpenChange={(open) => {
          if (!open) setEditing(null);
        }}
      >
        {editing && editingNode ? (
          <PopoverPopup
            anchor={editing.anchor}
            align="end"
            sideOffset={6}
            className="rounded-[20px]"
          >
            <BookmarkEditor
              key={editingNode.id}
              bookmarks={bookmarks}
              node={editingNode}
              onClose={() => setEditing(null)}
            />
          </PopoverPopup>
        ) : null}
      </Popover>
    </div>
  );
}

/** Lists browsers on this machine whose bookmarks can be brought over. */
function ImportButton() {
  const [sources, setSources] = useState<ReadonlyArray<BrowserBookmarkImportSource> | null>(null);

  const run = (source: BrowserBookmarkImportSource, directory: string) => {
    importBookmarks({ sourceId: source.id, sourceProfileDirectory: directory })
      .then((added) =>
        toastManager.add({
          type: "success",
          title:
            added === 1
              ? `Imported 1 bookmark from ${source.name}`
              : `Imported ${added} bookmarks from ${source.name}`,
        }),
      )
      .catch(() =>
        toastManager.add({
          type: "error",
          title: `Could not import bookmarks from ${source.name}`,
        }),
      );
  };

  return (
    <Menu
      onOpenChange={(open) => {
        if (!open || !previewBridge) return;
        previewBridge
          .listBookmarkImportSources()
          .then(setSources)
          .catch(() => setSources([]));
      }}
    >
      <MenuTrigger
        render={<Button variant="secondary" size="sm" className="rounded-full px-3.5" />}
      >
        Import
      </MenuTrigger>
      <MenuPopup align="end">
        {sources === null ? null : sources.length === 0 ? (
          <MenuItem disabled>No browsers with bookmarks found</MenuItem>
        ) : (
          sources.flatMap((source) =>
            source.profiles.map((profile) => (
              <MenuItem
                key={`${source.id}:${profile.directory}`}
                onClick={() => run(source, profile.directory)}
              >
                {source.profiles.length > 1 ? `${source.name}, ${profile.name}` : source.name}
              </MenuItem>
            )),
          )
        )}
      </MenuPopup>
    </Menu>
  );
}
