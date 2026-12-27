import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("../ui/button", () => ({
  Button: ({ children }: { readonly children?: ReactNode }) => <button>{children}</button>,
}));

vi.mock("../ui/dialog", () => {
  const Container = ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>;
  return {
    Dialog: Container,
    DialogDescription: Container,
    DialogFooter: Container,
    DialogHeader: Container,
    DialogPanel: Container,
    DialogPopup: Container,
    DialogTitle: Container,
  };
});

vi.mock("../ui/input", () => ({ Input: () => <input /> }));
vi.mock("../ui/scroll-area", () => ({
  ScrollArea: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../ui/toggle-group", () => ({
  Toggle: ({ children, value }: { readonly children?: ReactNode; readonly value: string }) => (
    <button data-value={value}>{children}</button>
  ),
  ToggleGroup: ({
    children,
    value,
  }: {
    readonly children?: ReactNode;
    readonly value: readonly string[];
  }) => <div data-current={value.join(",")}>{children}</div>,
}));

import { initialIconPickerMode, ProjectIconPickerDialog } from "./ProjectIconPickerDialog";

describe("ProjectIconPickerDialog", () => {
  it("shows icons first and selects them for an automatic project", () => {
    const markup = renderToStaticMarkup(
      <ProjectIconPickerDialog
        current={null}
        projectId="test-id"
        projectName="Test"
        open
        onOpenChange={() => {}}
        onSelect={() => {}}
      />,
    );

    expect(markup).toContain('data-current="lucide"');
    expect(markup.indexOf(">Icons<")).toBeLessThan(markup.indexOf(">Emoji<"));
    expect(markup).not.toContain('aria-label="Icon color"');
  });

  it("offers marks first and opens on the current mark when marks can be saved", () => {
    const markup = renderToStaticMarkup(
      <ProjectIconPickerDialog
        current={null}
        projectId="test-id"
        projectName="Test"
        mark="leaf"
        open
        onOpenChange={() => {}}
        onSelect={() => {}}
        onSelectMark={() => {}}
      />,
    );

    expect(markup).toContain('data-current="mark"');
    expect(markup.indexOf(">Marks<")).toBeLessThan(markup.indexOf(">Icons<"));
    expect(markup).toContain('role="radiogroup" aria-label="Mark"');
    expect(markup).toMatch(/aria-label="Leaf" aria-checked="true"/);
    expect(markup).toMatch(/aria-label="Peak" aria-checked="false"/);
  });

  it("hides marks for callers that cannot save them", () => {
    const markup = renderToStaticMarkup(
      <ProjectIconPickerDialog
        current={null}
        projectId="test-id"
        projectName="Test"
        mark="leaf"
        open
        onOpenChange={() => {}}
        onSelect={() => {}}
      />,
    );
    expect(markup).not.toContain(">Marks<");
  });

  it("opens on the custom icon kind when one is set", () => {
    expect(initialIconPickerMode({ kind: "emoji", emoji: "x" }, true)).toBe("emoji");
    expect(initialIconPickerMode(null, true)).toBe("mark");
    expect(initialIconPickerMode(null, false)).toBe("lucide");
  });
});
