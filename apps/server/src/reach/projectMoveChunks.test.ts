import { it } from "@effect/vitest";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { incomingMove, moveChunkBytes, readMoveChunk } from "./projectMoveChunks.ts";

it("resumes at a complete chunk and isolates transfers by move and peer", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "move-test-"));
  try {
    const source = join(root, "source");
    const content = Buffer.alloc(moveChunkBytes + 17, 7);
    content[moveChunkBytes] = 42;
    await fs.writeFile(source, content);
    const archive = {
      sha256: createHash("sha256").update(content).digest("hex"),
      bytes: content.length,
    };
    const first = await readMoveChunk(source, archive, 0);
    const last = await readMoveChunk(source, archive, moveChunkBytes);
    const binding = ["peer", "project", "move"];
    const receiver = incomingMove(root, binding, archive);
    await assert.rejects(receiver.append(last), /Missing/);
    await assert.rejects(receiver.append({ ...first, sha256: "wrong" }), /checksum/);
    assert.equal(await receiver.append(first), moveChunkBytes);
    await assert.rejects(receiver.verify(), /Incomplete/);
    const part = (await fs.readdir(root)).find((name) => name.endsWith(".part"));
    assert.ok(part);
    await fs.appendFile(join(root, part), "partial");
    const restarted = incomingMove(root, binding, archive);
    assert.equal(await restarted.resume(), moveChunkBytes);
    assert.equal(await restarted.append(first), moveChunkBytes);
    assert.equal(await incomingMove(root, ["other", "project", "move"], archive).resume(), 0);
    assert.equal(await restarted.append(last), content.length);
    assert.equal(await restarted.append(last), content.length);
    const path = await restarted.verify();
    assert.deepEqual(await fs.readFile(path), content);
    await fs.writeFile(path, Buffer.alloc(content.length));
    await assert.rejects(restarted.append(first), /Conflicting/);
    await assert.rejects(restarted.verify(), /checksum/);
    assert.equal(await restarted.resume(), 0);
    await restarted.discard();
    await assert.rejects(fs.stat(path), { code: "ENOENT" });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
