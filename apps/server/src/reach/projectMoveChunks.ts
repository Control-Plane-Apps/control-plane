import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

// Leave space for the Reach envelope and base64 expansion even on a relay.
export const moveChunkBytes = 512 * 1024;
export type MoveArchive = { readonly sha256: string; readonly bytes: number };
export type MoveChunk = {
  readonly offset: number;
  readonly bytes: string;
  readonly sha256: string;
};
const hash = (bytes: Buffer | string) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

function validate(archive: MoveArchive) {
  if (
    !/^[0-9a-f]{64}$/.test(archive.sha256) ||
    !Number.isSafeInteger(archive.bytes) ||
    archive.bytes <= 0
  )
    throw new Error("Invalid move archive.");
}

async function readAt(file: NodeFSP.FileHandle, offset: number, size: number) {
  const buffer = Buffer.allocUnsafe(size);
  let read = 0;
  while (read < size) {
    const { bytesRead } = await file.read(buffer, read, size - read, offset + read);
    if (!bytesRead) throw new Error("Move archive was truncated.");
    read += bytesRead;
  }
  return buffer;
}

export async function readMoveChunk(
  path: string,
  archive: MoveArchive,
  offset: number,
): Promise<MoveChunk> {
  validate(archive);
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset >= archive.bytes ||
    offset % moveChunkBytes !== 0
  )
    throw new Error("Invalid move offset.");
  const file = await NodeFSP.open(path, "r");
  try {
    if ((await file.stat()).size !== archive.bytes) throw new Error("Move archive size changed.");
    const bytes = await readAt(file, offset, Math.min(moveChunkBytes, archive.bytes - offset));
    return { offset, bytes: bytes.toString("base64"), sha256: hash(bytes) };
  } finally {
    await file.close();
  }
}

// The coordinator move lock serializes writers. A partial write after a crash
// is discarded at the last complete chunk boundary on the next request.
export function incomingMove(root: string, binding: readonly string[], archive: MoveArchive) {
  validate(archive);
  const key = hash(JSON.stringify([...binding, archive.sha256, archive.bytes]));
  const path = NodePath.join(root, key + ".part");
  const resume = async () => {
    await NodeFSP.mkdir(root, { recursive: true, mode: 0o700 });
    const file = await NodeFSP.open(path, "a+", 0o600);
    try {
      const { size } = await file.stat();
      if (size > archive.bytes) throw new Error("Unexpected move archive length.");
      const offset = size === archive.bytes ? size : size - (size % moveChunkBytes);
      if (offset !== size) await file.truncate(offset);
      return offset;
    } finally {
      await file.close();
    }
  };
  const append = async (chunk: MoveChunk) => {
    const { offset } = chunk;
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset >= archive.bytes ||
      offset % moveChunkBytes !== 0 ||
      chunk.bytes.length > Math.ceil(moveChunkBytes / 3) * 4
    )
      throw new Error("Invalid move chunk.");
    const buffer = Buffer.from(chunk.bytes, "base64");
    if (
      buffer.length !== Math.min(moveChunkBytes, archive.bytes - offset) ||
      buffer.toString("base64") !== chunk.bytes ||
      hash(buffer) !== chunk.sha256
    )
      throw new Error("Move chunk checksum differs.");
    const cursor = await resume();
    if (offset > cursor) throw new Error("Missing move chunk.");
    const file = await NodeFSP.open(path, "r+");
    try {
      if (offset < cursor) {
        if (!(await readAt(file, offset, buffer.length)).equals(buffer))
          throw new Error("Conflicting move chunk.");
        return cursor;
      }
      let written = 0;
      while (written < buffer.length) {
        const { bytesWritten } = await file.write(
          buffer,
          written,
          buffer.length - written,
          cursor + written,
        );
        if (!bytesWritten) throw new Error("Move chunk write failed.");
        written += bytesWritten;
      }
      await file.sync();
      return cursor + buffer.length;
    } finally {
      await file.close();
    }
  };
  const verify = async () => {
    if ((await resume()) !== archive.bytes) throw new Error("Incomplete move archive.");
    const digest = NodeCrypto.createHash("sha256");
    for await (const bytes of (await NodeFSP.open(path, "r")).createReadStream())
      digest.update(bytes);
    if (digest.digest("hex") !== archive.sha256) {
      await NodeFSP.unlink(path);
      throw new Error("Move archive checksum differs. Restart the transfer.");
    }
    return path;
  };
  return { resume, append, verify, discard: () => NodeFSP.rm(path, { force: true }) };
}
