import { useComposerDraftStore } from "../../composerDraftStore";
import { scopeThreadRef, scopedThreadKey } from "@cp/client-runtime/environment";
import { EnvironmentId, ThreadId, parseStatusReply } from "@cp/contracts";
import { retireConfirmedRetries, useQueuedMessageStore } from "../../queuedMessageStore";
import {
  enqueueComposerReply,
  statusDraftReplaced,
  setComposerReply,
  clearComposerReply,
} from "../chat/composerReplyContext";
import { applyStatusReplyTag, statusReplyTagFor, useStatusReplyStore } from "./statusReplyStore";
import {
  isRecommendationPending,
  recommendationReplyText,
  sentRecommendationKeys,
} from "./projectStatus.logic";
import type { ProjectStatus } from "@cp/contracts";
import { act, useState } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vite-plus/test";
import { requestStatusCard, useStatusCard, type CardActions } from "./StatusCard";

const first = {
  question: "Post the notes?",
  recommendation: "Post now.",
  answer: "Post",
  openedAt: "2026-12-21T00:00:00Z",
};
const second = {
  ...first,
  question: "Include links?",
  answer: "Include",
  openedAt: "2026-12-21T00:01:00Z",
};
const row: ProjectStatus = {
  nextDeploy: true,
  id: "notes",
  title: "Notes",
  summary: "Drafted",
  state: "needs-you",
  questions: [first, second],
  updatedAt: first.openedAt,
};
const answer = vi.fn(async () => ({ queued: true }));
function Fixture({
  status = row,
  scope = "a",
  ready = true,
  history,
  legacy,
  send = answer,
  paused,
}: {
  status?: ProjectStatus;
  scope?: string;
  ready?: boolean;
  history?: CardActions["history"];
  legacy?: CardActions["legacy"];
  send?: CardActions["answer"] | null;
  paused?: string;
}) {
  const { button, card } = useStatusCard(
    [status],
    {
      updating: [],
      ...(paused ? { paused } : {}),
      ...(legacy ? { legacy } : {}),
      ...(send ? { answer: send } : {}),
      ...(history ? { history } : {}),
    },
    scope,
    ready ? scope : null,
  );
  return (
    <>
      {button}
      {card}
    </>
  );
}
it("preserves partial answers across hide and back, isolates project drafts and only submits current versions", async () => {
  vi.stubGlobal("window", new EventTarget());
  let view!: ReactTestRenderer;
  const click = async (label: string, index = 0) =>
    act(async () => {
      const target = view.root
        .findAllByType("button")
        .filter(
          (b) =>
            b.props["aria-label"] === label ||
            b.findAll((n) => n.children.includes(label)).length > 0 ||
            b.children.includes(label),
        )[index];
      if (!target) throw new Error("Missing " + label);
      target.props.onClick();
    });
  try {
    await act(async () => {
      view = create(<Fixture />);
    });
    await click("Status");
    await click("Post");
    await click("Something else", 1);
    await act(async () =>
      view.root.findByType("input").props.onChange({ target: { value: "Only public ones" } }),
    );
    await click("Status");
    await click("Status");
    expect(view.root.findByType("input").props.value).toBe("Only public ones");
    await click("Next deploy");
    await click("Notes");
    const changed = { ...row, questions: [{ ...first, openedAt: "2026-12-21T00:02:00Z" }, second] };
    await act(async () => view.update(<Fixture status={changed} />));
    await click("Submit");
    expect(answer).toHaveBeenCalledExactlyOnceWith(changed, [
      { openedAt: second.openedAt, response: "Only public ones" },
    ]);
    await click("Something else", 1);
    await act(async () =>
      view.root.findByType("input").props.onChange({ target: { value: "Review first" } }),
    );
    await act(async () => view.update(<Fixture scope="b" />));
    await click("Status");
    expect(view.root.findAllByType("input")).toHaveLength(0);
    await act(async () => view.update(<Fixture status={changed} />));
    await click("Status");
    expect(view.root.findByType("input").props.value).toBe("Review first");
    await act(async () => view.update(<Fixture status={row} />));
    expect(view.root.findAllByType("input")).toHaveLength(0);
    expect(view.root.findByType("footer").findByType("span").children.join("")).toBe("1 of 2");
  } finally {
    await act(async () => view?.unmount());
    vi.unstubAllGlobals();
  }
});

