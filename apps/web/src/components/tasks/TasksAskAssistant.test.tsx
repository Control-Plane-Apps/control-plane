import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { TasksAskBox } from "./TasksAskAssistant";
import { useTasksAskStore } from "./askAssistantStore";
import type { TasksView } from "./tasksRange";

const fixture = vi.hoisted(() => ({
  messages: [
    { id: "old", role: "user", text: "Plan today" },
    { id: "answer", role: "assistant", text: "Old answer" },
  ],
  send: vi.fn(async (_request: { input: { message: { messageId: string } } }) => ({
    _tag: "Success",
  })),
}));
vi.mock("../../state/entities", () => ({
  useProjects: () => [
    { environmentId: "local", assistant: { scope: "global", coordinatorThreadId: "assistant" } },
  ],
  useThread: () => ({ messages: fixture.messages, activities: [] }),
  useThreadShell: () => null,
}));
vi.mock("../../state/threads", () => ({ threadEnvironment: {}, useEnvironmentThread: () => {} }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => fixture.send }));
vi.mock("../../state/projects", () => ({ projectEnvironment: {} }));
vi.mock("./handToAssistant", () => ({ useHandToAssistant: () => vi.fn() }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("../assistant/useAssistant", () => ({ useOpenAssistant: () => vi.fn() }));
vi.mock("../ChatMarkdown", () => ({ default: ({ text }: { text: string }) => text }));
vi.mock("../ui/toast", () => ({ toastManager: {} }));

let renderer: ReactTestRenderer;
const box = (view: TasksView) => <TasksAskBox view={view} tasks={[]} />;
const visit = (view: TasksView) => act(() => renderer.update(box(view)));
const visible = () => renderer.root.findAllByProps({ role: "dialog" }).length > 0;
const click = (label: string) => renderer.root.findByProps({ "aria-label": label }).props.onClick();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.messages.length = 2;
  fixture.send.mockClear();
  useTasksAskStore.setState(useTasksAskStore.getInitialState());
  act(() => {
    renderer = create(box("today"));
  });
});
afterEach(() => {
  act(() => renderer.unmount());
  vi.unstubAllGlobals();
});

async function ask() {
  act(() => useTasksAskStore.getState().setDraft("Plan today"));
  expect(visible()).toBe(false);
  await act(async () => {
    click("Send");
  });
  expect(visible()).toBe(false);
  const { input } = fixture.send.mock.lastCall![0];
  fixture.messages.push({ id: input.message.messageId, role: "user", text: "Plan today" });
  visit("today");
  expect(visible()).toBe(true);
}

it("ignores prior conversation, focus and drafts, then keeps a closed preview closed as replies arrive", async () => {
  expect(visible()).toBe(false);
  act(() => useTasksAskStore.getState().requestFocus());
  act(() => useTasksAskStore.getState().setDraft("   "));
  act(() => {
    click("Send");
  });
  expect(fixture.send).not.toHaveBeenCalled();
  expect(visible()).toBe(false);
  await ask();
  act(() => {
    click("Close the reply");
  });
  const streamed = { id: "new", role: "assistant", text: "New answer", streaming: true };
  fixture.messages.push(streamed);
  visit("today");
  expect(visible()).toBe(false);
  streamed.streaming = false;
  visit("today");
  expect(visible()).toBe(false);
  await ask();
});

it("forgets a sent question when switching tabs, returning or remounting Tasks", async () => {
  await ask();
  visit("week");
  expect(visible()).toBe(false);
  visit("today");
  expect(visible()).toBe(false);
  await ask();
  act(() => renderer.unmount());
  act(() => {
    renderer = create(box("today"));
  });
  expect(visible()).toBe(false);
});
