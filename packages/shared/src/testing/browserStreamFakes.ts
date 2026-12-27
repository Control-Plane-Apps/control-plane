import {
  BROWSER_STREAM_CLOSE,
  BROWSER_STREAM_FEATURES,
  BROWSER_STREAM_LIMITS,
  BROWSER_STREAM_VERSIONS,
  BrowserStreamFormatError,
  agreeOnFeatures,
  agreeOnVersion,
  closeReasonOf,
  decodeBinary,
  encodeBinary,
  ownerToServer,
  sensitive,
  serverToOwner,
  serverToViewer,
  viewerToServer,
  type BrowserOwnerMessage,
  type BrowserPictureDetails,
  type BrowserPrompt,
  type BrowserPromptAnswer,
  type BrowserQualityMode,
  type BrowserServerToOwner,
  type BrowserServerToViewer,
  type BrowserStreamBinary,
  type BrowserStreamCloseReason,
  type BrowserStreamTab,
  type BrowserStreamVersions,
  type BrowserViewerMessage,
  type BrowserViewerToServer,
  type Sensitive,
} from "../browserStream/index.ts";
import type { SamplePictureName } from "./browserStreamPictures.ts";
import {
  SAMPLE_PROFILES,
  SAMPLE_TAB_ID,
  SAMPLE_TARGETS,
  SAMPLE_THREAD_ID,
  sampleControl,
  samplePicture,
  sampleTab,
} from "./browserStreamSample.ts";

type Wire = string | Uint8Array<ArrayBuffer>;

/** The part of a WebSocket the fakes use. */
export interface FakeSocket {
  readonly send: (data: Wire) => void;
  readonly close: (code: number, reason: string) => void;
  onMessage: (data: string | Uint8Array) => void;
  onClose: (code: number) => void;
}

/** Two joined ends. Delivery is immediate, in order, and never re-entrant. */
export const fakeSocketPair = (): readonly [FakeSocket, FakeSocket] => {
  const queue: Array<() => void> = [];
  let draining = false;
  let open = true;
  const deliver = (job: () => void) => {
    queue.push(job);
    if (draining) return;
    draining = true;
    try {
      for (let next = queue.shift(); next; next = queue.shift()) next();
    } finally {
      draining = false;
    }
  };
  const makeEnd = (peer: () => FakeSocket): FakeSocket => ({
    send: (data) => {
      if (open) deliver(() => peer().onMessage(data));
    },
    close: (code) => {
      if (!open) return;
      open = false;
      deliver(() => {
        first.onClose(code);
        second.onClose(code);
      });
    },
    onMessage: () => {},
    onClose: () => {},
  });
  const first: FakeSocket = makeEnd(() => second);
  const second: FakeSocket = makeEnd(() => first);
  return [first, second];
};

/** Lets a fake owner or viewer talk to a real server over a real WebSocket. */
export const fakeSocketFromWebSocket = (socket: WebSocket): FakeSocket => {
  socket.binaryType = "arraybuffer";
  const waiting: Wire[] = [];
  const end: FakeSocket = {
    send: (data) => {
      if (socket.readyState === 0) waiting.push(data);
      else if (socket.readyState === 1) socket.send(data);
    },
    close: (code, reason) => socket.close(code, reason),
    onMessage: () => {},
    onClose: () => {},
  };
  socket.addEventListener("open", () => {
    for (const data of waiting.splice(0)) socket.send(data);
  });
  socket.addEventListener("message", (event: MessageEvent) =>
    end.onMessage(
      typeof event.data === "string" ? event.data : new Uint8Array(event.data as ArrayBuffer),
    ),
  );
  socket.addEventListener("close", (event) => end.onClose(event.code));
  return end;
};

const closeWith = (socket: FakeSocket, reason: BrowserStreamCloseReason) =>
  socket.close(BROWSER_STREAM_CLOSE[reason].code, reason);

/** Runs a message handler and closes on anything that breaks the format. */
const guard = (socket: FakeSocket, handle: (data: string | Uint8Array) => void) => {
  socket.onMessage = (data) => {
    try {
      handle(data);
    } catch (error) {
      if (!(error instanceof BrowserStreamFormatError)) throw error;
      closeWith(socket, "protocol-error");
    }
  };
};

