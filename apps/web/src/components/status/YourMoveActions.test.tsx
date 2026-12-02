import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vite-plus/test";
const calls = vi.hoisted(() => ({
  toast: vi.fn(),
  send: vi.fn(),
  create: vi.fn(),
  tasks: [] as { id: string }[],
}));
vi.mock("../ui/toast", () => ({ toastManager: { add: calls.toast, close: vi.fn() } }));
vi.mock("~/state/environments", () => ({
  useEnvironment: () => ({ connection: { phase: "connected" } }),
}));
vi.mock("~/state/tasks", () => ({
  useTasks: () => ({ environmentId: "local", tasks: calls.tasks }),
  useTaskToday: () => "2026-12-01",
  useTaskEnvironmentStatus: () => ({ connected: true }),
}));
vi.mock("../tasks/useTaskActions", () => ({
  useTaskActions: () => ({ available: true, create: calls.create }),
}));
vi.mock("../assistant/useAssistant", () => ({ useAssistantHomeEnvironment: () => null }));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => calls.send }));
vi.mock("~/state/server", () => ({ serverEnvironment: { assistantStatusAction: {} } }));
import { YourMoveActions } from "./YourMoveActions";
const props = {
  environmentId: "local" as EnvironmentId,
  projectId: "project" as ProjectId,
  coordinatorThreadId: "coord" as ThreadId,
  status: {
    id: "review",
    title: "Review",
    summary: "Summary",
    state: "needs-you" as const,
    kind: "your-move" as const,
    action: "Approve report",
    updatedAt: "2026-12-01T12:00:00.000Z",
  },
};
it.each([false, true])(
  "adds one linked task to Today and completes the transfer, existing task = %s",
  async (exists) => {
    calls.tasks = exists ? [{ id: "reserved" }] : [];
    calls.create.mockReset().mockResolvedValue("reserved");
    calls.send.mockReset().mockResolvedValue({ _tag: "Success", value: { taskId: "reserved" } });
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<YourMoveActions {...props} />);
    });
    const add = renderer.root
      .findAllByType("button")
      .find((button) => button.children.includes("Add to Tasks"))!;
    await act(async () => add.props.onClick());
    expect(calls.send.mock.calls.map(([call]) => call.input.action)).toEqual([
      "prepare-task",
      "task-added",
    ]);
    if (exists) expect(calls.create).not.toHaveBeenCalled();
    else
      expect(calls.create).toHaveBeenCalledWith({
        title: "Approve report",
        taskId: "reserved",
        home: { kind: "date", date: "2026-12-01" },
        links: { projectId: "project", threadId: "coord", statusId: "review" },
      });
    await act(async () => renderer.unmount());
  },
);

it("keeps the versioned Undo available after a completed row unmounts", async () => {
  calls.send.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  calls.toast.mockReset().mockReturnValue("undo-id");
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(<YourMoveActions {...props} />);
  });
  const done = renderer.root
    .findAllByType("button")
    .find((button) => button.children.includes("Done"))!;
  await act(async () => done.props.onClick());
  await act(async () => renderer.unmount());
  await calls.toast.mock.calls[0]![0].actionProps.onClick();
  const [complete, undo] = calls.send.mock.calls.map(([call]) => call.input);
  expect(complete.action).toBe("done");
  expect(undo).toEqual({ ...complete, action: "undo-done" });
});
