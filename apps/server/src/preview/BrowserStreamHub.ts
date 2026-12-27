/**
 * Routes the shared browser stream between the one app that hosts the pages (the
 * owner) and everyone watching. Plain synchronous code: who may connect, and as
 * what, was decided in `BrowserStream.ts` before anything gets here.
 *
 * Nothing in this file logs, stores or retries. Messages hold typed text and
 * pictures, so they are passed on or dropped.
 */
import {
  BROWSER_STREAM_LIMITS as LIMITS,
  BrowserStreamFormatError,
  agreeOnFeatures,
  agreeOnVersion,
  decodeBinary,
  encodeBinary,
  ownerToServer,
  serverToOwner,
  serverToViewer,
  viewerToServer,
  type BrowserFileChunkDetails,
  type BrowserOwnerMessage,
  type BrowserOwnerToServer,
  type BrowserPictureDetails,
  type BrowserQualityMode,
  type BrowserServerToOwner,
  type BrowserStreamCloseReason,
  type BrowserStreamFeature,
  type BrowserViewerMessage,
  type BrowserViewerToServer,
} from "@cp/shared/browserStream";

/** One connection. Both calls do nothing once it has ended. */
export interface StreamSocket {
  readonly send: (data: string | Uint8Array) => void;
  /** Calls `leave` of the joined side before it returns. */
  readonly end: (reason: BrowserStreamCloseReason) => void;
}

/** A connection after its `hello` was accepted. */
export interface StreamSide {
  readonly kind: "owner" | "viewer";
  /** Throws `BrowserStreamFormatError` on anything that breaks the format. */
  readonly receive: (data: string | Uint8Array) => void;
  readonly ping: (n: number) => void;
  readonly leave: () => void;
}

export type OwnerHello = Extract<BrowserOwnerToServer, { type: "hello" }>;
export type ViewerHello = Extract<BrowserViewerToServer, { type: "hello" }>;

interface Owner {
  readonly socket: StreamSocket;
  readonly features: ReadonlyArray<BrowserStreamFeature>;
}

/** Pieces of one file on their way, in order. */
interface Transfer {
  readonly size: number | null;
  /** Uploads belong to a file picker and end with it. */
  readonly promptId: string | null;
  sent: number;
  finished: boolean;
  /** Where each unacknowledged piece ends. */
  pending: ReadonlyArray<number>;
}

interface Viewer {
  readonly id: string;
  readonly threadId: string;
  readonly socket: StreamSocket;
  quality: BrowserQualityMode;
  watching: string | null;
  readonly unacknowledged: Set<number>;
  /** The newest picture that had no room yet, as it came from the owner. */
  waiting: { readonly seq: number; readonly wire: Uint8Array } | null;
  readonly uploads: Map<string, Transfer>;
  /** Sizes of downloads this viewer was offered and has not accepted. */
  readonly offers: Map<string, number | null>;
  readonly downloads: Map<string, Transfer>;
}

/** For each tab. An owner this far past the two it may have on its way is broken. */
const MAX_OWED_PICTURES = 8;
const MAX_OFFERS = 64;
const MAX_OPEN_TRANSFERS = LIMITS.filesPerPrompt;

const refuse = (field: string): never => {
  throw new BrowserStreamFormatError("bad-binary", field);
};

const startTransfer = (size: number | null, promptId: string | null): Transfer => ({
  size,
  promptId,
  sent: 0,
  finished: false,
  pending: [],
});

/** False when the piece is out of order, too much, or more than may be on its way. */
const addPiece = (transfer: Transfer, details: BrowserFileChunkDetails, bytes: number): boolean => {
  const end = transfer.sent + bytes;
  if (
    transfer.finished ||
    details.offset !== transfer.sent ||
    transfer.pending.length >= LIMITS.fileChunksInFlight ||
    (transfer.size !== null && (end > transfer.size || (details.last && end !== transfer.size)))
  ) {
    return false;
  }
  transfer.sent = end;
  transfer.finished = details.last;
  transfer.pending = [...transfer.pending, end];
  return true;
};

