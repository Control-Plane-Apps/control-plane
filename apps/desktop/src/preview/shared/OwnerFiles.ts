// @effect-diagnostics nodeBuiltinImport:off -- Reads a finished download in pieces. File contents must not reach spans or causes.
/**
 * Files on their way between a page on this machine and the people who use it
 * from elsewhere, in acknowledged pieces. Who may send or get one is decided in
 * `BrowserOwner.ts`.
 */
import * as NodeFSP from "node:fs/promises";

import {
  BROWSER_STREAM_LIMITS as LIMITS,
  sensitive,
  type BrowserFileChunkDetails,
  type BrowserOwnerMessage,
  type BrowserStreamBinary,
} from "@cp/shared/browserStream";

import type { UploadFile } from "./TransferFiles.ts";

export type CancelReason = Extract<BrowserOwnerMessage, { type: "transfer-cancel" }>["reason"];

export interface Upload {
  readonly promptId: string;
  /** Set once every announced byte is in the file. */
  readonly path: () => string | null;
  readonly piece: (details: BrowserFileChunkDetails, bytes: Uint8Array) => void;
  /** Stops it and removes the file. */
  readonly discard: () => void;
}

export const startUpload = (options: {
  readonly promptId: string;
  /** Null when the question cannot take this file any more. */
  readonly open: () => Promise<UploadFile | null>;
  readonly acknowledge: (received: number) => void;
  /** Called at most once, and not after `discard`. */
  readonly failed: (reason: CancelReason) => void;
}): Upload => {
  let file: UploadFile | null = null;
  let received = 0;
  let finished = false;
  let ended = false;

  const end = () => {
    if (ended) return false;
    ended = true;
    void work.then(() => file?.discard()).catch(() => undefined);
    return true;
  };
  const fail = (reason: CancelReason) => {
    if (end()) options.failed(reason);
  };
  let work: Promise<void> = Promise.resolve()
    .then(async () => {
      file = await options.open();
      if (file === null) fail("prompt-closed");
    })
    .catch(() => fail("failed"));

  return {
    promptId: options.promptId,
    path: () => (finished && !ended ? (file?.path ?? null) : null),
    piece: ({ offset, last }, bytes) => {
      work = work
        .then(async () => {
          if (ended || finished || file === null) return;
          if (offset !== received || !(await file.write(bytes))) return fail("failed");
          received += bytes.byteLength;
          if (last && !(await file.finish())) return fail("failed");
          if (ended) return;
          finished = last;
          options.acknowledge(received);
        })
        .catch(() => fail("failed"));
    },
    discard: () => void end(),
  };
};

export interface Download {
  readonly acknowledged: (received: number) => void;
  readonly stop: () => void;
}

export const startDownload = (options: {
  readonly transferId: string;
  readonly viewerId: string;
  readonly path: string;
  readonly size: number;
  readonly send: (message: BrowserStreamBinary<BrowserFileChunkDetails>) => void;
  /** Called at most once, and not after `stop`. */
  readonly ended: (outcome: "received" | "failed") => void;
}): Download => {
  const { transferId, viewerId, size } = options;
  let file: NodeFSP.FileHandle | null = null;
  let sent = 0;
  let received = 0;
  let sentLast = false;
  let over = false;
  let pumping = false;

  const stop = () => {
    if (over) return false;
    over = true;
    if (!pumping) void file?.close().catch(() => undefined);
    return true;
  };
  const finish = (outcome: "received" | "failed") => {
    if (stop()) options.ended(outcome);
  };
  const pump = async () => {
    if (pumping || over) return;
    pumping = true;
    try {
      file ??= await NodeFSP.open(options.path, "r");
      while (
        !over &&
        !sentLast &&
        sent - received < LIMITS.fileChunkBytes * LIMITS.fileChunksInFlight
      ) {
        const length = Math.min(LIMITS.fileChunkBytes, size - sent);
        const bytes = new Uint8Array(length);
        const { bytesRead } =
          length === 0 ? { bytesRead: 0 } : await file.read(bytes, 0, length, sent);
        if (over) break;
        if (bytesRead !== length) throw new Error("The file changed.");
        const offset = sent;
        sent += length;
        sentLast = sent === size;
        options.send({
          details: { type: "file-chunk", transferId, viewerId, offset, last: sentLast },
          bytes: sensitive(bytes),
        });
      }
      pumping = false;
      if (over) await file.close();
    } catch {
      pumping = false;
      if (over) void file?.close().catch(() => undefined);
      finish("failed");
    }
  };
  void pump();
  return {
    acknowledged: (total) => {
      if (total > sent) return;
      received = Math.max(received, total);
      if (sentLast && received === size) return finish("received");
      void pump();
    },
    stop: () => void stop(),
  };
};
