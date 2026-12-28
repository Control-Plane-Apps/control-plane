// @vitest-environment jsdom

import type {
  EnvironmentId,
  PreviewListResult,
  PreviewSessionSnapshot,
  ScopedThreadRef,
  ThreadId,
} from "@cp/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/unstable/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const answers = vi.hoisted((): Array<Promise<unknown>> => []);
vi.mock("~/state/preview", () => {
  // The real list is wrapped like this too.
  const list = Atom.family((_threadId: string) =>
    Atom.make(Effect.promise(() => answers.shift() ?? new Promise(() => undefined))).pipe(
      Atom.swr({ staleTime: 5_000, revalidateOnMount: true }),
      Atom.keepAlive,
    ),
  );
  const events = Atom.make(AsyncResult.initial());
  return {
    previewEnvironment: {
      list: ({ input }: { input: { threadId: string } }) => list(input.threadId),
      events: () => events,
    },
  };
});

import {
  applyPreviewServerSnapshot,
  readThreadPreviewState,
  reconcilePreviewServerSessions,
} from "~/previewStateStore";
import { appAtomRegistry, AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { previewEnvironment } from "~/state/preview";

import { usePreviewSession } from "./usePreviewSession";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const threadRef: ScopedThreadRef = {
  environmentId: "environment" as EnvironmentId,
  threadId: "thread" as ThreadId,
};
const tab: PreviewSessionSnapshot = {
  threadId: threadRef.threadId,
  tabId: "tab_1",
  navStatus: { _tag: "Success", url: "https://a.test/", title: "Made up" },
  canGoBack: false,
  canGoForward: false,
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function Watching({ thread = threadRef }: { readonly thread?: ScopedThreadRef }) {
  usePreviewSession(thread);
  return null;
}

// Its page would be destroyed and loaded again.
it("keeps a tab an agent opened after the last list while it asks for a new one", async () => {
  const list = previewEnvironment.list({
    environmentId: threadRef.environmentId,
    input: { threadId: threadRef.threadId },
  });
  const before: PreviewListResult = { sessions: [], serverEpoch: "epoch", revision: 0 };
  answers.push(Promise.resolve(before));
  appAtomRegistry.mount(list);
  await vi.waitFor(() => expect(AsyncResult.isSuccess(appAtomRegistry.get(list))).toBe(true));
  reconcilePreviewServerSessions(threadRef, before);
  applyPreviewServerSnapshot(threadRef, tab);

  let resolve!: (result: PreviewListResult) => void;
  answers.push(new Promise<PreviewListResult>((done) => (resolve = done)));
  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(
      <AppAtomRegistryProvider>
        <Watching />
      </AppAtomRegistryProvider>,
    ),
  );
  await vi.waitFor(() => expect(answers).toHaveLength(0));
  expect(Object.keys(readThreadPreviewState(threadRef).sessions)).toEqual(["tab_1"]);

  const other = { ...tab, tabId: "tab_2" };
  resolve({ sessions: [tab, other], serverEpoch: "epoch", revision: 2 });
  await vi.waitFor(() =>
    expect(Object.keys(readThreadPreviewState(threadRef).sessions)).toEqual(["tab_1", "tab_2"]),
  );
  await act(async () => root.unmount());
});

it("asks for the list when nothing else in the window has", async () => {
  const other = { ...threadRef, threadId: "other" as ThreadId };
  for (let ask = 0; ask < 3; ask += 1)
    answers.push(Promise.resolve({ sessions: [tab], serverEpoch: "epoch", revision: 1 }));
  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(
      <AppAtomRegistryProvider>
        <Watching thread={other} />
      </AppAtomRegistryProvider>,
    ),
  );
  await vi.waitFor(() =>
    expect(Object.keys(readThreadPreviewState(other).sessions)).toEqual(["tab_1"]),
  );
  await act(async () => root.unmount());
});
