import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { ProjectAgentLimit } from "./ProjectAgentLimit";

let renderer: ReactTestRenderer;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(async () => {
  await act(async () => renderer.unmount());
  vi.unstubAllGlobals();
});

async function render(value?: number) {
  const save = vi.fn(async (_limit: number | null) => true);
  await act(async () => {
    renderer = create(<ProjectAgentLimit value={value} save={save} />);
  });
  const input = () => renderer.root.findByType("input");
  const edit = async (text: string) =>
    act(async () => {
      input().props.onChange({ currentTarget: { value: text } });
    });
  const submit = async () =>
    act(async () => {
      renderer.root.findByType("form").props.onSubmit({ preventDefault: vi.fn() });
    });
  return { save, input, edit, submit };
}

it("shows the default and blocks invalid saves with an associated error", async () => {
  const { input, save, edit, submit } = await render();
  expect(input().props.value).toBe("10");
  for (const value of ["", "0", "-1", "2.5", "1e2", "9007199254740992"]) {
    await edit(value);
    await submit();
    expect(input().props["aria-invalid"]).toBe(true);
    expect(input().props["aria-describedby"]).toBe(
      renderer.root.findByProps({ role: "alert" }).props.id,
    );
  }
  expect(save).not.toHaveBeenCalled();
  await edit("20");
  await submit();
  expect(save).toHaveBeenCalledWith(20);
});

it("keeps a failed edit visible and resets a saved override with null", async () => {
  const { input, save, edit, submit } = await render(20);
  save.mockResolvedValueOnce(false);
  await edit("3");
  await submit();
  expect(input().props.value).toBe("3");
  expect(renderer.root.findByProps({ role: "alert" }).children.join("")).toContain(
    "Could not save",
  );
  await act(async () => {
    renderer.root
      .findAllByType("button")
      .find((button) => button.props.type === "button")!
      .props.onClick();
  });
  expect(save).toHaveBeenLastCalledWith(null);
  expect(input().props.value).toBe("10");
});

it("saves when focus leaves the pill and offers Reset only for an override", async () => {
  const { save, edit } = await render();
  expect(renderer.root.findAllByType("button")).toHaveLength(0);
  await edit("12");
  await act(async () => {
    renderer.root.findByType("form").props.onBlur({
      currentTarget: { contains: () => false },
      relatedTarget: null,
    });
  });
  expect(save).toHaveBeenCalledWith(12);
});
