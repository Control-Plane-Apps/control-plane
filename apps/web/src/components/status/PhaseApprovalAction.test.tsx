import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vite-plus/test";
import type { ThreadShell } from "~/types";
import { PhaseApprovalAction } from "./PhaseApprovalAction";

const calls = vi.hoisted(() => ({ send: vi.fn(), environment: vi.fn() }));
vi.mock("~/state/environments", () => ({ useEnvironment: calls.environment }));
vi.mock("~/state/threads", () => ({ threadEnvironment: { startTurn: {} } }));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => calls.send }));
vi.mock("../ui/input", () => ({ Input: "input" }));
vi.mock("../ui/textarea", () => ({ Textarea: "textarea" }));

it("sends only on explicit approval and displays the matching decision receipt", async () => {
  const project = {
    id: "project",
    environmentId: "office",
    assistant: { coordinatorThreadId: "coord" },
  } as EnvironmentProject;
  const threads = ["coord", "manager", "worker"].map(
    (id) =>
      ({
        id,
        projectId: "project",
        environmentId: "office",
        pinnedAt: id === "manager" ? "now" : null,
        runtimeMode: "full-access",
        interactionMode: "default",
      }) as ThreadShell,
  );
  const view = () => <PhaseApprovalAction project={project} threads={threads} />;
  const machine = (supported: boolean) => ({
    connection: { phase: "connected" },
    serverConfig: {
      environment: {
        environmentId: "office",
        label: "Office",
        capabilities: { managerPhaseApprovals: supported },
      },
    },
  });
  calls.environment.mockReturnValue(machine(false));
  calls.send.mockImplementation(async ({ input }) => ({
    _tag: "Success",
    value: { sequence: 42, managerPhaseDecisionId: input.commandId },
  }));
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(view());
  });
  expect(renderer.toJSON()).toBeNull();
  calls.environment.mockReturnValue(machine(true));
  await act(async () => renderer.update(view()));
  const change = async (type: "input" | "textarea" | "select", index: number, value: string) =>
    act(async () => {
      renderer.root.findAllByType(type)[index]!.props.onChange({ target: { value } });
    });
  await change("select", 0, "manager");
  await change("select", 1, "worker");
  await change("input", 0, "assignment");
  await change("input", 1, "phase");
  await change("textarea", 0, "Review the build");
  expect(calls.send).not.toHaveBeenCalled();
  const approve = renderer.root
    .findAllByType("button")
    .find((b) => b.children.includes("Approve and send"))!;
  expect(approve.props.disabled).toBe(false);
  await act(async () => {
    approve.props.onClick();
    approve.props.onClick();
  });
  expect(calls.send).toHaveBeenCalledTimes(1);
  expect(calls.send.mock.calls[0]?.[0]).toMatchObject({
    environmentId: "office",
    input: {
      threadId: "coord",
      managerPhaseApproval: {
        managerId: "manager",
        nextWorkerId: "worker",
        action: "Review the build",
        destinationId: "office",
        projectId: "project",
        assignmentId: "assignment",
        phaseId: "phase",
      },
    },
  });
  expect(renderer.root.findByProps({ role: "status" }).children.join("")).toContain("sequence 42");
  await act(async () => renderer.unmount());
});
