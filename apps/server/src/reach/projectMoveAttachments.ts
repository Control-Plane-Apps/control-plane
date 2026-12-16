// @effect-diagnostics nodeBuiltinImport:off - descriptor checks and hard links protect attachment ownership.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as Data from "effect/Data";

class AttachmentError extends Data.TaggedError("AttachmentError")<{ message: string }> {}
const io = <A>(fn: () => Promise<A>) =>
  Effect.tryPromise({
    try: fn,
    catch: (cause) =>
      new AttachmentError({ message: cause instanceof Error ? cause.message : String(cause) }),
  });
const close = (handle: NodeFSP.FileHandle) => Effect.promise(() => handle.close());
const blockSize = 384 * 1024;
const open = (path: string) =>
  io(() =>
    NodeFSP.open(
      path,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
    ).catch((cause: NodeJS.ErrnoException) => {
      if (cause.code === "ENOENT") return null;
      throw cause;
    }),
  );

export const exportAttachment = (
  path: string,
  size: number,
  send?: (bytes: string) => Effect.Effect<void, Error>,
) =>
  Effect.acquireUseRelease(
    open(path),
    (handle) =>
      Effect.gen(function* () {
        if (!handle)
          return yield* new AttachmentError({ message: "A historical attachment is missing." });
        const stat = yield* io(() => handle.stat());
        if (!stat.isFile() || stat.size !== size)
          return yield* new AttachmentError({ message: "A historical attachment is incomplete." });
        const digest = NodeCrypto.createHash("sha256");
        for (let position = 0; position < size; position += blockSize) {
          const bytes = Buffer.allocUnsafe(Math.min(size - position, blockSize));
          let offset = 0;
          while (offset < bytes.length) {
            const { bytesRead } = yield* io(() =>
              handle.read(bytes, offset, bytes.length - offset, position + offset),
            );
            if (!bytesRead)
              return yield* new AttachmentError({ message: "Short attachment read." });
            offset += bytesRead;
          }
          digest.update(bytes);
          if (send) yield* send(bytes.toString("base64"));
        }
        if ((yield* io(() => handle.stat())).ctimeMs !== stat.ctimeMs)
          return yield* new AttachmentError({ message: "An attachment changed during transfer." });
        return digest.digest("hex");
      }),
    (handle) => (handle ? close(handle) : Effect.void),
  );

// Only a new hard link is proof of ownership. Never overwrite a pre-existing
// destination, even if it appears between verification and the final link.
export const importAttachment = Effect.fnUntraced(function* (
  directory: string,
  target: string,
  size: number,
  read: () => Effect.Effect<string, Error>,
  verifyOnly: boolean,
) {
  const existing = yield* io(() =>
    NodeFSP.lstat(target).catch((cause: NodeJS.ErrnoException) => {
      if (cause.code === "ENOENT") return null;
      throw cause;
    }),
  );
  const temp = NodePath.join(directory, ".cp-move-" + NodeCrypto.randomUUID());
  const stage = !existing && !verifyOnly;
  if (stage)
    yield* io(async () => {
      await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
      if (!(await NodeFSP.lstat(directory)).isDirectory())
        throw new Error("Invalid move staging directory.");
    });
  const hash = yield* Effect.acquireUseRelease(
    stage ? io(() => NodeFSP.open(temp, "wx", 0o600)) : Effect.succeed(null),
    (handle) =>
      Effect.gen(function* () {
        const digest = NodeCrypto.createHash("sha256");
        for (let position = 0; position < size; position += blockSize) {
          const encoded = yield* read();
          const bytes = Buffer.from(encoded, "base64");
          if (
            bytes.length !== Math.min(size - position, blockSize) ||
            bytes.toString("base64") !== encoded
          )
            return yield* new AttachmentError({ message: "Invalid attachment block." });
          digest.update(bytes);
          if (handle) yield* io(() => handle.writeFile(bytes));
        }
        if (handle) yield* io(() => handle.sync());
        return digest.digest("hex");
      }),
    (handle) => (handle ? close(handle) : Effect.void),
  ).pipe(
    Effect.onError(() =>
      stage ? Effect.promise(() => NodeFSP.rm(temp, { force: true })) : Effect.void,
    ),
  );
  if (existing && (yield* exportAttachment(target, size)) !== hash)
    return yield* new AttachmentError({
      message: "An attachment identity collides on the destination.",
    });
  if (stage)
    yield* io(async () => {
      const proof = NodePath.join(directory, NodePath.basename(target));
      await NodeFSP.rename(temp, proof);
      await NodeFSP.link(proof, target);
    });
  return hash;
});