const acknowledge = (transfers: Map<string, Transfer>, transferId: string, received: number) => {
  const transfer = transfers.get(transferId);
  if (!transfer) return;
  transfer.pending = transfer.pending.filter((end) => end > received);
  if (transfer.finished && transfer.pending.length === 0) transfers.delete(transferId);
};

export class BrowserStreamHub {
  readonly #machine: string;
  #owner: Owner | null = null;
  readonly #viewers = new Map<string, Viewer>();
  /** Pictures not yet acknowledged to the owner, with the viewers they were for. */
  #owed: ReadonlyArray<{
    readonly details: BrowserPictureDetails;
    readonly to: ReadonlyArray<string>;
  }> = [];
  #lastViewer = 0;

  /** `machine` is the name people see. */
  constructor(machine: string) {
    this.#machine = machine;
  }

  /** null when the connection was ended instead. */
  joinOwner(socket: StreamSocket, hello: OwnerHello): StreamSide | null {
    const version = agreeOnVersion(hello.versions);
    if (typeof version === "string") {
      socket.end(version);
      return null;
    }
    const previous = this.#owner;
    const owner: Owner = { socket, features: agreeOnFeatures(hello.features) };
    this.#owner = owner;
    if (previous) {
      previous.socket.end("owner-replaced");
      this.#dropViewers();
    }
    const { features } = owner;
    this.#tellOwner({ type: "welcome", version, features, machine: this.#machine });
    return {
      kind: "owner",
      receive: (data) => {
        if (this.#owner !== owner) return;
        if (typeof data === "string") this.#fromOwner(ownerToServer.decode(data));
        else this.#binaryFromOwner(data);
      },
      ping: (n) => socket.send(serverToOwner.encode({ type: "ping", n })),
      leave: () => {
        if (this.#owner !== owner) return;
        this.#owner = null;
        this.#dropViewers();
      },
    };
  }

  /** null when the connection was ended instead. */
  joinViewer(socket: StreamSocket, hello: ViewerHello): StreamSide | null {
    const { threadId, label, platform, quality } = hello;
    const version = agreeOnVersion(hello.versions);
    const owner = this.#owner;
    const inThread = [...this.#viewers.values()].filter((other) => other.threadId === threadId);
    const problem: BrowserStreamCloseReason | null =
      typeof version === "string"
        ? version
        : owner === null
          ? "owner-gone"
          : inThread.length >= LIMITS.viewers
            ? "too-many-viewers"
            : null;
    if (problem !== null || typeof version === "string" || owner === null) {
      socket.end(problem ?? "owner-gone");
      return null;
    }
    const features = agreeOnFeatures(hello.features, owner.features);
    const viewer: Viewer = {
      id: `viewer-${++this.#lastViewer}`,
      threadId,
      socket,
      quality,
      watching: null,
      unacknowledged: new Set(),
      waiting: null,
      uploads: new Map(),
      offers: new Map(),
      downloads: new Map(),
    };
    const viewerId = viewer.id;
    this.#viewers.set(viewerId, viewer);
    socket.send(
      serverToViewer.encode({
        type: "welcome",
        version,
        features,
        machine: this.#machine,
        viewerId,
      }),
    );
    this.#tellOwner({
      type: "viewer-joined",
      threadId,
      viewerId,
      label,
      platform,
      features,
      quality,
    });
    return {
      kind: "viewer",
      receive: (data) => {
        if (!this.#viewers.has(viewerId)) return;
        if (typeof data === "string") this.#fromViewer(viewer, viewerToServer.decode(data));
        else this.#binaryFromViewer(viewer, data);
      },
      ping: (n) => socket.send(serverToViewer.encode({ type: "ping", n })),
      leave: () => {
        if (!this.#viewers.delete(viewerId)) return;
        viewer.waiting = null;
        this.#tellOwner({ type: "viewer-left", threadId, viewerId });
        this.#settleOwed();
      },
    };
  }

  /** The thread was deleted or archived, so nobody can open it any more. */
  threadGone(threadId: string): void {
    for (const viewer of this.#viewers.values()) {
      if (viewer.threadId === threadId) viewer.socket.end("thread-gone");
    }
  }

  #dropViewers(): void {
    this.#owed = [];
    for (const viewer of this.#viewers.values()) {
      // Removed first: a new owner never heard of these viewers.
      this.#viewers.delete(viewer.id);
      viewer.socket.end("owner-gone");
    }
  }

  #tellOwner(message: BrowserServerToOwner): void {
    this.#owner?.socket.send(serverToOwner.encode(message));
  }

  /** The owner learns who sent it from this record, never from the message. */
  #relay(viewer: Viewer, message: BrowserViewerMessage): void {
    this.#tellOwner({
      type: "from-viewer",
      threadId: viewer.threadId,
      viewerId: viewer.id,
      message,
    });
  }

  // -------------------------------------------------------------------------
  // From viewers

  #fromViewer(viewer: Viewer, message: BrowserViewerToServer): void {
    switch (message.type) {
      case "hello":
        return refuse("hello");
      case "ping":
        return viewer.socket.send(serverToViewer.encode({ type: "pong", n: message.n }));
      case "pong":
        return;
      case "picture-ack":
        if (message.tabId !== viewer.watching) return;
        viewer.unacknowledged.delete(message.seq);
        this.#flush(viewer);
        return this.#settleOwed();
      case "watch":
        viewer.watching = message.tabId;
        viewer.unacknowledged.clear();
        viewer.waiting = null;
        this.#relay(viewer, message);
        return this.#settleOwed();
      case "quality":
        viewer.quality = message.mode;
        return this.#relay(viewer, message);
      case "upload-start": {
        const { transferId, promptId, size } = message;
        if (viewer.uploads.has(transferId)) return refuse("transferId");
        if (viewer.uploads.size >= MAX_OPEN_TRANSFERS) {
          return this.#cancelForViewer(viewer, transferId, "too-many");
        }
        viewer.uploads.set(transferId, startTransfer(size, promptId));
        return this.#relay(viewer, message);
      }
      case "download-accept": {
        const { transferId } = message;
        const size = viewer.offers.get(transferId);
        if (size === undefined) return this.#cancelForViewer(viewer, transferId, "failed");
        if (viewer.downloads.size >= MAX_OPEN_TRANSFERS) {
          return this.#cancelForViewer(viewer, transferId, "too-many");
        }
        viewer.offers.delete(transferId);
        viewer.downloads.set(transferId, startTransfer(size, null));
        return this.#relay(viewer, message);
      }
      case "transfer-ack":
        acknowledge(viewer.downloads, message.transferId, message.received);
        return this.#relay(viewer, message);
      case "transfer-cancel":
        viewer.uploads.delete(message.transferId);
        viewer.downloads.delete(message.transferId);
        return this.#relay(viewer, message);
      default:
        return this.#relay(viewer, message);
    }
  }

  #binaryFromViewer(viewer: Viewer, data: Uint8Array): void {
    const { details, bytes } = decodeBinary(data);
    if (details.type !== "file-chunk" || details.viewerId !== null) return refuse("viewerId");
    const upload = viewer.uploads.get(details.transferId);
    // Cancelled while this piece was on its way.
    if (!upload) return;
    if (!addPiece(upload, details, bytes.reveal().byteLength)) return refuse("offset");
    this.#owner?.socket.send(encodeBinary({ details: { ...details, viewerId: viewer.id }, bytes }));
  }

  #cancelForViewer(
    viewer: Viewer,
    transferId: string,
    reason: Extract<BrowserOwnerMessage, { type: "transfer-cancel" }>["reason"],
  ): void {
    viewer.socket.send(serverToViewer.encode({ type: "transfer-cancel", transferId, reason }));
  }

  // -------------------------------------------------------------------------
  // From the owner

  #fromOwner(message: BrowserOwnerToServer): void {
    switch (message.type) {
      case "hello":
        return refuse("hello");
      case "ping":
        return this.#tellOwner({ type: "pong", n: message.n });
      case "pong":
        return;
      case "to-viewers": {
        const wire = serverToViewer.encode(message.message);
        for (const viewer of this.#viewers.values()) {
          if (viewer.threadId !== message.threadId) continue;
          if (message.viewerId !== null && message.viewerId !== viewer.id) continue;
          this.#noteForViewer(viewer, message.message);
          viewer.socket.send(wire);
        }
      }
    }
  }

  /** Keeps the transfer records in step with what the owner tells a viewer. */
  #noteForViewer(viewer: Viewer, message: BrowserOwnerMessage): void {
    switch (message.type) {
      case "download": {
        viewer.offers.set(message.transferId, message.size);
        const oldest = viewer.offers.keys().next();
        if (viewer.offers.size > MAX_OFFERS && !oldest.done) viewer.offers.delete(oldest.value);
        return;
      }
      case "transfer-ack":
        return acknowledge(viewer.uploads, message.transferId, message.received);
      case "transfer-cancel":
        viewer.uploads.delete(message.transferId);
        viewer.offers.delete(message.transferId);
        viewer.downloads.delete(message.transferId);
        return;
      case "prompt-closed":
        for (const [transferId, upload] of viewer.uploads) {
          if (upload.promptId === message.promptId) viewer.uploads.delete(transferId);
        }
        return;
      default:
        return;
    }
  }

  #binaryFromOwner(data: Uint8Array): void {
    const { details, bytes } = decodeBinary(data);
    if (details.type === "file-chunk") {
      if (details.viewerId === null) return refuse("viewerId");
      const viewer = this.#viewers.get(details.viewerId);
      const download = viewer?.downloads.get(details.transferId);
      if (!viewer || !download) return;
      if (addPiece(download, details, bytes.reveal().byteLength)) {
        viewer.socket.send(encodeBinary({ details: { ...details, viewerId: null }, bytes }));
        return;
      }
      // One broken file ends that file, not everyone's stream.
      const { transferId } = details;
      viewer.downloads.delete(transferId);
      this.#cancelForViewer(viewer, transferId, "failed");
      this.#relay(viewer, { type: "transfer-cancel", transferId, reason: "failed" });
      return;
    }
    const owedForTab = this.#owed.filter(
      (owed) => owed.details.threadId === details.threadId && owed.details.tabId === details.tabId,
    );
    if (owedForTab.length >= MAX_OWED_PICTURES) return refuse("seq");
    const to: string[] = [];
    for (const viewer of this.#viewers.values()) {
      if (viewer.threadId !== details.threadId || viewer.watching !== details.tabId) continue;
      if (details.audience !== "all" && details.audience !== viewer.quality) continue;
      to.push(viewer.id);
      // The same bytes go to everyone, so many viewers cost no extra copies.
      viewer.waiting = { seq: details.seq, wire: data };
      this.#flush(viewer);
    }
    this.#owed = [...this.#owed, { details, to }];
    this.#settleOwed();
  }

  #flush(viewer: Viewer): void {
    if (!viewer.waiting || viewer.unacknowledged.size >= LIMITS.picturesInFlight) return;
    const { seq, wire } = viewer.waiting;
    viewer.waiting = null;
    viewer.unacknowledged.add(seq);
    viewer.socket.send(wire);
  }

  /** The owner may go on once any viewer of a picture has room, or none is left. */
  #settleOwed(): void {
    const settled: BrowserPictureDetails[] = [];
    this.#owed = this.#owed.filter(({ details, to }) => {
      const watching = to.flatMap((id) => {
        const viewer = this.#viewers.get(id);
        return viewer?.watching === details.tabId ? [viewer] : [];
      });
      const held =
        watching.length > 0 &&
        watching.every((viewer) => viewer.unacknowledged.size >= LIMITS.picturesInFlight);
      if (!held) settled.push(details);
      return held;
    });
    for (const { threadId, tabId, seq } of settled) {
      this.#tellOwner({ type: "picture-ack", threadId, tabId, seq });
    }
  }
}
