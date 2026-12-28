/**
 * One viewer connection to a thread's browser on another machine.
 *
 * Framework free: React reads `getState` and `subscribe`, and a surface hands
 * in a `draw` function through `attach`. Nothing a person types is kept,
 * queued or sent again: input made while not connected is dropped.
 */
import {
  BROWSER_STREAM_CLOSE,
  BROWSER_STREAM_FEATURES,
  BROWSER_STREAM_LIMITS,
  BROWSER_STREAM_VERSIONS,
  BrowserStreamFormatError,
  closeReasonOf,
  decodeBinary,
  encodeBinary,
  sensitive,
  serverToViewer,
  viewerToServer,
  type BrowserFileChunkDetails,
  type BrowserInputEvent,
  type BrowserOwnerMessage,
  type BrowserPictureDetails,
  type BrowserPromptAnswer,
  type BrowserServerToViewer,
  type BrowserStreamCloseReason,
  type BrowserStreamTab,
  type BrowserViewerToServer,
  type Sensitive,
} from "@cp/shared/browserStream";

type OwnerMessage<T extends BrowserOwnerMessage["type"]> = Extract<
  BrowserOwnerMessage,
  { type: T }
>;
type NavigateAction = Extract<BrowserViewerToServer, { type: "navigate" }>["action"];

/** An open connection. The handlers are set before anything can arrive. */
export interface SharedBrowserSocket {
  readonly send: (data: string | Uint8Array<ArrayBuffer>) => void;
  readonly close: (code: number, reason: string) => void;
  onMessage: (data: string | Uint8Array) => void;
  onClose: (code: number) => void;
}

/** Thrown by `connect` when this device may not use the machine any more. */
export class SharedBrowserAccessEndedError extends Error {
  constructor() {
    super("This device no longer has access.");
    this.name = "SharedBrowserAccessEndedError";
  }
}

export type SharedBrowserConnection =
  | { readonly kind: "connecting" | "connected" | "reconnecting" | "not-running" }
  | { readonly kind: "ended"; readonly reason: BrowserStreamCloseReason };

export type SharedBrowserControl = Omit<
  OwnerMessage<"control">,
  "type" | "tabId" | "holdEndsInMs"
> & {
  /** When the hold ends on this machine's clock. null without a hold. */
  readonly holdEndsAt: number | null;
};

export type SharedBrowserPrompt = Omit<OwnerMessage<"prompt">, "type" | "endsInMs">;

export interface SharedBrowserDownload {
  readonly transferId: string;
  readonly tabId: string;
  readonly name: Sensitive<string>;
  readonly size: number | null;
  readonly status: "offered" | "saving" | "failed";
  readonly received: number;
}

export interface SharedBrowserState {
  readonly connection: SharedBrowserConnection;
  /** As the machine calls itself. null until the first connection. */
  readonly machine: string | null;
  readonly viewerId: string | null;
  readonly features: ReadonlyArray<string>;
  /** null until the first list arrives. Kept while reconnecting. */
  readonly tabs: ReadonlyArray<BrowserStreamTab> | null;
  /** Access ended: nothing of the browser is known until a new list arrives. */
  readonly cleared: boolean;
  /** The one tab whose pictures this window gets now. */
  readonly watching: string | null;
  readonly profiles: OwnerMessage<"tabs">["profiles"];
  readonly controlByTabId: Readonly<Record<string, SharedBrowserControl>>;
  readonly cursorByTabId: Readonly<Record<string, string>>;
  readonly pointer: (Omit<OwnerMessage<"pointer">, "type"> & { readonly sequence: number }) | null;
  readonly prompts: ReadonlyArray<SharedBrowserPrompt>;
  readonly downloads: ReadonlyArray<SharedBrowserDownload>;
  /** The page size of the picture on screen. */
  readonly page: Pick<BrowserPictureDetails, "tabId" | "view" | "width" | "height"> | null;
  /** The last thing the owner refused, for a short message. */
  readonly refused: {
    readonly code: OwnerMessage<"failed">["code"];
    readonly sequence: number;
  } | null;
}

