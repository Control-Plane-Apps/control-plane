import type { DesktopBridge } from "@cp/contracts";
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/unstable/http";

import { __resetDesktopPrimaryAuthForTests } from "./desktopAuth";
import { makePrimaryEnvironmentHttpLayer } from "./httpLayer";

describe.sequential("primary environment HTTP layer", () => {
  afterEach(() => {
    __resetDesktopPrimaryAuthForTests();
    Reflect.deleteProperty(globalThis, "window");
    vi.unstubAllGlobals();
  });

  it.effect("uses cookie credentials for browser primary environments", () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        location: {
          href: "http://127.0.0.1:3773/settings",
          origin: "http://127.0.0.1:3773",
        },
      },
    });

    return Effect.gen(function* () {
      yield* HttpClient.get("http://127.0.0.1:3773/api/auth/session");

      const request = new Request(fetchMock.mock.calls[0]?.[0], fetchMock.mock.calls[0]?.[1]);
      expect(request.credentials).toBe("include");
      expect(request.headers.get("authorization")).toBeNull();
    }).pipe(Effect.provide(makePrimaryEnvironmentHttpLayer()));
  });

  it.effect("uses bearer auth without cookies for desktop-managed primaries", () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        location: { origin: "t3code://app" },
        desktopBridge: {
          getLocalEnvironmentBootstrap: () => ({
            label: "Local environment",
            httpBaseUrl: "http://127.0.0.1:3773",
            wsBaseUrl: "ws://127.0.0.1:3773",
            bootstrapToken: "desktop-bootstrap-token",
          }),
          getLocalEnvironmentBearerToken: vi.fn().mockResolvedValue("desktop-bearer-token"),
        } as unknown as DesktopBridge,
      },
    });

    return Effect.gen(function* () {
      yield* HttpClient.get("http://127.0.0.1:3773/api/connect/link-state");

      const request = new Request(fetchMock.mock.calls[0]?.[0], fetchMock.mock.calls[0]?.[1]);
      expect(request.credentials).not.toBe("include");
      expect(request.headers.get("authorization")).toBe("Bearer desktop-bearer-token");
    }).pipe(Effect.provide(makePrimaryEnvironmentHttpLayer()));
  });

  // Through the real runtime, because the fetch client reads its options from the caller.
  it("sends the session and identity checks past the browser's cache", async () => {
    const calls: Array<{ readonly path: string; readonly init: RequestInit }> = [];
    vi.stubGlobal("fetch", (input: string | URL, init: RequestInit) => {
      calls.push({ path: new URL(input).pathname, init });
      return new Promise((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    });
    vi.stubGlobal("window", { location: new URL("http://127.0.0.1:3773/") });
    vi.resetModules();
    const { hasPrimarySession, requestSessionState } = await import("./auth");
    const { resolveInitialPrimaryEnvironmentDescriptor } = await import("./context");

    const cancel = new AbortController();
    const cancelled = requestSessionState({ signal: cancel.signal }).catch(() => "cancelled");
    void hasPrimarySession();
    void resolveInitialPrimaryEnvironmentDescriptor().catch(() => {});
    await vi.waitFor(() => expect(calls).toHaveLength(3));
    expect(calls.map(({ path, init }) => [path, init.cache])).toEqual([
      ["/api/auth/session", "no-store"],
      ["/api/auth/session", "no-store"],
      ["/.well-known/t3/environment", "no-store"],
    ]);

    // Ending a request must reach the browser, or its connection stays taken.
    cancel.abort();
    await expect(cancelled).resolves.toBe("cancelled");
    expect(calls[0]!.init.signal?.aborted).toBe(true);
  });
});
