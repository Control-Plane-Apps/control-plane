import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { openUiLoader } from "./DesktopUiLoader.ts";

declare const __T3CODE_DESKTOP_UI_PUBLIC_KEY__: string;

interface Manifest {
  channel: string;
  revision: string;
  sequence: number;
  compatibility: { shell: string; server: string; bridge: number }[];
  files: { path: string; size: number; sha256: string }[];
}

export async function openSignedUi(
  { root, version }: { root: string; version: string },
  publicKey = __T3CODE_DESKTOP_UI_PUBLIC_KEY__,
) {
  if (!publicKey || !/^\d+\.\d+\.\d+$/.test(version)) return null;
  const key = NodeCrypto.createPublicKey(publicKey);
  if (key.asymmetricKeyType !== "ed25519") return null;

  return openUiLoader(root, async (revision) => {
    if (!/^[0-9a-f]{40}$/.test(revision)) throw Error("Invalid UI revision");
    const bundle = NodePath.join(root, "revisions", revision);
    const directory = NodePath.join(bundle, "client");
    if (
      !(await NodeFSP.lstat(bundle)).isDirectory() ||
      !(await NodeFSP.lstat(directory)).isDirectory()
    )
      throw Error("Invalid UI directory");
    const raw = await NodeFSP.readFile(NodePath.join(bundle, "manifest.json"));
    const signature = await NodeFSP.readFile(NodePath.join(bundle, "manifest.sig"), "utf8");
    if (!NodeCrypto.verify(null, raw, key, Buffer.from(signature.trim(), "base64")))
      throw Error("Invalid UI signature");
    const manifest: Manifest = JSON.parse(raw.toString("utf8"));
    // The supported channel ships the local server inside the desktop shell.
    if (
      manifest.channel !== "stable" ||
      revision !== manifest.revision ||
      !Number.isSafeInteger(manifest.sequence) ||
      manifest.sequence < 1 ||
      !manifest.compatibility.some(
        (pair) => pair.shell === version && pair.server === version && pair.bridge === 1,
      )
    ) {
      throw Error("Incompatible UI");
    }
    const files = new Map<string, string>();
    const entries = await NodeFSP.readdir(directory, { recursive: true, withFileTypes: true });
    const actual = new Set<string>();
    for (const entry of entries) {
      if (entry.isDirectory()) continue;
      if (!entry.isFile()) throw Error("Invalid UI entry");
      actual.add(NodePath.join(entry.parentPath, entry.name).slice(directory.length + 1));
    }
    for (const file of manifest.files) {
      if (!actual.delete(file.path)) throw Error("Unexpected UI file");
      const bytes = await NodeFSP.readFile(NodePath.join(directory, file.path));
      if (
        file.size !== bytes.length ||
        NodeCrypto.createHash("sha256").update(bytes).digest("hex") !== file.sha256
      )
        throw Error("Damaged UI file");
      files.set(file.path, file.sha256);
    }
    if (actual.size || !files.has("index.html")) throw Error("Incomplete UI");
    return { directory, revision, sequence: manifest.sequence, files };
  });
}
