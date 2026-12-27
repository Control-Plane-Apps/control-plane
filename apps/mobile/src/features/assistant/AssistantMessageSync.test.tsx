import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { AssistantMessageSync } from "./AssistantMessageSync";

const state = vi.hoisted(() => ({
  demo: false,
  host: "",
  mounted: new Set<string>(),
  mounts: 0,
}));
vi.mock("../demo/demoMode", () => ({ useDemoModeActive: () => state.demo }));
vi.mock("./useAssistantEntry", () => ({
  useAssistantDestination: () => ({
    picked: state.host
      ? {
          environmentId: state.host,
          project: { assistant: { coordinatorThreadId: "assistant" } },
        }
      : null,
  }),
}));
vi.mock("../../state/threads", () => ({
  environmentThreads: { stateAtom: (host: string, thread: string) => host + "/" + thread },
}));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    subscribe: (key: string) => {
      state.mounts++;
      state.mounted.add(key);
      return () => {
        state.mounted.delete(key);
      };
    },
  },
}));

it("keeps one Assistant warm across renders and releases it on host change, demo and unmount", async () => {
  const document = Object.assign(new EventTarget(), { nodeType: 9 });
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: EventTarget });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: document,
  });
  const root = createRoot(container as unknown as HTMLElement);
  const render = () => act(() => root.render(<AssistantMessageSync />));
  try {
    await render();
    expect(state.mounted.size).toBe(0);
    state.host = "first";
    await render();
    await render();
    expect(state.mounts).toBe(1);
    expect([...state.mounted]).toEqual(["first/assistant"]);
    state.host = "second";
    await render();
    expect([...state.mounted]).toEqual(["second/assistant"]);
    state.demo = true;
    await render();
    expect(state.mounted.size).toBe(0);
    state.demo = false;
    await render();
    expect([...state.mounted]).toEqual(["second/assistant"]);
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
  expect(state.mounted.size).toBe(0);
});
