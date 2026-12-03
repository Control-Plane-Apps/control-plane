import { act, type PropsWithChildren } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { addSidebarNotice, useSidebarNotices } from "../../sidebarNotices";
import { SidebarNoticeStack } from "./SidebarNoticeStack";

vi.mock("../ui/tooltip", () => ({
  Tooltip: ({ children }: PropsWithChildren) => children,
  TooltipTrigger: "button",
  TooltipPopup: "aside",
}));

let renderer: ReactTestRenderer;
beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useSidebarNotices.setState({ cards: [], pausedAt: null });
  await act(async () => {
    renderer = create(<SidebarNoticeStack />);
  });
});
afterEach(async () => {
  await act(async () => renderer.unmount());
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("replaces the age with a separate Undo button that dismisses without opening the notice", async () => {
  const onOpen = vi.fn();
  const onUndo = vi.fn();
  const title = "Projects now use Studio";
  const description = "Assistant stays on Office · 1 of 3 machines switched";
  const fullText = title + ". " + description;
  await act(async () =>
    addSidebarNotice({ id: "plan", kind: "success", title, description, fullText, onOpen, onUndo }),
  );
  const undo = renderer.root.findByProps({ className: "sidebar-notice-undo" });
  const open = renderer.root.findByProps({ "aria-label": fullText });
  expect(open.findAllByProps({ className: "sidebar-notice-undo" })).toHaveLength(0);
  expect(renderer.root.findAllByProps({ className: "sidebar-notice-age" })).toHaveLength(0);
  expect(renderer.root.findByType("aside").children).toEqual([fullText]);
  expect(undo.type).toBe("button");
  expect(undo.props.disabled).toBe(false);
  await act(async () => undo.props.onClick());
  expect(onUndo).toHaveBeenCalledOnce();
  expect(onOpen).not.toHaveBeenCalled();
  expect(useSidebarNotices.getState().cards[0]?.exiting).toBe(true);
});

it("keeps the age, project and open action for ordinary notices", async () => {
  const onOpen = vi.fn();
  await act(async () =>
    addSidebarNotice({
      id: "thread",
      kind: "success",
      title: "Done",
      projectName: "Studio",
      onOpen,
    }),
  );
  expect(renderer.root.findByProps({ className: "sidebar-notice-age" }).children).toEqual(["now"]);
  expect(renderer.root.findAllByProps({ className: "sidebar-notice-undo" })).toHaveLength(0);
  const open = renderer.root.findByProps({ "aria-label": "Done, Studio, now" });
  await act(async () => open.props.onClick());
  expect(onOpen).toHaveBeenCalledOnce();
  expect(useSidebarNotices.getState().cards[0]?.exiting).toBe(true);
});
