import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { useWorkspaceZoomStore } from "../workspaceZoom";
import { WorkspaceZoomInput } from "./AppSidebarLayout";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("keeps workspace zoom steady through Control, scrolling and pinch gestures", () => {
  const target = new EventTarget();
  vi.stubGlobal("window", target);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("document", { activeElement: null, querySelector: () => null });
  vi.stubGlobal("HTMLElement", class {});
  let renderer: ReactTestRenderer | undefined;
  const initialLevel = useWorkspaceZoomStore.getState().level;
  try {
    act(() => {
      renderer = create(<WorkspaceZoomInput />);
    });
    const control = Object.assign(new Event("keydown", { cancelable: true }), {
      key: "Control",
      ctrlKey: true,
    });
    expect(target.dispatchEvent(control)).toBe(true);
    for (const deltaY of [120, -240]) {
      const pinch = Object.assign(new Event("wheel", { cancelable: true }), {
        ctrlKey: true,
        deltaY,
      });
      act(() => {
        target.dispatchEvent(pinch);
      });
      expect(pinch.defaultPrevented).toBe(true);
      expect(useWorkspaceZoomStore.getState().level).toBe(initialLevel);
    }
    expect(target.dispatchEvent(new Event("wheel", { cancelable: true }))).toBe(true);
  } finally {
    act(() => renderer?.unmount());
    useWorkspaceZoomStore.setState({ level: initialLevel });
  }
});