it("shows the user's linked action alongside history without answer controls", async () => {
  vi.stubGlobal("window", new EventTarget());
  let view!: ReactTestRenderer;
  const status: ProjectStatus = {
    ...row,
    kind: "your-move",
    action: "Review the notes",
    detail: "Your review lets the team publish the guide.",
    url: "https://example.org/notes",
  };
  const history = async () => ({
    updates: [{ text: "The draft is ready.", at: first.openedAt, actor: "coordinator" as const }],
  });
  try {
    await act(async () => {
      view = create(<Fixture status={status} history={history} />);
    });
    await act(async () => view.root.findByProps({ className: "sc-toggle" }).props.onClick());
    const link = view.root.findByType("a");
    expect(link.children).toEqual([status.action]);
    expect(link.props.href).toBe(status.url);
    expect(
      view.root
        .findByProps({ "aria-label": "Updates" })
        .findAllByType("p")
        .map((p) => p.children[0]),
    ).toEqual([status.detail, "The draft is ready."]);
    expect(view.root.findAllByProps({ "aria-label": "Decisions" })).toHaveLength(0);
    expect(view.root.findAllByType("footer")).toHaveLength(0);
    await act(async () =>
      view.update(<Fixture status={{ ...status, url: undefined }} history={history} />),
    );
    expect(view.root.findAllByType("a")).toHaveLength(0);
    expect(view.root.findByProps({ className: "sc-action" }).children).toEqual([status.action]);
  } finally {
    await act(async () => view?.unmount());
    vi.unstubAllGlobals();
  }
});

it("keeps drafts across remounts, moves and failed batches and locks duplicate sends", async () => {
  vi.stubGlobal("window", new EventTarget());
  let view!: ReactTestRenderer;
  let confirm!: (result: { queued: boolean }) => void;
  const pending = new Promise<{ queued: boolean }>((resolve) => {
    confirm = resolve;
  });
  const send = vi.fn().mockRejectedValueOnce(new Error("changed")).mockReturnValueOnce(pending);
  const fixture = (status: ProjectStatus, readOnly = false) => (
    <Fixture status={status} scope="test:batch" send={readOnly ? null : send} />
  );
  const open = async () => {
    await act(async () => view.root.findByProps({ className: "sc-toggle" }).props.onClick());
  };
  const submit = () => view.root.findByType("footer").findByType("button");
  const input = () => view.root.findByType("input");
  const toggle = () =>
    window.dispatchEvent(Object.assign(new Event("keydown"), { key: "g", metaKey: true }));
  try {
    await act(async () => {
      view = create(fixture(row));
    });
    await open();
    await act(async () => {
      const [one, , , two] = view.root.findByType("ol").findAllByType("button");
      one!.props.onClick();
      two!.props.onClick();
    });
    await act(async () => input().props.onChange({ target: { value: "Limit links" } }));
    await act(async () => {
      toggle();
    });
    await act(async () => {
      toggle();
    });
    expect(input().props.value).toBe("Limit links");
    const moved = { ...row, nextDeploy: true };
    await act(async () => view.update(fixture(moved, true)));
    expect(submit().props.disabled).toBe(true);
    expect(input().props.disabled).toBe(true);
    await act(async () => submit().props.onClick());
    expect(send).not.toHaveBeenCalled();
    await act(async () => view.update(fixture(moved)));
    await act(async () => submit().props.onClick());
    expect(send).toHaveBeenCalledWith(moved, [
      { openedAt: first.openedAt, response: "Post" },
      { openedAt: second.openedAt, response: "Limit links" },
    ]);
    expect(input().props.value).toBe("Limit links");
    await act(async () => {
      submit().props.onClick();
      submit().props.onClick();
    });
    await act(async () => view.unmount());
    await act(async () => {
      view = create(fixture(moved));
    });
    await open();
    expect(input().props.value).toBe("Limit links");
    expect(submit().props.disabled).toBe(true);
    await act(async () => submit().props.onClick());
    expect(send).toHaveBeenCalledTimes(2);
    await act(async () => confirm({ queued: false }));
    expect(view.root.findAllByType("input")).toHaveLength(0);
    expect(
      view.root
        .findByType("ol")
        .findAllByType("button")
        .every((b) => b.props.disabled),
    ).toBe(true);
    await act(async () =>
      view.update(
        fixture({ ...moved, questions: [{ ...first, openedAt: "2026-12-21T00:33:00Z" }] }),
      ),
    );
    expect(view.root.findByType("ol").findAllByType("button")[0]!.props.disabled).toBe(false);
  } finally {
    await act(async () => view?.unmount());
    vi.unstubAllGlobals();
  }
});

