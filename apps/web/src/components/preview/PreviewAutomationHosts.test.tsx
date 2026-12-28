import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ThreadId,
  type ClientSettings,
  type PreviewAutomationResponse,
  type PreviewAutomationStreamEvent,
  type PreviewListResult,
  type PreviewOpenInput,
  type PreviewSessionSnapshot,
} from "@cp/contracts";
import type { AtomCommandResult } from "@cp/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/unstable/reactivity";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  agentBrowserViewportApplies,
  readAgentBrowserViewport,
  setAgentBrowserViewport,
  setBrowserViewportShownInPanel,
} from "~/browser/agentBrowserViewport";
import { useWaitingAgents } from "~/browser/waitingAgents";
import { useBrowserSurfaceStore } from "~/browser/browserSurfaceStore";
import { browserViewportSettingKey } from "~/browser/browserViewportLayout";
import { previewRuntimeTabId } from "~/browser/previewRuntimeTabId";
import { __resetClientSettingsPersistenceForTests } from "~/hooks/useSettings";
import {
  applyPreviewServerSnapshot,
  readThreadPreviewState,
  reconcilePreviewServerSessions,
  resetPreviewStateForTests,
  applyPreviewDesktopState,
} from "~/previewStateStore";
import { appAtomRegistry, AppAtomRegistryProvider } from "~/rpc/atomRegistry";

import { PreviewAutomationHosts } from "./PreviewAutomationHosts";

const mocks = vi.hoisted(() => ({
  getClientSettings: vi.fn<() => Promise<ClientSettings | null>>(),
  setClientSettings: vi.fn(),
  open: vi.fn(async (_target: { environmentId: EnvironmentId; input: PreviewOpenInput }) =>
    AsyncResult.success(snapshot),
  ),
  list: vi.fn(async () => AsyncResult.success(emptyList as PreviewListResult)),
  resize: vi.fn(),
  respond:
    vi.fn<
      (target: { environmentId: EnvironmentId; input: PreviewAutomationResponse }) => Promise<void>
    >(),
  focus: vi.fn<() => Promise<AtomCommandResult<void, Error>>>(),
  bridgeStatus: vi.fn(async () => ({ available: true })),
  bridgeNavigate: vi.fn(async () => undefined),
  bridgeAwaitTurn: vi.fn<
    (tabId: string, input: { operation: string; timeoutMs: number }) => Promise<void>
  >(async () => undefined),
}));

vi.mock("~/localApi", () => ({
  ensureLocalApi: () => ({ persistence: mocks }),
}));
vi.mock("~/env", () => ({ isElectron: true }));
vi.mock("~/state/environments", () => ({
  useEnvironments: () => ({ environments: [{ environmentId }] }),
}));
vi.mock("~/state/preview", () => ({
  previewEnvironment: {
    automationRequests: () => requestsAtom,
    list: () => listAtom,
    open: mocks.open,
    resize: mocks.resize,
    respondToAutomation: mocks.respond,
    focusAutomationHost: mocks.focus,
  },
}));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => command,
}));
vi.mock("~/state/use-atom-query-runner", () => ({
  useAtomQueryRunner: () => mocks.list,
}));
vi.mock("./previewBridge", () => ({
  previewBridge: {
    navigate: mocks.bridgeNavigate,
    automation: {
      status: mocks.bridgeStatus,
      awaitTurn: mocks.bridgeAwaitTurn,
    },
  },
}));

const environmentId = EnvironmentId.make("automation-environment");
const threadId = ThreadId.make("automation-thread");
const threadRef = { environmentId, threadId };
const viewport = { _tag: "freeform", width: 1440, height: 900 } as const;
const savedSettings: ClientSettings = {
  ...DEFAULT_CLIENT_SETTINGS,
  browserDefaultViewport: viewport,
  browserDefaultProfileId: "work",
  browserProfiles: [{ id: "work", name: "Work", kind: "persistent" }],
};
const snapshot: PreviewSessionSnapshot = {
  threadId,
  tabId: "automation-tab",
  navStatus: { _tag: "Idle" },
  canGoBack: false,
  canGoForward: false,
  viewport,
  profileId: "work",
  updatedAt: "2026-09-05T00:00:00.000Z",
};
const emptyList = { sessions: [], serverEpoch: "test-server", revision: 0 };
const listAtom = Atom.make(AsyncResult.success(emptyList));
const requestsAtom = Atom.make<AsyncResult.AsyncResult<PreviewAutomationStreamEvent, Error>>(
  AsyncResult.initial(false),
);
const requestEvent: PreviewAutomationStreamEvent = {
  type: "request",
  connectionId: "automation-connection",
  request: {
    requestId: "open-request",
    threadId,
    operation: "open",
    input: { open: false, reuseExistingTab: false },
    timeoutMs: 15_000,
  },
};

