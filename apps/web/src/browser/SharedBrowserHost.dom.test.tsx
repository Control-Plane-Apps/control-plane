// @vitest-environment jsdom

import type { DesktopPreviewSharedRequest, EnvironmentId, ThreadId } from "@cp/contracts";
import { AsyncResult } from "effect/unstable/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("~/components/preview/usePreviewSession", () => ({ usePreviewSession: () => undefined }));
const openPreviewSession = vi.hoisted(() => vi.fn());
vi.mock("~/components/preview/openPreviewSession", () => ({ openPreviewSession }));

import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";

import { SharedBrowserHost } from "./SharedBrowserHost";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

it("hears the request that arrives together with the first person", async () => {
  openPreviewSession.mockResolvedValue(AsyncResult.success({ tabId: "tab_1" }));
  let request: ((request: DesktopPreviewSharedRequest) => void) | undefined;
  const answer = vi.fn(async () => undefined);
  const sharing = {
    onThreads: () => () => undefined,
    onRequest: (listener: typeof request) => {
      request = listener;
      return () => undefined;
    },
    report: async () => undefined,
    answer,
  };
  vi.stubGlobal("desktopBridge", { preview: { sharing } });
  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(
      <AppAtomRegistryProvider>
        <SharedBrowserHost />
      </AppAtomRegistryProvider>,
    ),
  );
  await act(async () =>
    request?.({
      type: "open",
      requestId: "request-1",
      environmentId: "environment" as EnvironmentId,
      threadId: "thread" as ThreadId,
      url: null,
      profileId: null,
    }),
  );
  await vi.waitFor(() =>
    expect(answer).toHaveBeenCalledWith({ requestId: "request-1", tabId: "tab_1" }),
  );
  await act(async () => root.unmount());
});