export interface SharedBrowserPicture {
  readonly details: BrowserPictureDetails;
  readonly bytes: Uint8Array;
}
export type DrawPicture = (picture: SharedBrowserPicture) => Promise<void> | void;

export interface SharedBrowserViewport {
  readonly width: number;
  readonly height: number;
  readonly scale: number;
}

export interface SharedBrowserAttachment {
  readonly setViewport: (viewport: SharedBrowserViewport) => void;
  readonly detach: () => void;
}

export interface SharedBrowserClientOptions {
  readonly threadId: string;
  /** This device, as shown to others watching. */
  readonly label: string;
  readonly appVersion: string;
  readonly platform: string;
  /** Resolves with an open connection. Called again for every attempt. */
  readonly connect: (signal: AbortSignal) => Promise<SharedBrowserSocket>;
  readonly saveFile: (file: Blob, name: string) => void;
}

const FIRST_RETRY_MS = 500;
const SLOWEST_RETRY_MS = 10_000;
/** A connection that lasted this long starts the pauses over. */
const STEADY_AFTER_MS = 5_000;
const REQUEST_TIMEOUT_MS = 10_000;
/** A whole attempt, from asking for a ticket to the machine's welcome. */
const ATTEMPT_MS = 20_000;

const DISCONNECTED = {
  viewerId: null,
  watching: null,
  controlByTabId: {},
  cursorByTabId: {},
  pointer: null,
  prompts: [],
  downloads: [],
  refused: null,
} satisfies Partial<SharedBrowserState>;

const INITIAL_STATE: SharedBrowserState = {
  connection: { kind: "connecting" },
  machine: null,
  features: [],
  tabs: null,
  cleared: false,
  profiles: [],
  page: null,
  ...DISCONNECTED,
};

/** A tab without anything of its page. Its place in the panel says that access ended. */
const emptied = ({ tabId, openerTabId, profileId }: BrowserStreamTab): BrowserStreamTab => ({
  tabId,
  openerTabId,
  profileId,
  url: "",
  title: "",
  loading: false,
  canGoBack: false,
  canGoForward: false,
  loadError: null,
});

interface Attachment {
  readonly tabId: string;
  readonly draw: DrawPicture;
  readonly background: boolean;
  viewport: SharedBrowserViewport | null;
}

interface Request {
  readonly resolve: (message: OwnerMessage<"tab-opened"> | OwnerMessage<"clipboard">) => void;
  readonly reject: (error: Error) => void;
}

interface Upload {
  acknowledged: number;
  wake: () => void;
  cancelled: boolean;
}

interface Download {
  readonly parts: Uint8Array<ArrayBuffer>[];
  received: number;
}

export class SharedBrowserClient {
  readonly #options: SharedBrowserClientOptions;
  readonly #listeners = new Set<() => void>();
  readonly #tabListeners = new Set<(next: string, previous: string) => void>();
  readonly #attachments: Attachment[] = [];
  readonly #requests = new Map<string, Request>();
  readonly #uploads = new Map<string, Upload>();
  readonly #receiving = new Map<string, Download>();
  #state: SharedBrowserState = INITIAL_STATE;
  #running = false;
  #abort: AbortController | null = null;
  #socket: SharedBrowserSocket | null = null;
  #welcomedAt: number | null = null;
  #attempt = 0;
  #expiredInARow = 0;
  #retryTimer: ReturnType<typeof setTimeout> | null = null;
  #silenceTimer: ReturnType<typeof setTimeout> | null = null;
  #attemptTimer: ReturnType<typeof setTimeout> | null = null;
  #pageVisible = true;
  /** False until this connection's first list, which is never a change. */
  #tabsKnown = false;
  #watching: string | null = null;
  #lastSeq = -1;
  #waitingPicture: SharedBrowserPicture | null = null;
  #drawing = false;
  /** Set between a click that takes over and the owner's answer. */
  #taking: string | null = null;
  #pressed = false;
  #ids = 0;

  constructor(options: SharedBrowserClientOptions) {
    this.#options = options;
  }

