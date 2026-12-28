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
  type BrowserInputEvent,
  type BrowserPictureDetails,
  type BrowserPromptAnswer,
  type BrowserQualityMode,
  type BrowserServerToViewer,
  type BrowserStreamCloseReason,
  type BrowserStreamFeature,
  type BrowserStreamTab,
  type BrowserViewerToServer,
  type Sensitive,
} from "@cp/shared/browserStream";

import { LineSpeed } from "./lineSpeed.ts";
import { PictureQueue, type Picture } from "./pictureQueue.ts";
import { FileReceiver, FileSender } from "./transfers.ts";

type Received<T extends BrowserServerToViewer["type"]> = Extract<
  BrowserServerToViewer,
  { type: T }
>;
type FieldFocus = Received<"focus">;
type NavigateAction = Extract<BrowserViewerToServer, { type: "navigate" }>["action"];

/** The part of a WebSocket the session uses. */
export interface StreamSocket {
  readonly send: (data: string | Uint8Array<ArrayBuffer>) => void;
  readonly close: (code: number, reason: string) => void;
  onOpen: () => void;
  onMessage: (data: string | Uint8Array) => void;
  onClose: (code: number) => void;
}

/** A download being written by the app, piece by piece. */
export interface DownloadTarget {
  /** Settles once the piece is written. A rejection cancels the download. */
  readonly write: (bytes: Uint8Array, last: boolean) => Promise<void>;
  readonly cancel: () => void;
}

export interface SessionHost {
  readonly address: (renew: boolean) => Promise<string>;
  readonly connect: (address: string) => StreamSocket;
  readonly draw: (picture: Picture, isCurrent: () => boolean) => Promise<void>;
  /** Something visible changed. */
  readonly changed: () => void;
  /** The field with the caret changed. */
  readonly focused: (focus: FieldFocus) => void;
  /** A short message that goes away by itself. */
  readonly tell: (text: string) => void;
  readonly openDownload: (
    transferId: string,
    name: Sensitive<string>,
    mime: string,
  ) => DownloadTarget;
  readonly now: () => number;
  /** Runs once later. Returns the way to stop it. */
  readonly later: (ms: number, run: () => void) => () => void;
  readonly random: () => number;
}

/** Thrown by `address` when the app is signed out of the machine. */
export class SignInNeeded extends Error {}
/** Thrown by `address` when the machine refuses this device. Asking again changes nothing. */
export class NotAllowed extends Error {}

export interface SessionSetup {
  readonly threadId: string;
  readonly label: string;
  readonly device: string;
  readonly machine: string;
  readonly appVersion: string;
  readonly platform: "ios" | "android";
}

export interface SessionNotice {
  readonly title: string;
  readonly detail: string;
  /** Offer "Try again". */
  readonly retry: boolean;
}

export type Transfer = {
  readonly transferId: string;
  readonly name: Sensitive<string>;
  readonly mime: string;
  readonly size: number | null;
  readonly state: "offered" | "running";
};

const PING_EVERY_MS = 4_000;
/** The server says something at least every 15 seconds, and answers our pings. */
const SILENT_MS = 20_000;
/** A whole attempt, from asking for an address to the machine's welcome. */
const ATTEMPT_MS = 20_000;
const RENEW_AGAIN_MS = 60_000;
/** Short interruptions are not worth a message. */
const TELL_AFTER = 2;
const PAUSES_MS = [500, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000];
/** A field that gets the caret this soon after a tap was the person's choice. */
const TOUCHED_MS = 4_000;

const NO_CONTROL = {
  controller: { kind: "nobody" },
  watchers: [],
  takeover: "input",
  agent: "idle",
  hold: "none",
} as const;

/**
 * One phone watching one thread's browser: connection, tabs, control, prompts
 * and files. Has no page elements and no clock of its own.
 *
 * Input made while not connected is thrown away. Nothing is kept to send later.
 */
