import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, expect, it, vi } from "vite-plus/test";
const calls = vi.hoisted(() => ({
  taskStoreId: "local",
  direct: vi.fn(),
  home: vi.fn(),
  toast: vi.fn(),
  send: vi.fn(),
  create: vi.fn(),
  tasks: [] as { id: string }[],
}));
vi.mock("../ui/toast", () => ({ toastManager: { add: calls.toast, close: vi.fn() } }));
vi.mock("~/state/environments", () => ({
  useEnvironment: calls.direct,
}));
vi.mock("~/state/tasks", () => ({
  useTasks: () => ({ environmentId: calls.taskStoreId, tasks: calls.tasks }),
  useTaskToday: () => "2026-12-01",
  useTaskEnvironmentStatus: () => ({ connected: true }),
}));
vi.mock("../tasks/useTaskActions", () => ({
  useTaskActions: () => ({ available: true, create: calls.create }),
}));
vi.mock("../assistant/useAssistant", () => ({ useAssistantHomeEnvironment: calls.home }));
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
const machine = (environmentId: string, label: string, version: string) => ({
  environmentId,
  label,
  connection: { phase: "connected" },
  serverConfig: { environment: { label, serverVersion: version, capabilities: {} } },
});
beforeEach(() => {
  calls.taskStoreId = "local";
  calls.direct.mockReturnValue(machine("local", "Board Mac", "0.0.106"));
  calls.home.mockReturnValue(null);
});

it.each([
  ["0.0.104", undefined, false, "Update Control Plane on Assistant Mac to use this"],
  ["0.0.106", false, false, "Update Control Plane on Board Mac to use this"],
  ["0.0.106", true, true, "Board Mac isn't reachable"],
  ["0.0.106", undefined, false, null],
] as const)(
  "checks the route before writing (%s, peer %s, stale %s)",
  async (version, peer, stale, reason) => {
    calls.direct.mockReturnValue(null);
    calls.home.mockReturnValue(machine("home", "Assistant Mac", version));
    calls.send.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <YourMoveActions
          {...props}
          machineLabel="Board Mac"
          peerSupportsActions={peer}
          stale={stale}
        />,
      );
    });
    const done = renderer.root.findAllByType("button").find((b) => b.children.includes("Done"))!;
    expect(done.props.disabled).toBe(Boolean(reason));
    if (reason) {
      expect(renderer.root.findByType("p").children.join("")).toContain(reason);
      expect(calls.send).not.toHaveBeenCalled();
    } else {
      await act(async () => done.props.onClick());
      expect(calls.send).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentId: "home",
          input: expect.objectContaining({ environmentId: "local" }),
        }),
      );
    }
    await act(async () => renderer.unmount());
  },
);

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

it.each(["false", "throw"])(
  "keeps the card and its reservation after an unconfirmed task write (%s)",
  async (failure) => {
    calls.taskStoreId = "host";
    calls.direct.mockImplementation((id) =>
      machine(id, id === "host" ? "Task Mac" : "Board Mac", "0.0.106"),
    );
    calls.tasks = [];
    calls.create.mockReset();
    if (failure === "throw") calls.create.mockRejectedValueOnce(new Error("connection closed"));
    else calls.create.mockResolvedValueOnce(null);
    calls.send.mockReset().mockResolvedValue({ _tag: "Success", value: { taskId: "reserved" } });
    calls.toast.mockClear();
    let renderer!: ReactTestRenderer;
    const mount = async () =>
      act(async () => {
        renderer = create(<YourMoveActions {...props} />);
      });
    const click = async () =>
      act(async () =>
        renderer.root
          .findAllByType("button")
          .find((b) => b.children.includes("Add to Tasks"))!
          .props.onClick(),
      );
    await mount();
    await click();
    expect(calls.toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Could not confirm the task on Task Mac." }),
    );
    expect(calls.create.mock.calls[0]?.[0]).not.toHaveProperty("links");
    expect(calls.send.mock.calls.map(([c]) => c.input.action)).toEqual(["prepare-task"]);
    await act(async () => renderer.unmount());
    // After restart the task store contains the original write, even though the client lost its receipt.
    calls.tasks = [{ id: "reserved" }];
    await mount();
    await click();
    expect(calls.create).toHaveBeenCalledTimes(1);
    expect(calls.send.mock.calls.map(([c]) => c.input.action)).toEqual([
      "prepare-task",
      "prepare-task",
      "task-added",
    ]);
    expect(calls.send.mock.lastCall?.[0].input.taskId).toBe("reserved");
    await act(async () => renderer.unmount());
  },
);
it("skips the task write when preparation returns a completed transfer", async () => {
  calls.tasks = [];
  calls.send
    .mockReset()
    .mockResolvedValue({ _tag: "Success", value: { taskId: "reserved", alreadyAdded: true } });
  calls.create.mockClear();
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(<YourMoveActions {...props} />);
  });
  await act(async () =>
    renderer.root
      .findAllByType("button")
      .find((b) => b.children.includes("Add to Tasks"))!
      .props.onClick(),
  );
  expect(calls.create).not.toHaveBeenCalled();
  expect(calls.send).toHaveBeenCalledTimes(1);
  await act(async () => renderer.unmount());
});

it("retries a pending board confirmation without adding the task again", async () => {
  calls.tasks = [];
  calls.send
    .mockReset()
    .mockResolvedValueOnce({ _tag: "Success", value: { taskId: "reserved" } })
    .mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail({ detail: "Board Mac isn't reachable." }),
    })
    .mockResolvedValueOnce({ _tag: "Success", value: {} });
  calls.create.mockReset().mockResolvedValue("reserved");
  calls.toast.mockClear();
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(<YourMoveActions {...props} />);
  });
  await act(async () =>
    renderer.root
      .findAllByType("button")
      .find((b) => b.children.includes("Add to Tasks"))!
      .props.onClick(),
  );
  expect(calls.toast).toHaveBeenCalledTimes(1);
  const toast = calls.toast.mock.calls[0]![0];
  expect(toast).toMatchObject({
    title: "Task added to Today. Board update still pending.",
    description: "Board Mac isn't reachable.",
    actionProps: { children: "Retry" },
  });
  await act(async () => toast.actionProps.onClick());
  expect(calls.create).toHaveBeenCalledTimes(1);
  expect(calls.send.mock.calls.map(([c]) => c.input.action)).toEqual([
    "prepare-task",
    "task-added",
    "task-added",
  ]);
  expect(calls.send.mock.calls[1]).toEqual(calls.send.mock.calls[2]);
  await act(async () => renderer.unmount());
});
