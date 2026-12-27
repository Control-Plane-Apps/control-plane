// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Real files in a temporary folder.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  BROWSER_STREAM_LIMITS,
  type BrowserFileChunkDetails,
  type BrowserStreamBinary,
} from "@cp/shared/browserStream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { startDownload, startUpload } from "./OwnerFiles.ts";

const PIECE = BROWSER_STREAM_LIMITS.fileChunkBytes;
let folder = "";
beforeEach(async () => {
  folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cpsb-files-"));
});
afterEach(() => NodeFSP.rm(folder, { recursive: true }));

describe("downloads", () => {
  const start = async (size: number, announced = size) => {
    const bytes = Buffer.alloc(size, "made-up ");
    const path = NodePath.join(folder, "download");
    await NodeFSP.writeFile(path, bytes);
    const sent: Array<BrowserStreamBinary<BrowserFileChunkDetails>> = [];
    const ended = vi.fn();
    const download = startDownload({
      transferId: "d1",
      viewerId: "viewer-1",
      path,
      size: announced,
      send: (piece) => sent.push(piece),
      ended,
    });
    return { bytes, sent, ended, download };
  };

  it("has four pieces on their way at most and ends once all are acknowledged", async () => {
    const { bytes, sent, ended, download } = await start(PIECE * 5 + 10);
    await vi.waitFor(() => expect(sent).toHaveLength(4));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(sent).toHaveLength(4);
    download.acknowledged(PIECE);
    await vi.waitFor(() => expect(sent).toHaveLength(5));
    download.acknowledged(PIECE * 5);
    await vi.waitFor(() => expect(sent).toHaveLength(6));
    expect(sent.map(({ details }) => details.last)).toEqual([...Array(5).fill(false), true]);
    expect(Buffer.concat(sent.map((piece) => piece.bytes.reveal())).equals(bytes)).toBe(true);
    expect(ended).not.toHaveBeenCalled();
    download.acknowledged(PIECE * 5 + 10);
    expect(ended.mock.calls).toEqual([["received"]]);
  });

  it("sends an empty file as one last piece", async () => {
    const { sent, ended, download } = await start(0);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.details).toMatchObject({ offset: 0, last: true });
    download.acknowledged(0);
    expect(ended).toHaveBeenCalledWith("received");
  });

  it("fails when the file is shorter than announced, and says nothing after a stop", async () => {
    const short = await start(10, 20);
    await vi.waitFor(() => expect(short.ended).toHaveBeenCalledWith("failed"));
    const stopped = await start(PIECE * 6);
    await vi.waitFor(() => expect(stopped.sent).toHaveLength(4));
    stopped.download.stop();
    stopped.download.acknowledged(PIECE * 4);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(stopped.sent).toHaveLength(4);
    expect(stopped.ended).not.toHaveBeenCalled();
  });
});

describe("uploads", () => {
  const start = (file: { write?: boolean; finish?: boolean } | null = {}) => {
    const target = {
      path: "/made-up/upload",
      write: vi.fn(async () => file?.write ?? true),
      finish: vi.fn(async () => file?.finish ?? true),
      discard: vi.fn(async () => undefined),
    };
    const acknowledge = vi.fn();
    const failed = vi.fn();
    const upload = startUpload({
      promptId: "p1",
      open: async () => (file === null ? null : (target as never)),
      acknowledge,
      failed,
    });
    const piece = (offset: number, length: number, last: boolean) =>
      upload.piece(
        { type: "file-chunk", transferId: "u1", viewerId: "viewer-1", offset, last },
        new Uint8Array(length),
      );
    return { target, acknowledge, failed, upload, piece };
  };

  it("has a path only once the last piece is in", async () => {
    const { upload, piece, acknowledge } = start();
    piece(0, 5, false);
    await vi.waitFor(() => expect(acknowledge).toHaveBeenLastCalledWith(5));
    expect(upload.path()).toBeNull();
    piece(5, 3, true);
    await vi.waitFor(() => expect(acknowledge).toHaveBeenLastCalledWith(8));
    expect(upload.path()).toBe("/made-up/upload");
    upload.discard();
    expect(upload.path()).toBeNull();
  });

  it.each([
    ["a piece is missing", {}, 7, "failed"],
    ["it is larger than announced", { write: false }, 0, "failed"],
    ["it is shorter than announced", { finish: false }, 0, "failed"],
    ["the question is gone", null, 0, "prompt-closed"],
  ] as const)("fails once and leaves nothing when %s", async (_name, file, offset, reason) => {
    const { target, failed, acknowledge, piece, upload } = start(file);
    piece(offset, 5, true);
    piece(offset + 5, 5, true);
    await vi.waitFor(() => expect(failed.mock.calls).toEqual([[reason]]));
    if (file) await vi.waitFor(() => expect(target.discard).toHaveBeenCalledTimes(1));
    expect(acknowledge).not.toHaveBeenCalled();
    expect(upload.path()).toBeNull();
  });
});
