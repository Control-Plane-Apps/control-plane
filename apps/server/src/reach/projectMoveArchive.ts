import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { MoveArchive } from "./projectMoveChunks.ts";

const maxRecord = 1024 * 1024;
const signature = Buffer.from("CPMOVE02");
export const archivePath = (root: string, binding: readonly string[]) =>
  NodePath.join(
    root,
    NodeCrypto.createHash("sha256").update(JSON.stringify(binding)).digest("hex") + ".history",
  );

export async function createMoveArchive(root: string, path: string) {
  await NodeFSP.mkdir(root, { recursive: true, mode: 0o700 });
  const tmp = NodePath.join(root, NodeCrypto.randomUUID() + ".tmp");
  const file = await NodeFSP.open(tmp, "wx", 0o600);
  const hash = NodeCrypto.createHash("sha256");
  let bytes = 0;
  let count = 0;
  async function write(buffer: Buffer) {
    await file.writeFile(buffer);
    hash.update(buffer);
    bytes += buffer.length;
  }
  const close = async () => {
    await file.close();
    await NodeFSP.rm(tmp, { force: true });
  };
  try {
    await write(signature);
  } catch (error) {
    await close();
    throw error;
  }
  return {
    close,
    append: async (index: number, text: string) => {
      const length = Buffer.byteLength(text);
      if (index !== count || length > maxRecord) throw new Error("Invalid history record.");
      const record = Buffer.allocUnsafe(4 + length);
      record.writeUInt32BE(length);
      record.write(text, 4);
      await write(record);
      count++;
    },
    finish: async (expected: number): Promise<MoveArchive> => {
      if (expected !== count) throw new Error("History record count differs.");
      await file.sync();
      await file.close();
      await NodeFSP.rename(tmp, path);
      const dir = await NodeFSP.open(root, "r");
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
      return { sha256: hash.digest("hex"), bytes };
    },
  };
}

// A reader can restart at record zero for validation and application passes.
// Only a byte cursor survives between reads, even for very long histories.
export async function moveArchiveReader(path: string, archive: MoveArchive, count: number) {
  const file = await NodeFSP.open(path, "r");
  try {
    const hash = NodeCrypto.createHash("sha256");
    for await (const buffer of file.createReadStream({ autoClose: false })) hash.update(buffer);
    if (hash.digest("hex") !== archive.sha256 || (await file.stat()).size !== archive.bytes)
      throw new Error("History archive changed.");
  } finally {
    await file.close();
  }
  let cursor = signature.length;
  let next = 0;
  async function read(index: number) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= count)
      throw new Error("Invalid history index.");
    if (index < next) {
      next = 0;
      cursor = signature.length;
    }
    const handle = await NodeFSP.open(path, "r");
    try {
      while (next <= index) {
        const header = Buffer.alloc(4);
        if ((await handle.read(header, 0, 4, cursor)).bytesRead !== 4)
          throw new Error("Missing history record.");
        const size = header.readUInt32BE();
        cursor += 4;
        if (size > maxRecord || cursor + size > archive.bytes)
          throw new Error("Invalid history length.");
        cursor += size;
        if (next++ === index) {
          const buffer = Buffer.alloc(size);
          if ((await handle.read(buffer, 0, size, cursor - size)).bytesRead !== size)
            throw new Error("Truncated history record.");
          return buffer.toString("utf8");
        }
      }
      throw new Error("Invalid history cursor.");
    } finally {
      await handle.close();
    }
  }
  const magic = Buffer.alloc(signature.length);
  const handle = await NodeFSP.open(path, "r");
  try {
    await handle.read(magic, 0, magic.length, 0);
  } finally {
    await handle.close();
  }
  if (!magic.equals(signature) || !Number.isSafeInteger(count) || count < 0)
    throw new Error("Invalid history format.");
  if (count) await read(count - 1);
  if (cursor !== archive.bytes) throw new Error("History record count differs.");
  return read;
}
