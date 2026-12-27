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
    vi.stubGlobal("WebSocket", function WebSocket(...args: unknown[]) {
      calls.push(args);
    });
    const construct = yield* Socket.WebSocketConstructor;
    construct("wss://host.test/ws", { headers: { authorization: "Bearer token" } });
    construct("wss://host.test/ws", "protocol");
    expect(calls).toEqual([
      ["wss://host.test/ws", undefined, { headers: { authorization: "Bearer token" } }],
      ["wss://host.test/ws", "protocol"],
    ]);
  }).pipe(Effect.provide(webSocketConstructorLayer)),
);
