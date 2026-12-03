import { EnvironmentId } from "@t3tools/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  environments: [] as { environmentId: string; label: string; serverConfig: null }[],
}));
vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  useEnvironments: () => ({ environments: fixture.environments }),
}));

import {
  ProjectStatusButton,
  resolveRenameCommit,
  shouldShowOpenInPicker,
  ThreadMachineBadge,
} from "./ChatHeader";

describe("ThreadMachineBadge", () => {
  const laptop = { environmentId: "laptop", label: "Laptop", serverConfig: null };
  const desktop = { environmentId: "desktop", label: "Desktop PC", serverConfig: null };
  const render = (environmentId: string) =>
    renderToStaticMarkup(
      createElement(ThreadMachineBadge, { environmentId: EnvironmentId.make(environmentId) }),
    );
  beforeEach(() => {
    fixture.environments = [laptop, desktop];
  });

  it("names the thread's own machine, local or remote", () => {
    expect(render("laptop")).toContain("Laptop</span>");
    expect(render("desktop")).toContain("Desktop PC</span>");
    expect(render("desktop")).not.toContain("Laptop");
  });

  it("stays hidden with one machine or an unknown one", () => {
    expect(render("missing")).toBe("");
    fixture.environments = [laptop];
    expect(render("laptop")).toBe("");
  });
});

describe("shouldShowOpenInPicker", () => {
  const primaryEnvironmentId = EnvironmentId.make("environment-primary");

  it("shows the picker for projects in the primary environment", () => {
    expect(
      shouldShowOpenInPicker({
        activeProjectName: "codething-mvp",
        activeThreadEnvironmentId: primaryEnvironmentId,
        primaryEnvironmentId,
        remoteOpenMode: "local-exec",
      }),
    ).toBe(true);
  });

  it("shows the picker for remote environments in deep-link mode", () => {
    expect(
      shouldShowOpenInPicker({
        activeProjectName: "codething-mvp",
        activeThreadEnvironmentId: EnvironmentId.make("environment-remote"),
        primaryEnvironmentId,
        remoteOpenMode: "remote-links",
      }),
    ).toBe(true);
  });

  it("shows the picker's unavailable state for remote environments without an SSH route", () => {
    expect(
      shouldShowOpenInPicker({
        activeProjectName: "codething-mvp",
        activeThreadEnvironmentId: EnvironmentId.make("environment-remote"),
        primaryEnvironmentId: null,
        remoteOpenMode: "remote-unavailable",
      }),
    ).toBe(true);
  });

  it("hides the picker for non-primary local backends", () => {
    expect(
      shouldShowOpenInPicker({
        activeProjectName: "codething-mvp",
        activeThreadEnvironmentId: EnvironmentId.make("environment-remote"),
        primaryEnvironmentId,
        remoteOpenMode: "local-exec",
      }),
    ).toBe(false);
  });

  it("hides the picker when there is no active project", () => {
    expect(
      shouldShowOpenInPicker({
        activeProjectName: undefined,
        activeThreadEnvironmentId: primaryEnvironmentId,
        primaryEnvironmentId,
        remoteOpenMode: "remote-links",
      }),
    ).toBe(false);
  });
});

describe("resolveRenameCommit", () => {
  it("commits a trimmed changed title", () => {
    expect(resolveRenameCommit({ title: "  New title ", originalTitle: "Old" })).toEqual({
      action: "commit",
      title: "New title",
    });
  });

  it("rejects empty and whitespace-only titles", () => {
    expect(resolveRenameCommit({ title: "   ", originalTitle: "Old" })).toEqual({
      action: "reject-empty",
    });
  });

  it("no-ops when the trimmed title is unchanged", () => {
    expect(resolveRenameCommit({ title: " Old ", originalTitle: "Old" })).toEqual({
      action: "noop",
    });
  });
});

describe("Project Status button", () => {
  const renderStatus = (needsCount: number, stale = false) =>
    renderToStaticMarkup(
      createElement(ProjectStatusButton, {
        needsCount,
        stale,
        open: true,
        onToggle: () => {},
      }),
    );

  it.each([1, 12])("shows a live count of %i on the checklist", (needsCount) => {
    const markup = renderStatus(needsCount);
    expect(markup).toContain(
      `aria-label="Status, ${needsCount} ${needsCount === 1 ? "workstream needs" : "workstreams need"} you"`,
    );
    expect(markup).toContain(`>${needsCount}</span>`);
    expect(markup).toContain('aria-pressed="true"');
  });

  it("uses a dot for a previously positive count while the board is stale", () => {
    const markup = renderStatus(3, true);
    expect(markup).toContain('aria-label="Status, Last known: 3 workstreams need you"');
    expect(markup).toContain("rounded-full bg-primary");
    expect(markup).not.toContain(">3</span>");
  });

  it.each([false, true])("omits the badge when no items need attention (stale: %s)", (stale) => {
    const markup = renderStatus(0, stale);
    expect(markup).toContain('aria-label="Status"');
    expect(markup).not.toContain("rounded-full bg-primary");
  });
});
