import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vitest";
import { SharedProjectLists } from "./SharedProjectLists";

const call = vi.hoisted(() => vi.fn());
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => call }));
vi.mock("~/state/server", () => ({ serverEnvironment: { agentMachines: {} } }));
vi.mock("~/state/environments", () => ({
  usePrimaryEnvironment: () => ({
    environmentId: "pc",
    serverConfig: { environment: { capabilities: { projectListPushV1: true } } },
  }),
}));

it("clicking a shared thread only shows the hint and never opens a route or dispatches a command", async () => {
  call.mockResolvedValue({
    _tag: "Success",
    value: {
      projectLists: [
        {
          key: "source",
          accepted: Date.now(),
          list: {
            projects: [{ id: "p", name: "Example", mark: null }],
            threads: [
              {
                projectId: "p",
                id: "same-as-local",
                title: "Task",
                role: "agent",
                phase: "running",
                lastActivity: "2026-11-01T00:00:00.000Z",
              },
            ],
          },
        },
      ],
    },
  });
  let tree!: ReactTestRenderer;
  try {
    await act(async () => {
      tree = create(<SharedProjectLists />);
    });
    await act(async () => tree.root.findByType("button").props.onClick());
    expect(tree.root.findByProps({ role: "status" }).children).toEqual(["Open this on your Mac."]);
    expect(tree.root.findAllByType("a")).toHaveLength(0);
    expect(call.mock.calls).toEqual([
      [{ environmentId: "pc", input: { action: "projectListRead" } }],
    ]);
  } finally {
    await act(async () => tree?.unmount());
  }
});
