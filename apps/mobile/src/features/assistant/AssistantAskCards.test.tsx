import type { AssistantAskCard } from "@t3tools/client-runtime/state/assistant-home";
import { EnvironmentId } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { AssistantAskCards } from "./AssistantScreenParts";

vi.mock("react-native", () => ({
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Pressable: ({
    accessibilityState,
    children,
  }: {
    accessibilityState: { expanded: boolean };
    children: ReactNode;
  }) => <button aria-expanded={accessibilityState.expanded}>{children}</button>,
}));
vi.mock("../../components/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ProjectFavicon", () => ({ ProjectFavicon: () => null }));
vi.mock("../../components/FoundationSurfaces", () => ({
  PillButton: () => null,
  RaisedCard: () => null,
}));
vi.mock("./NeedsYouList", () => ({ AssistantSectionHeader: () => null }));

it("starts both single and fan-out asks folded, even with an answer", () => {
  const target = { projectId: "app", title: "App", coordinatorThreadId: "thread", answer: null };
  const ask: AssistantAskCard = {
    askId: "single",
    activityId: "activity",
    title: "Check build",
    question: "Verify **build**.",
    createdAt: "2026-12-01T00:00:00Z",
    targets: [target],
    answeredCount: 0,
  };
  const fanout = {
    ...ask,
    askId: "fanout",
    title: "Check clients",
    targets: [
      target,
      {
        projectId: "site",
        title: "Site",
        coordinatorThreadId: "other",
        answer: { createdAt: ask.createdAt, text: "**Done**", messageId: "reply" },
      },
    ],
    answeredCount: 1,
  };
  const markdown = vi.fn(() => null);
  const html = renderToStaticMarkup(
    <AssistantAskCards
      environmentId={EnvironmentId.make("local")}
      projectsById={new Map()}
      cards={[ask, fanout]}
      renderMarkdown={markdown}
    />,
  );
  expect(html.match(/aria-expanded="false"/g)).toHaveLength(2);
  for (const label of ["Asked App", "Waiting", "Asked 2 coordinators", "1 answered"])
    expect(html).toContain(label);
  // Folded, an ask is the one gray line; its question shows once opened.
  expect(html).not.toContain("Check build");
  expect(markdown).not.toHaveBeenCalled();
});
