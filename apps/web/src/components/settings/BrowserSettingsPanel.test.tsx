import { DEFAULT_CLIENT_SETTINGS, DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, StrictMode, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { listBrowserImportSources } = vi.hoisted(() => ({
  listBrowserImportSources: vi.fn().mockResolvedValue([]),
}));

vi.mock("../preview/previewBridge", () => ({
  previewBridge: { listBrowserImportSources },
}));
vi.mock("../../env", () => ({ isElectron: true }));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: [], isReady: true }),
  usePrimaryEnvironment: () => null,
}));
vi.mock("../../hooks/useSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../hooks/useSettings")>()),
  PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE: "Connect to an environment",
  useClientSettings: (selector?: (settings: typeof DEFAULT_CLIENT_SETTINGS) => unknown) =>
    selector ? selector(DEFAULT_CLIENT_SETTINGS) : DEFAULT_CLIENT_SETTINGS,
  useClientSettingsHydrated: () => true,
  usePrimarySettingsAvailable: () => true,
  usePrimarySettings: () => DEFAULT_UNIFIED_SETTINGS,
  useUpdatePrimarySettings: () => vi.fn(),
}));
vi.mock("./settingsLayout", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./settingsLayout")>()),
  SettingsPageContainer: ({ children }: { children: ReactNode }) => children,
}));

import { BrowserSettingsPanel } from "./BrowserSettingsPanel";
import { downloadsFolderLabel } from "./BrowserSettingsRows";

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  listBrowserImportSources.mockClear();
});

afterEach(async () => {
  await act(() => renderer?.unmount());
  vi.unstubAllGlobals();
});

async function openSettings(initialEntry = "/") {
  const router = createRouter({
    routeTree: createRootRoute({ component: BrowserSettingsPanel }),
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
  });
  await router.load();
  await act(() => {
    renderer = create(
      <StrictMode>
        <RouterProvider router={router} />
      </StrictMode>,
    );
  });
}

function rowTitles(): string[] {
  return renderer!.root.findAll((node) => node.type === "h3").map((node) => node.children.join(""));
}

describe("BrowserSettingsPanel", () => {
  it("shows the board's rows, with the preview defaults folded under Advanced", async () => {
    await openSettings();
    expect(rowTitles()).toEqual([
      "Bring over from Chrome",
      "Open links from chats in",
      "Search with",
      "Search suggestions",
      "Profile",
      "Save downloads to",
    ]);
  });

  it("does not scan browser files when entering or revisiting the page", async () => {
    await openSettings();
    expect(listBrowserImportSources).not.toHaveBeenCalled();

    await act(() => renderer?.unmount());
    await openSettings();
    expect(listBrowserImportSources).not.toHaveBeenCalled();
  });

  it("opens Advanced when a search jump targets a folded row", async () => {
    await openSettings("/#browser-default-zoom");
    expect(rowTitles()).toContain("Default browser zoom");
    expect(rowTitles()).toContain("Browser profiles");
  });
});

describe("downloadsFolderLabel", () => {
  it("names the system folder and the last segment of a chosen one", () => {
    expect(downloadsFolderLabel(null)).toBe("Downloads");
    expect(downloadsFolderLabel("/Users/me/Desktop/")).toBe("Desktop");
    expect(downloadsFolderLabel("C:\\Users\\me\\Files")).toBe("Files");
  });
});
