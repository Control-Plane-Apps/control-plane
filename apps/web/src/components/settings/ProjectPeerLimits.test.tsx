import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { ProjectPeerLimits } from "./ProjectPeerLimits";

let renderer: ReactTestRenderer;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(async () => {
  await act(async () => renderer.unmount());
  vi.unstubAllGlobals();
});

it("validates both counts together and restores defaults", async () => {
  const save = vi.fn(async () => true);
  await act(async () => {
    renderer = create(<ProjectPeerLimits value={{ total: 8, perSender: 3 }} save={save} />);
  });
  const inputs = () => renderer.root.findAllByType("input");
  const change = async (index: number, value: string) =>
    act(async () => {
      inputs()[index]!.props.onChange({ currentTarget: { value } });
    });
  const submit = async () =>
    act(async () => {
      renderer.root.findByType("form").props.onSubmit({ preventDefault: vi.fn() });
    });
  for (const text of ["", "0", "2", "1.5", "101", "1e1"]) {
    await change(0, text);
    await submit();
    expect(inputs()[0]!.props["aria-describedby"]).toBe(
      renderer.root.findByProps({ role: "alert" }).props.id,
    );
  }
  expect(save).not.toHaveBeenCalled();
  await change(0, "40");
  await change(1, "12");
  await submit();
  expect(save).toHaveBeenCalledWith({ total: 40, perSender: 12 });
  await act(async () => {
    renderer.root.findAllByType("button")[1]!.props.onClick();
  });
  expect(save).toHaveBeenLastCalledWith(null);
  expect(inputs().map((i) => i.props.value)).toEqual(["6", "4"]);
});
