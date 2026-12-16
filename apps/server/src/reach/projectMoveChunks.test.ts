import { it } from "@effect/vitest";
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { incomingMove, moveChunkBytes, readMoveChunk } from "./projectMoveChunks.ts";

it("resumes at a complete chunk and isolates transfers by move and peer", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "move-test-"));
  try {
    const source = NodePath.join(root, "source");
    const content = Buffer.alloc(moveChunkBytes + 17, 7);
    content[moveChunkBytes] = 42;
    await NodeFSP.writeFile(source, content);
    const archive = {
      sha256: NodeCrypto.createHash("sha256").update(content).digest("hex"),
      bytes: content.length,
    };
    const first = await readMoveChunk(source, archive, 0);
    const last = await readMoveChunk(source, archive, moveChunkBytes);
    const binding = ["peer", "project", "move"];
    const receiver = incomingMove(root, binding, archive);
    await NodeAssert.rejects(receiver.append(last), /Missing/);
    await NodeAssert.rejects(receiver.append({ ...first, sha256: "wrong" }), /checksum/);
    NodeAssert.equal(await receiver.append(first), moveChunkBytes);
    await NodeAssert.rejects(receiver.verify(), /Incomplete/);
    const part = (await NodeFSP.readdir(root)).find((name) => name.endsWith(".part"));
    NodeAssert.ok(part);
    await NodeFSP.appendFile(NodePath.join(root, part), "partial");
    const restarted = incomingMove(root, binding, archive);
    NodeAssert.equal(await restarted.resume(), moveChunkBytes);
    NodeAssert.equal(await restarted.append(first), moveChunkBytes);
    NodeAssert.equal(await incomingMove(root, ["other", "project", "move"], archive).resume(), 0);
    NodeAssert.equal(await restarted.append(last), content.length);
    NodeAssert.equal(await restarted.append(last), content.length);
    const path = await restarted.verify();
    NodeAssert.deepEqual(await NodeFSP.readFile(path), content);
    await NodeFSP.writeFile(path, Buffer.alloc(content.length));
    await NodeAssert.rejects(restarted.append(first), /Conflicting/);
    await NodeAssert.rejects(restarted.verify(), /checksum/);
    NodeAssert.equal(await restarted.resume(), 0);
    await restarted.discard();
    await NodeAssert.rejects(NodeFSP.stat(path), { code: "ENOENT" });
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});

it("resumes above the previous 60 MiB limit with bounded wire messages", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "move-large-"));
  try {
    const path = NodePath.join(root, "source");
    const hash = NodeCrypto.createHash("sha256");
    const block = Buffer.alloc(moveChunkBytes);
    const blocks = 123;
    for (let i = 0; i < blocks; i++) {
      block.writeUInt32BE(i);
      hash.update(block);
      await NodeFSP.appendFile(path, block);
    }
    const archive = { sha256: hash.digest("hex"), bytes: blocks * block.length };
    const binding = ["peer", "project", "large"];
    let transfer = incomingMove(root, binding, archive);
    let offset = await transfer.resume();
    while (offset < archive.bytes) {
      const chunk = await readMoveChunk(path, archive, offset);
      NodeAssert.ok(Buffer.byteLength(JSON.stringify(chunk)) < 1024 * 1024);
      offset = await transfer.append(chunk);
      if (offset === moveChunkBytes * 121) {
        transfer = incomingMove(root, binding, archive);
        NodeAssert.equal(await transfer.resume(), offset);
      }
    }
    NodeAssert.equal((await NodeFSP.stat(await transfer.verify())).size, archive.bytes);
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
}, 30_000);
