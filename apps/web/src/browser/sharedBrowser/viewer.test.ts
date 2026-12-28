import type { PreviewSessionSnapshot } from "@cp/contracts";
import { sampleTab } from "@cp/shared/testing/browserStream";
import { describe, expect, it } from "vite-plus/test";

import type { SharedBrowserControl } from "./client";
import { connectionText, controlNote, newTabFailedText, otherInControl } from "./controlText";
import { mayHostHere, resolveSharedBrowserMode, type SharedBrowserEnvironments } from "./mode";
import { pageBox, viewportFor } from "./surfaceLayout";
import { sharedBrowserSessions, withoutPages } from "./tabs";

type ModeInput = Parameters<typeof resolveSharedBrowserMode>[0];
const server = (capabilities: Record<string, unknown>) =>
  ({ environment: { capabilities } }) as unknown as ModeInput["serverConfig"];

describe("where a thread's browser is", () => {
  it("stays direct on this machine, whatever its server can do", () => {
    expect(
      resolveSharedBrowserMode({
        isThisMachine: true,
        serverConfig: server({ sharedBrowser: true }),
      }),
    ).toBe("local");
  });

  it("follows what another machine can do", () => {
    const mode = (serverConfig: ModeInput["serverConfig"]) =>
      resolveSharedBrowserMode({ isThisMachine: false, serverConfig });
    expect(mode(server({ sharedBrowser: true }))).toBe("shared");
    expect(mode(server({ serverSelfUpdate: "desktop-managed" }))).toBe("update");
    expect(mode(server({}))).toBe("local");
    expect(mode(null)).toBe("unknown");
  });

  it("never loads a page here while its machine is shared or not known yet", () => {
    const environments = new Map(
      (["local", "update", "shared", "unknown"] as const).map((mode) => [
        mode,
        { mode, machine: "" },
      ]),
    ) as unknown as SharedBrowserEnvironments;
    const hosted = ["local", "update", "shared", "unknown", "never-seen"].filter((id) =>
      mayHostHere(environments, id as never),
    );
    expect(hosted).toEqual(["local", "update", "never-seen"]);
  });
});

describe("tabs from the other machine", () => {
  it("shows what its browser reports and keeps the saved device size", () => {
    const viewport = { _tag: "freeform", width: 800, height: 600 } as const;
    const saved = {
      "tab-1": { viewport, updatedAt: "2026-01-01T00:00:00.000Z" },
      closed: { viewport },
    } as unknown as Record<string, PreviewSessionSnapshot>;
    const sessions = sharedBrowserSessions(
      "thread",
      [
        sampleTab({ tabId: "tab-1", canGoBack: true }),
        sampleTab({ tabId: "blank", url: "about:blank" }),
        sampleTab({ tabId: "failed", loadError: { code: -105, message: "Not found" } }),
        sampleTab({ tabId: "busy", loading: true }),
      ],
      saved,
    );
    expect(Object.keys(sessions)).toEqual(["tab-1", "blank", "failed", "busy"]);
    expect(sessions["tab-1"]).toMatchObject({ viewport, canGoBack: true });
    expect(Object.values(sessions).map(({ navStatus }) => navStatus._tag)).toEqual([
      "Success",
      "Idle",
      "LoadFailed",
      "Loading",
    ]);
  });
});

describe("why a new tab did not open", () => {
  it("follows the connection", () => {
    const text = (connection: Parameters<typeof newTabFailedText>[0]) =>
      newTabFailedText(connection, "Desk");
    expect(text({ kind: "not-running" })).toBe("The browser on Desk is not running.");
    expect(text({ kind: "reconnecting" })).toBe("The browser on Desk did not answer. Try again.");
    expect(text({ kind: "connected" })).toBe("The browser on Desk did not open a tab. Try again.");
    expect(text({ kind: "ended", reason: "too-many-viewers" })).toBe(
      "Too many devices are watching. Close this browser on another device, then try again.",
    );
  });
});