  readonly getState = (): SharedBrowserState => this.#state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** A pop-up opened from, or closed back to, the tab this viewer controls. */
  readonly onMoveToTab = (listener: (next: string, previous: string) => void): (() => void) => {
    this.#tabListeners.add(listener);
    return () => this.#tabListeners.delete(listener);
  };

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#attempt = 0;
    this.#expiredInARow = 0;
    this.#update({ connection: { kind: "connecting" } });
    void this.#connect();
  }

  stop(): void {
    if (!this.#running) return;
    this.#running = false;
    this.#clearRetry();
    this.#cancelAttempt();
    this.#state = INITIAL_STATE;
    this.#emit();
  }

  /** Try again now: from the button, or when the network is back. */
  retryNow(): void {
    if (!this.#running || this.#welcomedAt !== null) return;
    this.#clearRetry();
    this.#cancelAttempt();
    this.#attempt = 0;
    this.#expiredInARow = 0;
    if (this.#state.connection.kind === "ended") {
      this.#update({ connection: { kind: "connecting" } });
    }
    void this.#connect();
  }

  /**
   * The newest attachment is watched. Older ones keep their last picture. One in
   * the background, like the floating player, is watched only without another.
   */
  attach(
    tabId: string,
    draw: DrawPicture,
    { background = false }: { readonly background?: boolean } = {},
  ): SharedBrowserAttachment {
    const attachment: Attachment = { tabId, draw, background, viewport: null };
    const front = background ? this.#attachments.findIndex((entry) => !entry.background) : -1;
    this.#attachments.splice(front === -1 ? this.#attachments.length : front, 0, attachment);
    this.#syncWatch(true);
    return {
      setViewport: (viewport) => {
        attachment.viewport = viewport;
        if (this.#attachments.at(-1) === attachment) this.#sendViewport();
      },
      detach: () => {
        const index = this.#attachments.indexOf(attachment);
        if (index === -1) return;
        this.#attachments.splice(index, 1);
        this.#syncWatch();
      },
    };
  }

  /** Pictures stop while the window is hidden. */
  setPageVisible(visible: boolean): void {
    this.#pageVisible = visible;
    this.#syncWatch();
  }

  isInControl(tabId: string): boolean {
    const controller = this.#state.controlByTabId[tabId]?.controller;
    return controller?.kind === "viewer" && controller.viewerId === this.#state.viewerId;
  }

  /** False when nothing was sent. Hovering never takes or asks for control. */
  sendInput(tabId: string, event: BrowserInputEvent): boolean {
    if (this.#state.connection.kind !== "connected") return false;
    const control = this.#state.controlByTabId[tabId];
    if (!control) return false;
    const isDown = event.kind === "pointer" && event.phase === "down";
    if (!this.isInControl(tabId) && this.#taking !== tabId) {
      if (control.takeover === "button") return false;
      if (control.controller.kind === "nobody") {
        if (event.kind === "release") return false;
        if (event.kind === "pointer" && !isDown && !this.#pressed) return false;
        if (event.kind === "key" && event.phase === "up") return false;
      } else if (!isDown) return false;
      this.#taking = tabId;
    }
    if (event.kind === "pointer" && event.phase !== "move") this.#pressed = isDown;
    this.#send({ type: "input", tabId, event });
    return true;
  }

  takeControl(tabId: string): void {
    this.#send({ type: "take-control", tabId });
  }

  letAgentContinue(tabId: string): void {
    this.#send({ type: "let-agent-continue", tabId });
  }

  /** Buttons and the address bar take control like a click does. */
  navigate(tabId: string, action: NavigateAction): boolean {
    if (!this.#takeForAction(tabId)) return false;
    return this.#send({ type: "navigate", tabId, action });
  }

  closeTab(tabId: string): boolean {
    if (!this.#takeForAction(tabId)) return false;
    return this.#send({ type: "tab-close", tabId });
  }

  async openTab(url: string | null, profileId: string | null): Promise<string> {
    await this.whenConnected();
    const answer = await this.#request((requestId) => ({
      type: "tab-open",
      requestId,
      url,
      profileId,
    }));
    if (answer.type !== "tab-opened") throw new Error("The tab could not be opened.");
    return answer.tabId;
  }

  /** The selected text on the page. */
  async copy(tabId: string, cut: boolean): Promise<Sensitive<string>> {
    if (!this.isInControl(tabId)) throw new Error("Take control first.");
    const answer = await this.#request((requestId) => ({ type: "copy", requestId, tabId, cut }));
    if (answer.type !== "clipboard") throw new Error("Nothing was copied.");
    return answer.text;
  }

  answerPrompt(promptId: string, answer: BrowserPromptAnswer): void {
    this.#send({ type: "prompt-answer", promptId, answer });
  }

  /** Sends the files, then answers the picker. Rejects when it was stopped. */
  async answerWithFiles(
    promptId: string,
    files: ReadonlyArray<File>,
    onProgress: (sentBytes: number) => void,
  ): Promise<void> {
    const transferIds: string[] = [];
    let before = 0;
    for (const file of files) {
      const transferId = this.#nextId("upload");
      await this.#upload(transferId, promptId, file, (sent) => onProgress(before + sent));
      before += file.size;
      transferIds.push(transferId);
    }
    this.answerPrompt(promptId, { kind: "files", transferIds });
  }

  acceptDownload(transferId: string): void {
    const offer = this.#state.downloads.find((entry) => entry.transferId === transferId);
    if (offer?.status !== "offered" || this.#state.connection.kind !== "connected") return;
    // Ready before asking: the first piece can arrive at once.
    this.#receiving.set(transferId, { parts: [], received: 0 });
    this.#setDownload(transferId, { status: "saving" });
    this.#send({ type: "download-accept", transferId });
  }

  dismissDownload(transferId: string): void {
    const download = this.#state.downloads.find((entry) => entry.transferId === transferId);
    // The machine keeps an offered file until everyone who watches has answered.
    if (download && download.status !== "failed") {
      this.#send({ type: "transfer-cancel", transferId, reason: "person" });
    }
    this.#receiving.delete(transferId);
    this.#update({
      downloads: this.#state.downloads.filter((entry) => entry.transferId !== transferId),
    });
  }

  /** Resolves on the next working connection, and rejects when there is none soon. */
  whenConnected(timeoutMs = REQUEST_TIMEOUT_MS): Promise<void> {
    if (this.#state.connection.kind === "connected") return Promise.resolve();
    if (this.#state.connection.kind === "ended") return Promise.reject(new Error("Not connected."));
    return new Promise((resolve, reject) => {
      const settle = (error?: Error) => {
        clearTimeout(timer);
        unsubscribe();
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => settle(new Error("Not connected.")), timeoutMs);
      const unsubscribe = this.subscribe(() => {
        const { kind } = this.#state.connection;
        if (kind === "connected") settle();
        else if (kind === "ended" || kind === "not-running") settle(new Error("Not connected."));
      });
    });
  }

  // -------------------------------------------------------------------------
  // Connection

  async #connect(): Promise<void> {
    const abort = new AbortController();
    this.#abort = abort;
    this.#attemptTimer = setTimeout(() => {
      this.#cancelAttempt();
      this.#retryLater("reconnecting");
    }, ATTEMPT_MS);
    let socket: SharedBrowserSocket;
    try {
      socket = await this.#options.connect(abort.signal);
    } catch (error) {
      if (abort.signal.aborted) return;
      this.#abort = null;
      this.#clearAttemptTimer();
      if (error instanceof SharedBrowserAccessEndedError) return this.#end("not-allowed");
      return this.#retryLater("reconnecting");
    }
    if (abort.signal.aborted) return socket.close(1000, "");
    this.#abort = null;
    this.#socket = socket;
    socket.onMessage = (data) => {
      if (this.#socket === socket) this.#receive(socket, data);
    };
    socket.onClose = (code) => {
      if (this.#socket === socket) this.#closed(closeReasonOf(code));
    };
    this.#send({
      type: "hello",
      versions: BROWSER_STREAM_VERSIONS,
      features: BROWSER_STREAM_FEATURES,
      appVersion: this.#options.appVersion,
      platform: this.#options.platform,
      threadId: this.#options.threadId,
      label: this.#options.label,
      quality: "normal",
    });
  }

  #closed(reason: BrowserStreamCloseReason | null): void {
    if (this.#welcomedAt !== null) {
      if (Date.now() - this.#welcomedAt >= STEADY_AFTER_MS) this.#attempt = 0;
      this.#expiredInARow = 0;
    }
    this.#dropConnection();
    if (reason === null) return this.#retryLater("reconnecting");
    switch (BROWSER_STREAM_CLOSE[reason].next) {
      case "reconnect":
        return this.#retryLater(reason === "owner-gone" ? "not-running" : "reconnecting");
      case "sign-in":
        // Every attempt asks for a new ticket, which also renews the sign-in.
        this.#expiredInARow += 1;
        return this.#expiredInARow > 1 ? this.#end(reason) : this.#retryLater("reconnecting");
      case "stop":
      case "update-this-app":
      case "update-that-machine":
        return this.#end(reason);
    }
  }

  /** Lets go of the connection, or of the attempt to make one. */
  #cancelAttempt(): void {
    this.#abort?.abort();
    this.#abort = null;
    const socket = this.#socket;
    this.#dropConnection();
    socket?.close(1000, "");
  }

  #clearAttemptTimer(): void {
    if (this.#attemptTimer) clearTimeout(this.#attemptTimer);
    this.#attemptTimer = null;
  }

  #dropConnection(): void {
    this.#clearAttemptTimer();
    this.#socket = null;
    this.#welcomedAt = null;
    this.#tabsKnown = false;
    this.#watching = null;
    this.#lastSeq = -1;
    this.#waitingPicture = null;
    this.#taking = null;
    this.#pressed = false;
    if (this.#silenceTimer) clearTimeout(this.#silenceTimer);
    this.#silenceTimer = null;
    for (const request of this.#requests.values()) request.reject(new Error("Not connected."));
    this.#requests.clear();
    for (const upload of this.#uploads.values()) {
      upload.cancelled = true;
      upload.wake();
    }
    this.#receiving.clear();
    this.#update({
      ...DISCONNECTED,
      // An offer is worth nothing now, but a file that was being saved needs a word.
      downloads: this.#state.downloads.flatMap((download) =>
        download.status === "offered" ? [] : [{ ...download, status: "failed" as const }],
      ),
    });
  }

  #end(reason: BrowserStreamCloseReason): void {
    this.#update({
      ...DISCONNECTED,
      connection: { kind: "ended", reason },
      tabs: this.#state.tabs?.map(emptied) ?? null,
      cleared: true,
      profiles: [],
      page: null,
    });
  }

  #retryLater(kind: "reconnecting" | "not-running"): void {
    if (!this.#running) return;
    const known = this.#state.connection.kind;
    // A lost line while the app there is off says nothing new.
    this.#update({
      connection: { kind: known === "not-running" && kind === "reconnecting" ? known : kind },
    });
    const pause = Math.min(SLOWEST_RETRY_MS, FIRST_RETRY_MS * 2 ** this.#attempt);
    this.#attempt += 1;
    this.#clearRetry();
    this.#retryTimer = setTimeout(
      () => {
        this.#retryTimer = null;
        void this.#connect();
      },
      pause * (0.8 + Math.random() * 0.4),
    );
  }

  #clearRetry(): void {
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
  }

  #expectMessageWithin(ms: number): void {
    if (this.#silenceTimer) clearTimeout(this.#silenceTimer);
    const socket = this.#socket;
    this.#silenceTimer = setTimeout(() => {
      if (!socket || this.#socket !== socket) return;
      this.#closed("silent");
      socket.close(BROWSER_STREAM_CLOSE.silent.code, "silent");
    }, ms);
  }

  #send(message: BrowserViewerToServer): boolean {
    if (!this.#socket) return false;
    if (message.type !== "hello" && this.#welcomedAt === null) return false;
    try {
      this.#socket.send(viewerToServer.encode(message));
      return true;
    } catch (error) {
      if (!(error instanceof BrowserStreamFormatError)) throw error;
      // Over a limit, for example a very long paste. Nothing was sent.
      this.#refuse("too-large");
      return false;
    }
  }

  #receive(socket: SharedBrowserSocket, data: string | Uint8Array): void {
    this.#expectMessageWithin(BROWSER_STREAM_LIMITS.silentForMs);
    try {
      if (typeof data === "string") this.#receiveMessage(serverToViewer.decode(data));
      else {
        const { details, bytes } = decodeBinary(data);
        if (details.type === "picture") this.#receivePicture({ details, bytes: bytes.reveal() });
        else this.#receiveChunk(details, bytes.reveal());
      }
    } catch (error) {
      if (!(error instanceof BrowserStreamFormatError)) throw error;
      // The error text is safe, the message is not: neither is logged.
      this.#closed("protocol-error");
      socket.close(BROWSER_STREAM_CLOSE["protocol-error"].code, "protocol-error");
    }
  }

  // -------------------------------------------------------------------------
  // Messages

  #receiveMessage(message: BrowserServerToViewer): void {
    switch (message.type) {
      case "welcome":
        this.#clearAttemptTimer();
        this.#welcomedAt = Date.now();
        return this.#update({
          connection: { kind: "connected" },
          machine: message.machine,
          viewerId: message.viewerId,
          features: message.features,
        });
      case "ping":
        this.#send({ type: "pong", n: message.n });
        return;
      case "pong":
      case "focus":
        return;
      case "tabs":
        return this.#receiveTabs(message);
      case "control": {
        const { type: _type, tabId, holdEndsInMs, ...control } = message;
        if (this.#taking === tabId) this.#taking = null;
        return this.#update({
          controlByTabId: {
            ...this.#state.controlByTabId,
            [tabId]: {
              ...control,
              holdEndsAt: holdEndsInMs === null ? null : Date.now() + holdEndsInMs,
            },
          },
        });
      }
      case "cursor":
        return this.#update({
          cursorByTabId: { ...this.#state.cursorByTabId, [message.tabId]: message.cursor },
        });
      case "pointer": {
        const { type: _type, ...pointer } = message;
        const sequence = (this.#state.pointer?.sequence ?? 0) + 1;
        return this.#update({ pointer: { ...pointer, sequence } });
      }
      case "prompt": {
        const { type: _type, endsInMs: _endsInMs, ...prompt } = message;
        const others = this.#state.prompts.filter(({ promptId }) => promptId !== prompt.promptId);
        return this.#update({ prompts: [...others, prompt] });
      }
      case "prompt-closed":
        return this.#update({
          prompts: this.#state.prompts.filter(({ promptId }) => promptId !== message.promptId),
        });
      case "tab-opened":
      case "clipboard": {
        const request = this.#requests.get(message.requestId);
        this.#requests.delete(message.requestId);
        return request?.resolve(message);
      }
      case "failed": {
        this.#taking = null;
        const request = message.requestId ? this.#requests.get(message.requestId) : undefined;
        if (message.requestId) this.#requests.delete(message.requestId);
        if (request) return request.reject(new Error("The browser refused."));
        return this.#refuse(message.code);
      }
      case "download": {
        const { transferId, tabId, name, size } = message;
        const offer = { transferId, tabId, name, size, status: "offered", received: 0 } as const;
        // IDs start over when the app there does.
        const others = this.#state.downloads.filter((entry) => entry.transferId !== transferId);
        return this.#update({ downloads: [...others, offer] });
      }
      case "transfer-ack": {
        const upload = this.#uploads.get(message.transferId);
        if (!upload) return;
        upload.acknowledged = Math.max(upload.acknowledged, message.received);
        return upload.wake();
      }
      case "transfer-cancel": {
        const upload = this.#uploads.get(message.transferId);
        if (upload) {
          upload.cancelled = true;
          return upload.wake();
        }
        this.#receiving.delete(message.transferId);
        return this.#setDownload(message.transferId, { status: "failed" });
      }
    }
  }

  #receiveTabs({ tabs, profiles }: OwnerMessage<"tabs">): void {
    const before = this.#tabsKnown ? this.#state.tabs : null;
    this.#tabsKnown = true;
    const shown = this.#attachments.at(-1)?.tabId;
    this.#update({ tabs, profiles, cleared: false });
    this.#syncWatch();
    if (!before || shown === undefined) return;
    const has = (list: ReadonlyArray<BrowserStreamTab>, tabId: string) =>
      list.some((tab) => tab.tabId === tabId);
    const popUp = tabs.find((tab) => tab.openerTabId === shown && !has(before, tab.tabId));
    if (popUp && this.isInControl(shown)) return this.#moveToTab(popUp.tabId, shown);
    if (has(tabs, shown)) return;
    const opener = before.find((tab) => tab.tabId === shown)?.openerTabId;
    if (opener && has(tabs, opener)) this.#moveToTab(opener, shown);
  }

  #refuse(code: OwnerMessage<"failed">["code"]): void {
    const sequence = (this.#state.refused?.sequence ?? 0) + 1;
    this.#update({ refused: { code, sequence } });
  }

  #moveToTab(next: string, previous: string): void {
    for (const listener of this.#tabListeners) listener(next, previous);
  }

  /** False when another person is typing a password: only "Take control" works then. */
  #takeForAction(tabId: string): boolean {
    const control = this.#state.controlByTabId[tabId];
    if (this.isInControl(tabId) || this.#taking === tabId) return true;
    if (control && control.controller.kind !== "nobody" && control.takeover === "button") {
      this.#refuse("password-entry");
      return false;
    }
    return this.#send({ type: "take-control", tabId });
  }

  #request(
    build: (requestId: string) => BrowserViewerToServer,
  ): Promise<OwnerMessage<"tab-opened"> | OwnerMessage<"clipboard">> {
    const requestId = this.#nextId("request");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#requests.delete(requestId);
        reject(new Error("The browser did not answer."));
      }, REQUEST_TIMEOUT_MS);
      this.#requests.set(requestId, {
        resolve: (message) => {
          clearTimeout(timer);
          resolve(message);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      if (!this.#send(build(requestId))) {
        this.#requests.get(requestId)?.reject(new Error("Not connected."));
        this.#requests.delete(requestId);
      }
    });
  }

  #nextId(kind: string): string {
    this.#ids += 1;
    return `${kind}-${this.#ids}`;
  }

  // -------------------------------------------------------------------------
  // Pictures

  #syncWatch(restart = false): void {
    if (this.#welcomedAt === null) return;
    const top = this.#attachments.at(-1);
    const known = top && this.#state.tabs?.some((tab) => tab.tabId === top.tabId);
    const wanted = known && this.#pageVisible ? top.tabId : null;
    if (wanted === this.#watching) {
      // A new surface for the same tab starts empty.
      if (restart && wanted !== null) {
        this.#sendViewport();
        this.#send({ type: "picture-request", tabId: wanted });
      }
      return;
    }
    this.#watching = wanted;
    this.#lastSeq = -1;
    this.#waitingPicture = null;
    this.#send({ type: "watch", tabId: wanted });
    this.#sendViewport();
    this.#update({ watching: wanted });
  }

  #sendViewport(): void {
    const top = this.#attachments.at(-1);
    if (!top?.viewport || this.#watching !== top.tabId) return;
    this.#send({ type: "viewport", tabId: top.tabId, mode: "follow", ...top.viewport });
  }

  #receivePicture(picture: SharedBrowserPicture): void {
    const { tabId, seq } = picture.details;
    if (tabId !== this.#watching) return;
    if (seq <= this.#lastSeq) return this.#acknowledge(picture);
    if (this.#waitingPicture) this.#acknowledge(this.#waitingPicture);
    this.#waitingPicture = picture;
    if (!this.#drawing) void this.#drawWaiting();
  }

  async #drawWaiting(): Promise<void> {
    this.#drawing = true;
    try {
      while (this.#waitingPicture) {
        const picture = this.#waitingPicture;
        const socket = this.#socket;
        this.#waitingPicture = null;
        const { tabId, seq, view, width, height } = picture.details;
        const drawn = await Promise.allSettled(
          this.#attachments
            .filter((attachment) => attachment.tabId === tabId)
            .map(async ({ draw }) => draw(picture)),
        );
        if (this.#socket !== socket || this.#watching !== tabId) continue;
        if (drawn.some(({ status }) => status === "fulfilled")) {
          this.#lastSeq = seq;
          const { page } = this.#state;
          if (
            page?.tabId !== tabId ||
            page.view !== view ||
            page.width !== width ||
            page.height !== height
          ) {
            this.#update({ page: { tabId, view, width, height } });
          }
        }
        this.#acknowledge(picture);
      }
    } finally {
      this.#drawing = false;
    }
  }

  #acknowledge({ details: { tabId, seq } }: SharedBrowserPicture): void {
    this.#send({ type: "picture-ack", tabId, seq });
  }

  // -------------------------------------------------------------------------
  // Files

  async #upload(
    transferId: string,
    promptId: string,
    file: File,
    onProgress: (sentBytes: number) => void,
  ): Promise<void> {
    const { fileChunkBytes, fileChunksInFlight } = BROWSER_STREAM_LIMITS;
    const socket = this.#socket;
    const upload: Upload = { acknowledged: -1, wake: () => {}, cancelled: false };
    const until = async (ready: () => boolean) => {
      while (!upload.cancelled && !ready()) {
        await new Promise<void>((resolve) => {
          upload.wake = resolve;
        });
      }
      if (upload.cancelled) throw new Error("The upload was stopped.");
    };
    this.#uploads.set(transferId, upload);
    try {
      const started = this.#send({
        type: "upload-start",
        transferId,
        promptId,
        name: sensitive(file.name.slice(-255)),
        mime: file.type.slice(0, 255),
        size: file.size,
      });
      if (!started || !socket) throw new Error("Not connected.");
      let offset = 0;
      let last = false;
      while (!last) {
        const bytes = new Uint8Array(
          await file.slice(offset, offset + fileChunkBytes).arrayBuffer(),
        );
        const start = offset;
        await until(() => start - upload.acknowledged < fileChunkBytes * fileChunksInFlight);
        last = offset + bytes.byteLength >= file.size;
        socket.send(
          encodeBinary({
            details: { type: "file-chunk", transferId, viewerId: null, offset, last },
            bytes: sensitive(bytes),
          }),
        );
        offset += bytes.byteLength;
        onProgress(offset);
      }
      await until(() => upload.acknowledged >= file.size);
    } catch (error) {
      if (!upload.cancelled) this.#send({ type: "transfer-cancel", transferId, reason: "failed" });
      throw error;
    } finally {
      this.#uploads.delete(transferId);
    }
  }

  #receiveChunk(details: BrowserFileChunkDetails, bytes: Uint8Array): void {
    const { transferId, offset, last } = details;
    const download = this.#receiving.get(transferId);
    const offer = this.#state.downloads.find((entry) => entry.transferId === transferId);
    if (!download || !offer) return;
    const received = download.received + bytes.byteLength;
    const wrongSize =
      offer.size !== null && (last ? received !== offer.size : received > offer.size);
    if (offset !== download.received || received > BROWSER_STREAM_LIMITS.fileBytes || wrongSize) {
      this.#receiving.delete(transferId);
      this.#send({ type: "transfer-cancel", transferId, reason: "failed" });
      return this.#setDownload(transferId, { status: "failed" });
    }
    download.parts.push(new Uint8Array(bytes));
    download.received = received;
    this.#send({ type: "transfer-ack", transferId, received });
    if (!last) return this.#setDownload(transferId, { received });
    this.#receiving.delete(transferId);
    this.#update({
      downloads: this.#state.downloads.filter((entry) => entry.transferId !== transferId),
    });
    // Always a plain file: the type a site claims must not decide how it opens.
    this.#options.saveFile(
      new Blob(download.parts, { type: "application/octet-stream" }),
      offer.name.reveal(),
    );
  }

  #setDownload(transferId: string, changes: Partial<SharedBrowserDownload>): void {
    this.#update({
      downloads: this.#state.downloads.map((entry) =>
        entry.transferId === transferId ? { ...entry, ...changes } : entry,
      ),
    });
  }

  // -------------------------------------------------------------------------

  #update(changes: Partial<SharedBrowserState>): void {
    this.#state = { ...this.#state, ...changes };
    this.#emit();
  }

  #emit(): void {
    for (const listener of this.#listeners) listener();
  }
}
