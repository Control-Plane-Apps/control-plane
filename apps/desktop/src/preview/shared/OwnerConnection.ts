// @effect-diagnostics globalTimers:off -- A plain socket with its own timers. The address, the token and the messages must not reach spans or causes.
/**
 * Keeps this app connected to the browser stream of its own server, as the owner
 * of the shared browser. Everything is dropped when the connection is lost:
 * nothing is queued for the next one.
 */
import {
  BROWSER_STREAM_CLOSE,
  BROWSER_STREAM_FEATURES,
  BROWSER_STREAM_VERSIONS,
  BrowserStreamFormatError,
  closeReasonOf,
  decodeBinary,
  ownerToServer,
  serverToOwner,
} from "@cp/shared/browserStream";

import type { BrowserOwner } from "./BrowserOwner.ts";

/** The part of a WebSocket that is used here. */
export interface OwnerSocket {
  readonly send: (data: string | Uint8Array) => void;
  readonly close: (code: number, reason: string) => void;
}
export interface OwnerSocketEvents {
  readonly opened: () => void;
  readonly received: (data: string | Uint8Array) => void;
  readonly closed: (code: number) => void;
}

/** Where the server is now, and the app's own session there. Never logged. */
export interface OwnerEndpoint {
  readonly environmentId: string;
  readonly httpBaseUrl: string;
  readonly token: string;
}

export interface OwnerConnectionOptions {
  /** Null while there is no server that can share a browser. */
  readonly endpoint: () => Promise<OwnerEndpoint | null>;
  /** Asks the server about a session it turned away. `endpoint` then gives a new one if it can. */
  readonly recheck: (token: string) => Promise<void>;
  readonly open: (endpoint: OwnerEndpoint, events: OwnerSocketEvents) => OwnerSocket;
  readonly owner: Pick<BrowserOwner, "message" | "piece" | "disconnected">;
  readonly appVersion: string;
  readonly platform: string;
  /** Before the first message of each connection. */
  readonly connected: (environmentId: string) => void;
}

const FIRST_PAUSE_MS = 1_000;
const LONGEST_PAUSE_MS = 30_000;
/** For what does not pass by itself: an older server, or no new session after a refusal. */
const RARE_PAUSE_MS = 60_000;
/** The server sends something every 15 seconds. */
const SILENCE_MS = 45_000;
/** A connection that lasted this long starts again with short pauses. */
const STEADY_MS = 30_000;

