import type { NavigationState } from "@react-navigation/native";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { IncomingShareNavigation } from "./IncomingShareNavigation";

const mock = vi.hoisted(() => ({
  intent: "default",
  navigate: vi.fn(),
  getState: vi.fn<() => NavigationState>(),
  consumeShare: vi.fn(async () => {}),
  merge: vi.fn(async () => ({ skippedAttachmentCount: 0 })),
  cleanup: vi.fn(),
  alert: vi.fn(),
  share: {
    id: "handoff",
    createdAt: "2026-12-01T00:00:00Z",
    text: "",
    attachments: [{ id: "image-1", type: "image" }],
    warnings: [],
  },
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios", isPad: false },
  Alert: { alert: mock.alert },
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: mock.navigate, getState: mock.getState }),
}));
vi.mock("../../components/AppText", () => ({ AppText: () => null }));
vi.mock("../connection/useConnectionStatusVisible", () => ({
  useConnectionStatusVisible: () => false,
}));
vi.mock("../../lib/initialLaunchIntent", () => ({ useInitialLaunchIntent: () => mock.intent }));
vi.mock("../../state/environments", () => ({ useEnvironments: () => ({ environments: [] }) }));
vi.mock("../../state/use-composer-drafts", () => ({
  mergeComposerDraftContent: mock.merge,
  scheduleUnusedComposerAttachmentCleanup: mock.cleanup,
  getComposerDraftImportKey: () => null,
  waitForComposerDraftsLoaded: async () => {},
}));
vi.mock("./IncomingShareProvider", () => ({
  useIncomingShare: () => ({
    pendingShare: mock.share,
    initialShareIds: [mock.share.id],
    isLoading: false,
    consumeShare: mock.consumeShare,
  }),
}));
vi.mock("../assistant/useAssistantEntry", () => ({
  useOpenAssistant: ({
    onOpenThread,
  }: {
    onOpenThread: (thread: { environmentId: string; id: string }) => void;
  }) => ({
    environmentId: "env",
    project: { assistant: { coordinatorThreadId: "assistant" } },
    pending: false,
    opening: false,
    open: () => onOpenThread({ environmentId: "env", id: "assistant" }),
  }),
}));

let root: Root;
const state: NavigationState = {
  index: 0,
  key: "stack",
  type: "stack",
  stale: false,
  routeNames: ["Home"],
  routes: [{ name: "Home", key: "home" }],
};

beforeEach(() => {
  vi.clearAllMocks();
  mock.intent = "default";
  mock.getState.mockReturnValue(state);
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
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(async () => {
  await act(() => root.unmount());
  vi.unstubAllGlobals();
});

async function render() {
  await act(() => root.render(<IncomingShareNavigation state={state} />));
}

it("waits for the Assistant draft to persist before acknowledging the share or opening the thread", async () => {
  const write = Promise.withResolvers<{ skippedAttachmentCount: number }>();
  mock.merge.mockReturnValueOnce(write.promise);
  await render();
  await render();
  expect(mock.merge).toHaveBeenCalledTimes(1);
  expect(mock.merge.mock.calls[0]).toEqual([
    expect.any(String),
    expect.objectContaining({ attachments: mock.share.attachments, text: mock.share.text }),
  ]);
  expect(mock.consumeShare).not.toHaveBeenCalled();
  expect(mock.navigate).not.toHaveBeenCalled();
  await act(async () => write.resolve({ skippedAttachmentCount: 0 }));
  expect(mock.consumeShare).toHaveBeenCalledExactlyOnceWith(mock.share.id);
  expect(mock.navigate).toHaveBeenCalledExactlyOnceWith("Thread", {
    environmentId: "env",
    threadId: "assistant",
  });
});

it("imports an older share without displacing an explicit launch target", async () => {
  mock.intent = "target";
  await render();
  expect(mock.consumeShare).toHaveBeenCalledExactlyOnceWith(mock.share.id);
  expect(mock.navigate).not.toHaveBeenCalled();
});

it("keeps an unpersisted share recoverable until the user dismisses it", async () => {
  mock.merge.mockRejectedValueOnce(new Error("Storage unavailable"));
  await render();
  expect(mock.consumeShare).not.toHaveBeenCalled();
  expect(mock.navigate).not.toHaveBeenCalled();
  const actions = mock.alert.mock.calls[0]?.[2] as { text: string; onPress: () => void }[];
  const dismiss = actions.find((action) => action.text === "Dismiss");
  expect(dismiss).toBeDefined();
  await act(async () => dismiss?.onPress());
  expect(mock.consumeShare).toHaveBeenCalledExactlyOnceWith(mock.share.id);
  expect(mock.cleanup).toHaveBeenCalledExactlyOnceWith(mock.share.attachments);
});

it("preserves a newer target reached while the Assistant share is being saved", async () => {
  const write = Promise.withResolvers<{ skippedAttachmentCount: number }>();
  mock.merge.mockReturnValueOnce(write.promise);
  await render();
  mock.getState.mockReturnValue({ ...state, routes: [{ name: "Thread", key: "linked-thread" }] });
  await act(async () => write.resolve({ skippedAttachmentCount: 0 }));
  expect(mock.consumeShare).toHaveBeenCalledExactlyOnceWith(mock.share.id);
  expect(mock.navigate).not.toHaveBeenCalled();
});