describe("after access ended", () => {
  it("keeps the place of the server's saved tabs without their addresses and titles", () => {
    const navStatus = { _tag: "Success", url: "https://a.test/reset/made-up", title: "Inbox" };
    const saved = { threadId: "thread", tabId: "tab-1", navStatus, canGoBack: true, updatedAt: "" };
    const shown = withoutPages({
      sessions: { "tab-1": saved },
      snapshot: saved,
      activeTabId: "tab-1",
      desktopByTabId: { "tab-1": {} },
      recentlySeenUrls: ["https://a.test/reset/made-up"],
    } as never);
    expect(Object.keys(shown.sessions)).toEqual(["tab-1"]);
    expect(shown.snapshot?.navStatus).toEqual({ _tag: "Idle" });
    expect(JSON.stringify(shown)).not.toMatch(/made-up|Inbox/);
  });
});

describe("page on screen", () => {
  const panel = { width: 400, height: 800 };

  it("scales another device's page down to fit, never up", () => {
    expect(pageBox(panel, { width: 800, height: 800 }, false)).toMatchObject({
      x: 0,
      y: 200,
      width: 400,
      height: 400,
    });
    expect(pageBox(panel, { width: 200, height: 200 }, false)).toMatchObject({
      x: 100,
      width: 200,
    });
    expect(pageBox(panel, panel, true).fillsPanel).toBe(true);
  });

  it("asks for the panel's size or the picked device size, inside the limits", () => {
    const fill = { _tag: "fill" } as const;
    expect(viewportFor({ width: 0, height: 10 }, fill, 1, 2)).toBeNull();
    expect(viewportFor({ width: 9000, height: 800.4 }, fill, 1, 9)).toEqual({
      width: 3840,
      height: 800,
      scale: 4,
    });
    const phone = { _tag: "freeform", width: 390, height: 844 } as const;
    expect(viewportFor(panel, phone, 0.5, 2)).toEqual({ width: 390, height: 844, scale: 1 });
  });
});

describe("who has control", () => {
  const control = (changes: Partial<SharedBrowserControl>): SharedBrowserControl => ({
    controller: { kind: "nobody" },
    watchers: [],
    takeover: "input",
    agent: "idle",
    hold: "none",
    holdEndsAt: null,
    ...changes,
  });
  const me = { kind: "viewer", viewerId: "me", label: "Laptop" } as const;
  const phone = { kind: "viewer", viewerId: "phone", label: "Phone" } as const;

  it("names the device or machine in control and offers to take over", () => {
    expect(otherInControl(control({ controller: me }), "me", "Desk")).toBeNull();
    expect(controlNote(control({ controller: phone }), "me", "Desk")).toEqual({
      text: "Phone has control",
      action: "take-control",
    });
    expect(controlNote(control({ controller: { kind: "owner" } }), "me", "Desk")?.text).toBe(
      "Desk has control",
    );
  });

  it("offers to let the agent go on only to whoever is in control", () => {
    const action = (controller: SharedBrowserControl["controller"]) =>
      controlNote(control({ controller, agent: "waiting" }), "me", "Desk")?.action;
    expect(action(me)).toBe("let-agent-continue");
    expect(action(phone)).toBe("take-control");
    expect(action({ kind: "nobody" })).toBeNull();
  });

  it("says nothing while this is the only window looking", () => {
    expect(controlNote(control({ controller: me }), "me", "Desk")).toBeNull();
  });

  it("keeps the last picture while reconnecting, and never after access ended", () => {
    expect(connectionText({ kind: "reconnecting" }, "Desk", true)).toBeNull();
    expect(connectionText({ kind: "reconnecting" }, "Desk", false)?.busy).toBe(true);
    expect(connectionText({ kind: "ended", reason: "revoked" }, "Desk", true)?.heading).toBe(
      "Access ended",
    );
  });
});
