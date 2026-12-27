import * as Layer from "effect/Layer";
import * as Socket from "effect/unstable/socket/Socket";

/** React Native takes headers for the upgrade request as a third argument. */
type NativeWebSocket = new (
  url: string,
  protocols?: string | string[],
  options?: { readonly headers: Readonly<Record<string, string>> },
) => globalThis.WebSocket;

/** `globalThis.WebSocket`, with support for upgrade headers. */
export const webSocketConstructorLayer = Layer.succeed(
  Socket.WebSocketConstructor,
  (url, options) => {
    const NativeWebSocket = globalThis.WebSocket as unknown as NativeWebSocket;
    return options === undefined || typeof options === "string" || Array.isArray(options)
      ? new NativeWebSocket(url, options)
      : new NativeWebSocket(url, undefined, { headers: options.headers ?? {} });
  },
);