function deferred<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

let renderer: ReactTestRenderer | null = null;

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.getClientSettings.mockReset().mockResolvedValue(savedSettings);
  mocks.respond.mockReset();
  mocks.focus.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  __resetClientSettingsPersistenceForTests();
  resetPreviewStateForTests();
  useBrowserSurfaceStore.setState({ byTabId: {} });
  appAtomRegistry.set(requestsAtom, AsyncResult.initial(false));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal(
    "document",
    Object.assign(new EventTarget(), {
      hasFocus: () => false,
      visibilityState: "visible",
      querySelectorAll: () => [],
    }),
  );
  await act(() => {
    renderer = create(
      <AppAtomRegistryProvider>
        <PreviewAutomationHosts />
      </AppAtomRegistryProvider>,
    );
  });
});

afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = null;
  resetPreviewStateForTests();
  __resetClientSettingsPersistenceForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("PreviewAutomationHosts open", () => {
  it("waits for saved settings before opening a tab with the configured profile and viewport", async () => {
    const readStarted = deferred<void>();
    const read = deferred<ClientSettings>();
    const response = deferred<PreviewAutomationResponse>();
    mocks.getClientSettings.mockImplementationOnce(() => {
      readStarted.resolve();
      return read.promise;
    });
    mocks.respond.mockImplementationOnce(async ({ input }) => response.resolve(input));

    await act(async () => {
      appAtomRegistry.set(requestsAtom, AsyncResult.success(requestEvent));
      await readStarted.promise;
    });
    expect(mocks.open).not.toHaveBeenCalled();

    await act(async () => {
      read.resolve(savedSettings);
      await response.promise;
    });

    expect(mocks.open).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: { threadId, viewport, profileId: "work" },
    });
    expect(mocks.getClientSettings).toHaveBeenCalledOnce();
    await expect(response.promise).resolves.toMatchObject({
      requestId: "open-request",
      ok: true,
      result: { available: false, tabId: snapshot.tabId },
    });
    expect(readThreadPreviewState(threadRef).snapshot).toEqual(snapshot);
    expect(mocks.setClientSettings).not.toHaveBeenCalled();
  });

  it("leaves an agent-opened tab in fill so it fills the panel when the user opens it", async () => {
    const fillSnapshot: PreviewSessionSnapshot = { ...snapshot, viewport: { _tag: "fill" } };
    mocks.getClientSettings.mockResolvedValue({
      ...savedSettings,
      browserDefaultViewport: { _tag: "fill" },
    });
    mocks.open.mockResolvedValueOnce(AsyncResult.success(fillSnapshot));
    const response = deferred<PreviewAutomationResponse>();
    mocks.respond.mockImplementationOnce(async ({ input }) => response.resolve(input));

    await act(async () => {
      appAtomRegistry.set(requestsAtom, AsyncResult.success(requestEvent));
      await response.promise;
    });

    await expect(response.promise).resolves.toMatchObject({ ok: true });
    expect(mocks.open).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: { threadId, viewport: { _tag: "fill" }, profileId: "work" },
    });
    // No 1280 x 800 resize: hidden tabs get that size from the webview host
    // without it ever becoming the tab's saved size.
    expect(mocks.resize).not.toHaveBeenCalled();
    expect(readThreadPreviewState(threadRef).snapshot?.viewport).toEqual({ _tag: "fill" });
  });

  it("reports a settings read failure without opening a tab", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.getClientSettings.mockRejectedValueOnce(new Error("Settings read failed"));
    const response = deferred<PreviewAutomationResponse>();
    mocks.respond.mockImplementationOnce(async ({ input }) => response.resolve(input));

    await act(async () => {
      appAtomRegistry.set(requestsAtom, AsyncResult.success(requestEvent));
      await response.promise;
    });

    await expect(response.promise).resolves.toMatchObject({
      requestId: "open-request",
      ok: false,
      error: { _tag: "PreviewAutomationExecutionError" },
    });
    expect(mocks.getClientSettings).toHaveBeenCalledOnce();
    expect(mocks.open).not.toHaveBeenCalled();
    expect(readThreadPreviewState(threadRef).snapshot).toBeNull();
    expect(mocks.setClientSettings).not.toHaveBeenCalled();
  });
});

