import type { DesktopUpdateState } from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { useDesktopUpdateState } from "../../state/desktopUpdate";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  SidebarUpdatePill,
  handleSidebarUpdateReleaseNotesPopoverOpenChange,
  openSidebarUpdateReleaseNotesPopoverOnForwardTab,
  shouldUseSidebarUpdateReleaseNotesPopover,
} from "./SidebarUpdatePill";

const nightlyState: DesktopUpdateState = {
  enabled: true,
  status: "available",
  channel: "nightly",
  currentVersion: "0.0.35",
  hostArch: "arm64",
  appArch: "arm64",
  runningUnderArm64Translation: false,
  availableVersion: "0.0.36-nightly.3",
  downloadedVersion: null,
  releaseNotes: [{ version: "0.0.36-nightly.3", items: ["Newest change"], totalItems: 1 }],
  omittedReleaseCount: 0,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
};

vi.mock("../../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../env")>()),
  isElectron: true,
}));
vi.mock("../../state/desktopUpdate", () => ({ useDesktopUpdateState: vi.fn() }));

describe("sidebar update item", () => {
  it.each(["idle", "checking", "up-to-date"] as const)("leaves no menu item when %s", (status) => {
    vi.mocked(useDesktopUpdateState).mockReturnValue({
      ...nightlyState,
      status,
      availableVersion: null,
    });
    expect(renderToStaticMarkup(<SidebarUpdatePill />)).toBe("");
  });

  it("renders an available update as a normal left-aligned menu item", () => {
    vi.mocked(useDesktopUpdateState).mockReturnValue({ ...nightlyState, channel: "latest" });
    const html = renderToStaticMarkup(<SidebarUpdatePill />);
    expect(html).toContain("ready to download");
    expect(html).not.toContain("ml-auto");
  });
});

describe("sidebar update release notes popover", () => {
  it("uses the popover only for nightly updates with release notes", () => {
    expect(shouldUseSidebarUpdateReleaseNotesPopover(nightlyState)).toBe(true);
    expect(
      shouldUseSidebarUpdateReleaseNotesPopover({
        ...nightlyState,
        channel: "latest",
      }),
    ).toBe(false);
    expect(
      shouldUseSidebarUpdateReleaseNotesPopover({
        ...nightlyState,
        releaseNotes: [],
      }),
    ).toBe(false);
  });

  it("cancels trigger presses without canceling other open reasons", () => {
    const cancelTriggerPress = vi.fn();
    const cancelHover = vi.fn();

    handleSidebarUpdateReleaseNotesPopoverOpenChange(true, {
      reason: "trigger-press",
      cancel: cancelTriggerPress,
    });
    handleSidebarUpdateReleaseNotesPopoverOpenChange(true, {
      reason: "trigger-hover",
      cancel: cancelHover,
    });

    expect(cancelTriggerPress).toHaveBeenCalledOnce();
    expect(cancelHover).not.toHaveBeenCalled();
  });

  it("promotes forward Tab without preventing native navigation", () => {
    const open = vi.fn();
    const preventDefault = vi.fn();
    const event = { key: "Tab", shiftKey: false, preventDefault };

    openSidebarUpdateReleaseNotesPopoverOnForwardTab(event, { open }, "nightly-release-notes");

    expect(open).toHaveBeenCalledWith("nightly-release-notes");
    expect(preventDefault).not.toHaveBeenCalled();
  });

  it("does not promote backward Tab", () => {
    const open = vi.fn();

    openSidebarUpdateReleaseNotesPopoverOnForwardTab(
      { key: "Tab", shiftKey: true },
      { open },
      "nightly-release-notes",
    );

    expect(open).not.toHaveBeenCalled();
  });
});
