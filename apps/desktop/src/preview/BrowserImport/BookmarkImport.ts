/**
 * Bookmark import from Chromium-family browsers on this machine. Sources and
 * profiles come from the same registry the cookie import uses; a profile is
 * offered only when it has a `Bookmarks` file.
 *
 * @module BookmarkImport
 */
import type { BrowserBookmarkImportInput, BrowserBookmarkImportSource } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { readChromiumBookmarks } from "./ChromiumBookmarks.ts";
import {
  BROWSER_IMPORT_SOURCES,
  listSourceProfiles,
  sourcePathContext,
  type BrowserImportPathContext,
  type BrowserImportSourceDefinition,
} from "./Sources.ts";

export class BrowserBookmarkImportError extends Schema.TaggedError<BrowserBookmarkImportError>()(
  "BrowserBookmarkImportError",
  {
    sourceId: Schema.String,
    reason: Schema.Literals(["unknownSource", "unknownSourceProfile", "readFailed", "malformed"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Importing bookmarks from ${this.sourceId} failed: ${this.reason}.`;
  }
}

const bookmarksPath = (
  definition: BrowserImportSourceDefinition,
  context: BrowserImportPathContext,
  directory: string,
): string | undefined => {
  const root = definition.userDataDirectory(context);
  return root === undefined ? undefined : context.path.join(root, directory, "Bookmarks");
};

const isFile = (path: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* fileSystem.stat(path).pipe(
      Effect.map((info) => info.type === "File"),
      Effect.orElseSucceed(() => false),
    );
  });

const profilesWithBookmarks = Effect.fnUntraced(function* (
  definition: BrowserImportSourceDefinition,
  context: BrowserImportPathContext,
) {
  if (definition.engine !== "chromium" || !definition.platforms.includes(context.platform)) {
    return [];
  }
  const profiles = yield* listSourceProfiles(definition, context);
  const found = yield* Effect.forEach(profiles, (profile) => {
    const path = bookmarksPath(definition, context, profile.directory);
    return path === undefined
      ? Effect.succeed(undefined)
      : isFile(path).pipe(
          Effect.map((exists) =>
            exists ? { directory: profile.directory, name: profile.name } : undefined,
          ),
        );
  });
  return found.filter((profile) => profile !== undefined);
});

/** Chromium-family browsers with at least one profile that has bookmarks. */
export const listBookmarkImportSources = Effect.fn("BookmarkImport.listSources")(function* () {
  const context = yield* sourcePathContext;
  const sources: BrowserBookmarkImportSource[] = [];
  for (const definition of BROWSER_IMPORT_SOURCES) {
    const profiles = yield* profilesWithBookmarks(definition, context);
    if (profiles.length > 0) sources.push({ id: definition.id, name: definition.name, profiles });
  }
  return sources;
});

/**
 * Reads one profile's bookmarks. The profile directory arrives over IPC, so it
 * is honoured only when the listing reported it, which keeps `..` from walking
 * out of the browser's user-data directory.
 */
export const readBookmarkImport = Effect.fn("BookmarkImport.read")(function* (
  input: BrowserBookmarkImportInput,
) {
  const context = yield* sourcePathContext;
  const definition = BROWSER_IMPORT_SOURCES.find(
    (candidate) => candidate.id === input.sourceId && candidate.engine === "chromium",
  );
  if (!definition) {
    return yield* new BrowserBookmarkImportError({
      sourceId: input.sourceId,
      reason: "unknownSource",
    });
  }
  const profiles = yield* profilesWithBookmarks(definition, context);
  const profile = profiles.find(
    (candidate) => candidate.directory === input.sourceProfileDirectory,
  );
  const path = profile && bookmarksPath(definition, context, profile.directory);
  if (path === undefined) {
    return yield* new BrowserBookmarkImportError({
      sourceId: input.sourceId,
      reason: "unknownSourceProfile",
    });
  }
  return yield* readChromiumBookmarks(path).pipe(
    Effect.mapError(
      (cause) =>
        new BrowserBookmarkImportError({
          sourceId: input.sourceId,
          reason: cause.reason === "malformed" ? "malformed" : "readFailed",
          cause,
        }),
    ),
  );
});