export const createOwnerConnection = (options: OwnerConnectionOptions) => {
  let running = false;
  /** Rises with every attempt and stop, so late answers of an earlier one are dropped. */
  let attempt = 0;
  let socket: OwnerSocket | null = null;
  let welcomed = false;
  let pause = FIRST_PAUSE_MS;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let silenceTimer: ReturnType<typeof setTimeout> | undefined;
  let connectedAt = 0;
  let refusedToken: string | null = null;
  /** To ask about before the next attempt. A sign-in that is turned away has no reason. */
  let doubtedToken: string | null = null;
  /** Another copy of the app took over. It stays that way until this one is used. */
  let replaced = false;

  const retryAfter = (ms: number) => {
    clearTimeout(retryTimer);
    if (running) retryTimer = setTimeout(() => void connect(), ms);
  };
  const retryLater = () => {
    retryAfter(pause);
    pause = Math.min(pause * 2, LONGEST_PAUSE_MS);
  };

  const drop = () => {
    attempt += 1;
    clearTimeout(silenceTimer);
    const had = socket;
    socket = null;
    const wasWelcomed = welcomed;
    welcomed = false;
    if (wasWelcomed) options.owner.disconnected();
    return had;
  };
  const closeWith = (reason: "protocol-error" | "silent") => {
    drop()?.close(BROWSER_STREAM_CLOSE[reason].code, reason);
    retryLater();
  };
  const listenForSilence = () => {
    clearTimeout(silenceTimer);
    silenceTimer = setTimeout(() => closeWith("silent"), SILENCE_MS);
  };

  const closed = (code: number, token: string) => {
    if (welcomed && performance.now() - connectedAt > STEADY_MS) pause = FIRST_PAUSE_MS;
    if (!welcomed) doubtedToken = token;
    drop();
    switch (closeReasonOf(code)) {
      case "owner-replaced":
        replaced = true;
        return;
      case "revoked":
      case "not-allowed":
        // The app can often get a new session at once. The refused one is never sent again.
        refusedToken = token;
        doubtedToken = token;
        return retryLater();
      case "client-too-old":
      case "server-too-old":
        return retryAfter(RARE_PAUSE_MS);
      default:
        return retryLater();
    }
  };

  const received = (data: string | Uint8Array, environmentId: string) => {
    listenForSilence();
    try {
      if (typeof data !== "string") {
        const { details, bytes } = decodeBinary(data);
        if (!welcomed || details.type !== "file-chunk") return closeWith("protocol-error");
        return options.owner.piece({ details, bytes });
      }
      const message = serverToOwner.decode(data);
      if (message.type === "welcome") {
        if (welcomed) return closeWith("protocol-error");
        welcomed = true;
        connectedAt = performance.now();
        return options.connected(environmentId);
      }
      if (!welcomed && message.type !== "ping") return closeWith("protocol-error");
      options.owner.message(message);
    } catch (error) {
      if (!(error instanceof BrowserStreamFormatError)) throw error;
      closeWith("protocol-error");
    }
  };

  const connect = async () => {
    clearTimeout(retryTimer);
    if (!running || replaced || socket) return;
    const mine = (attempt += 1);
    let endpoint: OwnerEndpoint | null;
    try {
      if (doubtedToken !== null) await options.recheck(doubtedToken);
      endpoint = await options.endpoint();
    } catch {
      // Not started yet, or restarting.
      if (mine === attempt) retryLater();
      return;
    }
    if (mine !== attempt || !running) return;
    if (endpoint === null || endpoint.token === refusedToken) return retryAfter(RARE_PAUSE_MS);
    const { environmentId, token } = endpoint;
    doubtedToken = null;
    listenForSilence();
    try {
      const opened = options.open(endpoint, {
        opened: () => {
          if (mine !== attempt) return;
          opened.send(
            ownerToServer.encode({
              type: "hello",
              versions: BROWSER_STREAM_VERSIONS,
              features: BROWSER_STREAM_FEATURES,
              appVersion: options.appVersion,
              platform: options.platform,
            }),
          );
        },
        received: (data) => {
          if (mine === attempt) received(data, environmentId);
        },
        closed: (code) => {
          if (mine === attempt) closed(code, token);
        },
      });
      socket = opened;
    } catch {
      drop();
      retryLater();
    }
  };

  return {
    start: (): void => {
      if (running) return;
      running = true;
      void connect();
    },
    stop: (): void => {
      running = false;
      clearTimeout(retryTimer);
      drop()?.close(1000, "");
    },
    /** Dropped while not connected. */
    send: (data: string | Uint8Array): void => {
      if (welcomed) socket?.send(data);
    },
    /** The person uses this copy of the app: take the place back if another had it. */
    used: (): void => {
      if (!replaced) return;
      replaced = false;
      pause = FIRST_PAUSE_MS;
      void connect();
    },
  };
};

export type OwnerConnection = ReturnType<typeof createOwnerConnection>;

/**
 * A real WebSocket. The token goes in a header, so the address holds nothing
 * secret. Nothing about a failure is kept.
 */
export const openOwnerSocket = (
  path: string,
  { httpBaseUrl, token }: OwnerEndpoint,
  events: OwnerSocketEvents,
): OwnerSocket => {
  const url = new URL(path, httpBaseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  // Node's WebSocket takes headers. The DOM type does not know them.
  const Socket = WebSocket as unknown as new (
    url: string,
    init: { readonly headers: Record<string, string> },
  ) => WebSocket;
  const socket = new Socket(url.href, { headers: { authorization: `Bearer ${token}` } });
  socket.binaryType = "arraybuffer";
  let over = false;
  const end = (code: number) => {
    if (over) return;
    over = true;
    events.closed(code);
  };
  socket.addEventListener("open", events.opened);
  socket.addEventListener("message", ({ data }: MessageEvent) =>
    events.received(typeof data === "string" ? data : new Uint8Array(data as ArrayBuffer)),
  );
  socket.addEventListener("close", ({ code }) => end(code));
  socket.addEventListener("error", () => end(1006));
  return {
    send: (data) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(data as Uint8Array<ArrayBuffer>);
    },
    close: (code, reason) => {
      over = true;
      socket.close(code, reason);
    },
  };
};
