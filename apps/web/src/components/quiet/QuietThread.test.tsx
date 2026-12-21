import { AnswerReceipt, AnswerReceipts, RetryAnswer } from "./AnswerReceipt";
import type { AssistantNeedsYouEntry, QuietDecision, QuietThreadState } from "@t3tools/contracts";
import { act, useLayoutEffect } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { requestDecision } from "./decisionRequest";
import { QuietThread } from "./QuietThread";
import { useQuietDraft } from "./useQuietDraft";
import { useDecisionRound } from "../status/useDecisionRound";

vi.mock("../status/useAllProjectDecisions", () => ({
  decisionEntryKey: (entry: AssistantNeedsYouEntry) =>
    JSON.stringify([entry.projectId, entry.status.id, entry.status.decision.openedAt]),
}));
const at = "2026-12-19T21:00:00Z";
function choice(id: string): QuietDecision {
  return {
    id,
    projectId: "p",
    statusId: id,
    question: `Choose ${id}?`,
    answer: "Keep",
    recommendation: "Keep the original",
    version: at,
    openedAt: at,
  };
}
const first = choice("first");
const second = choice("second");
const state: QuietThreadState = {
  revision: 1,
  readRevision: 0,
  updatedAt: at,
  items: [],
  decisions: [first, second],
  history: [],
  activeCount: 1,
  alertIds: [],
  activity: [],
};
const entry = (d: QuietDecision) =>
  ({
    projectId: d.projectId,
    status: { id: d.id, decision: d },
  }) as unknown as AssistantNeedsYouEntry;
let renderer: ReactTestRenderer;
afterEach(async () => {
  await act(() => renderer.unmount());
});

it("selects the second card from the displayed order, stays on that version, closes and reopens safely", async () => {
  let round!: ReturnType<typeof useDecisionRound>;
  function Panel({ entries }: { entries: AssistantNeedsYouEntry[] }) {
    const value = useDecisionRound({
      threadKey: "thread",
      showSummary: () => {},
      entries,
      isPending: () => false,
    });
    useLayoutEffect(() => {
      round = value;
    }, [value]);
    return null;
  }
  const select = () =>
    requestDecision({ threadKey: "thread", target: second, order: [first, second] });
  await act(() => {
    renderer = create(<Panel entries={[entry(second), entry(first)]} />);
  });
  await act(select);
  expect(round.current?.status.id).toBe("second");
  expect(round.position).toBe(2);
  await act(() =>
    requestDecision({
      threadKey: "thread",
      target: first,
      order: [first, second],
      automatic: true,
    }),
  );
  expect(round.current?.status.id).toBe("second");
  await act(() => round.close());
  expect(round.open).toBe(false);
  await act(select);
  await act(() => renderer.update(<Panel entries={[entry(first), entry(second)]} />));
  expect(round.current?.status.id).toBe("second");
  await act(() =>
    renderer.update(<Panel entries={[entry(first), entry({ ...second, answer: "Split" })]} />),
  );
  expect(round.current).toBeNull();
  expect(round.changed).toBe(true);
});
it("retains the draft revision across an update, then releases it for the next draft", async () => {
  let captured: number | undefined;
  function Draft({ revision, editing }: { revision: number; editing: boolean }) {
    const value = useQuietDraft("conversation", { ...state, revision }, editing);
    useLayoutEffect(() => {
      captured = value.revision;
    }, [value]);
    return null;
  }
  await act(() => {
    renderer = create(<Draft revision={1} editing={false} />);
  });
  await act(() => renderer.update(<Draft revision={1} editing />));
  await act(() => renderer.unmount());
  await act(() => {
    renderer = create(<Draft revision={2} editing />);
  });
  expect(captured).toBe(1);
  await act(() => renderer.update(<Draft revision={2} editing={false} />));
  expect(captured).toBe(2);
});
it("keeps waiting-only Assistant threads silent and never renders raw Assistant activity", async () => {
  const view = (kind: string) => (
    <QuietThread
      state={{
        ...state,
        decisions: [],
        activity: [
          { id: "1", at, source: "Private worker", action: "Agent turn", result: "Private result" },
        ],
        items: [{ id: "i", projectId: "p", statusId: "s", updatedAt: at, text: "Review", kind }],
      }}
      projectName={() => "Project"}
      openDecision={() => {}}
    />
  );
  await act(() => {
    renderer = create(view("waiting"));
  });
  expect(renderer.toJSON()).toBeNull();
  await act(() => renderer.update(view("risk")));
  const trigger = renderer.root.findByType("button");
  await act(() => trigger.props.onClick());
  expect(JSON.stringify(renderer.toJSON())).not.toContain("Private");
  expect(renderer.root.findByProps({ role: "region" })).toBeDefined();
});