const joinBytes = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const whole = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    whole.set(part, offset);
    offset += part.byteLength;
  }
  return whole;
};

/** Sends a file in pieces and never has more than the allowed number unacknowledged. */
class FileSender {
  #sent = 0;
  #finished = false;
  readonly #bytes: Uint8Array;
  readonly #send: (offset: number, piece: Uint8Array, last: boolean) => void;
  constructor(bytes: Uint8Array, send: (offset: number, piece: Uint8Array, last: boolean) => void) {
    this.#bytes = bytes;
    this.#send = send;
  }
  acknowledged(received: number): void {
    const size = BROWSER_STREAM_LIMITS.fileChunkBytes;
    const window = size * BROWSER_STREAM_LIMITS.fileChunksInFlight;
    while (!this.#finished && this.#sent - received < window) {
      const offset = this.#sent;
      const piece = this.#bytes.slice(offset, offset + size);
      this.#sent += piece.byteLength;
      this.#finished = this.#sent >= this.#bytes.byteLength;
      this.#send(offset, piece, this.#finished);
    }
  }
}

class FileReceiver {
  readonly #parts: Uint8Array[] = [];
  received = 0;
  /** Returns the whole file after the last piece. */
  add(offset: number, bytes: Uint8Array, last: boolean): Sensitive<Uint8Array> | null {
    if (offset !== this.received) throw new BrowserStreamFormatError("bad-binary", "offset");
    this.#parts.push(bytes);
    this.received += bytes.byteLength;
    return last ? sensitive(joinBytes(this.#parts)) : null;
  }
}

// ---------------------------------------------------------------------------

interface OwnerViewer {
  readonly threadId: string;
  readonly label: string;
}
type ControlState = Omit<Extract<BrowserOwnerMessage, { type: "control" }>, "type" | "tabId">;

/**
 * A pretend browser with the sample sign-in page in one thread. Clicking
 * `SAMPLE_TARGETS` moves through the pages. It follows the control rules but has
 * no clock: holds never run out by themselves.
 */
export class FakeOwner {
  /** Messages from the server, oldest first. */
  readonly received: BrowserServerToOwner[] = [];
  /** Finished uploads by transfer ID. */
  readonly uploads = new Map<string, Sensitive<Uint8Array>>();
  /** Prompt answers by prompt ID. */
  readonly answers = new Map<string, BrowserPromptAnswer>();
  closed: BrowserStreamCloseReason | "lost" | null = null;
  tabs: ReadonlyArray<BrowserStreamTab> = [sampleTab()];
  view = 1;

  readonly #socket: FakeSocket;
  readonly #viewers = new Map<string, OwnerViewer>();
  readonly #uploading = new Map<string, FileReceiver>();
  readonly #offers = new Map<string, Uint8Array>();
  readonly #downloads = new Map<string, FileSender>();
  readonly #unacknowledged = new Set<number>();
  #waiting: BrowserStreamBinary<BrowserPictureDetails> | null = null;
  #picture: SamplePictureName = "signIn";
  #seq = 0;
  #ids = 0;
  #control: ControlState;

  constructor(socket: FakeSocket, versions: BrowserStreamVersions = BROWSER_STREAM_VERSIONS) {
    this.#socket = socket;
    const { type: _type, tabId: _tabId, ...control } = sampleControl();
    this.#control = control;
    guard(socket, (data) => this.#receive(data));
    socket.onClose = (code) => {
      this.closed = closeReasonOf(code) ?? "lost";
    };
    socket.send(
      ownerToServer.encode({
        type: "hello",
        versions,
        features: BROWSER_STREAM_FEATURES,
        appVersion: "0.0.0-test",
        platform: "macos",
      }),
    );
  }

  send(message: BrowserOwnerMessage, viewerId: string | null = null): void {
    this.#socket.send(
      ownerToServer.encode({ type: "to-viewers", threadId: SAMPLE_THREAD_ID, viewerId, message }),
    );
  }

  /** Newest picture only: a waiting one is replaced. */
  show(
    name: SamplePictureName = this.#picture,
    details: Partial<BrowserPictureDetails> = {},
  ): void {
    this.#picture = name;
    this.#waiting = samplePicture(name, { seq: ++this.#seq, view: this.view, ...details });
    this.#flushPicture();
  }

  setControl(changes: Partial<ControlState>): void {
    this.#control = { ...this.#control, ...changes };
    const controller = this.#control.controller;
    this.send({
      type: "control",
      tabId: SAMPLE_TAB_ID,
      ...this.#control,
      watchers: [...this.#viewers]
        .filter(([viewerId]) => controller.kind !== "viewer" || controller.viewerId !== viewerId)
        .map(([viewerId, { label }]) => ({ viewerId, label })),
    });
  }

  ask(prompt: BrowserPrompt): string {
    const promptId = `prompt-${++this.#ids}`;
    const { promptMs, filePromptMs } = BROWSER_STREAM_LIMITS;
    this.send({
      type: "prompt",
      promptId,
      tabId: SAMPLE_TAB_ID,
      origin: "https://boats.example.test",
      endsInMs: prompt.kind === "files" ? filePromptMs : promptMs,
      prompt,
    });
    return promptId;
  }

  offerDownload(name: string, bytes: Uint8Array): string {
    const transferId = `download-${++this.#ids}`;
    this.#offers.set(transferId, bytes);
    this.send({
      type: "download",
      transferId,
      tabId: SAMPLE_TAB_ID,
      name: sensitive(name),
      mime: "application/octet-stream",
      size: bytes.byteLength,
    });
    return transferId;
  }

  close(): void {
    this.#socket.close(1000, "");
  }

  #flushPicture(): void {
    if (!this.#waiting || this.#unacknowledged.size >= BROWSER_STREAM_LIMITS.picturesInFlight) {
      return;
    }
    const picture = this.#waiting;
    this.#waiting = null;
    this.#unacknowledged.add(picture.details.seq);
    this.#socket.send(encodeBinary(picture));
  }

  #receive(data: string | Uint8Array): void {
    if (typeof data !== "string") return this.#receiveChunk(decodeBinary(data));
    const message = serverToOwner.decode(data);
    this.received.push(message);
    switch (message.type) {
      case "ping":
        return this.#socket.send(ownerToServer.encode({ type: "pong", n: message.n }));
      case "picture-ack":
        this.#unacknowledged.delete(message.seq);
        return this.#flushPicture();
      case "viewer-joined":
        this.#viewers.set(message.viewerId, message);
        this.#sendTabs(message.viewerId);
        return this.setControl({});
      case "viewer-left": {
        this.#viewers.delete(message.viewerId);
        const { controller } = this.#control;
        const wasInControl =
          controller.kind === "viewer" && controller.viewerId === message.viewerId;
        return this.setControl(
          wasInControl
            ? {
                controller: { kind: "nobody" },
                takeover: "input",
                hold: "none",
                holdEndsInMs: null,
              }
            : {},
        );
      }
      case "from-viewer":
        return this.#fromViewer(message.viewerId, message.message);
    }
  }

  #receiveChunk({ details, bytes }: BrowserStreamBinary): void {
    if (details.type !== "file-chunk") throw new BrowserStreamFormatError("bad-binary", "type");
    const upload = this.#uploading.get(details.transferId);
    if (!upload) return;
    const whole = upload.add(details.offset, bytes.reveal(), details.last);
    this.send(
      { type: "transfer-ack", transferId: details.transferId, received: upload.received },
      details.viewerId,
    );
    if (!whole) return;
    this.#uploading.delete(details.transferId);
    this.uploads.set(details.transferId, whole);
  }

