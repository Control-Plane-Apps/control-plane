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
const answer = vi.fn(async () => {});
function Fixture({
  status = row,
  scope = "a",
  history,
}: {
  status?: ProjectStatus;
  scope?: string;
  history?: CardActions["history"];
}) {
  const { button, card } = useStatusCard(
    [status],
    { updating: [], answer, ...(history ? { history } : {}) },
    scope,
  );
  return (
    <>
      {button}
      {card}
    </>
  );
}
it("preserves partial answers across hide and back, drops stale choices and isolates threads", async () => {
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
    await click("Something else");
    await act(async () => view.update(<Fixture scope="b" />));
    await click("Status");
    await click("Notes");
    expect(view.root.findAllByType("input")).toHaveLength(0);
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
