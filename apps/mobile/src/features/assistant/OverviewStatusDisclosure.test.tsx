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
vi.mock("../../state/projects", () => ({ projectEnvironment: { automateStatus: {} } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../state/entities", () => ({ useThreadShell: () => null }));
vi.mock("../tasks/useMobileTasks", () => ({
  useMobileTasks: () => ({ tasks: [], environmentId: null }),
}));
vi.mock("../tasks/taskUi", () => ({ useTaskPalette: () => ({}) }));
vi.mock("./useNeedsYouActions", () => ({ useOpenThread: () => vi.fn() }));

it("shows the Project board details only after expanding and keeps indirect automation read-only", () => {
  const at = "2026-12-02T13:00:00Z";
  const status: ProjectStatus = {
    id: "photos",
    state: "needs-you",
    kind: "decide",
    updatedAt: at,
    title: "Review photo labels",
    summary: "The inspection sample is ready.",
    detail: "Two labels differ.",
    agents: [ThreadId.make("coordinator-agent")],
    decision: {
      openedAt: at,
      question: "Keep the original labels?",
      recommendation: "Keep both full room names.",
      answer: "Keep names",
      why: "Captions are easier to scan.",
      deadline: "2026-12-03T13:00:00Z",
    },
  };
  const view = (expanded: boolean, direct: boolean) =>
    renderToStaticMarkup(
      <OverviewStatusDisclosure
        environmentId={EnvironmentId.make("peer")}
        projectId={ProjectId.make("sample")}
        machineLabel="MacBook"
        direct={direct}
        status={status}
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
    "1 linked agent",
    "Live state unavailable",
    "Updated",
    "Connect to MacBook",
  ])
    expect(expanded).toContain(detail);
  expect(expanded).toContain('disabled=""');
  expect(view(true, true)).not.toContain('disabled=""');
});
