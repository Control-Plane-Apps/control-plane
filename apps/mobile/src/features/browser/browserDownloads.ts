import type { PageToApp } from "./page/hostMessages";
import { createCachedAttachmentFile } from "../../lib/attachmentDownload";

type FileMessage = Extract<PageToApp, { type: "file-start" | "file-piece" | "file-cancel" }>;
type CachedFile = Awaited<ReturnType<typeof createCachedAttachmentFile>>;

/**
 * Writes downloads that arrive from the page in pieces, then opens the share
 * sheet. Pieces of one file are written strictly in order.
 */
export class BrowserDownloads {
  readonly #files = new Map<string, Promise<CachedFile>>();
  readonly #answer: (transferId: string, ok: boolean) => void;
  readonly #shareFailed: () => void;
  readonly #abort = new AbortController();

  constructor(answer: (transferId: string, ok: boolean) => void, shareFailed: () => void) {
    this.#answer = answer;
    this.#shareFailed = shareFailed;
  }

  receive(message: FileMessage): void {
    const { transferId } = message;
    switch (message.type) {
      case "file-start": {
        this.#drop(transferId);
        const file = createCachedAttachmentFile({ name: message.name, mimeType: message.mime });
        // The first piece reports a failure.
        file.catch(() => undefined);
        this.#files.set(transferId, file);
        return;
      }
      case "file-piece":
        void this.#write(transferId, message.base64, message.last);
        return;
      case "file-cancel":
        this.#drop(transferId);
    }
  }

  /** Removes everything unfinished. */
  dispose(): void {
    this.#abort.abort();
    for (const transferId of this.#files.keys()) this.#drop(transferId);
  }

  async #write(transferId: string, base64: string, last: boolean): Promise<void> {
    const opened = this.#files.get(transferId);
    if (!opened) return this.#answer(transferId, false);
    let cached: CachedFile;
    try {
      cached = await opened;
      // Cancelled while the file was being made.
      if (this.#files.get(transferId) !== opened) return;
      cached.file.write(base64, { encoding: "base64", append: true });
    } catch {
      this.#drop(transferId);
      return this.#answer(transferId, false);
    }
    this.#answer(transferId, true);
    if (!last) return;
    this.#files.delete(transferId);
    try {
      await cached.preview.share(this.#abort.signal);
    } catch {
      this.#shareFailed();
    } finally {
      cached.preview.dispose();
    }
  }

  #drop(transferId: string): void {
    const opened = this.#files.get(transferId);
    this.#files.delete(transferId);
    void opened?.then(({ preview }) => preview.dispose()).catch(() => undefined);
  }
}
