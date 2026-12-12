import type { BrowserLinkTarget } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { ensureClientSettingsHydrated } from "~/hooks/useSettings";

import {
  handleReplyLinkClick,
  resolveBrowserLinkTargetPreference,
  resolveLinkTarget,
} from "./browserLinkTarget";

const settings = vi.hoisted(() => ({ browserLinkTarget: "system" as BrowserLinkTarget }));

vi.mock("~/hooks/useSettings", () => ({
  ensureClientSettingsHydrated: vi.fn(async () => undefined),
  getClientSettings: () => settings,
}));

const click = { metaKey: false, ctrlKey: false };

describe("resolveLinkTarget", () => {
  it("keeps the system browser unless the user asked for in-app", () => {
    expect(
      resolveLinkTarget({
        url: "https://example.com/",
        event: click,
        preference: "system",
        canOpenInApp: true,
      }),
    ).toBe("system");
  });

  it("opens in-app when asked and the runtime can", () => {
    expect(
      resolveLinkTarget({
        url: "https://example.com/",
        event: click,
        preference: "app",
        canOpenInApp: true,
      }),
    ).toBe("app");
  });

  it("falls back to the system browser where there is no in-app browser", () => {
    // The hosted web app and mobile have nowhere to open a tab, so the
    // preference cannot be honoured there and the link still has to open.
    expect(
      resolveLinkTarget({
        url: "https://example.com/",
        event: click,
        preference: "app",
        canOpenInApp: false,
      }),
    ).toBe("system");
  });

  it("treats a modifier click as the way out of the in-app default", () => {
    expect(
      resolveLinkTarget({
        url: "https://example.com/",
        event: { metaKey: true, ctrlKey: false },
        preference: "app",
        canOpenInApp: true,
      }),
    ).toBe("system");
    expect(
      resolveLinkTarget({
        url: "https://example.com/",
        event: { metaKey: false, ctrlKey: true },
        preference: "app",
        canOpenInApp: true,
      }),
    ).toBe("system");
  });

  it("leaves non-web schemes to the shell", () => {
    for (const url of ["mailto:someone@example.com", "vscode://file/x", "not a url"]) {
      expect(resolveLinkTarget({ url, event: click, preference: "app", canOpenInApp: true })).toBe(
        "system",
      );
    }
  });
});

describe("resolveBrowserLinkTargetPreference", () => {
  it.each(["system", "app"] as const)(
    "rejects failed reads instead of using the current %s preference",
    async (preference) => {
      settings.browserLinkTarget = preference;
      const failure = new Error("Settings read failed");
      vi.mocked(ensureClientSettingsHydrated).mockRejectedValueOnce(failure);

      await expect(resolveBrowserLinkTargetPreference()).rejects.toBe(failure);
      await expect(resolveBrowserLinkTargetPreference()).resolves.toBe(preference);
    },
  );
});

describe("reply link clicks", () => {
  const url = "https://claude.ai/artifact/123456789ABCDEFGHJKLMN";
  function input(preference: BrowserLinkTarget) {
    return {
      url,
      preference,
      canOpenInApp: true,
      event: {
        ...click,
        button: 0,
        shiftKey: false,
        altKey: false,
        defaultPrevented: false,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      },
      openClaudeArtifact: vi.fn(async (_url: string) => true),
      openPreview: vi.fn(),
      openSystem: vi.fn(),
    };
  }
  it.each(["app", "system"] as const)(
    "tries Claude before %s and opens only once",
    async (preference) => {
      const args = input(preference);
      handleReplyLinkClick(args);
      expect(args.event.preventDefault).toHaveBeenCalledOnce();
      await Promise.resolve();
      expect(args.openClaudeArtifact).toHaveBeenCalledWith(url);
      expect(args.openPreview).not.toHaveBeenCalled();
      expect(args.openSystem).not.toHaveBeenCalled();
    },
  );
  it.each(["app", "system"] as const)("keeps the %s preference on failure", async (preference) => {
    const args = input(preference);
    args.openClaudeArtifact.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("IPC"));
    handleReplyLinkClick(args);
    handleReplyLinkClick(args);
    await Promise.resolve();
    expect(args.openPreview).toHaveBeenCalledTimes(preference === "app" ? 2 : 0);
    expect(args.openSystem).toHaveBeenCalledTimes(preference === "system" ? 2 : 0);
  });
  it("leaves ordinary system anchors, modifiers and prevented clicks alone", () => {
    for (const change of [
      { button: 1 },
      { ctrlKey: true },
      { metaKey: true },
      { altKey: true },
      { shiftKey: true },
      { defaultPrevented: true },
    ]) {
      const args = input("system");
      handleReplyLinkClick({ ...args, event: { ...args.event, ...change } });
      expect(args.event.preventDefault).not.toHaveBeenCalled();
      expect(args.openClaudeArtifact).not.toHaveBeenCalled();
    }
    const args = input("system");
    handleReplyLinkClick({ ...args, url: "https://example.com/" });
    handleReplyLinkClick({ ...args, openClaudeArtifact: undefined });
    expect(args.event.preventDefault).not.toHaveBeenCalled();
    expect(args.openClaudeArtifact).not.toHaveBeenCalled();
  });
});
