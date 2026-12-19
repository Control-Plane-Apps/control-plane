import type { PreviewSessionSnapshot } from "@t3tools/contracts";
import { act, useLayoutEffect } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { RightPanelSurface } from "../rightPanelStore";
import { RightPanelTabs, useRightPanelWidthOptions } from "./RightPanelTabs";

const STORAGE_KEY = "t3code:preview-panel-width:thread-1";
const statusSurface = { id: "status", kind: "status" } as const;
const browserSurface = { id: "browser:tab-1", kind: "preview", resourceId: "tab-1" } as const;
const sessions: Readonly<Record<string, PreviewSessionSnapshot>> = {
  "tab-1": {
    threadId: "thread-1",
    tabId: "tab-1",
    navStatus: { _tag: "Success", url: "https://hometrace.co/", title: "Hometrace | Profile" },
    canGoBack: false,
    canGoForward: false,
    updatedAt: "2026-12-19T00:00:00.000Z",
  },
};

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderPanel(activeSurfaceId: string) {
  return renderToStaticMarkup(
    <RightPanelTabs
      mode="inline"
      widthStorageKey={STORAGE_KEY}
      surfaces={[statusSurface, browserSurface]}
      environmentId={null}
      activeSurfaceId={activeSurfaceId}
      pendingSurfaceIds={new Set()}
      previewSessions={sessions}
      desktopByTabId={{}}
      terminalLabelsById={new Map()}
      onActivate={() => undefined}
      onCloseSurface={() => undefined}
      onCloseOtherSurfaces={() => undefined}
      onCloseSurfacesToRight={() => undefined}
      onCloseAllSurfaces={() => undefined}
      onCopyFilePath={() => undefined}
      onAddBrowser={() => undefined}
      onAddBrowserInProfile={() => undefined}
      onAddTerminal={() => undefined}
      onAddPullRequest={() => undefined}
      onAddPullRequests={() => undefined}
      onAddDiff={() => undefined}
      onAddFiles={() => undefined}
      onAddAgents={() => undefined}
      onAddDevice={() => undefined}
      onAddOverview={() => undefined}
      onAddStatus={() => undefined}
      liveAgentCount={0}
      browserAvailable
      terminalAvailable={false}
      diffAvailable={false}
      filesAvailable={false}
      pullRequestAvailable={false}
      pullRequestsAvailable={false}
      agentsAvailable={false}
      deviceAvailable={false}
      overviewAvailable={false}
      statusAvailable
    >
      <div>content</div>
    </RightPanelTabs>,
  );
}

function panelWidth(html: string): string | undefined {
  return /width:(\d+)px/.exec(html)?.[1];
}

describe("right panel width across tabs", () => {
  it("renders the user's width for Summary and a browser tab alike", () => {
    const stored = new Map([
      [STORAGE_KEY, "520"],
      // Widths the old per-surface keys may have left behind.
      [`${STORAGE_KEY}:status`, "340"],
    ]);
    vi.stubGlobal("window", {
      innerWidth: 1600,
      localStorage: { getItem: (key: string) => stored.get(key) ?? null, setItem() {} },
      addEventListener() {},
      removeEventListener() {},
    });

    const summary = panelWidth(renderPanel(statusSurface.id));
    const browser = panelWidth(renderPanel(browserSurface.id));
    expect(browser).toBe("520");
    expect(summary).toBe(browser);
  });

  it("keeps one storage key and default while switching between Summary and a browser tab", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let options: ReturnType<typeof useRightPanelWidthOptions> | undefined;
    function Harness(props: { storageKey: string; kind: RightPanelSurface["kind"] | undefined }) {
      const next = useRightPanelWidthOptions({
        widthStorageKey: props.storageKey,
        defaultWidth: undefined,
        activeSurfaceKind: props.kind,
      });
      useLayoutEffect(() => {
        options = next;
      });
      return null;
    }

    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(<Harness storageKey={STORAGE_KEY} kind="status" />);
    });
    const opened = options;
    expect(opened).toEqual({ widthStorageKey: STORAGE_KEY, defaultWidth: 340 });

    for (const kind of ["preview", "status", "preview", "diff", "status"] as const) {
      act(() => renderer.update(<Harness storageKey={STORAGE_KEY} kind={kind} />));
      expect(options).toEqual(opened);
    }

    // Another thread's panel seeds from its own first surface.
    act(() => renderer.update(<Harness storageKey="other-thread" kind="preview" />));
    expect(options).toEqual({ widthStorageKey: "other-thread", defaultWidth: undefined });
    act(() => renderer.unmount());
  });
});
