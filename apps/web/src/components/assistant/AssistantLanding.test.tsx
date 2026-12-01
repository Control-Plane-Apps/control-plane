import { act, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vite-plus/test";

import { AssistantLanding } from "./AssistantLanding";

const launch = vi.hoisted(() => ({
  bootstrapped: false,
  existingThread: false,
  ready: false,
  open: vi.fn<
    (_options: { replace: boolean; shouldNavigate: () => boolean }) => Promise<boolean>
  >(),
}));
vi.mock("~/state/entities", () => ({
  useAllEnvironmentShellsBootstrapped: () => launch.bootstrapped,
}));
vi.mock("./useAssistant", () => ({
  useOpenAssistant: () => launch,
}));
vi.mock("@tanstack/react-router", () => ({
  Link: (props: { to: string; children?: ReactNode }) => <a href={props.to}>{props.children}</a>,
}));

it("opens a known Assistant despite a missing peer snapshot, and protects later navigation", async () => {
  launch.open.mockResolvedValue(true);
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(<AssistantLanding />);
  });
  expect(view.root.findByType("a").props.href).toBe("/settings/connections");
  expect(launch.open).not.toHaveBeenCalled();
  launch.ready = true;
  await act(async () => view.update(<AssistantLanding />));
  expect(launch.open).not.toHaveBeenCalled();
  launch.existingThread = true;
  await act(async () => view.update(<AssistantLanding />));
  expect(launch.open).toHaveBeenCalledTimes(1);
  const [options] = launch.open.mock.calls[0]!;
  expect(options.replace).toBe(true);
  expect(options.shouldNavigate()).toBe(true);
  await act(async () => view.unmount());
  expect(options.shouldNavigate()).toBe(false);
});
