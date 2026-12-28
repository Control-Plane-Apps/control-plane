// @effect-diagnostics globalFetch:off globalTimers:off -- The address of the stream and the session must not reach spans.
/**
 * Joins the shared browser's parts in the main process: the pages
 * (`shared/SharedTabs.ts`), the rules (`shared/BrowserOwner.ts`), the connection
 * to this machine's own server (`shared/OwnerConnection.ts`), and the app window,
 * which knows the server's list of tabs.
 *
 * Everything here runs outside spans and is not logged.
 */
import * as NodeCrypto from "node:crypto";

import {
  EnvironmentId,
  ThreadId,
  type DesktopPreviewSharedAnswer,
  type DesktopPreviewSharedReport,
  type DesktopPreviewSharedRequest,
  type DesktopPreviewSharedThreads,
} from "@cp/contracts";
import { BROWSER_STREAM_PATH } from "@cp/shared/browserStream";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Electron from "electron";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";
import * as PreviewManager from "./Manager.ts";
import { createBrowserOwner } from "./shared/BrowserOwner.ts";
import { createOwnerConnection, openOwnerSocket } from "./shared/OwnerConnection.ts";

const ANSWER_MS = 15_000;
const DESCRIPTOR_MS = 5_000;
/** JPEG quality of the copy for people on a slow line. */
const LOW_QUALITY = 40;

export class SharedBrowserOwner extends Context.Service<
  SharedBrowserOwner,
  {
    /** Connects to this machine's server until the scope ends. */
    readonly start: Effect.Effect<void, never, Scope.Scope>;
    readonly threads: () => DesktopPreviewSharedThreads;
    /** What the app window says about the tabs of those threads. */
    readonly report: (report: DesktopPreviewSharedReport) => void;
    readonly answer: (answer: DesktopPreviewSharedAnswer) => void;
  }
>()("@cp/desktop/preview/SharedBrowserOwner") {}

/** Null for a server that cannot share a browser. */
export const readSharingEnvironment = async (
  httpBaseUrl: string,
  read: typeof fetch = fetch,
): Promise<string | null> => {
  const response = await read(new URL("/.well-known/t3/environment", httpBaseUrl), {
    signal: AbortSignal.timeout(DESCRIPTOR_MS),
  });
  if (!response.ok) throw new Error("The server is not ready.");
  const descriptor = (await response.json()) as {
    readonly environmentId?: unknown;
    readonly capabilities?: { readonly sharedBrowser?: unknown };
  };
  if (descriptor.capabilities?.sharedBrowser !== true) return null;
  return typeof descriptor.environmentId === "string" ? descriptor.environmentId : null;
};

const shrink = (jpeg: Buffer): Buffer | null => {
  const image = Electron.nativeImage.createFromBuffer(jpeg);
  return image.isEmpty() ? null : image.toJPEG(LOW_QUALITY);
};

export const make = Effect.gen(function* () {
  const manager = yield* PreviewManager.PreviewManager;
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const tabs = yield* manager.sharedTabs;
  // Addresses and names pass through these, so they never become spans.
  const run = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.runPromise(effect.pipe(Effect.withTracerEnabled(false)));

  let environmentId: EnvironmentId | null = null;
  const threads = (): DesktopPreviewSharedThreads => ({
    environmentId,
    threadIds: owner.threadIds().map((threadId) => ThreadId.make(threadId)),
  });
  const sendWindow = (channel: string, data: unknown) =>
    void run(electronWindow.sendAll(channel, data)).catch(() => undefined);

  const waiting = new Map<string, (tabId: string | null) => void>();
  type Request<T extends DesktopPreviewSharedRequest["type"]> = Omit<
    Extract<DesktopPreviewSharedRequest, { type: T }>,
    "requestId" | "environmentId"
  >;
  /** The app window does this, because it keeps the list of tabs. */
  const askWindow = (request: Request<"open"> | Request<"close">): Promise<string | null> => {
    const on = environmentId;
    if (on === null) return Promise.resolve(null);
    const requestId = NodeCrypto.randomUUID();
    return new Promise((resolve) => {
      const done = (tabId: string | null) => {
        clearTimeout(timer);
        waiting.delete(requestId);
        resolve(tabId);
      };
      const timer = setTimeout(() => done(null), ANSWER_MS);
      waiting.set(requestId, done);
      sendWindow(IpcChannels.PREVIEW_SHARED_REQUEST_CHANNEL, {
        ...request,
        requestId,
        environmentId: on,
      } satisfies DesktopPreviewSharedRequest);
    });
  };

  const owner = createBrowserOwner({
    tabs,
    tabState: manager.sharedTabState,
    letAgentContinue: (tabId) => run(manager.letAgentContinue(tabId)),
    navigate: (tabId, url) => run(manager.navigate(tabId, url)),
    openTab: ({ threadId, url, profileId }) =>
      askWindow({ type: "open", threadId: ThreadId.make(threadId), url, profileId }),
    closeTab: async ({ threadId, tabId }) =>
      (await askWindow({ type: "close", threadId: ThreadId.make(threadId), tabId })) !== null,
    onThreads: () => sendWindow(IpcChannels.PREVIEW_SHARED_THREADS_CHANNEL, threads()),
    shrink,
    send: (data) => connection.send(data),
  });

  const connection = createOwnerConnection({
    owner,
    appVersion: environment.appVersion,
    platform: environment.platform === "darwin" ? "macos" : environment.platform,
    endpoint: async () => {
      const primary = await run(pool.primary);
      const { httpBaseUrl } = Option.getOrThrow(await run(primary.currentConfig));
      const sharing = await readSharingEnvironment(httpBaseUrl.href);
      if (sharing === null) return null;
      const token = await run(auth.getBearerToken);
      return { environmentId: sharing, httpBaseUrl: httpBaseUrl.href, token };
    },
    recheck: (token) => run(auth.recheckToken(token)),
    open: (endpoint, events) => openOwnerSocket(BROWSER_STREAM_PATH, endpoint, events),
    connected: (id) => {
      environmentId = EnvironmentId.make(id);
    },
  });

  return SharedBrowserOwner.of({
    start: Effect.gen(function* () {
      yield* manager.subscribeStateChanges((tabId) => Effect.sync(() => owner.tabChanged(tabId)));
      yield* manager.subscribePointerEvents((event) => Effect.sync(() => owner.pointed(event)));
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const unsubscribe = tabs.subscribe((notice) => {
            if (notice.type === "local-input") owner.usedHere(notice.tabId);
            else owner.tabChanged(notice.tabId);
          });
          const used = () => connection.used();
          Electron.app.on("browser-window-focus", used);
          connection.start();
          return () => {
            Electron.app.off("browser-window-focus", used);
            unsubscribe();
            connection.stop();
          };
        }),
        (stop) => Effect.sync(stop),
      );
    }),
    threads,
    report: (report) => {
      if (report.environmentId === environmentId) owner.report(report);
    },
    answer: ({ requestId, tabId }) => waiting.get(requestId)?.(tabId),
  });
});

export const layer = Layer.effect(SharedBrowserOwner, make);
