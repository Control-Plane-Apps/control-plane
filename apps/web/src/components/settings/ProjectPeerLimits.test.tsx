import { act, useState } from "react";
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

async function mountLimits() {
  const save = vi.fn();
  function Settings() {
    const [limits, setLimits] = useState<{ total: number; perSender: number } | undefined>({
      total: 100,
      perSender: 3,
    });
    return (
      <ProjectPeerLimits
        key={JSON.stringify(limits)}
        value={limits}
        save={async (next) => {
          save(next);
          setLimits(next ?? undefined);
          return true;
        }}
      />
    );
  }
  await act(async () => {
    renderer = create(<Settings />);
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
  return { inputs, change, submit, save };
}

it("rejects invalid counts and pairs before saving", async () => {
  const { inputs, change, submit, save } = await mountLimits();
  for (const [total, perSender] of [
    ["", "1"],
    ["0", "1"],
    ["2", "3"],
    ["1.5", "1"],
    ["1001", "100"],
    ["1e1", "1"],
    ["1000", "101"],
    ["1000", "1.5"],
    ["1000", "0"],
  ] as const) {
    await change(0, total);
    await change(1, perSender);
    await submit();
    expect(inputs()[0]!.props["aria-describedby"]).toBe(
      renderer.root.findByProps({ role: "alert" }).props.id,
    );
  }
  expect(save).not.toHaveBeenCalled();
});

it("loads an existing override, saves both boundaries and restores defaults", async () => {
  const { inputs, change, submit, save } = await mountLimits();
  expect(inputs().map((i) => i.props.value)).toEqual(["100", "3"]);
  expect(inputs().map((i) => i.props.max)).toEqual([1000, 100]);
  for (const [total, perSender] of [
    [1, 1],
    [1000, 100],
  ] as const) {
    await change(0, String(total));
    await change(1, String(perSender));
    await submit();
    expect(save).toHaveBeenLastCalledWith({ total, perSender });
    expect(inputs().map((i) => i.props.value)).toEqual([String(total), String(perSender)]);
    await submit();
  }
  expect(save).toHaveBeenCalledTimes(2);
  await act(async () => {
    renderer.root.findAllByType("button")[1]!.props.onClick();
  });
  expect(save).toHaveBeenLastCalledWith(null);
  expect(inputs().map((i) => i.props.value)).toEqual(["6", "4"]);
});
