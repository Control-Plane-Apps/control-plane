// @effect-diagnostics nodeBuiltinImport:off - Resolves the fixture files next to this test.
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { HostProcessEnvironment, HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { bookmarkChildren, listBrowserBookmarkFolders } from "@t3tools/shared/browserBookmarks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { listBookmarkImportSources, readBookmarkImport } from "./BookmarkImport.ts";
import { parseChromiumBookmarks, readChromiumBookmarks } from "./ChromiumBookmarks.ts";

const fixture = (name: string) =>
  NodePath.join(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "fixtures", name);

describe("readChromiumBookmarks", () => {
  it.effect("keeps nested folders and maps the roots", () =>
    Effect.gen(function* () {
      const bookmarks = yield* readChromiumBookmarks(fixture("chrome-bookmarks-nested.json"));
      const top = bookmarkChildren(bookmarks, null);
      assert.deepEqual(
        top.map((node) => [node.title, node.url]),
        [
          ["GitHub", "https://github.com/"],
          ["Reading", undefined],
          ["Other bookmarks", undefined],
        ],
      );
      assert.deepEqual(
        listBrowserBookmarkFolders(bookmarks).map((folder) => [folder.title, folder.path]),
        [
          ["Reading", []],
          ["Later", ["Reading"]],
          ["Other bookmarks", []],
        ],
      );
      const reading = top[1]!;
      // The empty folder and the javascript: bookmarklet are left out.
      assert.deepEqual(
        bookmarkChildren(bookmarks, reading.id).map((node) => node.title),
        ["Designing calm software", "Later"],
      );
      assert.strictEqual(top[0]!.createdAt, 1_734_526_400_000);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reads a profile with no bookmarks as empty", () =>
    Effect.gen(function* () {
      const bookmarks = yield* readChromiumBookmarks(fixture("chrome-bookmarks-empty.json"));
      assert.deepEqual(bookmarks.nodes, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports a malformed or missing file", () =>
    Effect.gen(function* () {
      const malformed = yield* Effect.flip(
        readChromiumBookmarks(fixture("chrome-bookmarks-malformed.json")),
      );
      assert.strictEqual(malformed.reason, "malformed");
      const missing = yield* Effect.flip(readChromiumBookmarks(fixture("does-not-exist.json")));
      assert.strictEqual(missing.reason, "notFound");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("rejects documents without roots", () => {
    assert.throws(() => parseChromiumBookmarks({ version: 1 }));
    assert.throws(() => parseChromiumBookmarks(null));
  });
});

describe("BookmarkImport", () => {
  const withChromeHome = <A, E>(
    run: (home: string) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
  ) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cp-bookmarks-" });
      const root = NodePath.join(home, ".config", "google-chrome");
      yield* fileSystem.makeDirectory(NodePath.join(root, "Default"), { recursive: true });
      yield* fileSystem.makeDirectory(NodePath.join(root, "Profile 1"), { recursive: true });
      yield* fileSystem.writeFileString(
        NodePath.join(root, "Local State"),
        JSON.stringify({
          profile: { info_cache: { Default: { name: "Personal" }, "Profile 1": { name: "Work" } } },
        }),
      );
      yield* fileSystem.writeFileString(
        NodePath.join(root, "Default", "Bookmarks"),
        yield* fileSystem.readFileString(fixture("chrome-bookmarks-nested.json")),
      );
      return yield* run(home).pipe(
        Effect.provideService(HostProcessEnvironment, { HOME: home }),
        Effect.provideService(HostProcessPlatform, "linux"),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

  it.effect("lists only profiles that have a Bookmarks file", () =>
    withChromeHome(() =>
      Effect.gen(function* () {
        const sources = yield* listBookmarkImportSources();
        assert.deepEqual(sources, [
          { id: "chrome", name: "Chrome", profiles: [{ directory: "Default", name: "Personal" }] },
        ]);
      }),
    ),
  );

  it.effect("reads a listed profile and refuses anything else", () =>
    withChromeHome(() =>
      Effect.gen(function* () {
        const bookmarks = yield* readBookmarkImport({
          sourceId: "chrome",
          sourceProfileDirectory: "Default",
        });
        assert.isAbove(bookmarks.nodes.length, 0);
        const outside = yield* Effect.flip(
          readBookmarkImport({ sourceId: "chrome", sourceProfileDirectory: "../../etc" }),
        );
        assert.strictEqual(outside.reason, "unknownSourceProfile");
        const firefox = yield* Effect.flip(
          readBookmarkImport({ sourceId: "firefox", sourceProfileDirectory: "Default" }),
        );
        assert.strictEqual(firefox.reason, "unknownSource");
      }),
    ),
  );
});
