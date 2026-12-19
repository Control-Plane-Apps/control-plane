import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act, useState } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { useAssistantChatChrome } from "./useAssistantChatChrome";

const fixture = vi.hoisted(() => ({ memoryInboxCalls: [] as Array<boolean | undefined> }));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("~/composerHandleContext", () => ({ useComposerHandleContext: () => null }));
vi.mock("~/rightPanelStore", () => ({ useRightPanelStore: { getState: () => ({}) } }));
vi.mock("./assistantOverviewStore", () => ({
  useAssistantOverviewStore: { getState: () => ({}) },
}));
vi.mock("~/state/entities", () => ({
  useProjects: () => [],
  useThreadShellsForProjectRefs: () => [],
}));
vi.mock("~/state/tasks", () => ({
  useTasks: () => ({ tasks: [] }),
  useTaskToday: () => "2026-12-11",
}));
vi.mock("./useAssistantInboxState", () => ({
  useAssistantInboxState: () => ({ unreadCount: 0, onOpenChange: vi.fn() }),
}));
vi.mock("./useAssistant", () => ({
  useAssistantHomeEnvironment: () => null,
  useSendToThread: () => vi.fn(),
}));
vi.mock("./useAssistantNeedsYou", () => ({
  useAssistantNeedsYouState: () => ({ items: [], boards: [], moves: [], machines: [] }),
}));
// A stand-in that owns React state, so calling it conditionally breaks hook order.
vi.mock("../settings/useMemoryInbox", () => ({
  useMemoryInbox: (options: { enabled?: boolean }) => {
    fixture.memoryInboxCalls.push(options.enabled);
    const [state] = useState({ phase: "loading" as const });
    return { state, busyId: null, refresh: vi.fn(), keep: vi.fn(), drop: vi.fn() };
  },
}));
vi.mock("@t3tools/client-runtime/state/assistant-home", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/assistant-home")>()),
  askAnswerMessageIds: () => new Set(),
  collectAskCards: () => [],
  collectPings: () => [],
  isGlobalAssistant: (project: { assistant?: unknown }) => project.assistant != null,
}));
vi.mock("./AssistantHeader", () => ({ AssistantHeader: () => null }));
vi.mock("./AssistantInbox", () => ({ AssistantInbox: () => null }));
vi.mock("./AssistantOverview", () => ({ AssistantOverview: () => null }));
vi.mock("./AssistantStatusBoard", () => ({ AssistantStatusBoard: () => null }));
vi.mock("./AssistantTodayEmpty", () => ({ AssistantTodayEmpty: () => null }));

const environmentId = EnvironmentId.make("env-1");
const coordinator = ThreadId.make("coordinator");
const assistantProject = {
  id: "assistant",
  environmentId,
  assistant: { coordinatorThreadId: coordinator, schedules: [] },
} as never;
const normalProject = { id: "hometrace", environmentId } as never;

function Probe(props: { readonly project: never }) {
  const chrome = useAssistantChatChrome({
    project: props.project,
    environmentId,
    threadId: coordinator,
    runtimeMode: "full-access" as never,
    activities: [],
    messages: [],
    rightPanelOpen: false,
  });
  return chrome === null ? "normal" : "assistant";
}

let renderer: ReactTestRenderer | undefined;
afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  fixture.memoryInboxCalls.length = 0;
});

it("keeps hook order when moving between a normal thread and an Assistant channel", async () => {
  await act(async () => {
    renderer = create(<Probe project={normalProject} />);
  });
  expect(renderer!.toJSON()).toBe("normal");
  await act(async () => renderer!.update(<Probe project={assistantProject} />));
  expect(renderer!.toJSON()).toBe("assistant");
  await act(async () => renderer!.update(<Probe project={normalProject} />));
  expect(renderer!.toJSON()).toBe("normal");
  // The inbox hook runs on every render and only polls for the Assistant.
  expect(fixture.memoryInboxCalls).toContain(false);
  expect(fixture.memoryInboxCalls).toContain(true);
});

function HomeProbe(props: {
  readonly messages: ReadonlyArray<{ readonly createdAt: string }>;
  readonly onChrome: (chrome: ReturnType<typeof useAssistantChatChrome>) => void;
}) {
  const chrome = useAssistantChatChrome({
    project: assistantProject,
    environmentId,
    threadId: coordinator,
    runtimeMode: "full-access" as never,
    activities: [],
    messages: props.messages as never,
    rightPanelOpen: false,
  });
  props.onChrome(chrome);
  return null;
}

function showEarlierOf(chrome: ReturnType<typeof useAssistantChatChrome>) {
  return (chrome!.header as { props: { onShowEarlier?: () => void } }).props.onShowEarlier;
}

it("shows Show earlier chats only while the away home covers Today", async () => {
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
  let chrome: ReturnType<typeof useAssistantChatChrome> = null;
  const onChrome = (next: typeof chrome) => {
    chrome = next;
  };

  await act(async () => {
    renderer = create(<HomeProbe messages={[{ createdAt: hoursAgo(1) }]} onChrome={onChrome} />);
  });
  expect(chrome!.inbox).toBeNull();
  expect(showEarlierOf(chrome)).toBeUndefined();
  await act(async () => renderer!.unmount());
  renderer = undefined;

  await act(async () => {
    renderer = create(<HomeProbe messages={[{ createdAt: hoursAgo(7) }]} onChrome={onChrome} />);
  });
  expect(chrome!.inbox).not.toBeNull();
  const showEarlier = showEarlierOf(chrome);
  expect(showEarlier).toBeDefined();
  await act(async () => showEarlier!());
  expect(chrome!.inbox).toBeNull();
  expect(showEarlierOf(chrome)).toBeUndefined();
});
