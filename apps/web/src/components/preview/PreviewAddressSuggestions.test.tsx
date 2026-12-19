import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { AddressSuggestion } from "./addressSuggestions";
import { PreviewAddressSuggestions } from "./PreviewAddressSuggestions";

const suggestions: AddressSuggestion[] = [
  { kind: "history", page: { url: "https://example.com/book", title: "Booking page" } },
  { kind: "ask", text: "book" },
];

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderRows(onChoose: (suggestion: AddressSuggestion) => void) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let renderer: ReactTestRenderer | undefined;
  act(() => {
    renderer = create(
      <PreviewAddressSuggestions
        id="list"
        suggestions={suggestions}
        activeIndex={0}
        query="book"
        onHover={() => {}}
        onChoose={onChoose}
      />,
    );
  });
  return renderer!.root.findAll((node) => node.props.role === "option" && node.type === "div");
}

function mouseDown(button: number) {
  return { button, preventDefault: vi.fn() };
}

describe("PreviewAddressSuggestions", () => {
  it("chooses Ask with a mouse press, before the address bar can lose focus", () => {
    const onChoose = vi.fn();
    const rows = renderRows(onChoose);
    const event = mouseDown(0);
    act(() => rows[1]!.props.onMouseDown(event));
    expect(event.preventDefault).toHaveBeenCalled();
    expect(onChoose).toHaveBeenCalledWith({ kind: "ask", text: "book" });
  });

  it("chooses a page row the same way and ignores other buttons", () => {
    const onChoose = vi.fn();
    const rows = renderRows(onChoose);
    const right = mouseDown(2);
    act(() => rows[0]!.props.onMouseDown(right));
    expect(right.preventDefault).toHaveBeenCalled();
    expect(onChoose).not.toHaveBeenCalled();
    act(() => rows[0]!.props.onMouseDown(mouseDown(0)));
    expect(onChoose).toHaveBeenCalledWith(suggestions[0]);
  });
});
