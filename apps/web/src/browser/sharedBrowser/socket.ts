import type { SharedBrowserSocket } from "./client";

/** Opens the WebSocket. Errors never contain the address: it can carry a ticket. */
export function openSharedBrowserSocket(
  url: URL,
  signal: AbortSignal,
): Promise<SharedBrowserSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.binaryType = "arraybuffer";
    const end: SharedBrowserSocket = {
      send: (data) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(data);
      },
      close: (code, reason) => socket.close(code, reason),
      onMessage: () => {},
      onClose: () => {},
    };
    const abort = () => {
      socket.close();
      reject(new Error("The connection was cancelled."));
    };
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    socket.addEventListener("open", () => {
      signal.removeEventListener("abort", abort);
      resolve(end);
    });
    socket.addEventListener("message", (event: MessageEvent<string | ArrayBuffer>) =>
      end.onMessage(typeof event.data === "string" ? event.data : new Uint8Array(event.data)),
    );
    socket.addEventListener("close", (event) => {
      signal.removeEventListener("abort", abort);
      reject(new Error("The connection could not be opened."));
      end.onClose(event.code);
    });
  });
}
