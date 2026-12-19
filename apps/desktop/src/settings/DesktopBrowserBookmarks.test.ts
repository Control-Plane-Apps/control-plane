// @effect-diagnostics nodeBuiltinImport:off - Builds paths inside a temporary directory.
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { BrowserBookmarks } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { makeAt } from "./DesktopBrowserBookmarks.ts";

const sample: BrowserBookmarks = {
  nodes: [
    { id: "f", parentId: null, title: "Reading", createdAt: 1 },
    { id: "a", parentId: "f", title: "A", url: "https://a.test/", createdAt: 2 },
  ],
};

describe("DesktopBrowserBookmarks", () => {
  it.effect("saves and reads back the set, and reads a missing or broken file as empty", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cp-bookmarks-" });
      const filePath = NodePath.join(directory, "nested", "browser-bookmarks.json");
      const store = yield* makeAt(filePath);

      assert.deepEqual(yield* store.get, { nodes: [] });
      yield* Effect.all([store.set(sample), store.set(sample)], { concurrency: "unbounded" });
      assert.deepEqual(yield* store.get, sample);
      assert.deepEqual(
        (yield* fileSystem.readDirectory(NodePath.dirname(filePath))).filter((name) =>
          name.endsWith(".tmp"),
        ),
        [],
      );

      yield* fileSystem.writeFileString(filePath, "{ not json");
      assert.deepEqual(yield* store.get, { nodes: [] });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