export class BrowserSession {
  phase: "connecting" | "live" | "stopped" | "paused" = "connecting";
  notice: SessionNotice | null = null;
  machine: string;
  tabs: ReadonlyArray<BrowserStreamTab> = [];
  tabId: string | null = null;
  hasPicture = false;
  prompts: ReadonlyArray<Received<"prompt">> = [];
  downloads: ReadonlyArray<Transfer> = [];
  uploading: { readonly promptId: string; readonly sent: number; readonly size: number } | null =
    null;
  focus: FieldFocus | null = null;
  /** Where the agent points, in page pixels. */
  agentAt: { readonly x: number; readonly y: number } | null = null;
  fitToPhone = false;

  readonly #setup: SessionSetup;
  readonly #host: SessionHost;
  readonly #pictures: PictureQueue;
  readonly #line = new LineSpeed();
  readonly #controls = new Map<string, Received<"control"> & { readonly endsAt: number | null }>();
  #socket: StreamSocket | null = null;
  #stopWaiting: (() => void) | null = null;
  /** Raised by every start and stop, so late answers of an earlier try are ignored. */
  #attempt = 0;
  #attemptedAt = 0;
  /** The attempt that last sent `watch`. */
  #watchedOn = -1;
  #failures = 0;
  /** When the sign-in was last renewed. Expiring again right after is final. */
  #renewedAt = -Infinity;
  #viewerId: string | null = null;
  #features: ReadonlyArray<string> = [];
  #sentQuality: BrowserQualityMode = "normal";
  /** Control was asked for and the answer has not come yet. */
  #taking = false;
  #view = 0;
  #touchedAt = -Infinity;
  #heardAt = 0;
  #ping: { readonly n: number; readonly at: number } | null = null;
  #pingedAt = 0;
  #ids = 0;
  #openedTab: string | null = null;
  #opening: string | null = null;
  #space = { width: 390, height: 700, scale: 2 };
  readonly #copies = new Map<
    string,
    { readonly done: (text: Sensitive<string>) => void; readonly failed: () => void }
  >();
  readonly #uploads = new Map<string, FileSender>();
  readonly #receiving = new Map<string, FileReceiver>();

