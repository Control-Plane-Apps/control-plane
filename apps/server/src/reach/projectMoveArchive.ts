import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import {
  asMoveArchiveError,
  digestFile,
  moveArchiveFailure,
  readFullyAt,
  type MoveArchive,
} from "./projectMoveChunks.ts";

const maxRecord = 1024 * 1024;
const signature = Buffer.from("CPMOVE02");
// Same compact JSON as before, so existing archive file names still match.
const encodeBinding = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
export const archivePath = Effect.fnUntraced(function* (root: string, binding: readonly string[]) {
  return (yield* Path.Path).join(
    root,
    NodeCrypto.createHash("sha256").update(encodeBinding(binding)).digest("hex") + ".history",
  );
});

// Writes to a temporary file that is removed when the surrounding scope closes.
// `finish` syncs and closes it, renames it into place and syncs the directory.
export const createMoveArchive = (root: string, path: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(root, { recursive: true, mode: 0o700 });
    const tmp = (yield* Path.Path).join(root, NodeCrypto.randomUUID() + ".tmp");
    yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(tmp, { force: true })));
    // Closes before the cleanup above, and early in `finish`.
    const fileScope = yield* Scope.fork(yield* Effect.scope);
    const file = yield* fs.open(tmp, { flag: "wx", mode: 0o600 }).pipe(Scope.provide(fileScope));
    const hash = NodeCrypto.createHash("sha256");
    let bytes = 0;
    let count = 0;
    const write = (buffer: Buffer) =>
      Effect.map(file.writeAll(buffer), () => {
        hash.update(buffer);
        bytes += buffer.length;
      });
    yield* write(signature);
    const append = (index: number, text: string) =>
      Effect.gen(function* () {
        const length = Buffer.byteLength(text);
        if (index !== count || length > maxRecord)
          return yield* moveArchiveFailure("Invalid history record.");
        const record = Buffer.allocUnsafe(4 + length);
        record.writeUInt32BE(length);
        record.write(text, 4);
        yield* write(record);
        count++;
      }).pipe(asMoveArchiveError);
    const finish = (expected: number) =>
      Effect.gen(function* () {
        if (expected !== count) return yield* moveArchiveFailure("History record count differs.");
        yield* file.sync;
        yield* Scope.close(fileScope, Exit.void);
        yield* fs.rename(tmp, path);
        yield* fs.open(root, { flag: "r" }).pipe(
          Effect.flatMap((dir) => dir.sync),
          Effect.scoped,
        );
        return { sha256: hash.digest("hex"), bytes } satisfies MoveArchive;
      }).pipe(asMoveArchiveError);
    return { append, finish };
  }).pipe(asMoveArchiveError);

// A reader can restart at record zero for validation and application passes.
// Only a byte cursor survives between reads, even for very long histories.
export const moveArchiveReader = (path: string, archive: MoveArchive, count: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* fs.open(path, { flag: "r" });
        if (
          (yield* digestFile(file)) !== archive.sha256 ||
          Number((yield* file.stat).size) !== archive.bytes
        )
          return yield* moveArchiveFailure("History archive changed.");
      }),
    );
    let cursor = signature.length;
    let next = 0;
    const read = (index: number) =>
      Effect.gen(function* () {
        if (!Number.isSafeInteger(index) || index < 0 || index >= count)
          return yield* moveArchiveFailure("Invalid history index.");
        if (index < next) {
          next = 0;
          cursor = signature.length;
        }
        const handle = yield* fs.open(path, { flag: "r" });
        while (next <= index) {
          const header = Buffer.alloc(4);
          if ((yield* readFullyAt(handle, cursor, header)) !== 4)
            return yield* moveArchiveFailure("Missing history record.");
          const size = header.readUInt32BE();
          cursor += 4;
          if (size > maxRecord || cursor + size > archive.bytes)
            return yield* moveArchiveFailure("Invalid history length.");
          cursor += size;
          if (next++ === index) {
            const buffer = Buffer.alloc(size);
            if ((yield* readFullyAt(handle, cursor - size, buffer)) !== size)
              return yield* moveArchiveFailure("Truncated history record.");
            return buffer.toString("utf8");
          }
        }
        return yield* moveArchiveFailure("Invalid history cursor.");
      }).pipe(Effect.scoped, asMoveArchiveError);
    const magic = Buffer.alloc(signature.length);
    yield* fs.open(path, { flag: "r" }).pipe(
      Effect.flatMap((handle) => readFullyAt(handle, 0, magic)),
      Effect.scoped,
    );
    if (!magic.equals(signature) || !Number.isSafeInteger(count) || count < 0)
      return yield* moveArchiveFailure("Invalid history format.");
    if (count) yield* read(count - 1);
    if (cursor !== archive.bytes) return yield* moveArchiveFailure("History record count differs.");
    return read;
  }).pipe(asMoveArchiveError);