  #sendTabs(viewerId: string | null = null): void {
    this.send({ type: "tabs", tabs: this.tabs, profiles: SAMPLE_PROFILES }, viewerId);
  }

  #take(viewerId: string): void {
    const label = this.#viewers.get(viewerId)?.label ?? "Unknown";
    this.setControl({ controller: { kind: "viewer", viewerId, label }, takeover: "input" });
  }

  #fromViewer(viewerId: string, message: BrowserViewerMessage): void {
    const { controller, takeover } = this.#control;
    const inControl = controller.kind === "viewer" && controller.viewerId === viewerId;
    const refuse = (code: "not-in-control" | "password-entry", requestId: string | null = null) =>
      this.send({ type: "failed", requestId, code }, viewerId);
    switch (message.type) {
      case "watch":
        return message.tabId === null ? undefined : this.show();
      case "picture-request":
        return this.show();
      case "take-control":
        return this.#take(viewerId);
      case "release-control":
        return inControl ? this.setControl({ controller: { kind: "nobody" } }) : undefined;
      case "let-agent-continue":
        if (!inControl) return refuse("not-in-control");
        return this.setControl({ hold: "none", holdEndsInMs: null, takeover: "input" });
      case "input": {
        if (!inControl) {
          const { event } = message;
          const takes =
            controller.kind === "nobody" || (event.kind === "pointer" && event.phase === "down");
          if (takeover === "button") return refuse("password-entry");
          if (!takes) return refuse("not-in-control");
          this.#take(viewerId);
        }
        return this.#input(message.event);
      }
      case "copy":
        if (!inControl) return refuse("not-in-control", message.requestId);
        return this.send(
          { type: "clipboard", requestId: message.requestId, text: sensitive("made-up selection") },
          viewerId,
        );
      case "tab-open": {
        const tabId = `tab-${100 + ++this.#ids}`;
        this.tabs = [...this.tabs, sampleTab({ tabId, url: message.url ?? "", title: "" })];
        this.send({ type: "tab-opened", requestId: message.requestId, tabId }, viewerId);
        return this.#sendTabs();
      }
      case "tab-close":
        this.tabs = this.tabs.filter((tab) => tab.tabId !== message.tabId);
        return this.#sendTabs();
      case "prompt-answer":
        if (!inControl) return refuse("not-in-control");
        this.answers.set(message.promptId, message.answer);
        return this.send({
          type: "prompt-closed",
          promptId: message.promptId,
          reason: "answered",
        });
      case "upload-start":
        this.#uploading.set(message.transferId, new FileReceiver());
        return;
      case "download-accept": {
        const { transferId } = message;
        const bytes = this.#offers.get(transferId);
        if (!bytes) return;
        const sender = new FileSender(bytes, (offset, piece, last) =>
          this.#socket.send(
            encodeBinary({
              details: { type: "file-chunk", transferId, viewerId, offset, last },
              bytes: sensitive(piece),
            }),
          ),
        );
        this.#downloads.set(transferId, sender);
        return sender.acknowledged(0);
      }
      case "transfer-ack":
        return this.#downloads.get(message.transferId)?.acknowledged(message.received);
      case "transfer-cancel":
        this.#downloads.delete(message.transferId);
        this.#uploading.delete(message.transferId);
        return;
      // Recorded in `received`, nothing to do for a pretend page.
      case "quality":
      case "viewport":
      case "navigate":
        return;
    }
  }

  #input(event: Extract<BrowserViewerMessage, { type: "input" }>["event"]): void {
    const tabId = SAMPLE_TAB_ID;
    // Aimed at a page the person was no longer looking at.
    if ("view" in event && event.view !== this.view) return;
    this.setControl({ hold: "person", holdEndsInMs: 10_000 });
    if (event.kind === "wheel" && this.#picture.startsWith("home")) {
      this.show("homeScrolledLow");
      return this.show("homeScrolledSharp");
    }
    if (event.kind !== "pointer" || event.phase !== "down" || this.view !== 1) return;
    const hit = Object.entries(SAMPLE_TARGETS).find(
      ([, at]) => Math.abs(at.y - event.y) < 16 && Math.abs(at.x - event.x) < 110,
    )?.[0];
    if (hit === "email" || hit === "password") {
      const y = hit === "email" ? 96 : 136;
      this.send({ type: "focus", tabId, field: hit, area: { x: 60, y, width: 220, height: 32 } });
      if (hit === "password") {
        this.setControl({ hold: "password", holdEndsInMs: 120_000, takeover: "button" });
      }
      return this.show(hit === "email" ? "emailTyped" : "passwordTyped");
    }
    if (hit !== "signIn") return;
    this.view += 1;
    this.tabs = [
      sampleTab({ url: "https://boats.example.test/home", title: "Welcome", canGoBack: true }),
      ...this.tabs.slice(1),
    ];
    this.#sendTabs();
    this.send({ type: "focus", tabId, field: "none", area: null });
    this.setControl({ hold: "person", holdEndsInMs: 10_000, takeover: "input" });
    this.show("home");
  }
}

