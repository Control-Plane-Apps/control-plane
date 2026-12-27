import * as Layer from "effect/Layer";
import * as Socket from "effect/unstable/socket/Socket";

/** React Native takes headers for the upgrade request as a third argument. */
type NativeWebSocket = new (
  url: string,
  protocols?: string | string[],
  options?: { readonly headers: Readonly<Record<string, string>> },
) => globalThis.WebSocket;

/**
 * Android ignores `close` while a socket is still connecting and would keep it
 * if the server answered later, so close it again once it opens.
 */
function closeEvenIfConnecting(socket: globalThis.WebSocket): globalThis.WebSocket {
  const close = socket.close.bind(socket);
  socket.close = (code, reason) => {
    if (socket.readyState === 0) {
      socket.addEventListener("open", () => close(code, reason), { once: true });
    }
    close(code, reason);
  };
  return socket;
}

/** `globalThis.WebSocket`, with support for upgrade headers. */
export const webSocketConstructorLayer = Layer.succeed(
  Socket.WebSocketConstructor,
  (url, options) => {
    const NativeWebSocket = globalThis.WebSocket as unknown as NativeWebSocket;
    return closeEvenIfConnecting(
      options === undefined || typeof options === "string" || Array.isArray(options)
        ? new NativeWebSocket(url, options)
        : new NativeWebSocket(url, undefined, { headers: options.headers ?? {} }),
    );
  },
);
