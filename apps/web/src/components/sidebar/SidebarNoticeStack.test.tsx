import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { addSidebarNotice, useSidebarNotices } from "../../sidebarNotices";
import { SidebarNoticeStack } from "./SidebarNoticeStack";

vi.mock("../ProjectMark", () => ({ ProjectMark: () => null }));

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

it("shows an Undo confirmation as one line that undoes without opening", async () => {
  const onOpen = vi.fn();
  const onUndo = vi.fn();
  await act(async () =>
    addSidebarNotice({ id: "plan", kind: "info", title: "Now using Studio", onOpen, onUndo }),
  );
  const undo = renderer.root.findByProps({ className: "sidebar-notice-undo" });
  expect(renderer.root.findAllByProps({ className: "sidebar-notice-body" })).toHaveLength(0);
  expect(renderer.root.findAllByProps({ className: "sidebar-notice-dismiss" })).toHaveLength(0);
  expect(undo.props.disabled).toBe(false);
  await act(async () => undo.props.onClick());
  expect(onUndo).toHaveBeenCalledOnce();
  expect(onOpen).not.toHaveBeenCalled();
  expect(useSidebarNotices.getState().cards[0]?.exiting).toBe(true);
});

it("counts waiting notices after a status line, and opens the front one", async () => {
  const onOpen = vi.fn();
  const status = (id: string, title: string) =>
    addSidebarNotice({ id, kind: "success", title, body: "Finished", countable: true, onOpen });
  await act(async () => {
    status("a", "Small database");
    status("b", "Ship 0.0.126");
    status("c", "Fix the login form");
  });
  const open = renderer.root.findByProps({
    "aria-label": "Fix the login form, Finished \u00b7 1 of 3",
  });
  await act(async () => open.props.onClick());
  expect(onOpen).toHaveBeenCalledOnce();
  expect(useSidebarNotices.getState().cards[0]?.exiting).toBe(true);
});

it("keeps a reply whole for hover instead of appending the count", async () => {
  const reply = "18.19 is live.\nThe room scan test can go ahead with build 21.";
  await act(async () => {
    addSidebarNotice({ id: "a", kind: "success", title: "Studio", body: "Finished" });
    addSidebarNotice({ id: "b", kind: "success", title: "Hometrace", body: reply });
  });
  const [front] = renderer.root.findAllByProps({ className: "sidebar-notice-body" });
  expect(front?.children).toEqual([reply]);
});
