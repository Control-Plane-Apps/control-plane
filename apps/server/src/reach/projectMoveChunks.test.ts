import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { incomingMove, moveChunkBytes, readMoveChunk } from "./projectMoveChunks.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const failure = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => error.message);

it.layer(NodeServices.layer)("move archive chunks", (it) => {
  it.effect("resumes at a complete chunk and isolates transfers by move and peer", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "move-test-" });
      const source = paths.join(root, "source");
      const content = Buffer.alloc(moveChunkBytes + 17, 7);
      content[moveChunkBytes] = 42;
      yield* fs.writeFile(source, content);
      const archive = {
        sha256: NodeCrypto.createHash("sha256").update(content).digest("hex"),
        bytes: content.length,
      };
      const first = yield* readMoveChunk(source, archive, 0);
      const last = yield* readMoveChunk(source, archive, moveChunkBytes);
      const binding = ["peer", "project", "move"];
      const receiver = yield* incomingMove(root, binding, archive);
      assert.match(yield* failure(receiver.append(last)), /Missing/);
      assert.match(yield* failure(receiver.append({ ...first, sha256: "wrong" })), /checksum/);
      assert.strictEqual(yield* receiver.append(first), moveChunkBytes);
      assert.match(yield* failure(receiver.verify), /Incomplete/);
      const part = (yield* fs.readDirectory(root)).find((name) => name.endsWith(".part"));
      assert.ok(part);
      yield* fs.writeFileString(paths.join(root, part), "partial", { flag: "a" });
      const restarted = yield* incomingMove(root, binding, archive);
      assert.strictEqual(yield* restarted.resume, moveChunkBytes);
      assert.strictEqual(yield* restarted.append(first), moveChunkBytes);
      const other = yield* incomingMove(root, ["other", "project", "move"], archive);
      assert.strictEqual(yield* other.resume, 0);
      assert.strictEqual(yield* restarted.append(last), content.length);
      assert.strictEqual(yield* restarted.append(last), content.length);
      const path = yield* restarted.verify;
      assert.deepStrictEqual(Buffer.from(yield* fs.readFile(path)), content);
      yield* fs.writeFile(path, Buffer.alloc(content.length));
      assert.match(yield* failure(restarted.append(first)), /Conflicting/);
      assert.match(yield* failure(restarted.verify), /checksum/);
      assert.strictEqual(yield* restarted.resume, 0);
      yield* restarted.discard;
      assert.isFalse(yield* fs.exists(path));
    }),
  );

  it.effect(
    "resumes above the previous 60 MiB limit with bounded wire messages",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "move-large-" });
        const path = (yield* Path.Path).join(root, "source");
        const hash = NodeCrypto.createHash("sha256");
        const block = Buffer.alloc(moveChunkBytes);
        const blocks = 123;
        for (let i = 0; i < blocks; i++) {
          block.writeUInt32BE(i);
          hash.update(block);
          yield* fs.writeFile(path, block, { flag: "a" });
        }
        const archive = { sha256: hash.digest("hex"), bytes: blocks * block.length };
        const binding = ["peer", "project", "large"];
        let transfer = yield* incomingMove(root, binding, archive);
        let offset = yield* transfer.resume;
        while (offset < archive.bytes) {
          const chunk = yield* readMoveChunk(path, archive, offset);
          assert.ok(Buffer.byteLength(encodeJson(chunk)) < 1024 * 1024);
          offset = yield* transfer.append(chunk);
          if (offset === moveChunkBytes * 121) {
            transfer = yield* incomingMove(root, binding, archive);
            assert.strictEqual(yield* transfer.resume, offset);
          }
        }
        assert.strictEqual(Number((yield* fs.stat(yield* transfer.verify)).size), archive.bytes);
      }),
    30_000,
  );
});
