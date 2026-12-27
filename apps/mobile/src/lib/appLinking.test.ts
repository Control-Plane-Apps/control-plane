import { describe, expect, it } from "vite-plus/test";

import { registeredScheme, shouldHandleAppLink } from "./appLinking";

describe("shouldHandleAppLink", () => {
  it.each([
    "t3code://",
    "t3code:///",
    "t3code-dev://",
    "t3code-preview://",
    "controlplane://",
    "controlplane-dev:///",
    "controlplane-preview://",
  ])("ignores scheme-only URL %s", (url) => {
    expect(shouldHandleAppLink(url)).toBe(false);
  });

  it.each([
    "t3code://threads/env-1/thread-1",
    "t3code://pair?pairingUrl=x",
    "t3code-dev://settings/usage?tab=limits",
  ])("handles path-bearing URL %s", (url) => {
    expect(shouldHandleAppLink(url)).toBe(true);
  });

  it.each(["t3code://expo-development-client/?url=x", "t3code://expo-sharing/anything"])(
    "ignores lifecycle URL %s",
    (url) => {
      expect(shouldHandleAppLink(url)).toBe(false);
    },
  );
});

describe("registeredScheme", () => {
  it.each(["", "-dev", "-preview"])("uses the installed variant %s", (suffix) => {
    const current = "controlplane" + suffix;
    const legacy = "t3code" + suffix;
    expect(registeredScheme(current)).toBe(current);
    expect(registeredScheme([legacy, current])).toBe(current);
    expect(registeredScheme([legacy])).toBe(legacy);
  });
  it("defaults to production without a recognized scheme", () => {
    expect(registeredScheme(undefined)).toBe("controlplane");
    expect(registeredScheme(["unknown"])).toBe("controlplane");
  });
});
