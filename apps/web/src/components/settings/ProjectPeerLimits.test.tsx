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

async function mountLimits(maxTotal: number | undefined) {
  const save = vi.fn();
  function Settings({ maximum }: { maximum: number | undefined }) {
    const [limits, setLimits] = useState<{ total: number; perSender: number } | undefined>({
      total: 100,
      perSender: 3,
    });
    return (
      <ProjectPeerLimits
        key={JSON.stringify(limits)}
        maxTotal={maximum}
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
    renderer = create(<Settings maximum={maxTotal} />);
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
  const changeServer = async (maximum: number | undefined) =>
    act(async () => {
      renderer.update(<Settings maximum={maximum} />);
    });
  return { inputs, change, submit, save, changeServer };
}

it("rejects invalid counts and pairs before saving", async () => {
  const { inputs, change, submit, save } = await mountLimits(1000);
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
  const { inputs, change, submit, save } = await mountLimits(1000);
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
    renderer.root.findAllByType("button")[0]!.props.onClick();
  });
  expect(save).toHaveBeenLastCalledWith(null);
  expect(inputs().map((i) => i.props.value)).toEqual(["6", "4"]);
});

it("limits older servers to 100 and revalidates a draft when capabilities change", async () => {
  const { inputs, change, submit, save, changeServer } = await mountLimits(undefined);
  expect(inputs().map((i) => i.props.max)).toEqual([100, 100]);
  await change(1, "100");
  await submit();
  expect(save).toHaveBeenCalledWith({ total: 100, perSender: 100 });
  await change(0, "101");
  await submit();
  expect(save).toHaveBeenCalledTimes(1);
  expect(renderer.root.findByProps({ role: "alert" }).children.join("")).toContain("100 total");

  await changeServer(1000);
  await submit();
  expect(save).toHaveBeenLastCalledWith({ total: 101, perSender: 100 });
  await changeServer(undefined);
  expect(inputs().map((i) => i.props.value)).toEqual(["101", "100"]);
  expect(inputs()[0]!.props["aria-invalid"]).toBe(true);
  await change(1, "4");
  await submit();
  expect(save).toHaveBeenCalledTimes(2);
  await act(async () => {
    renderer.root.findAllByType("button")[0]!.props.onClick();
  });
  expect(save).toHaveBeenLastCalledWith(null);
  expect(inputs().map((i) => i.props.value)).toEqual(["6", "4"]);
});
