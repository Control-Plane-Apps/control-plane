import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { AppearanceModePicker } from "./AppearanceModePicker";

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
  await act(() => renderer?.unmount());
  vi.unstubAllGlobals();
});

function radios() {
  return renderer!.root.findAll((node) => node.type === "button" && node.props.role === "radio");
}

describe("AppearanceModePicker", () => {
  it("is a radiogroup with the current mode checked and focusable", async () => {
    await act(() => {
      renderer = create(
        <AppearanceModePicker appearanceMode="light" setAppearanceMode={() => true} />,
      );
    });
    const group = renderer!.root.find((node) => node.props.role === "radiogroup");
    expect(group.props["aria-label"]).toBe("Color scheme");
    expect(radios().map((radio) => [radio.props["aria-checked"], radio.props.tabIndex])).toEqual([
      [false, -1],
      [true, 0],
      [false, -1],
    ]);
  });

  it("moves the selection with arrow keys and wraps", async () => {
    const setAppearanceMode = vi.fn(() => true);
    await act(() => {
      renderer = create(
        <AppearanceModePicker appearanceMode="dark" setAppearanceMode={setAppearanceMode} />,
      );
    });
    const group = renderer!.root.find((node) => node.props.role === "radiogroup");
    const preventDefault = vi.fn();
    await act(() => group.props.onKeyDown({ key: "ArrowRight", preventDefault }));
    expect(setAppearanceMode).toHaveBeenLastCalledWith("system");
    await act(() => group.props.onKeyDown({ key: "ArrowLeft", preventDefault }));
    expect(setAppearanceMode).toHaveBeenLastCalledWith("light");
    await act(() => radios()[0]!.props.onClick());
    expect(setAppearanceMode).toHaveBeenLastCalledWith("system");
  });
});
