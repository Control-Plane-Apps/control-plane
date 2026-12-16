import { it } from "@effect/vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archivePath, createMoveArchive, moveArchiveReader } from "./projectMoveArchive.ts";

it("reads length-prefixed history repeatedly and rejects mismatched manifests", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "move-history-"));
  try {
    const path = archivePath(root, ["peer", "project", "move"]);
    const writer = await createMoveArchive(root, path);
    try {
      await assert.rejects(writer.append(2, "skipped"), /Invalid/);
      await writer.append(0, "日本語\n");
      await writer.append(1, "second");
      await assert.rejects(writer.finish(1), /count/);
      const manifest = await writer.finish(2);
      const read = await moveArchiveReader(path, manifest, 2);
      assert.equal(await read(1), "second");
      assert.equal(await read(0), "日本語\n");
      assert.equal(await read(1), "second");
      await assert.rejects(moveArchiveReader(path, manifest, 1), /count/);
      await assert.rejects(moveArchiveReader(path, manifest, 3), /Missing/);
      await fs.appendFile(path, "!");
      await assert.rejects(moveArchiveReader(path, manifest, 2), /changed/);
    } finally {
      await writer.close();
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
