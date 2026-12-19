/**
 * The in-app browser's bookmarks, one file for the whole desktop app. They are
 * the same in every Project and environment, like the browser's profiles and
 * cookies, so they live beside the client settings rather than in any server.
 *
 * @module DesktopBrowserBookmarks
 */
import { BrowserBookmarks } from "@t3tools/contracts";
import { normalizeBrowserBookmarks } from "@t3tools/shared/browserBookmarks";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(BrowserBookmarks));

export class DesktopBrowserBookmarksWriteError extends Schema.TaggedError<DesktopBrowserBookmarksWriteError>()(
  "DesktopBrowserBookmarksWriteError",
  {
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not save browser bookmarks at ${this.path}.`;
  }
}

export class DesktopBrowserBookmarks extends Context.Service<
  DesktopBrowserBookmarks,
  {
    /** The saved set. A missing or unreadable file reads as empty. */
    readonly get: Effect.Effect<BrowserBookmarks>;
    readonly set: (
      bookmarks: BrowserBookmarks,
    ) => Effect.Effect<void, DesktopBrowserBookmarksWriteError>;
  }
>()("@t3tools/desktop/settings/DesktopBrowserBookmarks") {}

export const BROWSER_BOOKMARKS_FILE_NAME = "browser-bookmarks.json";

export const makeAt = (filePath: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Writes go through a temporary file and a rename, one at a time, so a
    // crash or two quick saves never leave a half-written file behind.
    const writeLock = yield* Semaphore.make(1);
    let writes = 0;

    const get = fileSystem.readFileString(filePath).pipe(
      Effect.map((raw) => normalizeBrowserBookmarks(decodeJson(raw))),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not read browser bookmarks.", cause).pipe(
          Effect.annotateLogs({ filePath }),
          Effect.as(normalizeBrowserBookmarks(undefined)),
        ),
      ),
      Effect.withSpan("desktop.browserBookmarks.get"),
    );

    const set = (bookmarks: BrowserBookmarks) =>
      Effect.gen(function* () {
        writes += 1;
        const tempPath = `${filePath}.${process.pid}.${writes}.tmp`;
        const encoded = `${encodeJson(normalizeBrowserBookmarks(bookmarks))}\n`;
        yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true });
        yield* fileSystem.writeFileString(tempPath, encoded);
        yield* fileSystem.rename(tempPath, filePath);
      }).pipe(
        Effect.mapError(
          (cause) => new DesktopBrowserBookmarksWriteError({ path: filePath, cause }),
        ),
        writeLock.withPermits(1),
        Effect.withSpan("desktop.browserBookmarks.set"),
      );

    return DesktopBrowserBookmarks.of({ get, set });
  });

export const layer = Layer.effect(
  DesktopBrowserBookmarks,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const path = yield* Path.Path;
    return yield* makeAt(path.join(environment.stateDir, BROWSER_BOOKMARKS_FILE_NAME));
  }),
);

export const layerTest = (initial: BrowserBookmarks = { nodes: [] }) =>
  Layer.effect(
    DesktopBrowserBookmarks,
    Effect.gen(function* () {
      const ref = yield* Ref.make(initial);
      return DesktopBrowserBookmarks.of({
        get: Ref.get(ref),
        set: (bookmarks) => Ref.set(ref, bookmarks),
      });
    }),
  );
