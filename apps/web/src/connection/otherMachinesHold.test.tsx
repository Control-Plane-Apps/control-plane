// @vitest-environment jsdom
import { EnvironmentId, ORCHESTRATION_PROTOCOL_VERSION, ProjectId, ThreadId } from "@cp/contracts";
import { RegistryContext } from "@effect/atom-react";
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const chat = vi.hoisted(() => ({
  navigate: vi.fn(),
  opened: vi.fn(),
}));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<object>()),
  useNavigate: () => chat.navigate,
}));
vi.mock("../components/ui/sidebar", () => ({
  SidebarInset: (props: { children?: React.ReactNode }) => <main>{props.children}</main>,
}));
// The composer, its queue and its retries all live in this component.
vi.mock("../components/ChatView", () => ({
  default: (props: { environmentId: string; threadId: string }) => {
    const { environmentId, threadId } = props;
    useEffect(() => void chat.opened(environmentId, threadId), [environmentId, threadId]);
    return <p>chat</p>;
  },
}));

const MAIN = EnvironmentId.make("environment-main");
const OTHER = EnvironmentId.make("environment-other");
const OTHER_URL = "http://other.test:3773/";
const SECOND = EnvironmentId.make("environment-second");
const SECOND_URL = "http://second.test:3774/";

type Answer = () => Promise<Response>;
interface MainServer {
  session: Answer;
  descriptor: Answer;
}

const json = (body: unknown, status = 200) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  );
const descriptor = (environmentId: string) => ({
  environmentId,
  label: environmentId,
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.1",
  orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
  capabilities: { repositoryIdentity: true },
});
const AUTH = {
  policy: "loopback-browser",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["browser-session-cookie"],
  sessionCookieName: "t3_session",
};
const silent: Answer = () => new Promise(() => {});
const unreachable: Answer = () => Promise.reject(new TypeError("Failed to fetch"));
const signedIn: Answer = () =>
  json({
    authenticated: true,
    auth: AUTH,
    sessionMethod: "browser-session-cookie",
    expiresAt: "2099-01-01T00:00:00.000Z",
  });
const signedOut: Answer = () => json({ authenticated: false, auth: AUTH });
const revoked: Answer = () =>
  json({ _tag: "EnvironmentAuthInvalidError", message: "revoked", reason: "revoked" }, 401);
const identified: Answer = () => json(descriptor(MAIN));

/** Only what the connection storage uses. */
function memoryIndexedDb(stores: Map<string, Map<IDBValidKey, unknown>>) {
  const fire = (target: EventTarget, type: string) =>
    queueMicrotask(() => target.dispatchEvent(new Event(type)));
  const request = (result: unknown) => {
    const target = Object.assign(new EventTarget(), { result, error: null });
    fire(target, "success");
    return target;
  };
  const store = (name: string) => {
    if (!stores.has(name)) stores.set(name, new Map());
    return stores.get(name)!;
  };
  const database = {
    objectStoreNames: { contains: () => true },
    close: () => {},
    transaction: () => {
      const transaction = Object.assign(new EventTarget(), {
        error: null,
        objectStore: (name: string) => ({
          get: (key: IDBValidKey) => request(store(name).get(key)),
          put: (value: unknown, key: IDBValidKey) => {
            store(name).set(key, value);
            return request(key);
          },
          delete: (key: IDBValidKey) => {
            store(name).delete(key);
            return request(undefined);
          },
          openCursor: () => request(null),
        }),
      });
      queueMicrotask(() => fire(transaction, "complete"));
      return transaction;
    },
  };
  return { open: () => request(database) };
}