it("opens the single decision directly from Status without Summary or a portal slot", async () => {
  vi.stubGlobal("window", new EventTarget());
  const status: ProjectStatus = {
    id: row.id,
    nextDeploy: true,
    title: row.title,
    state: row.state,
    summary: row.summary,
    updatedAt: row.updatedAt,
    decision: { ...first, secondAnswer: "Wait" },
  };
  const legacy = { pending: () => false, answer: vi.fn(), other: vi.fn() };
  let view!: ReactTestRenderer;
  try {
    await act(async () => {
      view = create(<Fixture status={status} send={null} legacy={legacy} />);
    });
    await act(async () => view.root.findByProps({ className: "sc-toggle" }).props.onClick());
    const button = (text: string) =>
      view.root.findAllByType("button").find((b) => b.children.includes(text))!;
    await act(async () => view.update(<Fixture status={status} send={null} />));
    expect(button("Wait").props.disabled).toBe(true);
    expect(button("Other").props.disabled).toBe(true);
    await act(async () => view.update(<Fixture status={status} send={null} legacy={legacy} />));
    await act(async () => button("Wait").props.onClick());
    expect(legacy.answer).toHaveBeenCalledExactlyOnceWith(status, true);
    await act(async () =>
      view.update(
        <Fixture status={status} send={null} legacy={{ ...legacy, pending: () => true }} />,
      ),
    );
    expect(button("Sending...").props.disabled).toBe(true);
    expect(button("Wait").props.disabled).toBe(true);
    expect(button("Other").props.disabled).toBe(true);
    await act(async () => view.update(<Fixture status={status} send={null} legacy={legacy} />));
    await act(async () => button("Other").props.onClick());
    expect(legacy.other).toHaveBeenCalledExactlyOnceWith(status);
    expect(view.root.findAllByType("section")).toHaveLength(0);
  } finally {
    await act(async () => view?.unmount());
    vi.unstubAllGlobals();
  }
});

it.each(["confirmed", "rejected"])(
  "keeps a replacement batch draft when the previous request is %s",
  async (outcome) => {
    vi.stubGlobal("window", new EventTarget());
    let view!: ReactTestRenderer;
    let resolve!: (value: { queued: boolean }) => void;
    let reject!: (reason: Error) => void;
    const pending = new Promise<{ queued: boolean }>((accept, fail) => {
      resolve = accept;
      reject = fail;
    });
    const send = vi.fn().mockReturnValueOnce(pending).mockResolvedValue({ queued: true });
    const replacement = { ...first, openedAt: "2026-12-21T00:03:00Z" };
    const changed = { ...row, questions: [second, replacement] };
    const fixture = (status: ProjectStatus) => (
      <Fixture scope={"pending:" + outcome} status={status} send={send} />
    );
    const controls = () => view.root.findByType("ol").findAllByType("button");
    const submit = () => view.root.findByType("footer").findByType("button");
    const input = () => view.root.findByType("input");
    try {
      await act(async () => {
        view = create(fixture(row));
      });
      await act(async () => view.root.findByProps({ className: "sc-toggle" }).props.onClick());
      await act(async () => controls()[0]!.props.onClick());
      await act(async () => submit().props.onClick());
      expect(send).toHaveBeenCalledWith(row, [{ openedAt: first.openedAt, response: "Post" }]);
      await act(async () => view.update(fixture(changed)));
      expect(controls()[3]!.props.disabled).toBe(false);
      await act(async () => controls()[3]!.props.onClick());
      await act(async () => input().props.onChange({ target: { value: "Wait until tomorrow" } }));
      await act(async () => {
        if (outcome === "confirmed") resolve({ queued: false });
        else reject(new Error("replaced"));
      });
      expect(input().props.value).toBe("Wait until tomorrow");
      expect(submit().props.disabled).toBe(false);
      await act(async () => submit().props.onClick());
      expect(send).toHaveBeenLastCalledWith(changed, [
        { openedAt: replacement.openedAt, response: "Wait until tomorrow" },
      ]);
      await act(async () => view.update(fixture(row)));
      expect(controls()[0]!.props.disabled).toBe(outcome === "confirmed");
      expect(controls()[0]!.props["aria-pressed"]).toBe(outcome === "rejected");
    } finally {
      await act(async () => view?.unmount());
      vi.unstubAllGlobals();
    }
  },
);

