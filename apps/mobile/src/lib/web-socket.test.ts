import { afterEach, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Socket from "effect/unstable/socket/Socket";
import { vi } from "vite-plus/test";

import { webSocketConstructorLayer } from "./web-socket";

afterEach(() => {
  vi.unstubAllGlobals();
});

it.effect("passes upgrade headers in React Native's third argument, protocols in the second", () =>
  Effect.gen(function* () {
    const calls: unknown[][] = [];
    vi.stubGlobal(
      "WebSocket",
      class {
        constructor(...args: unknown[]) {
          calls.push(args);
        }
        close() {}
      },
    );
    const construct = yield* Socket.WebSocketConstructor;
    construct("wss://host.test/ws", { headers: { authorization: "Bearer token" } });
    construct("wss://host.test/ws", "protocol");
    expect(calls).toEqual([
      ["wss://host.test/ws", undefined, { headers: { authorization: "Bearer token" } }],
      ["wss://host.test/ws", "protocol"],
    ]);
  }).pipe(Effect.provide(webSocketConstructorLayer)),
);

it.effect("closes a socket that opens after it was closed while connecting", () =>
  Effect.gen(function* () {
    // React Native on Android: `close` reaches the native socket only once it is open.
    class AndroidWebSocket extends EventTarget {
      readyState = 0;
      nativeOpen = false;
      close() {
        if (this.readyState >= 2) return;
        this.readyState = 2;
        this.nativeOpen = false;
      }
      answer() {
        this.nativeOpen = true;
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
      }
    }
    vi.stubGlobal("WebSocket", AndroidWebSocket);
    const construct = yield* Socket.WebSocketConstructor;
    const late = construct("wss://host.test/ws") as unknown as AndroidWebSocket;
    late.close();
    late.answer();
    expect(late.nativeOpen).toBe(false);

    const normal = construct("wss://host.test/ws") as unknown as AndroidWebSocket;
    normal.answer();
    expect(normal.nativeOpen).toBe(true);
  }).pipe(Effect.provide(webSocketConstructorLayer)),
);
