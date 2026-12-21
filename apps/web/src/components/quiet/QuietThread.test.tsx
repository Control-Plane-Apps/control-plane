import { quietUpdates } from "./quietUpdates";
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
it("keeps decisions reachable and does not collapse an expanded rollup on routine updates", async () => {
  const decisions = [first, second, choice("three"), choice("four")];
  const view = (activeCount: number) => (
    <QuietThread
      state={{ ...state, decisions, activeCount }}
      conversation
      openDecision={() => {}}
    />
  );
  await act(() => {
    renderer = create(view(3));
  });
  expect(renderer.root.findAllByType("li")).toHaveLength(3);
  await act(() => renderer.root.findAllByType("button").at(-1)?.props.onClick());
  await act(() => renderer.update(view(4)));
  expect(renderer.root.findAllByType("li")).toHaveLength(4);
  expect(renderer.root.findAllByType("article")).toHaveLength(1);
});
it("keeps routine progress compact while typing, but shows a hold immediately", async () => {
  const view = (kind: string) => (
    <QuietThread
      state={{
        ...state,
        decisions: [],
        items: [
          { id: "x", projectId: "p", statusId: "release", updatedAt: at, text: "Release", kind },
        ],
      }}
      conversation
      openDecision={() => {}}
    />
  );
  await act(() => {
    renderer = create(view("in-progress"));
  });
  expect(renderer.root.findAllByType("article")).toHaveLength(0);
  await act(() => renderer.update(view("hold")));
  expect(renderer.root.findAllByType("article")).toHaveLength(1);
});

it("uses live decision order for older updates and retires closed actions", async () => {
  const openDecision = vi.fn();
  const snapshot = { ...state, decisions: [second] };
  const view = (decisions: QuietDecision[]) => (
    <QuietThread
      state={{ ...state, revision: 2, decisions, history: [snapshot] }}
      snapshot={snapshot}
      conversation={false}
      openDecision={openDecision}
    />
  );
  await act(() => {
    renderer = create(view([first, second]));
  });
  await act(() => renderer.root.findByType("li").findByType("button").props.onClick());
  expect(openDecision).toHaveBeenCalledWith(second, [first, second]);
  await act(() => renderer.update(view([first])));
  expect(renderer.root.findByType("li").findAllByType("button")).toHaveLength(0);
  const history = renderer.root.findByType("button");
  await act(() => history.props.onClick());
  expect(renderer.root.findAllByType("details")).toHaveLength(1);
  expect(history.props["aria-expanded"]).toBe(true);
});

it.each([
  [at, ["On hold"]],
  ["2026-12-20T01:00:00Z", ["Previous hold", "On hold"]],
  [null, ["Previous hold"]],
] as const)("labels only the current hold after reloading %s", async (updatedAt, labels) => {
  const hold = {
    id: "x",
    projectId: "p",
    statusId: "x",
    kind: "hold",
    text: "Preview",
    updatedAt: at,
  };
  const initial = { ...state, decisions: [], items: [hold] };
  const empty = { ...initial, revision: 2, items: [] };
  const current = structuredClone({
    ...initial,
    revision: 3,
    history: [initial, empty],
    items: updatedAt ? [{ ...hold, updatedAt }] : [],
  });
  await act(() => {
    renderer = create(
      <>
        {quietUpdates(current).map(({ id, snapshot }) => (
          <QuietThread
            key={id}
            state={current}
            snapshot={snapshot}
            conversation={false}
            openDecision={() => {}}
          />
        ))}
      </>,
    );
  });
  expect(
    renderer.root
      .findAllByType("article")
      .map((article) => article.findByType("p").findByType("span").children[0]),
  ).toEqual(labels);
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

it("shows a pulse once alongside decisions during a conversation after reconnect", async () => {
  const pulse = {
    id: "agent:pulse",
    statusId: "agent:pulse",
    projectId: "p",
    kind: "progress",
    updatedAt: at,
    text: "The build passed. Review is still running.",
  };
  const current = structuredClone({
    ...state,
    decisions: [first, second, choice("third")],
    items: [pulse, { ...pulse, id: "agent:build", kind: "done", text: "Build finished" }],
    history: [{ ...state, revision: 2, items: [{ ...pulse, text: "Unconfirmed" }] }],
  });
  const updates = quietUpdates(current);
  expect(updates).toHaveLength(1);
  expect(updates[0]?.snapshot.items).toEqual([pulse]);
  const openDecision = vi.fn();
  await act(() => {
    renderer = create(
      <QuietThread
        conversation
        state={current}
        snapshot={updates[0]!.snapshot}
        openDecision={openDecision}
      />,
    );
  });
  expect(renderer.root.findByType("ul").findByType("li").children).toContain(pulse.text);
  await act(() => renderer.root.findAllByType("li")[0]!.findByType("button").props.onClick());
  expect(openDecision).toHaveBeenCalledWith(first, current.decisions);
});

it("replies to the selected publication after replay without exposing activity details", async () => {
  const reply = vi.fn();
  const revision = (n: number) => {
    const updatedAt = `2026-12-19T21:0${n}:00Z`;
    return {
      ...state,
      revision: n,
      updatedAt,
      decisions: [],
      items: [
        {
          id: "agent:pulse",
          statusId: "agent:pulse",
          projectId: "p",
          kind: "progress",
          updatedAt,
          text: `• Desktop ${n} passed. Review starts next.\n• Mobile ${n} is blocked by a missing build.`,
        },
      ],
    };
  };
  const current = {
    ...revision(2),
    history: [revision(1), revision(1)],
    activity: [2, 1, 2].map((n) => ({
      id: "pulse:t:" + n,
      source: "Coordinator",
      action: "Progress update",
      at: revision(n).updatedAt,
      result: "Detail " + n,
    })),
  };
  await act(() => {
    renderer = create(
      <>
        {quietUpdates(current).map(({ snapshot, id }) => (
          <QuietThread
            key={id}
            reply={reply}
            state={current}
            snapshot={snapshot}
            conversation
            openDecision={() => {}}
          />
        ))}
      </>,
    );
  });
  expect(reply).not.toHaveBeenCalled();
  expect(
    renderer.root
      .findAllByType("ul")
      .map((list) => list.findAllByType("li").map((row) => row.children[0])),
  ).toEqual(
    [1, 2].map((n) => [
      `Desktop ${n} passed. Review starts next.`,
      `Mobile ${n} is blocked by a missing build.`,
    ]),
  );
  expect(
    renderer.root.findAllByType("button").filter((button) => button.children.includes("Reply")),
  ).toHaveLength(2);
  expect(JSON.stringify(renderer.toJSON())).not.toMatch(/Detail [12]|Show details|Hide details/);
  for (const n of [2, 1]) {
    const button = renderer.root.findByProps({ "aria-label": "Reply to update " + n });
    await act(() => button.props.onClick());
    expect(reply).toHaveBeenLastCalledWith({ item: revision(n).items[0], revision: n });
  }
});