it.each(["confirmed", "rejected"])(
  "isolates the new legacy decision while the taken reply is %s",
  async (outcome) => {
    vi.stubGlobal("window", new EventTarget());
    let view!: ReactTestRenderer;
    const ref = scopeThreadRef(EnvironmentId.make("env"), ThreadId.make("decision:" + outcome));
    const key = scopedThreadKey(ref);
    const drafts = useComposerDraftStore.getState();
    const queue = useQueuedMessageStore.getState();
    const old: ProjectStatus = {
      id: row.id,
      nextDeploy: true,
      title: row.title,
      state: row.state,
      summary: row.summary,
      updatedAt: first.openedAt,
      decision: first,
    };
    const changed = { ...old, decision: second };
    const snapshot = {
      images: [],
      files: [],
      terminalContexts: [],
      reviewComments: [],
      previewAnnotations: [],
      submissionIntent: "foreground" as const,
      createdAt: first.openedAt,
    };
    const messages: { role: string; text: string }[] = [];
    const entries = () => useQueuedMessageStore.getState().queuesByThreadKey[key] ?? [];
    const tag = () => useStatusReplyStore.getState().tagsByThreadKey[key]!;
    const legacy: NonNullable<CardActions["legacy"]> = {
      pending: (status) =>
        isRecommendationPending({
          status,
          queue: entries(),
          sentKeys: sentRecommendationKeys(messages, [status]),
        }),
      answer: (status) =>
        queue.enqueue(key, {
          ...snapshot,
          prompt: recommendationReplyText(status, status.decision!),
        }),
      other: (status) => setComposerReply(key, { kind: "status", tag: statusReplyTagFor(status) }),
    };
    const fixture = (status: ProjectStatus) => (
      <Fixture scope={key} status={status} legacy={legacy} send={null} />
    );
    const button = (text: string) =>
      view.root.findAllByType("button").find((b) => b.children.includes(text))!;
    try {
      await act(async () => {
        view = create(fixture(old));
      });
      await act(async () => view.root.findByProps({ className: "sc-toggle" }).props.onClick());
      await act(async () => button("Post").props.onClick());
      await act(async () => view.update(fixture(old)));
      expect(button("Other").props.disabled).toBe(true);
      expect(button("Sending...").props.disabled).toBe(true);
      const taken = queue.take(key, entries()[0]!.id, null)!;
      expect(parseStatusReply(taken.prompt)?.revision).toBe(Date.parse(first.openedAt));
      await act(async () => view.update(fixture(changed)));
      expect(button("Include").props.disabled).toBe(false);
      await act(async () => button("Other").props.onClick());
      const draft = "Use only public links";
      drafts.setPrompt(ref, draft);
      const prompt = applyStatusReplyTag(drafts.getComposerDraft(ref)!.prompt, tag());
      expect(parseStatusReply(prompt)).toMatchObject({
        revision: Date.parse(second.openedAt),
        body: draft,
      });
      if (outcome === "confirmed") {
        messages.push({ role: "user", text: taken.prompt });
        retireConfirmedRetries(key, [taken]);
      } else queue.holdAtFront(key, taken);
      expect(legacy.pending(old)).toBe(true);
      expect(legacy.pending(changed)).toBe(false);
      expect(tag()).toEqual(statusReplyTagFor(changed));
      const fail = vi
        .spyOn(useQueuedMessageStore.getState(), "enqueue")
        .mockImplementationOnce(() => {
          throw new Error("queue unavailable");
        });
      try {
        expect(enqueueComposerReply(key, { ...snapshot, prompt }, tag(), null)).toBeNull();
        expect(drafts.getComposerDraft(ref)?.prompt).toBe(draft);
        expect(applyStatusReplyTag(draft, tag())).toBe(prompt);
      } finally {
        fail.mockRestore();
      }
      const sent = enqueueComposerReply(key, { ...snapshot, prompt }, tag(), null);
      expect(sent?.prompt).toBe(prompt);
      expect(tag()).toBeUndefined();
      retireConfirmedRetries(key, [taken]);
      expect(entries()).toEqual([sent]);
      await act(async () => view.root.findByProps({ className: "sc-toggle" }).props.onClick());
      expect(button("Sending...").props.disabled).toBe(true);
      expect(button("Other").props.disabled).toBe(true);
    } finally {
      drafts.clearComposerContent(ref);
      queue.drain(key);
      clearComposerReply(key);
      await act(async () => view?.unmount());
      vi.unstubAllGlobals();
    }
  },
);

