import * as NodeCrypto from "node:crypto";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type { PlatformError } from "effect/PlatformError";

// Leave space for the Reach envelope and base64 expansion even on a relay.
export const moveChunkBytes = 512 * 1024;
export type MoveArchive = { readonly sha256: string; readonly bytes: number };
export type MoveChunk = {
  readonly offset: number;
  readonly bytes: string;
  readonly sha256: string;
};

export class MoveArchiveError extends Data.TaggedError("MoveArchiveError")<{
  readonly message: string;
}> {}

export const moveArchiveFailure = (message: string) =>
  Effect.fail(new MoveArchiveError({ message }));

// Callers see one error type; platform failures keep their own message.
export const asMoveArchiveError = <A, E extends MoveArchiveError | PlatformError, R>(
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.mapError(effect, (error) =>
    error._tag === "MoveArchiveError" ? error : new MoveArchiveError({ message: error.message }),
  );

// Same compact JSON as before, so partial transfers resume across versions.
const encodeTransferKey = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.Union([Schema.String, Schema.Finite]))),
);

const hash = (bytes: Uint8Array | string) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const validate = (archive: MoveArchive) =>
  !/^[0-9a-f]{64}$/.test(archive.sha256) ||
  !Number.isSafeInteger(archive.bytes) ||
  archive.bytes <= 0
    ? moveArchiveFailure("Invalid move archive.")
    : Effect.void;

// Seeks to `offset` and fills `buffer` across short reads. Returns how many
// bytes were read before end of file, so callers choose their own message.
export const readFullyAt = Effect.fnUntraced(function* (
  file: FileSystem.File,
  offset: number,
  buffer: Uint8Array,
) {
  yield* file.seek(BigInt(offset), "start");
  let read = 0;
  while (read < buffer.length) {
    const bytesRead = yield* file.read(buffer.subarray(read));
    if (!bytesRead) break;
    read += bytesRead;
  }
  return read;
});

const readAt = Effect.fnUntraced(function* (file: FileSystem.File, offset: number, size: number) {
  const buffer = Buffer.allocUnsafe(size);
  if ((yield* readFullyAt(file, offset, buffer)) !== size)
    return yield* moveArchiveFailure("Move archive was truncated.");
  return buffer;
});

// Hashes an open file from its start in bounded blocks.
export const digestFile = Effect.fnUntraced(function* (file: FileSystem.File) {
  const digest = NodeCrypto.createHash("sha256");
  yield* file.seek(0n, "start");
  while (true) {
    const block = yield* file.readAlloc(moveChunkBytes);
    if (Option.isNone(block)) break;
    digest.update(block.value);
  }
  return digest.digest("hex");
});

export const readMoveChunk = (path: string, archive: MoveArchive, offset: number) =>
  Effect.gen(function* () {
    yield* validate(archive);
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset >= archive.bytes ||
      offset % moveChunkBytes !== 0
    )
      return yield* moveArchiveFailure("Invalid move offset.");
    const fs = yield* FileSystem.FileSystem;
    const file = yield* fs.open(path, { flag: "r" });
    if (Number((yield* file.stat).size) !== archive.bytes)
      return yield* moveArchiveFailure("Move archive size changed.");
    const bytes = yield* readAt(file, offset, Math.min(moveChunkBytes, archive.bytes - offset));
    return { offset, bytes: bytes.toString("base64"), sha256: hash(bytes) } satisfies MoveChunk;
  }).pipe(Effect.scoped, asMoveArchiveError);

// The coordinator move lock serializes writers. A partial write after a crash
// is discarded at the last complete chunk boundary on the next request.
export const incomingMove = Effect.fnUntraced(function* (
  root: string,
  binding: readonly string[],
  archive: MoveArchive,
) {
  yield* asMoveArchiveError(validate(archive));
  const fs = yield* FileSystem.FileSystem;
  const key = hash(encodeTransferKey([...binding, archive.sha256, archive.bytes]));
  const path = (yield* Path.Path).join(root, key + ".part");
  const resume = Effect.gen(function* () {
    yield* fs.makeDirectory(root, { recursive: true, mode: 0o700 });
    const file = yield* fs.open(path, { flag: "a+", mode: 0o600 });
    const size = Number((yield* file.stat).size);
    if (size > archive.bytes) return yield* moveArchiveFailure("Unexpected move archive length.");
    const offset = size === archive.bytes ? size : size - (size % moveChunkBytes);
    if (offset !== size) yield* file.truncate(offset);
    return offset;
  }).pipe(Effect.scoped, asMoveArchiveError);
  const append = (chunk: MoveChunk) =>
    Effect.gen(function* () {
      const { offset } = chunk;
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        offset >= archive.bytes ||
        offset % moveChunkBytes !== 0 ||
        chunk.bytes.length > Math.ceil(moveChunkBytes / 3) * 4
      )
        return yield* moveArchiveFailure("Invalid move chunk.");
      const buffer = Buffer.from(chunk.bytes, "base64");
      if (
        buffer.length !== Math.min(moveChunkBytes, archive.bytes - offset) ||
        buffer.toString("base64") !== chunk.bytes ||
        hash(buffer) !== chunk.sha256
      )
        return yield* moveArchiveFailure("Move chunk checksum differs.");
      const cursor = yield* resume;
      if (offset > cursor) return yield* moveArchiveFailure("Missing move chunk.");
      const file = yield* fs.open(path, { flag: "r+" });
      if (offset < cursor) {
        if (!(yield* readAt(file, offset, buffer.length)).equals(buffer))
          return yield* moveArchiveFailure("Conflicting move chunk.");
        return cursor;
      }
      yield* file.seek(BigInt(cursor), "start");
      let written = 0;
      while (written < buffer.length) {
        const bytesWritten = yield* file.write(buffer.subarray(written));
        if (!bytesWritten) return yield* moveArchiveFailure("Move chunk write failed.");
        written += bytesWritten;
      }
      yield* file.sync;
      return cursor + buffer.length;
    }).pipe(Effect.scoped, asMoveArchiveError);
  const verify = Effect.gen(function* () {
    if ((yield* resume) !== archive.bytes)
      return yield* moveArchiveFailure("Incomplete move archive.");
    const digest = yield* fs
      .open(path, { flag: "r" })
      .pipe(Effect.flatMap(digestFile), Effect.scoped);
    if (digest !== archive.sha256) {
      yield* fs.remove(path);
      return yield* moveArchiveFailure("Move archive checksum differs. Restart the transfer.");
    }
    return path;
  }).pipe(asMoveArchiveError);
  const discard = asMoveArchiveError(fs.remove(path, { force: true }));
  return { resume, append, verify, discard };
});
