import { it } from "@effect/vitest";
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { archivePath, createMoveArchive, moveArchiveReader } from "./projectMoveArchive.ts";

it("reads length-prefixed history repeatedly and rejects mismatched manifests", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "move-history-"));
  try {
    const path = archivePath(root, ["peer", "project", "move"]);
    const writer = await createMoveArchive(root, path);
    try {
      await NodeAssert.rejects(writer.append(2, "skipped"), /Invalid/);
      await writer.append(0, "日本語\n");
      await writer.append(1, "second");
      await NodeAssert.rejects(writer.finish(1), /count/);
      const manifest = await writer.finish(2);
      const read = await moveArchiveReader(path, manifest, 2);
      NodeAssert.equal(await read(1), "second");
      NodeAssert.equal(await read(0), "日本語\n");
      NodeAssert.equal(await read(1), "second");
      await NodeAssert.rejects(moveArchiveReader(path, manifest, 1), /count/);
      await NodeAssert.rejects(moveArchiveReader(path, manifest, 3), /Missing/);
      await NodeFSP.appendFile(path, "!");
      await NodeAssert.rejects(moveArchiveReader(path, manifest, 2), /changed/);
    } finally {
      await writer.close();
    }
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});