it.each([true])(
  "moves the unread dot off the line while scrolled up (Assistant %s)",
  async (assistant) => {
    const view = (scrollCaretVisible: boolean) => (
      <QuietThread
        state={state}
        scrollCaretVisible={scrollCaretVisible}
        {...(assistant ? { projectName: () => "Site" } : {})}
        openDecision={() => {}}
      />
    );
    await act(() => {
      renderer = create(view(false));
    });
    const dots = () =>
      renderer.root.findAll(
        (node) => node.type === "span" && node.props.className?.includes("dot-done"),
      );
    expect(dots()).toHaveLength(1);
    await act(() => renderer.update(view(true)));
    expect(dots()).toHaveLength(0);
    await act(() => renderer.update(view(false)));
    expect(dots()).toHaveLength(1);
  },
);

it("shows only project stops and decisions through the Assistant pager", async () => {
  const row = {
    id: JSON.stringify(["e", "p", "c", "s"]),
    projectId: "p",
    environmentId: "e",
    coordinatorThreadId: "c",
    projectTitle: "Atlas",
    statusId: "s",
    updatedAt: at,
    kind: "risk",
    title: "Review rollout",
    text: "Private result",
    url: "https://private.invalid",
  };
  const progress = { ...row, kind: "in-progress", title: "3 of 4 checks passed" };
  const legacy = {
    id: "checkpoint:x",
    projectId: "p",
    statusId: "x",
    kind: "hold",
    updatedAt: at,
    text: "Private worker",
    url: row.url,
  };
  const data = {
    ...state,
    revision: 3,
    items: [progress, row, legacy],
    history: [
      { ...state, decisions: [choice("prior")], items: [progress, legacy] },
      { ...state, revision: 2, decisions: [], items: [progress] },
    ],
  };
  await act(() => {
    renderer = create(
      <QuietThread state={data} projectName={() => "Atlas"} openDecision={() => {}} />,
    );
  });
  const trigger = renderer.root.findByType("button");
  expect(trigger.props["aria-label"]).toContain("Risk · Atlas · Review rollout");
  await act(() => trigger.props.onClick());
  const check = () => {
    expect(JSON.stringify(renderer.toJSON())).not.toMatch(/Private|private.invalid|checks passed/);
    expect(renderer.root.findAllByType("a")).toHaveLength(0);
  };
  check();
  await act(() => renderer.root.findByProps({ "aria-label": "Earlier version" }).props.onClick());
  check();
  expect(JSON.stringify(renderer.toJSON())).toContain("Choose prior?");
  expect(JSON.stringify(renderer.toJSON())).toContain("On hold");
  expect(trigger.props["aria-label"]).toContain("Review rollout");
});
it("retries only failed answers from the matching user bubble", async () => {
  const retry = vi.fn();
  const answer = {
    projectId: "p",
    coordinatorThreadId: "c",
    statusId: "s",
    version: at,
    messageId: "m",
    answeredAt: at,
  };
  const view = (stage: "failed" | "delivered") => (
    <RetryAnswer value={retry}>
      <AnswerReceipts value={[{ ...answer, stage, retryable: stage === "failed" }]}>
        <AnswerReceipt messageId="m" />
        <AnswerReceipt messageId="other" />
      </AnswerReceipts>
    </RetryAnswer>
  );
  await act(() => {
    renderer = create(view("failed"));
  });
  expect(renderer.root.findAllByProps({ role: "status" })).toHaveLength(1);
  await act(() => {
    renderer.root.findByType("button").props.onClick();
  });
  expect(retry).toHaveBeenCalledWith("m");
  await act(() => renderer.update(view("delivered")));
  expect(renderer.root.findAllByType("button")).toHaveLength(0);
  expect(JSON.stringify(renderer.toJSON())).toContain("Delivered");
});

it("requires an explicit switch for a draft started before the first question", async () => {
  let current!: ReturnType<typeof useQuietDraft>;
  function Draft({ ready }: { ready: boolean }) {
    const value = useQuietDraft("new-conversation", ready ? state : undefined, true);
    useLayoutEffect(() => {
      current = value;
    }, [value]);
    return null;
  }
  await act(() => {
    renderer = create(<Draft ready={false} />);
  });
  await act(() => renderer.update(<Draft ready />));
  expect(current.revision).toBe(0);
  await act(() => current.switchRevision());
  expect(current.revision).toBe(state.revision);
});

it("never binds a restored unversioned draft to the current list", async () => {
  let revision: number | undefined;
  function Draft() {
    const value = useQuietDraft("restored-draft", state, true);
    useLayoutEffect(() => {
      revision = value.revision;
    }, [value]);
    return null;
  }
  await act(() => {
    renderer = create(<Draft />);
  });
  expect(revision).toBe(0);
});