// ---------------------------------------------------------------------------

interface ServerViewer {
  readonly socket: FakeSocket;
  readonly threadId: string;
  quality: BrowserQualityMode;
  watching: string | null;
  readonly unacknowledged: Set<number>;
  waiting: BrowserStreamBinary<BrowserPictureDetails> | null;
}

/**
 * In-memory stand-in for the server: agreement, routing and picture flow, with no
 * sign-in, no clock and no message counting. The real rules for those are in the
 * server route.
 */
export class FakeStreamServer {
  readonly machine = "Sample desktop";
  #owner: { readonly socket: FakeSocket; features: ReadonlyArray<string> } | null = null;
  readonly #viewers = new Map<string, ServerViewer>();
  /** Owner pictures not yet acknowledged, with the viewers they went to. */
  #owed: Array<{ readonly details: BrowserPictureDetails; readonly to: ReadonlyArray<string> }> =
    [];
  #ids = 0;

  connectOwner(): FakeSocket {
    const [near, far] = fakeSocketPair();
    guard(near, (data) => {
      if (typeof data !== "string") return this.#binaryFromOwner(decodeBinary(data));
      const message = ownerToServer.decode(data);
      if (message.type === "hello") {
        if (this.#owner?.socket === near) return closeWith(near, "protocol-error");
        const version = agreeOnVersion(message.versions);
        if (typeof version === "string") return closeWith(near, version);
        const previous = this.#owner;
        const features = agreeOnFeatures(message.features);
        this.#owner = { socket: near, features };
        if (previous) {
          closeWith(previous.socket, "owner-replaced");
          this.#closeViewers("owner-gone");
        }
        return near.send(
          serverToOwner.encode({ type: "welcome", version, features, machine: this.machine }),
        );
      }
      if (this.#owner?.socket !== near) return closeWith(near, "protocol-error");
      if (message.type !== "to-viewers") return;
      for (const [viewerId, viewer] of this.#viewers) {
        if (viewer.threadId !== message.threadId) continue;
        if (message.viewerId !== null && message.viewerId !== viewerId) continue;
        viewer.socket.send(serverToViewer.encode(message.message));
      }
    });
    near.onClose = () => {
      if (this.#owner?.socket !== near) return;
      this.#owner = null;
      this.#owed = [];
      this.#closeViewers("owner-gone");
    };
    return far;
  }

  connectViewer(): FakeSocket {
    const [near, far] = fakeSocketPair();
    let viewerId: string | null = null;
    guard(near, (data) => {
      if (typeof data !== "string") {
        const { details, bytes } = decodeBinary(data);
        if (viewerId === null || details.type !== "file-chunk" || details.viewerId !== null) {
          return closeWith(near, "protocol-error");
        }
        // The sender is whoever owns this socket, never what the message says.
        return this.#owner?.socket.send(encodeBinary({ details: { ...details, viewerId }, bytes }));
      }
      const message = viewerToServer.decode(data);
      if (message.type === "hello") {
        if (viewerId !== null) return closeWith(near, "protocol-error");
        viewerId = this.#welcomeViewer(near, message);
        return;
      }
      if (viewerId === null) return closeWith(near, "protocol-error");
      this.#fromViewer(viewerId, message);
    });
    near.onClose = () => {
      const viewer = viewerId === null ? undefined : this.#viewers.get(viewerId);
      if (viewerId === null || !viewer) return;
      this.#viewers.delete(viewerId);
      this.#tellOwner({ type: "viewer-left", threadId: viewer.threadId, viewerId });
      this.#settleOwed();
    };
    return far;
  }

  /** What the real server does when a device is removed. */
  revoke(viewerId: string): void {
    const viewer = this.#viewers.get(viewerId);
    if (viewer) closeWith(viewer.socket, "revoked");
  }

  #welcomeViewer(
    socket: FakeSocket,
    hello: Extract<BrowserViewerToServer, { type: "hello" }>,
  ): string | null {
    const version = agreeOnVersion(hello.versions);
    if (typeof version === "string") return (closeWith(socket, version), null);
    if (!this.#owner) return (closeWith(socket, "owner-gone"), null);
    const features = agreeOnFeatures(hello.features, this.#owner.features);
    const viewerId = `viewer-${++this.#ids}`;
    const { threadId, label, platform, quality } = hello;
    this.#viewers.set(viewerId, {
      socket,
      threadId,
      quality,
      watching: null,
      unacknowledged: new Set(),
      waiting: null,
    });
    socket.send(
      serverToViewer.encode({
        type: "welcome",
        version,
        features,
        machine: this.machine,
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
    return viewerId;
  }

  #fromViewer(viewerId: string, message: Exclude<BrowserViewerToServer, { type: "hello" }>): void {
    const viewer = this.#viewers.get(viewerId);
    if (!viewer) return;
    if (message.type === "ping") {
      return viewer.socket.send(serverToViewer.encode({ type: "pong", n: message.n }));
    }
    if (message.type === "pong") return;
    if (message.type === "picture-ack") {
      if (message.tabId !== viewer.watching) return;
      viewer.unacknowledged.delete(message.seq);
      this.#flush(viewer);
      return this.#settleOwed();
    }
    if (message.type === "quality") viewer.quality = message.mode;
    if (message.type === "watch") {
      viewer.watching = message.tabId;
      viewer.unacknowledged.clear();
      viewer.waiting = null;
      this.#settleOwed();
    }
    this.#tellOwner({ type: "from-viewer", threadId: viewer.threadId, viewerId, message });
  }

  #binaryFromOwner(message: BrowserStreamBinary): void {
    const { details, bytes } = message;
    if (details.type === "file-chunk") {
      const viewer = details.viewerId === null ? undefined : this.#viewers.get(details.viewerId);
      viewer?.socket.send(encodeBinary({ details: { ...details, viewerId: null }, bytes }));
      return;
    }
    const to: string[] = [];
    for (const [viewerId, viewer] of this.#viewers) {
      if (viewer.threadId !== details.threadId || viewer.watching !== details.tabId) continue;
      if (details.audience !== "all" && details.audience !== viewer.quality) continue;
      to.push(viewerId);
      viewer.waiting = { details, bytes };
      this.#flush(viewer);
    }
    this.#owed.push({ details, to });
    this.#settleOwed();
  }

  #flush(viewer: ServerViewer): void {
    if (!viewer.waiting) return;
    if (viewer.unacknowledged.size >= BROWSER_STREAM_LIMITS.picturesInFlight) return;
    const picture = viewer.waiting;
    viewer.waiting = null;
    viewer.unacknowledged.add(picture.details.seq);
    viewer.socket.send(encodeBinary(picture));
  }

  /** The owner may go on once any of its viewers has room, or none is left. */
  #settleOwed(): void {
    const settled = this.#owed.filter(({ details, to }) => {
      const watching = to.flatMap((viewerId) => {
        const viewer = this.#viewers.get(viewerId);
        return viewer?.watching === details.tabId ? [viewer] : [];
      });
      return (
        watching.length === 0 ||
        watching.some(
          (viewer) => viewer.unacknowledged.size < BROWSER_STREAM_LIMITS.picturesInFlight,
        )
      );
    });
    this.#owed = this.#owed.filter((entry) => !settled.includes(entry));
    for (const { details } of settled) {
      const { threadId, tabId, seq } = details;
      this.#tellOwner({ type: "picture-ack", threadId, tabId, seq });
    }
  }

  #tellOwner(message: BrowserServerToOwner): void {
    this.#owner?.socket.send(serverToOwner.encode(message));
  }

  #closeViewers(reason: BrowserStreamCloseReason): void {
    for (const viewer of this.#viewers.values()) closeWith(viewer.socket, reason);
  }
}