/** Loads the app's real startup check and connections, as one page would. */
async function openPage(
  main: MainServer,
  options: { readonly fromSaved?: boolean; readonly desktop?: boolean } = {},
) {
  const requests: string[] = [];
  const secondRequests: string[] = [];
  const sockets: string[] = [];
  const stores = new Map([
    [
      "catalog",
      new Map<IDBValidKey, unknown>([
        [
          "document",
          JSON.stringify({
            schemaVersion: 1,
            targets: [
              {
                _tag: "BearerConnectionTarget",
                environmentId: OTHER,
                label: "Other",
                connectionId: "other-connection",
              },
            ],
            profiles: [
              {
                _tag: "BearerConnectionProfile",
                connectionId: "other-connection",
                environmentId: OTHER,
                label: "Other",
                httpBaseUrl: OTHER_URL,
                wsBaseUrl: "ws://other.test:3773/",
              },
            ],
            credentials: [
              {
                connectionId: "other-connection",
                credential: { _tag: "BearerConnectionCredential", token: "saved-token" },
              },
            ],
            remoteDpopTokens: [],
            disabledEnvironmentIds: [],
          }),
        ],
      ]),
    ],
  ]);
  const catalogBefore = stores.get("catalog")!.get("document");
  vi.stubGlobal("indexedDB", memoryIndexedDb(stores));
  const bootstrap = (id: string, httpBaseUrl: string) => ({
    id,
    label: id,
    httpBaseUrl,
    wsBaseUrl: httpBaseUrl.replace("http", "ws"),
    bootstrapToken: "app-token",
  });
  vi.stubGlobal(
    "desktopBridge",
    options.desktop === true
      ? {
          getLocalEnvironmentBootstraps: () => [
            bootstrap("primary", "http://127.0.0.1:3773/"),
            bootstrap("wsl:Linux", SECOND_URL),
          ],
          getLocalEnvironmentBearerToken: () => Promise.resolve("main-token"),
        }
      : undefined,
  );
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (url.host === new URL(SECOND_URL).host) {
      secondRequests.push(url.pathname);
      if (url.pathname === "/.well-known/t3/environment") return json(descriptor(SECOND));
      return url.pathname === "/oauth/token"
        ? json({
            access_token: "second-token",
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "Bearer",
            expires_in: 3_600,
            scope: "orchestration:read",
          })
        : json({ ticket: "ticket", expiresAt: "2099-01-01T00:00:00.000Z" });
    }
    if (url.host === new URL(OTHER_URL).host) {
      requests.push(url.pathname);
      return url.pathname === "/.well-known/t3/environment"
        ? json(descriptor(OTHER))
        : json({ ticket: "ticket", expiresAt: "2099-01-01T00:00:00.000Z" });
    }
    if (url.pathname === "/api/auth/session") return main.session();
    // The desktop app also offers its own credential after a "not signed in".
    if (url.pathname === "/api/auth/browser-session") return revoked();
    if (url.pathname === "/.well-known/t3/environment") return main.descriptor();
    return silent();
  });
  vi.stubGlobal(
    "WebSocket",
    class extends EventTarget {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;
      readonly readyState = 0;
      constructor(url: string | URL) {
        super();
        if (String(url).includes("other.test")) sockets.push(String(url));
        if (String(url).includes("second.test")) secondRequests.push("socket");
      }
      send() {}
      close() {}
    },
  );

  const { signInMark } = await import("../environments/primary/signInMark");
  const { rememberPrimary } = await import("../environments/primary/rememberedPrimary");
  const { beginFromSavedContent, primaryStartup, primaryStartupAtom } =
    await import("../environments/primary/primaryStartup");
  const { appAtomRegistry } = await import("../rpc/atomRegistry");
  const { environmentCatalog } = await import("./catalog");
  const { isEnvironmentRemoved, allEnvironmentShellsBootstrappedAtom } =
    await import("../state/shell");
  const { taskEnvironmentIdAtom } = await import("../state/tasks");
  const { threadEnvironment } = await import("../state/threads");

  if (options.fromSaved !== false) {
    rememberPrimary(localStorage, {
      server: options.desktop === true ? "desktop" : new URL("/", location.href).href,
      environmentId: MAIN,
      label: "Main",
      signIn: signInMark.page,
    });
    expect(beginFromSavedContent(new URL(location.href))).toBe(true);
  }
  const unmount = appAtomRegistry.mount(environmentCatalog.catalogValueAtom);
  cleanups.push(unmount);
  const catalog = () => appAtomRegistry.get(environmentCatalog.catalogValueAtom);
  return {
    requests,
    secondRequests,
    sockets,
    appAtomRegistry,
    primaryStartup,
    beginFromSavedContent,
    phase: () => appAtomRegistry.get(primaryStartupAtom).phase,
    listed: () => [...catalog().entries.keys()],
    looksRemoved: (environmentId = OTHER) => isEnvironmentRemoved(catalog(), environmentId),
    everLookedRemoved: (environmentId: EnvironmentId) => {
      let removed = false;
      cleanups.push(
        appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, (current) => {
          removed ||= isEnvironmentRemoved(current, environmentId);
        }),
      );
      return () => removed;
    },
    bootstrapped: () => appAtomRegistry.get(allEnvironmentShellsBootstrappedAtom),
    tasksMachine: () => appAtomRegistry.get(taskEnvironmentIdAtom),
    retry: () => environmentCatalog.retryNow.run(appAtomRegistry, OTHER),
    interrupt: () =>
      threadEnvironment.interruptTurn.run(appAtomRegistry, {
        environmentId: OTHER,
        input: { threadId: ThreadId.make("thread-other") },
      }),
    catalogUnchanged: () => stores.get("catalog")!.get("document") === catalogBefore,
  };
}

