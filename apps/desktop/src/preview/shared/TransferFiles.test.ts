// @effect-diagnostics nodeBuiltinImport:off -- Checks real files, which is what this module is about.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { createTransferFiles, safeFileName } from "./TransferFiles.ts";

let base: string;
let root: string;
beforeEach(() => {
  base = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "transfer-files-"));
  root = NodePath.join(base, "transfers");
});
afterEach(() => NodeFS.rmSync(base, { recursive: true, force: true }));

describe("temporary files for uploads and downloads", () => {
  it("keeps names from outside inside the folder", () => {
    expect(safeFileName("../../etc/passwd")).toBe("passwd");
    expect(safeFileName("C:\\Users\\me\\a.txt")).toBe("a.txt");
    expect(safeFileName("..")).toBe("file");
    expect(safeFileName(".bashrc")).toBe("bashrc");
    expect(safeFileName("a\u0000b\n.txt")).toBe("ab.txt");
    expect(safeFileName(`${"x".repeat(500)}.pdf`)).toMatch(/^x{116}\.pdf$/);
  });

  it("keeps files private and apart, and removes them with their tab", async () => {
    const files = createTransferFiles(root);
    const first = files.reserve("one", "a.txt");
    const second = files.reserve("one", "a.txt");
    const other = files.reserve("two", "a.txt");
    expect(new Set([first, second, other]).size).toBe(3);
    const upload = await files.openUpload(first, 4);
    expect(await upload.write(Buffer.from("made"))).toBe(true);
    expect(await upload.finish()).toBe(true);
    expect(NodeFS.readFileSync(first, "utf8")).toBe("made");
    expect(NodeFS.statSync(first).mode & 0o077).toBe(0);
    expect(NodeFS.statSync(root).mode & 0o077).toBe(0);

    await files.removeTab("one");
    expect(NodeFS.existsSync(first)).toBe(false);
    expect(NodeFS.existsSync(NodePath.dirname(other))).toBe(true);
    await files.remove(other);
    expect(NodeFS.existsSync(NodePath.dirname(other))).toBe(false);
  });

  it("refuses more or fewer bytes than announced", async () => {
    const files = createTransferFiles(root);
    const upload = await files.openUpload(files.reserve("one", "a.txt"), 4);
    expect(await upload.write(Buffer.from("too much"))).toBe(false);
    expect(await upload.write(Buffer.from("few"))).toBe(true);
    expect(await upload.finish()).toBe(false);
    await upload.discard();
    expect(NodeFS.existsSync(upload.path)).toBe(false);
  });

  it("removes what an earlier run left behind, but never its own files", () => {
    NodeFS.mkdirSync(NodePath.join(root, "tab-old"), { recursive: true });
    const files = createTransferFiles(root);
    files.clean();
    expect(NodeFS.existsSync(NodePath.join(root, "tab-old"))).toBe(false);
    const kept = NodePath.dirname(files.reserve("one", "a.txt"));
    files.clean();
    expect(NodeFS.existsSync(kept)).toBe(true);
  });
});