// ---------------------------------------------------------------------------

export interface FakeViewerOptions {
  readonly threadId?: string;
  readonly label?: string;
  readonly quality?: BrowserQualityMode;
  readonly versions?: BrowserStreamVersions;
  readonly features?: ReadonlyArray<string>;
  /** false behaves like a viewer that cannot keep up. */
  readonly acknowledge?: boolean;
}

/** Watches the first tab and records everything it gets. */
export class FakeViewer {
  readonly received: BrowserServerToViewer[] = [];
  readonly pictures: BrowserPictureDetails[] = [];
  /** Finished downloads by transfer ID. */
  readonly downloads = new Map<string, Sensitive<Uint8Array>>();
  viewerId: string | null = null;
  closed: BrowserStreamCloseReason | "lost" | null = null;

  readonly #socket: FakeSocket;
  readonly #acknowledge: boolean;
  readonly #uploads = new Map<string, FileSender>();
  readonly #downloading = new Map<string, FileReceiver>();
  #watching: string | null = null;
  #ids = 0;

  constructor(socket: FakeSocket, options: FakeViewerOptions = {}) {
    this.#socket = socket;
    this.#acknowledge = options.acknowledge ?? true;
    guard(socket, (data) => this.#receive(data));
    socket.onClose = (code) => {
      this.closed = closeReasonOf(code) ?? "lost";
    };
    this.send({
      type: "hello",
      versions: options.versions ?? BROWSER_STREAM_VERSIONS,
      features: options.features ?? BROWSER_STREAM_FEATURES,
      appVersion: "0.0.0-test",
      platform: "macos",
      threadId: options.threadId ?? SAMPLE_THREAD_ID,
      label: options.label ?? "Sample laptop",
      quality: options.quality ?? "normal",
    });
  }

  send(message: BrowserViewerToServer): void {
    this.#socket.send(viewerToServer.encode(message));
  }

  latest<T extends BrowserServerToViewer["type"]>(
    type: T,
  ): Extract<BrowserServerToViewer, { type: T }> | undefined {
    return this.received.findLast(
      (message): message is Extract<BrowserServerToViewer, { type: T }> => message.type === type,
    );
  }

  /** Press and release, aimed at the newest picture unless `view` says otherwise. */
  click(at: { readonly x: number; readonly y: number }, view = this.pictures.at(-1)?.view ?? 0) {
    for (const phase of ["down", "up"] as const) {
      this.send({
        type: "input",
        tabId: SAMPLE_TAB_ID,
        event: {
          kind: "pointer",
          phase,
          x: at.x,
          y: at.y,
          view,
          modifiers: 0,
          button: "left",
          buttons: phase === "down" ? 1 : 0,
          clickCount: 1,
        },
      });
    }
  }

  acknowledge(seq: number): void {
    if (this.#watching !== null) this.send({ type: "picture-ack", tabId: this.#watching, seq });
  }

  upload(promptId: string, name: string, bytes: Uint8Array): string {
    const transferId = `upload-${++this.#ids}`;
    this.send({
      type: "upload-start",
      transferId,
      promptId,
      name: sensitive(name),
      mime: "application/octet-stream",
      size: bytes.byteLength,
    });
    const sender = new FileSender(bytes, (offset, piece, last) =>
      this.#socket.send(
        encodeBinary({
          details: { type: "file-chunk", transferId, viewerId: null, offset, last },
          bytes: sensitive(piece),
        }),
      ),
    );
    this.#uploads.set(transferId, sender);
    sender.acknowledged(0);
    return transferId;
  }

  close(): void {
    this.#socket.close(1000, "");
  }

  #receive(data: string | Uint8Array): void {
    if (typeof data !== "string") return this.#receiveBinary(decodeBinary(data));
    const message = serverToViewer.decode(data);
    this.received.push(message);
    switch (message.type) {
      case "welcome":
        this.viewerId = message.viewerId;
        return;
      case "ping":
        return this.send({ type: "pong", n: message.n });
      case "tabs": {
        const first = message.tabs[0];
        if (this.#watching !== null || !first) return;
        this.#watching = first.tabId;
        return this.send({ type: "watch", tabId: first.tabId });
      }
      case "transfer-ack":
        return this.#uploads.get(message.transferId)?.acknowledged(message.received);
      default:
        return;
    }
  }

  #receiveBinary({ details, bytes }: BrowserStreamBinary): void {
    if (details.type === "picture") {
      this.pictures.push(details);
      if (this.#acknowledge) this.acknowledge(details.seq);
      return;
    }
    const { transferId } = details;
    const file = this.#downloading.get(transferId) ?? new FileReceiver();
    this.#downloading.set(transferId, file);
    const whole = file.add(details.offset, bytes.reveal(), details.last);
    if (whole) this.downloads.set(transferId, whole);
    this.send({ type: "transfer-ack", transferId, received: file.received });
  }
}

/** An owner and a server, ready for viewers. */
export const startFakeStream = () => {
  const server = new FakeStreamServer();
  const owner = new FakeOwner(server.connectOwner());
  const join = (options?: FakeViewerOptions) => new FakeViewer(server.connectViewer(), options);
  return { server, owner, join };
};