const TASKS_KEY = "cplane:tasks:environment-id";
const cleanups: Array<() => void> = [];
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe("other saved machines while the startup check runs", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    localStorage.clear();
  });
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const cases: ReadonlyArray<readonly [string, MainServer, string]> = [
    ["is silent", { session: silent, descriptor: silent }, "checking"],
    ["is unreachable", { session: unreachable, descriptor: unreachable }, "checking"],
    ["says not signed in", { session: signedOut, descriptor: identified }, "refused"],
    ["revoked this browser", { session: revoked, descriptor: identified }, "refused"],
    [
      "is another server now",
      { session: signedIn, descriptor: () => json(descriptor("environment-new")) },
      "changed",
    ],
  ];

  it.each(cases)(
    "neither lists nor contacts them when the main server %s",
    async (_, main, end) => {
      localStorage.setItem(TASKS_KEY, OTHER);
      const page = await openPage(main);
      await pass(100);
      void page.retry();
      void page.interrupt();
      window.dispatchEvent(new Event("online"));
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
      await pass(120_000);

      expect(page.phase()).toBe(end);
      expect(page.listed()).toEqual(end === "checking" ? [MAIN] : page.listed());
      expect(page.listed()).not.toContain(OTHER);
      expect(page.requests).toEqual([]);
      expect(page.sockets).toEqual([]);
      // Waiting to be listed is not being removed.
      expect(page.looksRemoved()).toBe(false);
      expect(page.bootstrapped()).toBe(false);
      expect(page.tasksMachine()).toBe(OTHER);
      expect(localStorage.getItem(TASKS_KEY)).toBe(OTHER);
      expect(page.catalogUnchanged()).toBe(true);
    },
  );

  it("lists and connects them once when the check passes, without a reload", async () => {
    let answer: (response: Promise<Response>) => void = () => {};
    const page = await openPage({
      session: () => new Promise((resolve) => (answer = resolve)),
      descriptor: identified,
    });
    await pass(2_300);
    expect(page.listed()).toEqual([MAIN]);
    expect(page.requests).toEqual([]);

    answer(signedIn());
    await pass(50);
    expect(page.phase()).toBe("passed");
    expect(page.listed()).toEqual([OTHER, MAIN]);
    expect(page.requests).toEqual(["/.well-known/t3/environment", "/api/auth/websocket-ticket"]);
    expect(page.sockets).toHaveLength(1);
  });

  it.each(cases)(
    "keeps the desktop's second backend waiting too when the main server %s",
    async (_, main, end) => {
      localStorage.setItem(TASKS_KEY, SECOND);
      const page = await openPage(main, { desktop: true });
      await pass(100);
      window.dispatchEvent(new Event("online"));
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
      await pass(120_000);

      expect(page.phase()).toBe(end);
      expect(page.secondRequests).toEqual([]);
      expect(page.requests).toEqual([]);
      expect(page.listed()).not.toContain(SECOND);
      // Its id is only known once it answers, and it is not removed meanwhile.
      expect(page.looksRemoved(SECOND)).toBe(false);
      expect(page.bootstrapped()).toBe(false);
      expect(page.tasksMachine()).toBe(SECOND);
      expect(localStorage.getItem(TASKS_KEY)).toBe(SECOND);
    },
  );

  it("keeps the desktop's second backend waiting when the sign-in ends before the check passes", async () => {
    const page = await openPage({ session: signedIn, descriptor: silent }, { desktop: true });
    await pass(100);
    expect(page.phase()).toBe("checking");
    page.primaryStartup.signInEnded();
    await pass(120_000);
    expect(page.phase()).toBe("ended");
    expect(page.secondRequests).toEqual([]);
    expect(page.listed()).not.toContain(SECOND);
  });

  it("lists and connects the desktop's second backend once when the check passes", async () => {
    let answer: (response: Promise<Response>) => void = () => {};
    const page = await openPage(
      { session: () => new Promise((resolve) => (answer = resolve)), descriptor: identified },
      { desktop: true },
    );
    const everRemoved = page.everLookedRemoved(SECOND);
    await pass(2_300);
    expect(page.secondRequests).toEqual([]);

    answer(signedIn());
    await pass(50);
    const connectedOnce = [
      "/.well-known/t3/environment",
      "/oauth/token",
      "/.well-known/t3/environment",
      "/api/auth/websocket-ticket",
      "socket",
    ];
    expect(page.phase()).toBe("passed");
    expect([...page.listed()].sort()).toEqual([MAIN, OTHER, SECOND].sort());
    expect(page.secondRequests).toEqual(connectedOnce);

    // Later polls neither ask it again nor take it off the list.
    await pass(9_000);
    page.primaryStartup.signInEnded();
    await pass(4_000);
    expect(page.secondRequests).toEqual(connectedOnce);
    expect(page.listed()).toContain(SECOND);
    expect(everRemoved()).toBe(false);
    expect(page.looksRemoved(EnvironmentId.make("environment-gone"))).toBe(true);
  });

  it("asks the desktop's second backend after the main server when nothing is saved", async () => {
    let answer: (response: Promise<Response>) => void = () => {};
    const page = await openPage(
      { session: signedIn, descriptor: () => new Promise((resolve) => (answer = resolve)) },
      { desktop: true, fromSaved: false },
    );
    await pass(5_000);
    expect(page.phase()).toBe("off");
    expect(page.secondRequests).toEqual([]);
    answer(identified());
    await pass(50);
    expect(page.listed()).toContain(SECOND);
    expect(page.secondRequests.filter((request) => request === "socket")).toHaveLength(1);
  });

  it("asks neither a newly paired machine nor the cloud account before the check passes", async () => {
    let answer: (response: Promise<Response>) => void = () => {};
    const page = await openPage({
      session: () => new Promise((resolve) => (answer = resolve)),
      descriptor: identified,
    });
    const { connectPairing } = await import("./onboarding");
    const { setManagedRelaySession } = await import("@cp/client-runtime/relay");
    const readClerkToken = vi.fn(() => Promise.resolve(null));
    await pass(100);
    setManagedRelaySession(page.appAtomRegistry, { accountId: "account", readClerkToken });
    void connectPairing.run(page.appAtomRegistry, { host: OTHER_URL, pairingCode: "code" });
    await pass(10_000);
    expect(page.requests).toEqual([]);
    expect(readClerkToken).not.toHaveBeenCalled();

    answer(signedIn());
    await pass(50);
    expect(page.requests).toContain("/oauth/token");
    expect(readClerkToken).toHaveBeenCalled();
  });

  it("releases them when this browser pairs again after a refusal", async () => {
    const page = await openPage({ session: signedOut, descriptor: identified });
    await pass(5_000);
    expect(page.phase()).toBe("refused");
    expect(page.listed()).not.toContain(OTHER);

    page.primaryStartup.signInChecked({ status: "authenticated" } as never);
    await pass(50);
    expect(page.phase()).toBe("passed");
    expect(page.listed()).toContain(OTHER);
    expect(page.sockets).toHaveLength(1);
  });

  it("leaves a page that waited for the server as it was", async () => {
    const page = await openPage({ session: silent, descriptor: silent }, { fromSaved: false });
    const { signInMark } = await import("../environments/primary/signInMark");
    const { rememberPrimary } = await import("../environments/primary/rememberedPrimary");
    await pass(50);
    expect(page.phase()).toBe("off");
    expect(page.listed()).toEqual([OTHER]);
    expect(page.sockets).toHaveLength(1);
    // They are in use, so this page can no longer start from saved content.
    const server = new URL("/", location.href).href;
    rememberPrimary(localStorage, {
      server,
      environmentId: MAIN,
      label: "Main",
      signIn: signInMark.page,
    });
    expect(page.primaryStartup.begin(server)).toBe(false);
  });

  it.each(["draft", "server"] as const)(
    "a %s address on another machine waits and never looks missing",
    async (kind) => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      chat.navigate.mockClear();
      chat.opened.mockClear();
      let answer: (response: Promise<Response>) => void = () => {};
      const page = await openPage({
        session: () => new Promise((resolve) => (answer = resolve)),
        descriptor: identified,
      });
      const { ThreadRouteView } = await import("../components/ThreadRouteView");
      const { DraftId, useComposerDraftStore } = await import("../composerDraftStore");
      const threadId = ThreadId.make("thread-other");
      const draftId = DraftId.make("draft-other");
      const drafts = useComposerDraftStore.getState();
      const projectRef = { environmentId: OTHER, projectId: ProjectId.make("project-other") };
      drafts.setLogicalProjectDraftThreadId("project", projectRef, draftId, { threadId });
      drafts.setPrompt(draftId, "Unsent words");
      const before = JSON.stringify(useComposerDraftStore.getState().draftThreadsByThreadKey);

      const host = document.createElement("div");
      const root = createRoot(host);
      cleanups.push(() => act(() => root.unmount()));
      await act(async () => {
        root.render(
          <RegistryContext value={page.appAtomRegistry}>
            <ThreadRouteView
              target={
                kind === "draft"
                  ? { kind, draftId }
                  : { kind, threadRef: { environmentId: OTHER, threadId } }
              }
            />
          </RegistryContext>,
        );
        await pass(5_000);
      });
      expect(host.innerHTML).toBe("<main></main>");
      expect(chat.opened).not.toHaveBeenCalled();
      expect(chat.navigate).not.toHaveBeenCalled();
      expect(JSON.stringify(useComposerDraftStore.getState().draftThreadsByThreadKey)).toBe(before);
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt).toBe(
        "Unsent words",
      );

      await act(async () => {
        answer(signedIn());
        await pass(50);
      });
      expect(page.listed()).toContain(OTHER);
      expect(chat.navigate).not.toHaveBeenCalled();
      // A thread still needs its machine's answer, as it does without the hold.
      expect(chat.opened.mock.calls).toEqual(kind === "draft" ? [[OTHER, threadId]] : []);
    },
  );
});
