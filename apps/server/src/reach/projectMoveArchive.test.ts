import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { archivePath, createMoveArchive, moveArchiveReader } from "./projectMoveArchive.ts";

const failure = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => error.message);

it.layer(NodeServices.layer)("move history archive", (it) => {
  it.effect("reads length-prefixed history repeatedly and rejects mismatched manifests", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "move-history-" });
      const path = yield* archivePath(root, ["peer", "project", "move"]);
      const manifest = yield* Effect.scoped(
        Effect.gen(function* () {
          const writer = yield* createMoveArchive(root, path);
          assert.match(yield* failure(writer.append(2, "skipped")), /Invalid/);
          yield* writer.append(0, "日本語\n");
          yield* writer.append(1, "second");
          assert.match(yield* failure(writer.finish(1)), /count/);
          return yield* writer.finish(2);
        }),
      );
      assert.deepStrictEqual(
        (yield* fs.readDirectory(root)).filter((name) => name.endsWith(".tmp")),
        [],
      );
      const read = yield* moveArchiveReader(path, manifest, 2);
      assert.strictEqual(yield* read(1), "second");
      assert.strictEqual(yield* read(0), "日本語\n");
      assert.strictEqual(yield* read(1), "second");
      assert.match(yield* failure(moveArchiveReader(path, manifest, 1)), /count/);
      assert.match(yield* failure(moveArchiveReader(path, manifest, 3)), /Missing/);
      yield* fs.writeFileString(path, "!", { flag: "a" });
      assert.match(yield* failure(moveArchiveReader(path, manifest, 2)), /changed/);
    }),
  );

  it.effect("removes the temporary file when the writer scope closes unfinished", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "move-history-" });
      const path = yield* archivePath(root, ["peer", "project", "abandoned"]);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const writer = yield* createMoveArchive(root, path);
          yield* writer.append(0, "kept only until close");
        }),
      );
      assert.deepStrictEqual(yield* fs.readDirectory(root), []);
    }),
  );
});
