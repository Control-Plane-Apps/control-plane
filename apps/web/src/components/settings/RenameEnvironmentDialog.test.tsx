import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { RenameEnvironmentDialog } from "./RenameEnvironmentDialog";

vi.mock("../ui/dialog", () => ({
  Dialog: "section",
  DialogPopup: "div",
  DialogHeader: "header",
  DialogTitle: "h2",
  DialogDescription: "p",
  DialogPanel: "div",
  DialogFooter: "footer",
}));
vi.mock("../ui/button", () => ({ Button: "button" }));
vi.mock("../ui/input", () => ({ Input: "input" }));

let renderer: ReactTestRenderer;
afterEach(() => {
  act(() => renderer.unmount());
});

function openDialog() {
  const onSave = vi.fn<(label: string) => Promise<string | null>>().mockResolvedValue(null);
  const onClose = vi.fn();
  act(() => {
    renderer = create(
      <RenameEnvironmentDialog label="Original" onSave={onSave} onClose={onClose} />,
    );
  });
  const edit = (value: string) =>
    act(() => {
      renderer.root.findByType("input").props.onChange({ currentTarget: { value } });
    });
  const submit = async () => {
    await act(async () => {
      renderer.root.findByType("form").props.onSubmit({ preventDefault: vi.fn() });
    });
  };
  return { edit, submit, onSave, onClose };
}

describe("Rename environment", () => {
  it("discards edits on cancel", () => {
    const dialog = openDialog();
    dialog.edit("Draft");
    act(() => {
      renderer.root.findByProps({ type: "button" }).props.onClick();
    });
    expect(dialog.onClose).toHaveBeenCalledOnce();
    expect(dialog.onSave).not.toHaveBeenCalled();
  });

  it("rejects whitespace and unchanged names even on form submission", async () => {
    const dialog = openDialog();
    dialog.edit("   ");
    await dialog.submit();
    expect(renderer.root.findByProps({ role: "alert" }).children).toContain(
      "Enter an environment name.",
    );
    dialog.edit(" Original ");
    await dialog.submit();
    expect(dialog.onSave).not.toHaveBeenCalled();
    expect(dialog.onClose).not.toHaveBeenCalled();
  });

  it("keeps the draft on failure and closes only after a successful retry", async () => {
    const dialog = openDialog();
    dialog.onSave.mockResolvedValueOnce("Could not save.");
    dialog.edit("  Studio  ");
    await dialog.submit();
    expect(dialog.onClose).not.toHaveBeenCalled();
    expect(renderer.root.findByProps({ role: "alert" }).children).toContain("Could not save.");
    await dialog.submit();
    expect(dialog.onSave.mock.calls).toEqual([["Studio"], ["Studio"]]);
    expect(dialog.onClose).toHaveBeenCalledOnce();
  });
});