it("does not clear a replacement reply or edited prose after attachment preparation", () => {
  const key = "coordinator:upload";
  const text = "Keep the draft";
  try {
    setComposerReply(key, { kind: "status", tag: statusReplyTagFor({ ...row, decision: first }) });
    const submitted = useStatusReplyStore.getState().tagsByThreadKey[key]!;
    expect(statusDraftReplaced(key, submitted, text, text)).toBe(false);
    expect(statusDraftReplaced(key, submitted, text, text + " edited")).toBe(true);
    setComposerReply(key, { kind: "status", tag: statusReplyTagFor({ ...row, decision: second }) });
    expect(statusDraftReplaced(key, submitted, text, text)).toBe(true);
    expect(parseStatusReply(applyStatusReplyTag(text, submitted))?.revision).toBe(
      Date.parse(first.openedAt),
    );
    expect(useStatusReplyStore.getState().tagsByThreadKey[key]?.openedAt).toBe(second.openedAt);
  } finally {
    clearComposerReply(key);
  }
});

it("waits for the targeted coordinator, opens once and falls back to the list for a replaced question", async () => {
  vi.stubGlobal("window", new EventTarget());
  let view!: ReactTestRenderer;
  try {
    requestStatusCard("target", { statusId: row.id, openedAt: first.openedAt });
    await act(async () => {
      view = create(<Fixture scope="unrelated" />);
    });
    expect(view.root.findAllByType("section")).toHaveLength(0);
    await act(async () => view.update(<Fixture scope="target" ready={false} />));
    expect(view.root.findAllByType("section")).toHaveLength(0);
    await act(async () => view.update(<Fixture scope="target" />));
    expect(view.root.findAllByType("ol")).toHaveLength(1);
    await act(async () => view.root.findByProps({ className: "sc-toggle" }).props.onClick());
    await act(async () => view.update(<Fixture scope="target" />));
    expect(view.root.findAllByType("section")).toHaveLength(0);
    await act(async () => {
      requestStatusCard("target", { statusId: row.id, openedAt: "old" });
      requestStatusCard("target", { statusId: row.id, openedAt: first.openedAt }, true);
    });
    expect(view.root.findAllByType("ul")).toHaveLength(1);
    expect(view.root.findAllByType("ol")).toHaveLength(0);
  } finally {
    await act(async () => view?.unmount());
    vi.unstubAllGlobals();
  }
});

it.each([true, false])(
  "opens the populated tab and replies without leaving a completed line, nextDeploy %s",
  async (nextDeploy) => {
    vi.stubGlobal("window", new EventTarget());
    const reply = vi.fn(async () => ({ queued: false }));
    const done: ProjectStatus = { ...row, nextDeploy, kind: "done", state: "done", questions: [] };
    function Card() {
      const { button, card } = useStatusCard(
        nextDeploy ? [{ ...done, id: "other", nextDeploy: false }, done] : [done],
        { updating: [], reply },
        "free-reply-" + nextDeploy,
      );
      return (
        <>
          {button}
          {card}
        </>
      );
    }
    let view!: ReactTestRenderer;
    try {
      await act(async () => {
        view = create(<Card />);
      });
      await act(async () => view.root.findByProps({ className: "sc-toggle" }).props.onClick());
      await act(async () => view.root.findByType("ul").findByType("button").props.onClick());
      const input = () => view.root.findByType("textarea");
      await act(async () => input().props.onChange({ target: { value: "What changed?" } }));
      await act(async () =>
        view.root.findByProps({ className: "sc-reply" }).findByType("button").props.onClick(),
      );
      expect(reply).toHaveBeenCalledWith(done, "What changed?", expect.any(String));
      expect(input().props.value).toBe("");
      expect(view.root.findByProps({ role: "status" }).children).toEqual(["Sent"]);
      const key = Object.assign(new Event("keydown", { cancelable: true }), {
        key: "g",
        metaKey: nextDeploy,
        ctrlKey: !nextDeploy,
      });
      await act(async () => {
        input().props.onKeyDown(key);
        if (!key.cancelBubble) window.dispatchEvent(key);
      });
      expect(key.defaultPrevented).toBe(true);
      expect(view.root.findAllByType("section")).toHaveLength(0);
    } finally {
      await act(async () => view?.unmount());
      vi.unstubAllGlobals();
    }
  },
);

