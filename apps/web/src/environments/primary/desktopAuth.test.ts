import type { DesktopBridge } from "@cp/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";

import { readDesktopPrimaryBearerToken } from "./desktopAuth";

describe("desktop primary auth", () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {},
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(globalThis, "window");
  });

  it("follows the main process to a new token", async () => {
    const getLocalEnvironmentBearerToken = vi
      .fn()
      .mockResolvedValueOnce("made-up-first")
      .mockResolvedValueOnce("made-up-second");
    window.desktopBridge = {
      getLocalEnvironmentBearerToken,
    } as unknown as DesktopBridge;

    await expect(readDesktopPrimaryBearerToken()).resolves.toBe("made-up-first");
    await expect(readDesktopPrimaryBearerToken("made-up-first")).resolves.toBe("made-up-second");
    expect(getLocalEnvironmentBearerToken.mock.calls).toEqual([[undefined], ["made-up-first"]]);
  });

  it("does not require desktop auth in a browser", async () => {
    await expect(readDesktopPrimaryBearerToken()).resolves.toBeNull();
  });
});
