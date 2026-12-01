import { act, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";

vi.mock("../ui/menu", () => {
  const Wrapper = ({ children }: { children?: ReactNode }) => <>{children}</>;
  return {
    Menu: ({ open, children }: { open: boolean; children?: ReactNode }) => (
      <div data-open={open}>{children}</div>
    ),
    MenuGroup: Wrapper,
    MenuSub: Wrapper,
    MenuSubTrigger: Wrapper,
    MenuSubPopup: Wrapper,
    MenuItem: Wrapper,
    MenuPopup: ({
      children,
      onKeyDownCapture,
    }: {
      children?: ReactNode;
      onKeyDownCapture: () => void;
    }) => (
      <div data-popup onKeyDownCapture={onKeyDownCapture}>
        {children}
      </div>
    ),
    MenuSeparator: () => null,
    MenuTrigger: Wrapper,
  };
});
vi.mock("../ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
  TooltipTrigger: ({ render }: { render: ReactNode }) => render,
  TooltipPopup: () => null,
}));
vi.mock("../ui/calendar", () => ({
  Calendar: (props: { onSelect: (day: Date) => void }) => (
    <button type="button" onClick={() => props.onSelect(new Date(2027, 0, 3))}>
      January 3
    </button>
  ),
}));
const { TaskMoveMenu } = await import("./TaskMenus");
let renderer: ReactTestRenderer;
afterEach(() => {
  act(() => renderer.unmount());
  vi.unstubAllGlobals();
});
it("opens on each shortcut request and applies menu letter keys without expanding a row", async () => {
  vi.stubGlobal(
    "HTMLInputElement",
    class {
      readonly type = "date";
    },
  );
  const onMove = vi.fn();
  const menu = (openRequest: number) => (
    <TaskMoveMenu
      home={{ kind: "date", date: "2026-11-16" }}
      today="2026-11-16"
      openRequest={openRequest}
      onMove={onMove}
      onPickDate={vi.fn()}
    >
      Move
    </TaskMoveMenu>
  );
  await act(async () => {
    renderer = create(menu(0));
  });
  expect(renderer.root.findByProps({ "data-open": false })).toBeDefined();
  for (const [request, key, horizon] of [
    [1, "w", "week"],
    [2, "m", "month"],
    [3, "y", "year"],
  ] as const) {
    await act(async () => renderer.update(menu(request)));
    expect(renderer.root.findByProps({ "data-open": true })).toBeDefined();
    await act(async () =>
      renderer.root.findByProps({ "data-popup": true }).props.onKeyDownCapture({
        key,
        target: {},
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      }),
    );
    expect(onMove).toHaveBeenLastCalledWith({ kind: "commit", horizon });
    expect(renderer.root.findByProps({ "data-open": false })).toBeDefined();
  }
});

it("applies the calendar selection as a local date and closes the popup", async () => {
  const onPickDate = vi.fn();
  const menu = (request: number) => (
    <TaskMoveMenu
      home={{ kind: "backlog", horizon: null }}
      today="2026-12-31"
      openRequest={request}
      onMove={vi.fn()}
      onPickDate={onPickDate}
    >
      Move
    </TaskMoveMenu>
  );
  await act(async () => {
    renderer = create(menu(0));
  });
  await act(async () => renderer.update(menu(1)));
  expect(renderer.root.findByProps({ "data-open": true })).toBeDefined();
  act(() => renderer.root.findByType("button").props.onClick());
  expect(onPickDate).toHaveBeenCalledExactlyOnceWith("2027-01-03");
  expect(renderer.root.findByProps({ "data-open": false })).toBeDefined();
});