it("keeps the amber header mark when only the other tab has a question", async () => {
  vi.stubGlobal("window", new EventTarget());
  let view!: ReactTestRenderer;
  function Tabs({ resolved }: { resolved: boolean }) {
    const { card, button } = useStatusCard(
      [
        { ...row, kind: "in-progress", state: "working", questions: [] },
        {
          ...row,
          id: "other",
          kind: "decide",
          nextDeploy: false,
          questions: resolved ? [] : [first],
        },
      ],
      { updating: [] },
      "tabs",
    );
    return (
      <>
        {button}
        {card}
      </>
    );
  }
  try {
    await act(async () => {
      view = create(<Tabs resolved={false} />);
    });
    await act(async () => view.root.findByProps({ className: "sc-toggle" }).props.onClick());
    expect(view.root.findByProps({ className: "sc-back" }).children).toContain("Everything else");
    const icon = () => view.root.findByProps({ className: "sc-toggle" });
    expect(icon().findByType("span").children).toEqual(["?"]);
    expect(icon().findByType("rect").props.fill).toBeUndefined();
    await act(async () => view.update(<Tabs resolved />));
    expect(icon().findAllByType("span")).toHaveLength(0);
  } finally {
    await act(async () => view?.unmount());
    vi.unstubAllGlobals();
  }
});

it("marks only the other list, prioritizes actions and clears live without moving tabs", async () => {
  vi.stubGlobal("window", new EventTarget());
  let view!: ReactTestRenderer;
  function Tabs({ rows }: { rows: ProjectStatus[] }) {
    const { card, button } = useStatusCard(rows, { updating: [] }, "dot");
    return (
      <>
        {button}
        {card}
      </>
    );
  }
  const action: ProjectStatus = { ...row, kind: "your-move", questions: [], id: "sign-in" };
  const other = { ...row, id: "other", nextDeploy: false };
  const inactive = () => view.root.findByProps({ "aria-pressed": false });
  const check = (color?: string, label?: string) => {
    expect(inactive().props["data-dot"]).toBe(color);
    expect(inactive().props["aria-label"]).toBe(label);
    expect(view.root.findByProps({ "aria-pressed": true }).props["data-dot"]).toBeUndefined();
  };
  try {
    await act(async () => {
      view = create(<Tabs rows={[row, other, action]} />);
    });
    await act(async () => view.root.findByProps({ className: "sc-toggle" }).props.onClick());
    check("question", "Everything else, question waiting");
    await act(async () => inactive().props.onClick());
    check("stuck", "Next deploy, action required");
    await act(async () =>
      view.update(<Tabs rows={[row, other, { ...action, dismissedAt: first.openedAt }]} />),
    );
    check("question", "Next deploy, question waiting");
    await act(async () =>
      view.update(
        <Tabs
          rows={[
            other,
            { ...row, questions: [{ ...first, heldAt: first.openedAt }] },
            { ...action, scheduleId: "nightly" },
            { ...action, id: "wait", state: "queued", kind: "waiting", signal: "risk" },
          ]}
        />,
      ),
    );
    check();
  } finally {
    await act(async () => view?.unmount());
    vi.unstubAllGlobals();
  }
});

it("hides legacy receipt detail while keeping the decision and its readable context", async () => {
  vi.stubGlobal("window", new EventTarget());
  let view!: ReactTestRenderer;
  const fixture = (detail: string) => (
    <Fixture
      status={{ ...row, questions: [{ ...first, why: "Receipt abcdef123" }], detail }}
      scope="legacy-decision"
    />
  );
  try {
    await act(async () => {
      view = create(fixture("Assignment ID: internal-only"));
    });
    await act(async () => view.root.findByProps({ className: "sc-toggle" }).props.onClick());
    const text = () => JSON.stringify(view.toJSON());
    expect(text()).toContain(first.question);
    expect(text()).not.toContain("internal-only");
    expect(text()).not.toContain("abcdef123");
    await act(async () => view.update(fixture("The notes are ready to publish.")));
    expect(text()).toContain("The notes are ready to publish.");
  } finally {
    await act(async () => view?.unmount());
    vi.unstubAllGlobals();
  }
});