describe("PreviewAutomationHosts navigation", () => {
  it("lets the desktop app check for a person when an agent goes to another page", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const list: PreviewListResult = {
      ...emptyList,
      sessions: [
        {
          ...snapshot,
          navStatus: { _tag: "Success", url: "https://a.example.test/", title: "Made up" },
        },
      ],
    };
    mocks.list.mockResolvedValueOnce(AsyncResult.success(list));
    reconcilePreviewServerSessions(threadRef, list);
    applyPreviewDesktopState(threadRef, snapshot.tabId, {
      hasWebContents: true,
      canGoBack: false,
      canGoForward: false,
      loading: false,
      zoomFactor: 1,
      pictureInPicture: false,
      colorScheme: "system",
      audioMuted: false,
      audible: false,
      controller: "none",
      favicon: null,
    });
    const runtimeTabId = previewRuntimeTabId(threadRef, emptyList.serverEpoch, snapshot.tabId);
    const webview = {
      getAttribute: () => runtimeTabId,
      closest: () => ({ getAttribute: () => "active" }),
    };
    Object.assign(document, { querySelectorAll: () => [webview] });
    const response = deferred<PreviewAutomationResponse>();
    mocks.respond.mockImplementationOnce(async ({ input }) => response.resolve(input));
    mocks.bridgeNavigate.mockRejectedValueOnce(new Error("A person is using this tab."));
    await act(async () => {
      appAtomRegistry.set(
        requestsAtom,
        AsyncResult.success({
          ...requestEvent,
          request: {
            ...requestEvent.request,
            input: { open: false, url: "https://b.example.test/" },
          },
        }),
      );
      await response.promise;
    });
    expect(mocks.bridgeNavigate).toHaveBeenCalledExactlyOnceWith(
      runtimeTabId,
      "https://b.example.test/",
      { byAgent: true },
    );
    await expect(response.promise).resolves.toMatchObject({ ok: false });
  });
});

