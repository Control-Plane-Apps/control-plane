import type { AssistantAskCard } from "@t3tools/client-runtime/state/assistant-home";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vite-plus/test";

import ChatMarkdown from "../ChatMarkdown";
import { AssistantTimelineCard, AssistantTimelineCardsContext } from "./AssistantTimelineCards";

vi.mock("../ChatMarkdown", () => ({ default: () => null }));

const target = {
  projectId: "site",
  title: "Site",
  coordinatorThreadId: "team",
  answer: null,
};

it.each([1, 2])("keeps a %i-coordinator ask folded until activated", async (count) => {
  const card: AssistantAskCard = {
    askId: "ask123",
    activityId: "activity",
    createdAt: "2026-12-01T00:00:00Z",
    title: "Check release",
    question: "Verify **release** readiness.",
    targets: Array.from({ length: count }, (_, i) => ({ ...target, projectId: "site-" + i })),
    answeredCount: 0,
  };
  const open = vi.fn();
  const render = (ask: AssistantAskCard) => (
    <AssistantTimelineCardsContext
      value={{
        asksByActivityId: new Map([[ask.activityId, ask]]),
        pingsByActivityId: new Map(),
        projectsById: new Map(),
        onOpenCoordinator: open,
        onPingReply: vi.fn(),
      }}
    >
      <AssistantTimelineCard
        workEntry={{
          id: ask.activityId,
          assistantCard: "ask",
          tone: "info",
          label: "",
          createdAt: ask.createdAt,
        }}
      />
    </AssistantTimelineCardsContext>
  );
  let mounted!: ReactTestRenderer;
  await act(async () => {
    mounted = create(render(card));
  });
  const toggle = () => mounted.root.findAllByType("button")[0]!;
  expect(toggle().props["aria-expanded"]).toBe(false);
  expect(JSON.stringify(mounted.toJSON())).toContain("Check release");
  expect(mounted.root.findAllByType(ChatMarkdown)).toHaveLength(0);
  await act(async () => {
    mounted.update(
      render({
        ...card,
        targets: card.targets.map((t, i) =>
          i === 0
            ? {
                ...t,
                answer: {
                  messageId: "answer",
                  createdAt: card.createdAt,
                  text: "**Ready** to ship.",
                },
              }
            : t,
        ),
        answeredCount: 1,
      }),
    );
  });
  expect(toggle().props["aria-expanded"]).toBe(false);
  await act(async () => toggle().props.onClick());
  expect(toggle().props["aria-expanded"]).toBe(true);
  expect(mounted.root.findAllByType(ChatMarkdown).map((node) => node.props.text)).toEqual([
    card.question,
    "**Ready** to ship.",
  ]);
  const links = mounted.root.findAllByType("button").slice(1);
  expect(links).toHaveLength(count);
  await act(async () => links[0]!.props.onClick());
  expect(open).toHaveBeenCalledWith("site-0");
  await act(async () => toggle().props.onClick());
  expect(mounted.root.findAllByType(ChatMarkdown)).toHaveLength(0);
  await act(async () => mounted.unmount());
});
