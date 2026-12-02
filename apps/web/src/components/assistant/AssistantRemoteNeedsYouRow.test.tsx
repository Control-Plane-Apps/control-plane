import { ThreadId, type AssistantNeedsYouEntry } from "@t3tools/contracts";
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
  const button = renderer.root
    .findAllByType("button")
    .find((button) => button.children.includes(label))!;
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
  expect(
    renderer.root
      .findAllByType("button")
      .find((button) => button.children.includes("Answer queued"))!.props.disabled,
  ).toBe(true);
  await act(async () => renderer.unmount());
});

it("starts a composer reply without sending the recommended answer", async () => {
  const open = vi.fn();
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(<AssistantRemoteNeedsYouRow item={item} first now={now} onReply={open} />);
  });
  await act(async () =>
    renderer.root
      .findAllByType("button")
      .find((button) => button.children.includes("Other"))!
      .props.onClick(),
  );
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
  expect(
    renderer.root
      .findAllByType("button")
      .filter((button) => button.props["aria-expanded"] === undefined)
      .every((button) => button.props.disabled),
  ).toBe(true);
  expect(JSON.stringify(renderer.toJSON())).toContain("Last known question");
  await act(async () => renderer.unmount());
});

it("expands the linked board payload, preserves expansion on refresh and keeps replies independent", async () => {
  const open = vi.fn();
  const render = (detail: string) => (
    <AssistantRemoteNeedsYouRow
      first
      now={now}
      onReply={open}
      item={{
        ...item,
        status: {
          ...item.status,
          summary: "Three loading doors share the gate",
          detail,
          decision: { ...item.status.decision, why: "Overnight deliveries need the gate code." },
        },
      }}
    />
  );
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(render("The east gate closes at six."));
  });
  const disclosure = () =>
    renderer.root
      .findAllByType("button")
      .find((button) => button.props["aria-expanded"] !== undefined)!;
  expect(disclosure().props["aria-expanded"]).toBe(false);
  await act(async () => disclosure().props.onClick());
  const detailsId = disclosure().props["aria-controls"];
  expect(renderer.root.findAllByProps({ id: detailsId }).length).toBeGreaterThan(0);
  expect(JSON.stringify(renderer.toJSON())).toContain("Overnight deliveries need the gate code.");
  await act(async () => renderer.update(render("The east gate closes at seven.")));
  expect(disclosure().props["aria-expanded"]).toBe(true);
  expect(JSON.stringify(renderer.toJSON())).toContain("The east gate closes at seven.");
  await act(async () =>
    renderer.root
      .findAllByType("button")
      .find((button) => button.children.includes("Other"))!
      .props.onClick(),
  );
  expect(open).toHaveBeenCalledOnce();
  expect(disclosure().props["aria-expanded"]).toBe(true);
  await act(async () => renderer.unmount());
});

it("uses linked agent titles when provided and describes automation without an unavailable switch", async () => {
  const linked = ThreadId.make("0b04ef52-7008-4c79-a7d0-8dd1581d4d27");
  const missing = ThreadId.make("06ed80d5-91c6-4df1-83d9-1a18f6e09407");
  const decision = item.status.decision;
  const row = (optedIn: boolean, agentTitles?: Record<string, string>) => (
    <AssistantRemoteNeedsYouRow
      first
      now={now}
      onReply={() => {}}
      item={{
        ...item,
        ...(agentTitles && { agentTitles }),
        status: {
          ...item.status,
          agents: [linked, missing],
          decision: {
            ...decision,
            deadline: "2026-11-27T12:00:00.000Z",
            ...(optedIn && {
              autoAccept: { openedAt: decision.openedAt, enabledAt: decision.openedAt },
            }),
          },
        },
      }}
    />
  );
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(row(false));
  });
  const trigger = renderer.root
    .findAllByType("button")
    .find((button) => button.props["aria-expanded"] === false)!;
  expect(trigger.props.className).not.toContain("hover:bg-");
  expect(trigger.props.className).toContain("focus-visible:ring");
  await act(async () => trigger.props.onClick());
  const markup = () => JSON.stringify(renderer.toJSON());
  expect(markup()).not.toContain(linked);
  expect(markup()).not.toContain(missing);
  expect(markup()).toContain("reminds you");
  expect(renderer.root.findAllByProps({ role: "switch" })).toHaveLength(0);
  await act(async () => renderer.update(row(true, { [linked]: "Compare report layouts" })));
  expect(markup()).toContain("Compare report layouts");
  expect(markup()).not.toContain(missing);
  expect(markup()).not.toContain(linked);
  expect(markup()).toContain("goes ahead");
  expect(renderer.root.findAllByProps({ role: "switch" })).toHaveLength(0);
  await act(async () => renderer.unmount());
});