  constructor(setup: SessionSetup, host: SessionHost) {
    this.#setup = setup;
    this.#host = host;
    this.machine = setup.machine;
    this.#pictures = new PictureQueue(
      async (picture, isCurrent) => {
        await host.draw(picture, isCurrent);
        if (!isCurrent()) return;
        this.#view = picture.details.view;
        if (this.hasPicture) return;
        this.hasPicture = true;
        host.changed();
      },
      ({ tabId, seq }) => this.#send({ type: "picture-ack", tabId, seq }),
    );
  }

  // ----- connection

  start(): void {
    if (this.#socket) return;
    this.phase = "connecting";
    this.notice = null;
    this.#host.changed();
    void this.#connect(false);
  }

  retry(): void {
    this.#end();
    this.#failures = 0;
    this.#renewedAt = -Infinity;
    this.start();
  }

  /** For the background: ends the connection and forgets the picture. */
  pause(): void {
    this.#send({ type: "watch", tabId: null });
    this.#end();
    this.phase = "paused";
    this.notice = null;
    this.#host.changed();
  }

  setCellular(cellular: boolean): void {
    this.#line.cellular = cellular;
    this.#sendQuality();
  }

  /** Call about once a second. */
  tick(): void {
    const now = this.#host.now();
    const waiting = this.#stopWaiting !== null;
    if (this.phase === "connecting" && !waiting && now - this.#attemptedAt > ATTEMPT_MS) {
      this.#end();
      // The person already waited long enough to be told, with a way to try again.
      this.#failures = Math.max(this.#failures, TELL_AFTER);
      this.#reconnect(null);
      return;
    }
    if (this.phase !== "live") return;
    if (now - this.#heardAt > SILENT_MS) {
      this.#end();
      this.#reconnect(null);
      return;
    }
    if (!this.#ping && now - this.#pingedAt >= PING_EVERY_MS) {
      this.#pingedAt = now;
      this.#ping = { n: ++this.#ids, at: now };
      this.#send({ type: "ping", n: this.#ping.n });
    }
  }

  async #connect(renew: boolean): Promise<void> {
    const attempt = ++this.#attempt;
    this.#attemptedAt = this.#host.now();
    let address: string;
    try {
      address = await this.#host.address(renew);
    } catch (error) {
      if (attempt !== this.#attempt) return;
      if (error instanceof SignInNeeded) {
        return this.#stop({
          title: `This ${this.#setup.device} is signed out of ${this.machine}`,
          detail: "Pair it again in Settings to see the browser.",
          retry: true,
        });
      }
      if (error instanceof NotAllowed) return this.#stop(this.#stopNotice("not-allowed"));
      return this.#reconnect(null);
    }
    if (attempt !== this.#attempt) return;
    const socket = this.#host.connect(address);
    this.#socket = socket;
    const mine = () => this.#socket === socket;
    socket.onOpen = () => {
      if (!mine()) return;
      this.#sentQuality = this.#line.mode;
      this.#send({
        type: "hello",
        versions: BROWSER_STREAM_VERSIONS,
        features: BROWSER_STREAM_FEATURES,
        appVersion: this.#setup.appVersion,
        platform: this.#setup.platform,
        threadId: this.#setup.threadId,
        label: this.#setup.label,
        quality: this.#sentQuality,
      });
    };
    socket.onMessage = (data) => {
      if (!mine()) return;
      this.#heardAt = this.#host.now();
      try {
        if (typeof data === "string") this.#receive(serverToViewer.decode(data));
        else this.#receiveBinary(data);
      } catch (error) {
        if (!(error instanceof BrowserStreamFormatError)) throw error;
        const { code } = BROWSER_STREAM_CLOSE["protocol-error"];
        socket.close(code, "protocol-error");
        if (mine()) this.#closed(code);
      }
    };
    socket.onClose = (code) => {
      if (mine()) this.#closed(code);
    };
  }

  #closed(code: number): void {
    this.#end();
    const reason = closeReasonOf(code);
    if (reason === null || BROWSER_STREAM_CLOSE[reason].next === "reconnect") {
      return this.#reconnect(reason);
    }
    if (reason === "expired" && this.#host.now() - this.#renewedAt > RENEW_AGAIN_MS) {
      this.#renewedAt = this.#host.now();
      this.phase = "connecting";
      this.#host.changed();
      void this.#connect(true);
      return;
    }
    this.#stop(this.#stopNotice(reason));
  }

  #stopNotice(reason: BrowserStreamCloseReason): SessionNotice {
    const { machine } = this;
    const { device } = this.#setup;
    switch (reason) {
      case "revoked":
        return {
          title: `This ${device} was removed from ${machine}`,
          detail: "Pair it again in Settings to see the browser.",
          retry: false,
        };
      case "expired":
        return {
          title: `This ${device} is signed out of ${machine}`,
          detail: "Pair it again in Settings to see the browser.",
          retry: true,
        };
      case "not-allowed":
        return {
          title: `This ${device} may not use this browser`,
          detail: `Pair it with ${machine} again to allow it.`,
          retry: true,
        };
      case "thread-gone":
        return {
          title: "This thread is gone",
          detail: `It is no longer on ${machine}.`,
          retry: false,
        };
      case "too-many-viewers":
        return {
          title: "Too many devices are watching",
          detail: "Close the browser on another device, then try again.",
          retry: true,
        };
      case "client-too-old":
        return {
          title: "Update Control Plane",
          detail: `The app on this ${device} is older than the one on ${machine}.`,
          retry: false,
        };
      case "server-too-old":
        return {
          title: `Update Control Plane on ${machine}`,
          detail: "The browser needs a newer version there.",
          retry: true,
        };
      default:
        return {
          title: "The browser view stopped",
          detail: "Something unexpected happened. Nothing was sent again.",
          retry: true,
        };
    }
  }

  #stop(notice: SessionNotice): void {
    this.phase = "stopped";
    this.notice = notice;
    // Nothing of the browser stays on this device: no address, no title.
    this.tabs = [];
    this.tabId = null;
    this.agentAt = null;
    this.#openedTab = null;
    this.#opening = null;
    this.#host.changed();
  }

  #reconnect(reason: BrowserStreamCloseReason | null): void {
    const pause = PAUSES_MS[Math.min(this.#failures, PAUSES_MS.length - 1)]!;
    this.#failures += 1;
    this.phase = "connecting";
    if (reason === "owner-gone") {
      this.notice = {
        title: `The browser on ${this.machine} is not running`,
        detail: `Open Control Plane on ${this.machine}. This page connects by itself.`,
        retry: true,
      };
    } else if (this.#failures > TELL_AFTER && this.notice === null) {
      this.notice = {
        title: `Can't reach the browser on ${this.machine}`,
        detail: "Trying again by itself.",
        retry: true,
      };
    }
    this.#stopWaiting = this.#host.later(pause * (0.8 + this.#host.random() * 0.4), () => {
      this.#stopWaiting = null;
      void this.#connect(false);
    });
    this.#host.changed();
  }

  /** Lets go of the connection and everything that belonged to it. */
  #end(): void {
    this.#attempt += 1;
    this.#stopWaiting?.();
    this.#stopWaiting = null;
    const socket = this.#socket;
    this.#socket = null;
    socket?.close(1000, "");
    this.#pictures.reset();
    this.hasPicture = false;
    this.#viewerId = null;
    this.#taking = false;
    this.#ping = null;
    this.#controls.clear();
    this.prompts = [];
    this.focus = null;
    this.#stopUploads();
    for (const { failed } of this.#copies.values()) failed();
    this.#copies.clear();
    if (this.#receiving.size > 0) this.#host.tell("The download did not finish.");
    for (const receiver of this.#receiving.values()) receiver.cancel();
    this.#receiving.clear();
    this.downloads = [];
  }

  #send(message: BrowserViewerToServer): boolean {
    if (!this.#socket) return false;
    try {
      this.#socket.send(viewerToServer.encode(message));
      return true;
    } catch (error) {
      if (!(error instanceof BrowserStreamFormatError)) throw error;
      this.#host.tell("That is too long for the browser.");
      return false;
    }
  }

  #sendQuality(): void {
    const { mode } = this.#line;
    if (this.phase !== "live" || mode === this.#sentQuality) return;
    if (!this.has("low-quality")) return;
    this.#sentQuality = mode;
    this.#send({ type: "quality", mode });
  }

  // ----- receiving

  #receive(message: BrowserServerToViewer): void {
    switch (message.type) {
      case "welcome":
        this.phase = "live";
        this.notice = null;
        this.#failures = 0;
        this.machine = message.machine;
        this.#viewerId = message.viewerId;
        this.#features = message.features;
        this.#sendQuality();
        break;
      case "ping":
        this.#send({ type: "pong", n: message.n });
        return;
      case "pong": {
        if (this.#ping?.n !== message.n) return;
        const now = this.#host.now();
        this.#line.answered(now - this.#ping.at, now);
        this.#ping = null;
        this.#sendQuality();
        return;
      }
      case "tabs":
        this.#receiveTabs(message.tabs);
        break;
      case "control": {
        const { holdEndsInMs } = message;
        this.#controls.set(message.tabId, {
          ...message,
          endsAt: holdEndsInMs === null ? null : this.#host.now() + holdEndsInMs,
        });
        if (message.tabId === this.tabId) {
          this.#taking = false;
          if (message.agent !== "acting") this.agentAt = null;
        }
        break;
      }
      case "focus":
        if (message.tabId !== this.tabId) return;
        this.focus = message;
        this.#host.focused(message);
        break;
      case "prompt":
        this.prompts = [
          ...this.prompts.filter(({ promptId }) => promptId !== message.promptId),
          message,
        ];
        break;
      case "prompt-closed":
        this.prompts = this.prompts.filter(({ promptId }) => promptId !== message.promptId);
        if (this.uploading?.promptId === message.promptId) {
          this.#stopUploads();
        }
        break;
      case "tab-opened":
        if (this.#opening !== message.requestId) return;
        this.#opening = null;
        this.#openedTab = message.tabId;
        this.#showOpenedTab();
        break;
      case "clipboard":
        this.#copies.get(message.requestId)?.done(message.text);
        this.#copies.delete(message.requestId);
        return;
      case "download":
        if (!this.has("downloads")) return;
        this.downloads = [...this.downloads, { ...message, state: "offered" }];
        break;
      case "failed":
        this.#refused(message);
        return;
      case "transfer-ack":
        this.#uploads.get(message.transferId)?.acknowledged(message.received);
        return;
      case "transfer-cancel":
        this.#transferCancelled(message.transferId);
        break;
      case "pointer":
        if (message.tabId !== this.tabId || message.by !== "agent") return;
        this.agentAt = { x: message.x, y: message.y };
        break;
      case "cursor":
        return;
    }
    this.#host.changed();
  }

  #receiveBinary(data: Uint8Array): void {
    const message = decodeBinary(data);
    const { details } = message;
    if (details.type === "picture") {
      if (details.tabId === this.tabId) {
        this.#pictures.add(message as typeof message & { details: BrowserPictureDetails });
      }
      return;
    }
    const receiver = this.#receiving.get(details.transferId);
    if (!receiver) return;
    void receiver.add(details.offset, message.bytes.reveal(), details.last);
  }

  #receiveTabs(tabs: ReadonlyArray<BrowserStreamTab>): void {
    const known = new Set(this.tabs.map((tab) => tab.tabId));
    const before = this.tabs.find((tab) => tab.tabId === this.tabId);
    this.tabs = tabs;
    const exists = (tabId: string | null | undefined) => tabs.some((tab) => tab.tabId === tabId);
    // A pop-up of the page this person is using comes to the front, as on a computer.
    const popUp = this.inControl
      ? tabs.find((tab) => tab.openerTabId === this.tabId && !known.has(tab.tabId))
      : undefined;
    if (popUp && known.size > 0) this.show(popUp.tabId);
    else if (!exists(this.tabId)) {
      const opener = before?.openerTabId;
      this.show(exists(opener) ? opener! : (tabs[0]?.tabId ?? null));
    } else if (this.#watchedOn !== this.#attempt) {
      // The first list of a new connection: ask for the same tab again.
      this.show(this.tabId);
    }
    this.#showOpenedTab();
  }

  #showOpenedTab(): void {
    if (this.#openedTab === null) return;
    if (!this.tabs.some((tab) => tab.tabId === this.#openedTab)) return;
    this.show(this.#openedTab);
    this.#openedTab = null;
  }

  #refused(message: Received<"failed">): void {
    if (message.requestId !== null) {
      this.#copies.get(message.requestId)?.failed();
      this.#copies.delete(message.requestId);
      if (this.#opening === message.requestId) this.#opening = null;
    }
    this.#taking = false;
    switch (message.code) {
      case "not-in-control":
        return this.#host.tell("Someone else is in control. Tap the page to take over.");
      case "password-entry":
        return this.#host.tell("A password is being typed. Use Take control to take over.");
      case "address-not-allowed":
        return this.#host.tell("The browser may not open that address.");
      case "too-large":
        return this.#host.tell("That is too large.");
      case "too-many":
        return this.#host.tell("That is too many.");
      case "unknown-tab":
        return;
      case "unsupported":
        return this.#host.tell(`The browser on ${this.machine} can't do that.`);
      case "failed":
        return this.#host.tell("That did not work.");
    }
  }

  // ----- what the person sees

  has(feature: BrowserStreamFeature): boolean {
    return this.#features.includes(feature);
  }

  get tab(): BrowserStreamTab | null {
    return this.tabs.find((tab) => tab.tabId === this.tabId) ?? null;
  }

  get control() {
    return (this.tabId === null ? undefined : this.#controls.get(this.tabId)) ?? NO_CONTROL;
  }

  get inControl(): boolean {
    const { controller } = this.control;
    return controller.kind === "viewer" && controller.viewerId === this.#viewerId;
  }

  /** The name of whoever else is in control. */
  get otherController(): string | null {
    const { controller } = this.control;
    if (controller.kind === "owner") return this.machine;
    return controller.kind === "viewer" && !this.inControl ? controller.label : null;
  }

  /** Seconds until the agent goes on, null without a wait. */
  get agentWaits(): number | null {
    const control = this.control;
    // A hold also exists while no agent is there to wait.
    if (control.agent !== "waiting" || control.hold === "none") return null;
    if (!("endsAt" in control) || control.endsAt === null) return null;
    const left = Math.ceil((control.endsAt - this.#host.now()) / 1000);
    return left > 0 ? left : null;
  }

  /** The one prompt to answer now: a page can only ask one thing at a time. */
  get prompt(): Received<"prompt"> | null {
    return this.prompts.find(({ tabId }) => tabId === this.tabId) ?? null;
  }

  /** The caret moved because of this person, so the keyboard may come up. */
  get choseField(): boolean {
    return this.inControl && this.#host.now() - this.#touchedAt < TOUCHED_MS;
  }

  // ----- tabs and pages

  show(tabId: string | null): void {
    if (tabId === this.tabId && this.#watchedOn === this.#attempt) return;
    if (tabId !== this.tabId) {
      this.focus = null;
      this.#taking = false;
    }
    this.tabId = tabId;
    this.#watchedOn = this.#attempt;
    this.agentAt = null;
    this.#pictures.reset();
    this.hasPicture = false;
    this.#send({ type: "watch", tabId });
    this.#sendSpace();
    this.#host.changed();
  }

  openTab(url: string | null): void {
    const requestId = `open-${++this.#ids}`;
    this.#opening = requestId;
    this.#send({ type: "tab-open", requestId, url, profileId: null });
  }

  closeTab(tabId: string): void {
    if (this.#mayAct(tabId)) this.#send({ type: "tab-close", tabId });
  }

  navigate(action: NavigateAction): void {
    const { tabId } = this;
    if (tabId === null) {
      if (action.kind === "url") this.openTab(action.url);
      return;
    }
    if (this.#mayAct(tabId)) this.#send({ type: "navigate", tabId, action });
  }

  /** The space for the page, in CSS pixels, without the keyboard. */
  setSpace(width: number, height: number, scale: number): void {
    const next = {
      width: Math.min(3840, Math.max(1, Math.round(width))),
      height: Math.min(3840, Math.max(1, Math.round(height))),
      scale: Math.min(2, Math.max(1, scale)),
    };
    const { width: w, height: h, scale: s } = this.#space;
    if (next.width === w && next.height === h && next.scale === s) return;
    this.#space = next;
    if (this.fitToPhone) this.#sendSpace();
  }

  setFitToPhone(fit: boolean): void {
    this.fitToPhone = fit;
    if (fit && this.tabId !== null && this.otherController === null) this.#take(this.tabId);
    this.#sendSpace();
    this.#host.changed();
  }

  #sendSpace(): void {
    if (this.tabId === null) return;
    this.#send({
      type: "viewport",
      tabId: this.tabId,
      mode: this.fitToPhone ? "follow" : "keep",
      ...this.#space,
    });
  }

  // ----- control

  takeControl(): void {
    if (this.tabId !== null) this.#take(this.tabId);
  }

  letAgentContinue(): void {
    if (this.tabId !== null) this.#send({ type: "let-agent-continue", tabId: this.tabId });
  }

  #take(tabId: string): void {
    // Set first: the answer clears it.
    if (tabId === this.tabId) this.#taking = this.#socket !== null;
    this.#send({ type: "take-control", tabId });
  }

  /** For buttons: takes control first when needed, except during password entry. */
  #mayAct(tabId: string): boolean {
    if (this.phase !== "live") return false;
    const control = this.#controls.get(tabId) ?? NO_CONTROL;
    const { controller, takeover } = control;
    if (controller.kind === "viewer" && controller.viewerId === this.#viewerId) return true;
    if (takeover === "button") {
      this.#host.tell("A password is being typed. Use Take control to take over.");
      return false;
    }
    this.#take(tabId);
    return true;
  }

  // ----- input

  /** A tap or long press. Takes over from someone else, as a click on a computer does. */
  click(at: { x: number; y: number }, button: "left" | "right", clickCount: number): boolean {
    const { tabId } = this;
    if (this.phase !== "live" || tabId === null || !this.hasPicture) return false;
    if (!this.inControl && !this.#taking && this.control.takeover === "button") {
      this.#host.tell("A password is being typed. Use Take control to take over.");
      return false;
    }
    this.#touchedAt = this.#host.now();
    const aimed = { kind: "pointer", ...at, view: this.#view, modifiers: 0 } as const;
    const buttons = button === "left" ? 1 : 2;
    const free = this.otherController === null;
    if (free) {
      this.#input({ ...aimed, phase: "move", button: "none", buttons: 0, clickCount: 0 });
    }
    this.#input({ ...aimed, phase: "down", button, buttons, clickCount });
    this.#input({ ...aimed, phase: "up", button, buttons: 0, clickCount });
    this.#taking = !this.inControl;
    return true;
  }

  scroll(at: { x: number; y: number }, dx: number, dy: number): boolean {
    const event = { kind: "wheel", ...at, view: this.#view, modifiers: 0, dx, dy } as const;
    return this.hasPicture && this.type(event);
  }

  /** Keys, text, paste, commands and scrolling: only while in control or when nobody is. */
  type(event: BrowserInputEvent): boolean {
    if (this.phase !== "live" || this.tabId === null) return false;
    if (!this.inControl && !this.#taking) {
      if (this.otherController !== null || this.control.takeover === "button") return false;
    }
    if (event.kind === "key") this.#touchedAt = this.#host.now();
    return this.#input(event);
  }

  release(): void {
    if (this.inControl) this.#input({ kind: "release" });
  }

  #input(event: BrowserInputEvent): boolean {
    return this.tabId !== null && this.#send({ type: "input", tabId: this.tabId, event });
  }

  /** The selected text. Rejects when there is none to give. */
  copy(cut: boolean): Promise<Sensitive<string>> {
    return new Promise((done, reject) => {
      const failed = () => reject(new Error("Nothing was copied."));
      const { tabId } = this;
      if (tabId === null || !this.has("clipboard") || !this.#mayAct(tabId)) return failed();
      const requestId = `copy-${++this.#ids}`;
      this.#copies.set(requestId, { done, failed });
      this.#send({ type: "copy", requestId, tabId, cut });
    });
  }

  // ----- prompts and files

  answer(promptId: string, answer: BrowserPromptAnswer): void {
    const prompt = this.prompts.find((entry) => entry.promptId === promptId);
    if (!prompt || !this.#mayAct(prompt.tabId)) return;
    this.#send({ type: "prompt-answer", promptId, answer });
  }

  /** Sends the chosen files, then answers the page's file prompt with them. */
  upload(promptId: string, files: ReadonlyArray<File>): void {
    const prompt = this.prompts.find((entry) => entry.promptId === promptId);
    if (!prompt || this.uploading || files.length === 0) return;
    const { filesPerPrompt, fileBytes } = BROWSER_STREAM_LIMITS;
    if (files.length > filesPerPrompt) {
      return this.#host.tell(`Choose up to ${filesPerPrompt} files at once.`);
    }
    if (files.some((file) => file.size > fileBytes)) {
      return this.#host.tell("A file can be up to 100 MB.");
    }
    if (!this.#mayAct(prompt.tabId)) return;
    const size = files.reduce((sum, file) => sum + file.size, 0);
    this.uploading = { promptId, sent: 0, size };
    const senders = files.map((file) => {
      const transferId = `upload-${++this.#ids}`;
      const sender = new FileSender(file, {
        piece: (offset, bytes, last) => this.#sendPiece(transferId, offset, bytes, last),
        progress: () => {
          if (this.uploading?.promptId !== promptId) return;
          const sent = senders.reduce((sum, entry) => sum + entry.sender.received, 0);
          this.uploading = { promptId, sent, size };
          if (senders.every((entry) => entry.sender.finished)) {
            this.#stopUploads();
            this.answer(promptId, {
              kind: "files",
              transferIds: senders.map((entry) => entry.transferId),
            });
          }
          this.#host.changed();
        },
        failed: () => {
          this.cancelUpload("failed");
          this.#host.tell("That file could not be read.");
        },
      });
      return { transferId, sender };
    });
    files.forEach((file, index) => {
      const { transferId, sender } = senders[index]!;
      this.#uploads.set(transferId, sender);
      this.#send({
        type: "upload-start",
        transferId,
        promptId,
        name: sensitive(shortName(file.name)),
        mime: file.type.slice(0, 255),
        size: file.size,
      });
      sender.start();
    });
    this.#host.changed();
  }

  cancelUpload(reason: "person" | "failed" = "person"): void {
    if (!this.uploading) return;
    for (const transferId of this.#uploads.keys()) {
      this.#send({ type: "transfer-cancel", transferId, reason });
    }
    this.#stopUploads();
    this.#host.changed();
  }

  #stopUploads(): void {
    for (const sender of this.#uploads.values()) sender.stop();
    this.#uploads.clear();
    this.uploading = null;
  }

  #sendPiece(
    transferId: string,
    offset: number,
    bytes: Uint8Array<ArrayBuffer>,
    last: boolean,
  ): void {
    this.#socket?.send(
      encodeBinary({
        details: { type: "file-chunk", transferId, viewerId: null, offset, last },
        bytes: sensitive(bytes),
      }),
    );
  }

  acceptDownload(transferId: string): void {
    const offer = this.downloads.find((entry) => entry.transferId === transferId);
    if (!offer || offer.state !== "offered") return;
    const target = this.#host.openDownload(transferId, offer.name, offer.mime);
    const finish = () => {
      this.#receiving.delete(transferId);
      this.#dropDownload(transferId);
    };
    this.#receiving.set(
      transferId,
      new FileReceiver(offer.size, target, {
        written: (received) => this.#send({ type: "transfer-ack", transferId, received }),
        finished: finish,
        failed: (reason) => {
          this.#send({ type: "transfer-cancel", transferId, reason });
          finish();
          this.#host.tell(
            reason === "too-large" ? "The file is too large." : "The download did not finish.",
          );
        },
      }),
    );
    this.downloads = this.downloads.map((entry) =>
      entry === offer ? { ...entry, state: "running" } : entry,
    );
    this.#send({ type: "download-accept", transferId });
    this.#host.changed();
  }

  /** The machine keeps an offered file until everyone who watches has answered. */
  dismissDownload(transferId: string): void {
    if (!this.downloads.some((entry) => entry.transferId === transferId)) return;
    this.#receiving.get(transferId)?.cancel();
    this.#receiving.delete(transferId);
    this.#send({ type: "transfer-cancel", transferId, reason: "person" });
    this.#dropDownload(transferId);
  }

  #dropDownload(transferId: string): void {
    this.downloads = this.downloads.filter((entry) => entry.transferId !== transferId);
    this.#host.changed();
  }

  #transferCancelled(transferId: string): void {
    const receiver = this.#receiving.get(transferId);
    if (receiver) {
      receiver.cancel();
      this.#receiving.delete(transferId);
      this.#host.tell("The download did not finish.");
    }
    this.downloads = this.downloads.filter((entry) => entry.transferId !== transferId);
    if (!this.#uploads.has(transferId)) return;
    this.#stopUploads();
    this.#host.tell("The upload did not finish.");
  }
}

/** At most 255 UTF-16 units, keeping the ending. */
export function shortName(name: string): string {
  if (name.length <= 255) return name || "file";
  const dot = name.lastIndexOf(".");
  const ending = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : "";
  return name.slice(0, 255 - ending.length) + ending;
}
