import type { ProjectStatus } from "@cp/contracts";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vite-plus/test";
import { useStatusCard, type CardActions } from "./StatusCard";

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
  history,
  legacy,
  send = answer,
}: {
  status?: ProjectStatus;
  scope?: string;
  history?: CardActions["history"];
  legacy?: CardActions["legacy"];
  send?: CardActions["answer"] | null;
}) {
  const { button, card } = useStatusCard(
    [status],
    {
      updating: [],
      ...(legacy ? { legacy } : {}),
      ...(send ? { answer: send } : {}),
      ...(history ? { history } : {}),
    },
    scope,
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
    await click("Notes");
    await click("Post");
    await click("Something else", 1);
    await act(async () =>
      view.root.findByType("input").props.onChange({ target: { value: "Only public ones" } }),
    );
    await click("Hide Status");
    await click("Status");
    await click("Notes");
    expect(view.root.findByType("input").props.value).toBe("Only public ones");
    await click("Everything else");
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
    await click("Notes");
    expect(view.root.findAllByType("input")).toHaveLength(0);
    await act(async () => view.update(<Fixture status={changed} />));
    await click("Status");
    await click("Notes");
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
    url: "https://example.org/notes",
  };
  const history = async () => ({
    updates: [{ text: "The draft is ready.", at: first.openedAt, actor: "coordinator" as const }],
  });
  try {
    await act(async () => {
      view = create(<Fixture status={status} history={history} />);
    });
    await act(async () => view.root.findByProps({ "aria-label": "Status" }).props.onClick());
    await act(async () => view.root.findByType("ul").findByType("button").props.onClick());
    const link = view.root.findByType("a");
    expect(link.children).toEqual([status.action]);
    expect(link.props.href).toBe(status.url);
    expect(view.root.findByProps({ "aria-label": "Updates" }).findByType("p").children).toEqual([
      "The draft is ready.",
    ]);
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
    await act(async () => view.root.findByProps({ "aria-label": "Status" }).props.onClick());
    await act(async () => view.root.findByType("ul").findByType("button").props.onClick());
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
    await act(async () => view.root.findByType("ul").findByType("button").props.onClick());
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
    await act(async () => view.root.findByProps({ "aria-label": "Status" }).props.onClick());
    await act(async () => view.root.findByType("ul").findByType("button").props.onClick());
    const button = (text: string) =>
      view.root.findAllByType("button").find((b) => b.children.includes(text))!;
    await act(async () => button("Wait").props.onClick());
    expect(legacy.answer).toHaveBeenCalledExactlyOnceWith(status, true);
    await act(async () =>
      view.update(
        <Fixture status={status} send={null} legacy={{ ...legacy, pending: () => true }} />,
      ),
    );
    expect(button("Sending...").props.disabled).toBe(true);
    expect(button("Wait").props.disabled).toBe(true);
    await act(async () => view.update(<Fixture status={status} send={null} legacy={legacy} />));
    await act(async () => button("Other").props.onClick());
    expect(legacy.other).toHaveBeenCalledExactlyOnceWith(status);
    expect(view.root.findAllByType("section")).toHaveLength(0);
  } finally {
    await act(async () => view?.unmount());
    vi.unstubAllGlobals();
  }
});
