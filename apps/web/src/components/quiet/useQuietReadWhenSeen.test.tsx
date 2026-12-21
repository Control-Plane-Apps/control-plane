import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { useQuietReadWhenSeen } from "./useQuietReadWhenSeen";

type Props = Parameters<typeof useQuietReadWhenSeen>[0];
const page = { visible: "visible", focused: true };
const docEvents = new EventTarget();
let renderer: ReactTestRenderer | undefined;
const markRead = vi.fn();

function Reader(props: Props) {
  useQuietReadWhenSeen(props);
  return null;
}
const base = (overrides: Partial<Props> = {}): Props => ({
  revision: 2,
  unread: true,
  assistant: false,
  scrolledUp: false,
  syncing: false,
  markRead,
  ...overrides,
});
async function render(props: Props) {
  await act(() => {
    if (renderer) renderer.update(<Reader {...props} />);
    else renderer = create(<Reader {...props} />);
  });
}

beforeEach(() => {
  page.visible = "visible";
  page.focused = true;
  markRead.mockReset();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", {
    get visibilityState() {
      return page.visible;
    },
    hasFocus: () => page.focused,
    addEventListener: docEvents.addEventListener.bind(docEvents),
    removeEventListener: docEvents.removeEventListener.bind(docEvents),
  });
});
afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

describe("quiet update read marking", () => {
  it("marks an update read at once when the thread is focused at its end", async () => {
    await render(base());
    expect(markRead).toHaveBeenCalledExactlyOnceWith(2);
  });

  it("leaves a background window unread until it gains focus", async () => {
    page.focused = false;
    await render(base());
    expect(markRead).not.toHaveBeenCalled();
    page.focused = true;
    await act(() => window.dispatchEvent(new Event("focus")));
    expect(markRead).toHaveBeenCalledExactlyOnceWith(2);
  });

  it("leaves a hidden tab unread until it becomes visible", async () => {
    page.visible = "hidden";
    await render(base());
    expect(markRead).not.toHaveBeenCalled();
    page.visible = "visible";
    await act(() => docEvents.dispatchEvent(new Event("visibilitychange")));
    expect(markRead).toHaveBeenCalledExactlyOnceWith(2);
  });

  it("keeps an update that arrives while reading history unread until the reader returns to the end", async () => {
    await render(base({ revision: 1, unread: false, scrolledUp: true }));
    await render(base({ revision: 2, unread: true, scrolledUp: true }));
    await act(() => window.dispatchEvent(new Event("focus")));
    expect(markRead).not.toHaveBeenCalled();
    await render(base({ revision: 2, unread: true, scrolledUp: false }));
    expect(markRead).toHaveBeenCalledExactlyOnceWith(2);
  });

  it("never marks while syncing or on the cross-Project Assistant, which reads from its own list", async () => {
    await render(base({ syncing: true }));
    await render(base({ assistant: true }));
    await act(() => window.dispatchEvent(new Event("focus")));
    expect(markRead).not.toHaveBeenCalled();
  });

  it("stops listening once read or unmounted", async () => {
    page.focused = false;
    await render(base());
    await render(base({ unread: false }));
    page.focused = true;
    await act(() => window.dispatchEvent(new Event("focus")));
    expect(markRead).not.toHaveBeenCalled();
  });
});
