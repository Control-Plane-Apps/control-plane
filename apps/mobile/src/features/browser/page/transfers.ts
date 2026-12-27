import { BROWSER_STREAM_LIMITS } from "@cp/shared/browserStream";

import type { DownloadTarget } from "./session.ts";

const { fileChunkBytes, fileChunksInFlight, fileBytes } = BROWSER_STREAM_LIMITS;

/** Reads a file piece by piece, with only a few pieces on the way at once. */
export class FileSender {
  received = 0;
  finished = false;
  #sent = 0;
  #inFlight: number[] = [];
  #lastSent = false;
  #reading = false;
  #stopped = false;
  readonly #file: Blob;
  readonly #on: {
    readonly piece: (offset: number, bytes: Uint8Array<ArrayBuffer>, last: boolean) => void;
    readonly progress: () => void;
    readonly failed: () => void;
  };

  constructor(
    file: Blob,
    on: {
      readonly piece: (offset: number, bytes: Uint8Array<ArrayBuffer>, last: boolean) => void;
      readonly progress: () => void;
      readonly failed: () => void;
    },
  ) {
    this.#file = file;
    this.#on = on;
  }

  start(): void {
    void this.#pump();
  }

  stop(): void {
    this.#stopped = true;
  }

  acknowledged(received: number): void {
    if (this.#stopped || this.finished) return;
    this.received = received;
    this.#inFlight = this.#inFlight.filter((end) => end > received);
    this.finished = this.#lastSent && received >= this.#file.size;
    this.#on.progress();
    void this.#pump();
  }

  async #pump(): Promise<void> {
    if (this.#reading) return;
    this.#reading = true;
    try {
      while (!this.#stopped && !this.#lastSent && this.#inFlight.length < fileChunksInFlight) {
        const offset = this.#sent;
        const piece = this.#file.slice(offset, offset + fileChunkBytes);
        const bytes = new Uint8Array(await piece.arrayBuffer());
        if (this.#stopped) return;
        // A file that shrank while being read would never end.
        if (bytes.byteLength === 0 && this.#file.size > 0) throw new Error("short read");
        this.#sent += bytes.byteLength;
        this.#lastSent = this.#sent >= this.#file.size;
        this.#inFlight.push(this.#sent);
        this.#on.piece(offset, bytes, this.#lastSent);
      }
    } catch {
      this.#stopped = true;
      this.#on.failed();
    } finally {
      this.#reading = false;
    }
  }
}

/** Hands pieces to the app in order and acknowledges what was really written. */
export class FileReceiver {
  #received = 0;
  #written = 0;
  #closed = false;
  #queue: Promise<void> = Promise.resolve();
  readonly #size: number | null;
  readonly #target: DownloadTarget;
  readonly #on: {
    readonly written: (received: number) => void;
    readonly finished: () => void;
    readonly failed: (reason: "too-large" | "failed") => void;
  };

  constructor(
    size: number | null,
    target: DownloadTarget,
    on: {
      readonly written: (received: number) => void;
      readonly finished: () => void;
      readonly failed: (reason: "too-large" | "failed") => void;
    },
  ) {
    this.#size = size;
    this.#target = target;
    this.#on = on;
  }

  add(offset: number, bytes: Uint8Array, last: boolean): Promise<void> {
    if (this.#closed) return this.#queue;
    if (offset !== this.#received) return this.#fail("failed");
    this.#received += bytes.byteLength;
    if (this.#received > (this.#size ?? fileBytes)) return this.#fail("too-large");
    if (last && this.#size !== null && this.#received !== this.#size) return this.#fail("failed");
    this.#queue = this.#queue.then(async () => {
      if (this.#closed) return;
      try {
        await this.#target.write(bytes, last);
      } catch {
        if (!this.#closed) void this.#fail("failed");
        return;
      }
      if (this.#closed) return;
      this.#written += bytes.byteLength;
      this.#on.written(this.#written);
      if (!last) return;
      this.#closed = true;
      this.#on.finished();
    });
    return this.#queue;
  }

  cancel(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#target.cancel();
  }

  #fail(reason: "too-large" | "failed"): Promise<void> {
    this.cancel();
    this.#on.failed(reason);
    return Promise.resolve();
  }
}
