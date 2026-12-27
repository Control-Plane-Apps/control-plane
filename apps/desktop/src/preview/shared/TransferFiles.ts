// @effect-diagnostics nodeBuiltinImport:off -- Electron needs the place of a download before its event returns.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

/** Uploads and downloads of one tab are never larger than this. */
export const MAX_TRANSFER_BYTES = 100 * 1024 * 1024;

/** A name from outside, safe as the last part of a path. */
export const safeFileName = (name: string): string => {
  const cleaned = [...(name.split(/[\\/]/).at(-1) ?? "")]
    // oxlint-disable-next-line no-control-regex -- Control characters are what is removed.
    .filter((character) => !/[\u0000-\u001f\u007f:]/.test(character))
    .join("")
    .replace(/^\.+/, "")
    .trim();
  const extension = NodePath.extname(cleaned).slice(0, 20);
  return cleaned.length <= 120
    ? cleaned || "file"
    : cleaned.slice(0, 120 - extension.length) + extension;
};

export interface UploadFile {
  readonly path: string;
  /** False when the piece does not fit the announced size. */
  readonly write: (piece: Uint8Array) => Promise<boolean>;
  /** True when every announced byte arrived. */
  readonly finish: () => Promise<boolean>;
  readonly discard: () => Promise<void>;
}

/**
 * Temporary files for uploads and downloads, in one private folder for each
 * tab. The folder goes away with the tab, and whatever an earlier run of the
 * app left behind goes away before the first use.
 */
export const createTransferFiles = (root: string) => {
  let prepared = false;
  const folders = new Map<string, string>();

  /** Removes what an earlier run of the app left behind, once. */
  const clean = () => {
    if (prepared) return;
    NodeFS.rmSync(root, { recursive: true, force: true });
    prepared = true;
  };

  return {
    clean,
    /**
     * A path nothing uses yet. The name stays, because sites show it.
     * Synchronous: Electron wants the place of a download at once.
     */
    reserve: (tabId: string, name: string): string => {
      clean();
      let folder = folders.get(tabId);
      if (!folder) {
        NodeFS.mkdirSync(root, { recursive: true, mode: 0o700 });
        folder = NodeFS.mkdtempSync(NodePath.join(root, "tab-"));
        folders.set(tabId, folder);
      }
      const own = NodeFS.mkdtempSync(NodePath.join(folder, "file-"));
      return NodePath.join(own, safeFileName(name));
    },
    openUpload: async (path: string, size: number): Promise<UploadFile> => {
      const file = await NodeFSP.open(path, "wx", 0o600);
      let received = 0;
      let closed = false;
      const close = async () => {
        if (closed) return;
        closed = true;
        await file.close();
      };
      return {
        path,
        write: async (piece) => {
          if (closed || received + piece.byteLength > size) return false;
          received += piece.byteLength;
          await file.appendFile(piece);
          return true;
        },
        finish: async () => {
          await close();
          return received === size;
        },
        discard: async () => {
          await close();
          await NodeFSP.rm(path, { force: true });
        },
      };
    },
    remove: (path: string) => NodeFSP.rm(NodePath.dirname(path), { recursive: true, force: true }),
    /** Everything, when the app quits. */
    removeAll: () => {
      folders.clear();
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
    removeTab: async (tabId: string): Promise<void> => {
      const folder = folders.get(tabId);
      folders.delete(tabId);
      if (folder) await NodeFSP.rm(folder, { recursive: true, force: true });
    },
  };
};

export type TransferFiles = ReturnType<typeof createTransferFiles>;
