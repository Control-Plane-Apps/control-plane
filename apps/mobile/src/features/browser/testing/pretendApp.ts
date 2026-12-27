/**
 * Stands in for the app and the machine, so the real live page can be tried in an
 * ordinary browser: `node scripts/build-browser-page.mts --preview`. Never part
 * of the app. `window.pretend` lets a tester cause things by hand.
 */
import { BROWSER_STREAM_CLOSE, sensitive } from "@cp/shared/browserStream";
import {
  SAMPLE_THREAD_ID,
  startFakeStream,
  type FakeSocket,
} from "@cp/shared/testing/browserStream";

import type { AppToPage, PageToApp } from "../page/hostMessages.ts";

const { server, owner, join } = startFakeStream();
const fromPage: PageToApp[] = [];
const files = new Map<string, string[]>();
let answerAddresses = true;
let latest: { readonly end: FakeSocket; readonly socket: PretendSocket } | null = null;

/** The page opens a WebSocket. This one ends in the fake server, in memory. */
class PretendSocket extends EventTarget {
  static readonly OPEN = 1;
  binaryType = "arraybuffer";
  readyState = 0;
  readonly #end = server.connectViewer();
  constructor(_address: string) {
    super();
    latest = { end: this.#end, socket: this };
    this.#end.onMessage = (data) =>
      setTimeout(() =>
        this.dispatchEvent(
          new MessageEvent("message", {
            data: typeof data === "string" ? data : data.slice().buffer,
          }),
        ),
      );
    this.#end.onClose = (code) => this.#closed(code);
    setTimeout(() => {
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    });
  }
  send(data: string | Uint8Array<ArrayBuffer>): void {
    this.#end.send(data);
  }
  close(code = 1000, reason = ""): void {
    this.#end.close(code, reason);
  }
  #closed(code: number): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent("close", { code }));
  }
}
Object.defineProperty(window, "WebSocket", { value: PretendSocket });

const toPage = (message: AppToPage): void => {
  window.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
};

function onPageMessage(message: PageToApp): void {
  fromPage.push(message);
  switch (message.type) {
    case "ready":
      return toPage({
        type: "setup",
        threadId: SAMPLE_THREAD_ID,
        label: "iPhone",
        device: "iPhone",
        machine: "Sample desktop",
        appVersion: "0.0.0-test",
        platform: "ios",
      });
    case "need-address":
      return toPage(
        answerAddresses
          ? { type: "address", request: message.request, address: "ws://pretend.test/" }
          : { type: "address-failed", request: message.request, reason: "unreachable" },
      );
    case "file-start":
      files.set(message.transferId, []);
      return;
    case "file-piece":
      files.get(message.transferId)?.push(message.base64);
      return toPage({ type: "file-written", transferId: message.transferId, ok: true });
    case "file-cancel":
      files.delete(message.transferId);
  }
}
Object.defineProperty(window, "ReactNativeWebView", {
  value: {
    postMessage: (data: string) => setTimeout(() => onPageMessage(JSON.parse(data) as PageToApp)),
  },
});

/** A phone keyboard makes the visible part of the window shorter. */
let keyboardHeight = 0;
const visible = window.visualViewport;
if (visible) {
  const height = Object.getOwnPropertyDescriptor(VisualViewport.prototype, "height")!;
  Object.defineProperty(visible, "height", {
    get: () => (height.get!.call(visible) as number) - keyboardHeight,
  });
}

/** Everything the page sent to the machine, with typed text readable for the test. */
const sent = () =>
  owner.received.flatMap((entry) => (entry.type === "from-viewer" ? [entry.message] : []));

Object.defineProperty(window, "pretend", {
  value: {
    owner,
    server,
    join,
    toPage,
    fromPage,
    files,
    sensitive,
    sent,
    typed: () =>
      sent().flatMap((message) =>
        message.type === "input" &&
        (message.event.kind === "text" || message.event.kind === "paste")
          ? [message.event.text.reveal()]
          : message.type === "input" && message.event.kind === "key"
            ? [`${message.event.phase}:${message.event.key.reveal()}`]
            : message.type === "input" && message.event.kind === "command"
              ? [`command:${message.event.command}`]
              : [],
      ),
    closeWith: (reason: keyof typeof BROWSER_STREAM_CLOSE) =>
      latest?.end.close(BROWSER_STREAM_CLOSE[reason].code, reason),
    setAddresses: (work: boolean) => {
      answerAddresses = work;
    },
    setKeyboard: (height: number) => {
      keyboardHeight = height;
      visible?.dispatchEvent(new Event("resize"));
    },
  },
});
