import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vite-plus/test";

const { add } = vi.hoisted(() => ({
  add: vi.fn((_input: { actionProps: { onClick: () => Promise<void> } }) => "notice"),
}));
vi.mock("./components/ui/toast", () => ({ toastManager: { add, close: vi.fn() } }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it("resumes a single accepted refresh and waits for the live stream in the replacement renderer", async () => {
  vi.useFakeTimers();
  const storage = new Map<string, string>();
  let atCheckpoint: (() => void) | undefined;
  const location = { href: "t3code://app/#/env/thread" };
  const activate = vi.fn(async () => {
    location.href = "t3code://app/?__uiTicket=new#/env/thread";
    return true;
  });
  const connected = vi.fn();
  let reading = true;
  let selected = true;
  vi.stubGlobal("document", {
    body: { inert: false },
    querySelector: () => (reading ? {} : null),
    getSelection: () => ({ isCollapsed: !selected }),
  });
  vi.stubGlobal("window", {
    location,
    sessionStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, value);
        atCheckpoint?.();
      },
      removeItem: (key: string) => storage.delete(key),
    },
    setInterval,
    clearInterval,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    desktopUiUpdates: {
      check: async () => "candidate",
      activate,
      connected,
      rendered: vi.fn(),
    },
  });
  vi.resetModules();
  const source = await import("./desktopUiRefresh");
  const { watchDesktopUi: watch } = await import("./desktopUiOffer");
  const detail = (text: string, turnId = "turn") => ({
    latestTurn: { turnId },
    messages: [{ id: "response", turnId, text, streaming: true }],
  });
  const ref = scopeThreadRef(EnvironmentId.make("env"), ThreadId.make("thread"));
  const key = scopedThreadKey(ref);
  const { useComposerDraftStore } = await import("./composerDraftStore");
  useComposerDraftStore.getState().setPrompt(ref, "still editing");
  const { useQueuedMessageStore } = await import("./queuedMessageStore");
  const queue = useQueuedMessageStore.getState();
  source.desktopUiReceipts.observeThread(key, detail("partial"));
  const dispose = watch();
  if (!dispose) throw new Error("Expected the desktop update watcher to start");
  await vi.advanceTimersByTimeAsync(0);
  const send = source.createSendGuard();
  const entry = queue.enqueue(key, {
    prompt: "submit once",
    images: [],
    files: [],
    terminalContexts: [],
    previewAnnotations: [],
    reviewComments: [],
    submissionIntent: "foreground",
    createdAt: "2026-12-21T00:00:00Z",
  });
  await add.mock.calls.at(-1)![0].actionProps.onClick();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(activate).not.toHaveBeenCalled();
  send.current = true;
  const dispatch = vi.fn();
  const submit = () => {
    const message = queue.take(key, entry.id, null);
    if (message) dispatch(message.prompt);
  };
  submit();
  submit();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(activate).not.toHaveBeenCalled();
  send.current = false;
  await vi.advanceTimersByTimeAsync(15_000);
  reading = false;
  await vi.advanceTimersByTimeAsync(15_000);
  expect(activate).not.toHaveBeenCalled();
  selected = false;
  const { pendingDraftWork } = await import("./components/chat/pendingDraftWork");
  pendingDraftWork.begin("inactive");
  pendingDraftWork.begin("inactive");
  await vi.advanceTimersByTimeAsync(15_000);
  expect(activate).not.toHaveBeenCalled();
  pendingDraftWork.end("inactive");
  await vi.advanceTimersByTimeAsync(15_000);
  expect(activate).not.toHaveBeenCalled();
  pendingDraftWork.end("inactive");
  atCheckpoint = () => pendingDraftWork.begin("late-compression");
  await vi.advanceTimersByTimeAsync(15_000);
  expect(activate).not.toHaveBeenCalled();
  expect(storage.size).toBe(0);
  expect(document.body.inert).toBe(false);
  atCheckpoint = undefined;
  pendingDraftWork.end("late-compression");
  await vi.advanceTimersByTimeAsync(30_000);
  expect(activate).toHaveBeenCalledOnce();
  expect(send.current).toBe(true);
  dispose();
  vi.resetModules();
  const replacement = await import("./desktopUiRefresh");
  expect(replacement.restoredUi).toMatchObject({
    positions: "[]",
    thread: { key, turnId: "turn" },
  });
  const restored = await import("./composerDraftStore");
  expect(restored.useComposerDraftStore.getState().draftsByThreadKey[key]?.prompt).toBe(
    "still editing",
  );
  const receipts = replacement.desktopUiReceipts;
  receipts.rendered();
  receipts.authenticatedWelcome("other", "env");
  receipts.observeThread(key, detail("partial"));
  expect(connected).not.toHaveBeenCalled();
  receipts.observeThread(key, null);
  receipts.authenticatedWelcome("env", "env");
  receipts.observeThread("other:thread", detail("partial more"));
  receipts.observeThread(key, detail("partial more", "different"));
  receipts.observeThread(key, detail("par"));
  expect(connected).not.toHaveBeenCalled();
  expect(storage.size).toBe(1);
  receipts.observeThread(key, detail("partial more"));
  receipts.observeThread(key, detail("partial more text"));
  expect(connected).toHaveBeenCalledOnce();
  expect(storage.size).toBe(0);
  const fresh = await import("./queuedMessageStore");
  expect(fresh.useQueuedMessageStore.getState().take(key, entry.id, null)).toBeNull();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith("submit once");
  expect(replacement.refreshIdle()).toBe(true);
});

it("checkpoints edits before recovery even when thread restoration is stalled", async () => {
  vi.useFakeTimers();
  const storage = new Map<string, string>();
  const target = { recover: "trial" };
  const activate = vi.fn(async () => true);
  vi.stubGlobal("document", {
    body: { inert: false },
    querySelector: () => null,
    getSelection: () => null,
  });
  vi.stubGlobal("window", {
    location: { href: "t3code://app/?__uiTicket=trial#/env/second" },
    sessionStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
    setInterval,
    clearInterval,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    desktopUiUpdates: { check: async () => target, activate },
  });
  const { desktopUiReceipts, refreshIdle, takeCheckpoint } = await import("./desktopUiRefresh");
  const { watchDesktopUi } = await import("./desktopUiOffer");
  const { pendingDraftWork } = await import("./components/chat/pendingDraftWork");
  const { useComposerDraftStore } = await import("./composerDraftStore");
  const ref = scopeThreadRef(EnvironmentId.make("env"), ThreadId.make("second"));
  desktopUiReceipts.observeThread(scopedThreadKey(ref), null);
  expect(refreshIdle()).toBe(false);
  pendingDraftWork.begin("another");
  const dispose = watchDesktopUi(false);
  if (!dispose) throw new Error("Expected the desktop update watcher to start");
  await vi.advanceTimersByTimeAsync(15_000);
  expect(activate).not.toHaveBeenCalled();
  useComposerDraftStore.getState().setPrompt(ref, "offline edit");
  pendingDraftWork.end("another");
  await vi.advanceTimersByTimeAsync(30_000);
  expect(activate).toHaveBeenCalledExactlyOnceWith(target);
  const fallback = takeCheckpoint(
    window.sessionStorage,
    new URL("t3code://app/?__uiTicket=fallback#/env/second"),
  );
  expect(fallback?.drafts).toContain("offline edit");
  dispose();
});
