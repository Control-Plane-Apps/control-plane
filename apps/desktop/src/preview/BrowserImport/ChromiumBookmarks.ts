/**
 * Reads a Chromium `Bookmarks` file (Chrome, Edge, Brave, Helium and the other
 * forks share the format) into Control Plane's flat bookmark shape.
 *
 * The bookmarks bar becomes the top level. "Other bookmarks" and "Mobile
 * bookmarks" come over as folders of those names when they hold anything.
 * Unlike cookies, the file is plain JSON that Chromium replaces atomically, so
 * it needs no keychain access and the browser may stay open.
 *
 * @module ChromiumBookmarks
 */
import type { BrowserBookmarkNode, BrowserBookmarks } from "@t3tools/contracts";
import { normalizeBookmarkUrl } from "@t3tools/shared/browserBookmarks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

export class ChromiumBookmarksReadError extends Schema.TaggedError<ChromiumBookmarksReadError>()(
  "ChromiumBookmarksReadError",
  {
    reason: Schema.Literals(["notFound", "readFailed", "malformed"]),
    path: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Could not read Chromium bookmarks (${this.reason}) at ${this.path}.`;
  }
}

/** Chromium stores times as microseconds since 1601-01-01 UTC. */
const WINDOWS_EPOCH_OFFSET_MS = 11_644_473_600_000;
const MAX_DEPTH = 64;

function chromiumTimeToMs(value: unknown): number {
  if (typeof value !== "string" || !/^\d+$/.test(value)) return 0;
  const ms = Number(value) / 1000 - WINDOWS_EPOCH_OFFSET_MS;
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : 0;
}

const ROOTS: ReadonlyArray<{ readonly key: string; readonly folderTitle: string | null }> = [
  { key: "bookmark_bar", folderTitle: null },
  { key: "other", folderTitle: "Other bookmarks" },
  { key: "synced", folderTitle: "Mobile bookmarks" },
];

/**
 * Converts the parsed JSON. Throws when the document has no `roots` object;
 * individual entries that do not look like bookmarks or folders are skipped.
 * Node ids are local to this result.
 */
export function parseChromiumBookmarks(document: unknown): BrowserBookmarks {
  if (!document || typeof document !== "object") throw new Error("Not an object");
  const roots = (document as { roots?: unknown }).roots;
  if (!roots || typeof roots !== "object" || Array.isArray(roots)) {
    throw new Error("Missing roots");
  }
  const nodes: BrowserBookmarkNode[] = [];
  let sequence = 0;
  const nextId = () => `chromium-${(sequence += 1)}`;

  // Returns whether anything usable was added under `parentId`.
  const walk = (children: unknown, parentId: string | null, depth: number): boolean => {
    if (!Array.isArray(children) || depth > MAX_DEPTH) return false;
    let addedAny = false;
    for (const child of children) {
      if (!child || typeof child !== "object") continue;
      const entry = child as Record<string, unknown>;
      const title = typeof entry.name === "string" ? entry.name : "";
      const createdAt = chromiumTimeToMs(entry.date_added);
      if (entry.type === "url") {
        const url = typeof entry.url === "string" ? normalizeBookmarkUrl(entry.url) : null;
        if (url === null) continue;
        nodes.push({ id: nextId(), parentId, title, url, createdAt });
        addedAny = true;
      } else if (entry.type === "folder") {
        const id = nextId();
        const index = nodes.length;
        nodes.push({ id, parentId, title, createdAt });
        if (walk(entry.children, id, depth + 1)) {
          addedAny = true;
        } else {
          nodes.splice(index, 1);
        }
      }
    }
    return addedAny;
  };

  for (const { key, folderTitle } of ROOTS) {
    const root = (roots as Record<string, unknown>)[key];
    if (!root || typeof root !== "object") continue;
    const children = (root as { children?: unknown }).children;
    if (folderTitle === null) {
      walk(children, null, 0);
      continue;
    }
    const id = nextId();
    const index = nodes.length;
    nodes.push({ id, parentId: null, title: folderTitle, createdAt: 0 });
    if (!walk(children, id, 1)) nodes.splice(index, 1);
  }
  return { nodes };
}

/** Reads and parses a profile's `Bookmarks` file. */
export const readChromiumBookmarks = Effect.fn("ChromiumBookmarks.read")(function* (
  bookmarksPath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const raw = yield* fileSystem.readFileString(bookmarksPath).pipe(
    Effect.mapError(
      (cause) =>
        new ChromiumBookmarksReadError({
          reason: cause.reason._tag === "NotFound" ? "notFound" : "readFailed",
          path: bookmarksPath,
          cause,
        }),
    ),
  );
  return yield* Effect.try({
    try: () => parseChromiumBookmarks(decodeJson(raw)),
    catch: (cause) =>
      new ChromiumBookmarksReadError({ reason: "malformed", path: bookmarksPath, cause }),
  });
});