describe("PreviewAutomationHosts ownership", () => {
  it("reports only local live tabs and removes ownership when their web contents close", async () => {
    await act(() => {
      appAtomRegistry.set(
        requestsAtom,
        AsyncResult.success({ type: "connected", connectionId: "automation-connection" }),
      );
      applyPreviewServerSnapshot(threadRef, snapshot);
    });
    expect(mocks.focus).toHaveBeenLastCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ liveTabs: [] }) }),
    );
    const overlay = {
      hasWebContents: true,
      canGoBack: false,
      canGoForward: false,
      loading: false,
      zoomFactor: 1,
      pictureInPicture: false,
      colorScheme: "system" as const,
      audioMuted: false,
      audible: false,
      controller: "none" as const,
      favicon: null,
    };
    await act(() => applyPreviewDesktopState(threadRef, snapshot.tabId, overlay));
    expect(mocks.focus).toHaveBeenLastCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          liveTabs: [{ threadId, tabId: snapshot.tabId, visible: false }],
        }),
      }),
    );
    const reportCount = mocks.focus.mock.calls.length;
    await act(() =>
      applyPreviewDesktopState(threadRef, snapshot.tabId, { ...overlay, loading: true }),
    );
    expect(mocks.focus).toHaveBeenCalledTimes(reportCount);
    const runtimeTabId = previewRuntimeTabId(threadRef, null, snapshot.tabId);
    const owner = Symbol();
    await act(() => {
      useBrowserSurfaceStore.getState().claim(runtimeTabId, owner, false);
      useBrowserSurfaceStore
        .getState()
        .present(runtimeTabId, owner, { x: 0, y: 0, width: 800, height: 600 }, true, 0, 1);
    });
    expect(mocks.focus).toHaveBeenLastCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          liveTabs: [{ threadId, tabId: snapshot.tabId, visible: true }],
        }),
      }),
    );
    for (const visibilityState of ["hidden", "visible"]) {
      await act(() => {
        Object.assign(document, { visibilityState });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(mocks.focus).toHaveBeenLastCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({
            focused: false,
            liveTabs: [{ threadId, tabId: snapshot.tabId, visible: visibilityState === "visible" }],
          }),
        }),
      );
    }
    await act(() => {
      appAtomRegistry.set(
        requestsAtom,
        AsyncResult.success({ type: "connected", connectionId: "reconnected" }),
      );
    });
    expect(mocks.focus).toHaveBeenLastCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          connectionId: "reconnected",
          liveTabs: [{ threadId, tabId: snapshot.tabId, visible: true }],
        }),
      }),
    );
    await act(() =>
      applyPreviewDesktopState(threadRef, snapshot.tabId, { ...overlay, hasWebContents: false }),
    );
    expect(mocks.focus).toHaveBeenLastCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ liveTabs: [] }) }),
    );
  });

  it.each([false, true])(
    "retries failed reports without clearing newer connection reports (reconnect: %s)",
    async (reconnect) => {
      const report = deferred<Awaited<ReturnType<typeof mocks.focus>>>();
      mocks.focus.mockReturnValueOnce(report.promise);
      await act(() => {
        appAtomRegistry.set(
          requestsAtom,
          AsyncResult.success({ type: "connected", connectionId: "first" }),
        );
      });
      if (reconnect) {
        await act(() => {
          appAtomRegistry.set(
            requestsAtom,
            AsyncResult.success({ type: "connected", connectionId: "second" }),
          );
        });
      }
      await act(async () => {
        report.resolve(AsyncResult.failure(Cause.fail(new Error("Focus report failed"))));
        await report.promise;
      });
      expect(mocks.focus).toHaveBeenCalledTimes(reconnect ? 2 : 1);
      await act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(mocks.focus).toHaveBeenCalledTimes(2);
      expect(mocks.focus).toHaveBeenLastCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({ connectionId: reconnect ? "second" : "first" }),
        }),
      );
    },
  );

  it("does not claim an available runtime from a server snapshot alone", async () => {
    const response = deferred<PreviewAutomationResponse>();
    mocks.respond.mockImplementationOnce(async ({ input }) => response.resolve(input));
    await act(async () => {
      applyPreviewServerSnapshot(threadRef, snapshot);
      appAtomRegistry.set(
        requestsAtom,
        AsyncResult.success({
          ...requestEvent,
          request: {
            ...requestEvent.request,
            operation: "status",
            tabId: snapshot.tabId,
            input: {},
          },
        }),
      );
      await response.promise;
    });
    await expect(response.promise).resolves.toMatchObject({
      ok: true,
      result: { available: false, tabId: snapshot.tabId },
    });
  });
});

