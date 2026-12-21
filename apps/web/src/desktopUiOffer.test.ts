import { afterEach, expect, it, vi } from "vite-plus/test";
import { watchDesktopUi } from "./desktopUiOffer";

const { add, close, queues } = vi.hoisted(() => ({
  add: vi.fn(() => "notice"),
  close: vi.fn(),
  queues: { thread: [] as string[] },
}));
vi.mock("./composerDraftStore", () => ({
  draftsReadyForRefresh: () => true,
  captureRefreshDrafts: () => "{}",
}));
vi.mock("./components/ui/toast", () => ({ toastManager: { add, close } }));
vi.mock("./queuedMessageStore", () => ({
  useQueuedMessageStore: { getState: () => ({ queuesByThreadKey: queues }) },
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("offers staged updates promptly, polls after pending sends and withdraws stale offers", async () => {
  vi.useFakeTimers();
  let signal = () => {};
  let revision: string | null = null;
  const check = vi.fn(async () => revision);
  vi.stubGlobal("window", {
    setInterval,
    clearInterval,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    desktopUiUpdates: {
      check,
      onStaged: (notify: () => void) => {
        signal = notify;
        return () => {
          signal = () => {};
        };
      },
    },
  });
  const dispose = watchDesktopUi();
  if (!dispose) throw new Error("Expected the desktop update watcher to start");
  await vi.advanceTimersByTimeAsync(0);
  expect(add).not.toHaveBeenCalled();
  revision = "first";
  signal();
  await vi.advanceTimersByTimeAsync(0);
  expect(add).toHaveBeenCalledOnce();
  revision = null;
  await vi.advanceTimersByTimeAsync(15_000);
  expect(close).toHaveBeenCalledWith("notice");
  queues.thread.push("pending");
  revision = "second";
  signal();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(add).toHaveBeenCalledOnce();
  queues.thread.pop();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(add).toHaveBeenCalledTimes(2);
  dispose();
  check.mockClear();
  signal();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(check).not.toHaveBeenCalled();
});
