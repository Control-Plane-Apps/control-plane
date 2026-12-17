import { EnvironmentId, ProjectId, ThreadId, type ProjectStatus } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { OverviewStatusDisclosure } from "./OverviewStatusDisclosure";

vi.mock("react-native", () => ({
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Pressable: ({
    children,
    accessibilityState,
  }: {
    children: ReactNode;
    accessibilityState?: { expanded: boolean };
  }) => <button aria-expanded={accessibilityState?.expanded}>{children}</button>,
}));
vi.mock("../../components/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ThemedSwitch", () => ({
  ThemedSwitch: ({ disabled }: { disabled: boolean }) => (
    <input type="checkbox" disabled={disabled} />
  ),
}));
vi.mock("../../state/presentation", () => ({
  useEnvironmentPresentation: () => ({ isReady: true, presentation: null }),
}));
vi.mock("../../state/projects", () => ({ projectEnvironment: { automateStatus: {} } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../state/entities", () => ({
  useThreadShell: ({ threadId }: { threadId: string }) =>
    threadId === "id-agent"
      ? { title: threadId, archivedAt: null }
      : threadId === "blank-agent"
        ? { title: " ", archivedAt: null }
        : null,
}));
vi.mock("../tasks/useMobileTasks", () => ({
  useMobileTasks: () => ({ tasks: [], environmentId: null }),
}));
vi.mock("../tasks/taskUi", () => ({ useTaskPalette: () => ({}) }));
vi.mock("./useNeedsYouActions", () => ({ useOpenThread: () => vi.fn() }));

it("shows the Project board details only after expanding and preserves direct automation and shows relay opt-in as text", () => {
  const at = "2026-12-02T13:00:00Z";
  const status: ProjectStatus = {
    id: "photos",
    state: "needs-you",
    kind: "decide",
    updatedAt: at,
    title: "Review photo labels",
    summary: "The inspection sample is ready.",
    detail: "Two labels differ.",
    agents: [
      ThreadId.make("coordinator-agent"),
      ThreadId.make("unknown-agent"),
      ThreadId.make("blank-agent"),
      ThreadId.make("id-agent"),
      ThreadId.make("constructor"),
    ],
    decision: {
      openedAt: at,
      question: "Keep the original labels?",
      recommendation: "Keep both full room names.",
      answer: "Keep names",
      why: "Captions are easier to scan.",
      deadline: "2026-12-03T13:00:00Z",
    },
  };
  const view = (
    expanded: boolean,
    direct: boolean,
    agentTitles?: Readonly<Record<string, string>>,
    autoAccept?: NonNullable<ProjectStatus["decision"]>["autoAccept"],
  ) =>
    renderToStaticMarkup(
      <OverviewStatusDisclosure
        environmentId={EnvironmentId.make("peer")}
        projectId={ProjectId.make("sample")}
        agentTitles={agentTitles}
        direct={direct}
        status={{ ...status, decision: { ...status.decision!, autoAccept } }}
        ask={status.decision!.question}
        now={Date.parse(at)}
        expanded={expanded}
        onToggle={() => {}}
      />,
    );
  const collapsed = view(false, false);
  expect(collapsed).toContain('aria-expanded="false"');
  expect(collapsed).toContain("Keep the original labels?");
  expect(collapsed).not.toContain(status.detail);
  const expanded = view(true, false);
  for (const detail of [
    "Two labels differ.",
    "Captions are easier to scan.",
    "Keep both full room names.",
    "Updated",
    "Decide by",
  ])
    expect(expanded).toContain(detail);
  for (const missing of [
    "linked agent",
    "Live state unavailable",
    "unknown-agent",
    "Connect to",
    "checkbox",
    "goes ahead",
  ])
    expect(expanded).not.toContain(missing);
  const relay = view(
    true,
    false,
    {
      "coordinator-agent": "Review room photos",
      "blank-agent": "  ",
      "id-agent": "id-agent",
      unrelated: "Private thread",
    },
    { openedAt: at, enabledAt: at },
  );
  expect(relay).toContain("Review room photos");
  expect(relay).not.toContain("Private thread");
  expect(relay).not.toContain("unknown-agent");
  expect(relay).not.toContain("checkbox");
  expect(relay).not.toContain("id-agent");
  expect(relay).not.toContain("Decide by");
  expect(relay.match(/goes ahead/g)).toHaveLength(1);
  const direct = view(true, true);
  expect(direct).toContain('type="checkbox"');
  expect(direct).not.toContain('disabled=""');
  expect(direct).not.toContain("id-agent");
  expect(direct).not.toContain(" · idle");
});