describe("PreviewAutomationHosts resize", () => {
  const runtimeTabId = previewRuntimeTabId(threadRef, null, snapshot.tabId);
  const panelSize = { width: 1000, height: 700 };
  const agentSize = { _tag: "freeform", width: 390, height: 844 } as const;
  const overlay = {
    hasWebContents: true,
    canGoBack: false,
    canGoForward: false,
    loading: false,
    zoomFactor: 1,
    pictureInPicture: false,
    colorScheme: "system" as const,
    audioMuted: false,
    audible: false,
    controller: "none" as const,
    favicon: null,
  };

  // Stands in for HostedBrowserWebview: renders the agent's size only when it applies.
  const renderedSetting = () =>
    (agentBrowserViewportApplies(runtimeTabId) ? readAgentBrowserViewport(runtimeTabId) : null) ??
    readThreadPreviewState(threadRef).snapshot?.viewport ?? { _tag: "fill" as const };
  const renderedSize = () => {
    const setting = renderedSetting();
    return setting._tag === "fill" ? panelSize : { width: setting.width, height: setting.height };
  };
  const webview = {
    getAttribute: (name: string) => {
      if (name === "data-preview-tab") return runtimeTabId;
      if (name === "data-preview-viewport-key") return browserViewportSettingKey(renderedSetting());
      if (name === "data-preview-css-width") return String(renderedSize().width);
      if (name === "data-preview-css-height") return String(renderedSize().height);
      return null;
    },
    closest: () => ({ getAttribute: () => "active" }),
    executeJavaScript: async () => renderedSize(),
  };

  const resizeRequest = (requestId: string): PreviewAutomationStreamEvent => ({
    type: "request",
    connectionId: "automation-connection",
    request: {
      requestId,
      threadId,
      tabId: snapshot.tabId,
      operation: "resize",
      input: { mode: "freeform", width: agentSize.width, height: agentSize.height },
      timeoutMs: 2_000,
    },
  });

  const runResize = async (requestId: string) => {
    const response = deferred<PreviewAutomationResponse>();
    mocks.respond.mockImplementationOnce(async ({ input }) => response.resolve(input));
    await act(async () => {
      appAtomRegistry.set(requestsAtom, AsyncResult.success(resizeRequest(requestId)));
      await response.promise;
    });
    return await response.promise;
  };

  beforeEach(async () => {
    Object.assign(document, { querySelectorAll: () => [webview] });
    vi.stubGlobal("window", {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      setTimeout: (callback: () => void, ms: number) => setTimeout(callback, ms),
    });
    await act(() => {
      applyPreviewServerSnapshot(threadRef, snapshot);
      applyPreviewDesktopState(threadRef, snapshot.tabId, overlay);
    });
  });

  afterEach(() => {
    setBrowserViewportShownInPanel(runtimeTabId, false);
    setAgentBrowserViewport(runtimeTabId, null);
  });

  it("renders a hidden tab at the agent's size without saving it as the tab's size", async () => {
    const response = await runResize("resize-hidden");

    expect(response).toMatchObject({
      ok: true,
      result: { tabId: snapshot.tabId, setting: agentSize, viewport: { width: 390, height: 844 } },
    });
    expect(mocks.resize).not.toHaveBeenCalled();
    expect(readThreadPreviewState(threadRef).snapshot?.viewport).toEqual(viewport);
    expect(readAgentBrowserViewport(runtimeTabId)).toEqual(agentSize);
  });

  it("keeps the user's size on a tab shown in the panel and reports that size", async () => {
    setBrowserViewportShownInPanel(runtimeTabId, true);

    const response = await runResize("resize-visible");

    expect(response).toMatchObject({
      ok: true,
      result: { setting: agentSize, viewport: { width: 1440, height: 900 } },
    });
    expect(mocks.resize).not.toHaveBeenCalled();
    expect(readThreadPreviewState(threadRef).snapshot?.viewport).toEqual(viewport);

    // Once the user hides the tab, the agent's size takes over.
    setBrowserViewportShownInPanel(runtimeTabId, false);
    expect(agentBrowserViewportApplies(runtimeTabId)).toBe(true);
  });

  it("leaves the tab alone and passes on why while a person is using it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const waitingTabs = () => useWaitingAgents.getState().countByTabId;
    let duringWait = {};
    mocks.bridgeAwaitTurn.mockImplementationOnce(async () => {
      duringWait = waitingTabs();
      throw new Error("A person is using the browser, so nothing was done (resize).");
    });

    const response = await runResize("resize-held");

    expect(mocks.bridgeAwaitTurn).toHaveBeenCalledExactlyOnceWith(runtimeTabId, {
      operation: "resize",
      timeoutMs: expect.any(Number),
    });
    const waited = mocks.bridgeAwaitTurn.mock.calls[0]![1].timeoutMs;
    expect(waited).toBeGreaterThan(0);
    expect(waited).toBeLessThan(2_000);
    expect(duringWait).toEqual({ [runtimeTabId]: 1 });
    expect(waitingTabs()).toEqual({});
    expect(response).toMatchObject({ ok: false });
    expect(JSON.stringify(response)).toContain("nothing was done");
    expect(readAgentBrowserViewport(runtimeTabId)).toBeNull();
  });
});
