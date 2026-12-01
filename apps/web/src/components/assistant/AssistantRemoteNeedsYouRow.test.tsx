import type { AssistantNeedsYouEntry } from "@t3tools/contracts";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ reply: vi.fn() }));
vi.mock("~/state/server", () => ({ serverEnvironment: { assistantNeedsYouReply: {} } }));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => mocks.reply }));
vi.mock("./useAssistant", () => ({
  useAssistantHomeEnvironment: () => ({ environmentId: "home" }),
}));
import { AssistantRemoteNeedsYouRow } from "./AssistantRemoteNeedsYouRow";

const item = {
  environmentId: "unconnected",
  machineLabel: "Server only",
  projectId: "project",
  projectTitle: "Project",
  coordinatorThreadId: "coordinator",
  stale: false,
  status: {
    id: "question",
    title: "Status",
    state: "needs-you",
    summary: "",
    updatedAt: "2026-11-23T12:00:00.000Z",
    decision: {
      question: "Continue?",
      recommendation: "Continue",
      openedAt: "2026-11-23T12:00:00.000Z",
    },
  },
} as AssistantNeedsYouEntry;

const now = Date.parse("2026-11-26T12:00:00.000Z");

it.each([
  { answer: "Browser paired", label: "Browser paired" },
  { answer: undefined, label: "Go with recommendation" },
])("sends the visible $label button through the Assistant home", async ({ answer, label }) => {
  const status = {
    ...item.status,
    decision: { ...item.status.decision, ...(answer ? { answer } : {}) },
  };
  mocks.reply.mockResolvedValue({ _tag: "Success", value: { queued: true } });
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <AssistantRemoteNeedsYouRow item={{ ...item, status }} first now={now} onReply={() => {}} />,
    );
  });
  expect(renderer.root.findByType("time").children).toEqual(["3d"]);
  const button = renderer.root.findAllByType("button")[0]!;
  expect(button.children).toContain(label);
  await act(async () => button.props.onClick());
  expect(mocks.reply).toHaveBeenLastCalledWith({
    environmentId: "home",
    input: {
      environmentId: "unconnected",
      projectId: "project",
      coordinatorThreadId: "coordinator",
      statusId: "question",
      openedAt: item.status.decision.openedAt,
      text: label,
    },
  });
  expect(JSON.stringify(renderer.toJSON())).toContain("Answer queued");
  expect(renderer.root.findAllByType("button")[0]!.props.disabled).toBe(true);
  await act(async () => renderer.unmount());
});

it("starts a composer reply without sending the recommended answer", async () => {
  const open = vi.fn();
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(<AssistantRemoteNeedsYouRow item={item} first now={now} onReply={open} />);
  });
  await act(async () => renderer.root.findAllByType("button")[1]!.props.onClick());
  expect(open).toHaveBeenCalledTimes(1);
  await act(async () => renderer.unmount());
});

it("shows stale questions without allowing an answer", async () => {
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <AssistantRemoteNeedsYouRow
        item={{ ...item, stale: true }}
        first
        now={now}
        onReply={() => {}}
      />,
    );
  });
  expect(renderer.root.findAllByType("button").every((button) => button.props.disabled)).toBe(true);
  expect(JSON.stringify(renderer.toJSON())).toContain("Last known question");
  await act(async () => renderer.unmount());
});