it("opens a specific question in the controlled panel, keeps action priority and leaves the closed conversation alone", async () => {
  vi.stubGlobal("window", new EventTarget());
  let view!: ReactTestRenderer;
  const show = vi.fn(),
    close = vi.fn();
  function Board({ open, answered = false }: { open: boolean; answered?: boolean }) {
    const { card, button } = useStatusCard(
      [
        { ...row, questions: answered ? [] : row.questions! },
        { ...row, id: "login", kind: "your-move", questions: [], nextDeploy: false },
      ],
      { updating: [], answer },
      "controlled",
      "controlled",
      { open, show, close },
    );
    return (
      <>
        {button}
        {card}
      </>
    );
  }
  try {
    await act(async () => {
      view = create(<Board open={false} />);
    });
    expect(view.root.findByProps({ "aria-label": "Status" }).props["aria-description"]).toBe(
      "Action needed",
    );
    expect(JSON.stringify(view.toJSON())).not.toContain(first.question);
    await act(async () => view.root.findByProps({ className: "sc-toggle" }).props.onClick());
    expect(show).toHaveBeenCalledOnce();
    await act(async () => view.update(<Board open />));
    expect(view.root.findByProps({ "aria-pressed": true }).children).toContain("Everything else");
    await act(async () =>
      requestStatusCard("controlled", { statusId: row.id, openedAt: second.openedAt }),
    );
    const content = JSON.stringify(view.toJSON());
    expect(content.indexOf(second.question)).toBeLessThan(content.lastIndexOf(first.question));
    await act(async () => view.update(<Board open answered />));
    await act(async () => view.root.findByProps({ className: "sc-toggle" }).props.onClick());
    expect(close).toHaveBeenCalledOnce();
  } finally {
    await act(async () => view?.unmount());
    vi.unstubAllGlobals();
  }
});

it("moves a sole action to the named destination and back without leaving detail", async () => {
  vi.stubGlobal("window", new EventTarget());
  let view!: ReactTestRenderer;
  const action: ProjectStatus = { ...row, kind: "your-move", questions: [], action: "Sign in" };
  function Board() {
    const [nextDeploy, setNextDeploy] = useState(true);
    const { button, card } = useStatusCard(
      [{ ...action, nextDeploy }],
      { updating: [], move: async (_, next) => setNextDeploy(next) },
      "move",
    );
    return (
      <>
        {button}
        {card}
      </>
    );
  }
  try {
    await act(async () => {
      view = create(<Board />);
    });
    await act(async () => view.root.findByProps({ className: "sc-toggle" }).props.onClick());
    for (const name of ["Everything else", "Next deploy"]) {
      const move = view.root.findByProps({ className: "sc-move" });
      expect(move.children.join("")).toBe("Move to " + name);
      await act(async () => move.props.onClick());
      expect(view.root.findByProps({ className: "sc-back" }).children).toContain(name);
      expect(view.root.findByProps({ className: "sc-action" }).children).toContain("Sign in");
    }
  } finally {
    await act(async () => view?.unmount());
    vi.unstubAllGlobals();
  }
});

it("says once in the list why updates are paused, and drops it when they resume", async () => {
  vi.stubGlobal("window", new EventTarget());
  const text = "Status updates are paused: Claude isn't signed in on Studio.";
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(<Fixture scope="paused" paused={text} />);
  });
  await act(async () => root.root.findByProps({ "aria-label": "Status" }).props.onClick());
  const back = root.root.findAllByProps({ className: "sc-back" })[0];
  if (back) await act(async () => back.props.onClick());
  const notices = () => root.root.findAll((node) => node.props.className === "sc-paused");
  expect(notices().map((node) => node.children)).toEqual([[text]]);
  await act(async () => root.update(<Fixture scope="paused" />));
  expect(notices()).toEqual([]);
  await act(async () => root.unmount());
});
