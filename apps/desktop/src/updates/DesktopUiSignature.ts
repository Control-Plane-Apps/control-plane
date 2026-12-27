import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as PlatformError from "effect/PlatformError";
import { openUiLoader, uiFiles, type UiFiles } from "./DesktopUiLoader.ts";

declare const __T3CODE_DESKTOP_UI_PUBLIC_KEY__: string;

interface Manifest {
  channel: string;
  revision: string;
  sequence: number;
  compatibility: { shell: string; server: string; bridge: number }[];
  files: { path: string; size: number; sha256: string }[];
}

// readlink reports EINVAL for an entry that exists but is not a link, on
// Linux, macOS and Windows alike.
const isNotLink = (error: PlatformError.PlatformError) =>
  error.reason._tag !== "BadArgument" &&
  (error.reason.cause as { code?: unknown } | undefined)?.code === "EINVAL";

// FileSystem.stat follows links. A path that readLink accepts is a link, so
// report it as one, as lstat would, and never trust what it points at. Any
// other readLink failure rejects, like a failed lstat, so the bundle is refused.
async function entryType({ fs }: UiFiles, target: string): Promise<FileSystem.File.Type> {
  const linked = await Effect.runPromise(
    fs.readLink(target).pipe(
      Effect.as(true),
      Effect.catch((error) => (isNotLink(error) ? Effect.succeed(false) : Effect.fail(error))),
    ),
  );
  return linked ? "SymbolicLink" : (await Effect.runPromise(fs.stat(target))).type;
}

export interface DesktopUiConfig {
  root: string;
  version: string;
  // Omitted only for the bundled backend. Unknown service versions fail closed.
  serverVersion?: string | null | (() => string | null);
}

export const openSignedUi = Effect.fn("desktop.ui.openSignedUi")(function* (
  { root, version, serverVersion = version }: DesktopUiConfig,
  publicKey = __T3CODE_DESKTOP_UI_PUBLIC_KEY__,
) {
  const release = /^\d+\.\d+\.\d+$/;
  if (
    !publicKey ||
    !release.test(version) ||
    (typeof serverVersion !== "function" && (!serverVersion || !release.test(serverVersion)))
  )
    return null;
  const key = NodeCrypto.createPublicKey(publicKey);
  if (key.asymmetricKeyType !== "ed25519") return null;
  const files = yield* uiFiles;
  return yield* openUiLoader(root, (revision) =>
    verifySignedUi(files, key, root, version, serverVersion, revision),
  );
});

async function verifySignedUi(
  files: UiFiles,
  key: NodeCrypto.KeyObject,
  root: string,
  version: string,
  serverVersion: string | (() => string | null),
  revision: string,
) {
  const { fs, path } = files;
  if (!/^[0-9a-f]{40}$/.test(revision)) throw Error("Invalid UI revision");
  const bundle = path.join(root, "revisions", revision);
  const directory = path.join(bundle, "client");
  if (
    (await entryType(files, bundle)) !== "Directory" ||
    (await entryType(files, directory)) !== "Directory"
  )
    throw Error("Invalid UI directory");
  const raw = await Effect.runPromise(fs.readFile(path.join(bundle, "manifest.json")));
  const signature = await Effect.runPromise(fs.readFileString(path.join(bundle, "manifest.sig")));
  if (!NodeCrypto.verify(null, raw, key, Buffer.from(signature.trim(), "base64")))
    throw Error("Invalid UI signature");
  const manifest: Manifest = JSON.parse(Buffer.from(raw).toString("utf8"));
  if (
    manifest.channel !== "stable" ||
    revision !== manifest.revision ||
    !Number.isSafeInteger(manifest.sequence) ||
    manifest.sequence < 1 ||
    !Array.isArray(manifest.compatibility)
  ) {
    throw Error("Incompatible UI");
  }
  const servers = new Set(
    manifest.compatibility
      .filter(
        (pair) =>
          pair.shell === version &&
          pair.bridge === 1 &&
          typeof pair.server === "string" &&
          /^\d+\.\d+\.\d+$/.test(pair.server),
      )
      .map((pair) => pair.server),
  );
  const compatible = () =>
    servers.has(typeof serverVersion === "function" ? (serverVersion() ?? "") : serverVersion);
  // Keep verified startup revisions available while discovery is pending.
  if (!servers.size || (typeof serverVersion !== "function" && !compatible()))
    throw Error("Incompatible UI");
  const digests = new Map<string, string>();
  const entries = await Effect.runPromise(fs.readDirectory(directory, { recursive: true }));
  const actual = new Set<string>();
  for (const entry of entries) {
    const type = await entryType(files, path.join(directory, entry));
    if (type === "Directory") continue;
    if (type !== "File") throw Error("Invalid UI entry");
    actual.add(entry);
  }
  for (const file of manifest.files) {
    if (!actual.delete(file.path)) throw Error("Unexpected UI file");
    const bytes = await Effect.runPromise(fs.readFile(path.join(directory, file.path)));
    if (
      file.size !== bytes.length ||
      NodeCrypto.createHash("sha256").update(bytes).digest("hex") !== file.sha256
    )
      throw Error("Damaged UI file");
    digests.set(file.path, file.sha256);
  }
  if (actual.size || !digests.has("index.html")) throw Error("Incomplete UI");
  const filesSha256 = NodeCrypto.createHash("sha256")
    .update(JSON.stringify(manifest.files))
    .digest("hex");
  return {
    directory,
    revision,
    sequence: manifest.sequence,
    files: digests,
    filesSha256,
    compatible,
  };
}
