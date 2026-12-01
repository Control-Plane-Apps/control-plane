import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { describe, expect, it, vi } from "vite-plus/test";

// Base UI's tooltip reads `window` on mount, which the node test environment lacks.
vi.mock("../ui/tooltip", () => ({
  Tooltip: (props: { children: React.ReactNode }) => <>{props.children}</>,
  TooltipTrigger: (props: { render: React.ReactElement; children: React.ReactNode }) => (
    <props.render.type {...(props.render.props as object)}>{props.children}</props.render.type>
  ),
  TooltipPopup: () => null,
}));
// Render portal contents inline so the test can exercise the actual menu commands.
vi.mock("../ui/menu", () => ({
  Menu: (props: { children: React.ReactNode }) => <>{props.children}</>,
  MenuTrigger: (props: { render: React.ReactElement; children: React.ReactNode }) => (
    <props.render.type {...(props.render.props as object)}>{props.children}</props.render.type>
  ),
  MenuPopup: (props: { children: React.ReactNode }) => <div role="menu">{props.children}</div>,
  MenuItem: (props: { children: React.ReactNode; onClick: () => void }) => (
    <div role="menuitem" onClick={props.onClick}>
      {props.children}
    </div>
  ),
}));
vi.mock("../ui/popover", () => ({
  Popover: (props: { children: React.ReactNode; open: boolean }) =>
    props.open ? <>{props.children}</> : null,
  PopoverPopup: (props: { children: React.ReactNode }) => <div role="dialog">{props.children}</div>,
  PopoverTitle: (props: { children: React.ReactNode }) => <h2>{props.children}</h2>,
}));
const { AssistantHeader } = await import("./AssistantHeader");

const noop = () => undefined;

describe("AssistantHeader", () => {
  it.each([
    [0, null],
    [1, "1"],
    [9, "9"],
    [10, "9+"],
    [42, "9+"],
  ])("shows the unread badge for %s pings without a channel switch", async (count, label) => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <AssistantHeader
          description="Talks to every Project coordinator and workspace"
          inboxCount={count as number}
          inbox={<div>Example ping</div>}
          onInboxOpenChange={noop}
          onOpenMemory={noop}
          onOpenSchedules={noop}
          rightPanelOpen={false}
        />,
      );
    });
    const root = renderer.root;
    const buttons = root.findAllByType("button");
    expect(buttons.map((button) => button.props["aria-label"])).toEqual(["More actions"]);
    expect(root.findAllByProps({ role: "group" })).toHaveLength(0);
    expect(root.findAllByType("input")).toHaveLength(0);
    const pings = root
      .findAllByProps({ role: "menuitem" })
      .find((item) =>
        item.children.some((child) => typeof child === "string" && child.trim() === "Pings"),
      );
    expect(pings).toBeDefined();
    const badges = pings!.findAllByProps({ "data-testid": "assistant-inbox-badge" });
    expect(badges.map((badge) => badge.children.join(""))).toEqual(label === null ? [] : [label]);
    await act(async () => renderer.unmount());
  });

  it("opens Memory, Schedules and Pings through the overflow menu", async () => {
    const onInboxOpenChange = vi.fn();
    const onOpenMemory = vi.fn();
    const onOpenSchedules = vi.fn();
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <AssistantHeader
          description=""
          inboxCount={0}
          inbox={<div>Example ping</div>}
          onInboxOpenChange={onInboxOpenChange}
          onOpenMemory={onOpenMemory}
          onOpenSchedules={onOpenSchedules}
          rightPanelOpen
        />,
      );
    });
    const items = renderer.root.findAllByProps({ role: "menuitem" });
    expect(
      items.map((item) =>
        item.children
          .filter((child) => typeof child === "string")
          .join("")
          .trim(),
      ),
    ).toEqual(["Memory", "Schedules", "Pings"]);
    items[0]!.props.onClick();
    items[1]!.props.onClick();
    expect(onInboxOpenChange).not.toHaveBeenCalled();
    await act(async () => items[2]!.props.onClick());
    expect(onInboxOpenChange).toHaveBeenCalledWith(true);
    expect(renderer.root.findByProps({ role: "dialog" }).findByType("h2").children).toEqual([
      "Pings",
    ]);
    expect(JSON.stringify(renderer.toJSON())).toContain("Example ping");
    expect(onOpenMemory).toHaveBeenCalledOnce();
    expect(onOpenSchedules).toHaveBeenCalledOnce();
    await act(async () => renderer.unmount());
  });

  it("omits Schedules when the server has none", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <AssistantHeader
          description=""
          inboxCount={0}
          inbox={null}
          onInboxOpenChange={noop}
          onOpenMemory={noop}
          rightPanelOpen
        />,
      );
    });
    expect(
      renderer.root.findAllByType("button").map((button) => button.props["aria-label"]),
    ).toEqual(["More actions"]);
    expect(renderer.root.findAllByProps({ role: "menuitem" })).toHaveLength(2);
    expect(JSON.stringify(renderer.toJSON())).not.toContain("Schedules");
    await act(async () => renderer.unmount());
  });

  it("is single-line: the description is not rendered as text under the title", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <AssistantHeader
          description="Talks to every Project coordinator and workspace"
          inboxCount={0}
          inbox={null}
          onInboxOpenChange={noop}
          onOpenMemory={noop}
          rightPanelOpen
        />,
      );
    });
    const title = renderer.root.findByProps({ "data-testid": "assistant-header-title" });
    const text = (node: { children: ReadonlyArray<unknown> }): string =>
      node.children
        .map((child) =>
          typeof child === "string" ? child : text(child as { children: ReadonlyArray<unknown> }),
        )
        .join("");
    expect(text(title)).toBe("Assistant");
    expect(JSON.stringify(renderer.toJSON())).not.toContain("Talks to every");
    await act(async () => renderer.unmount());
  });
});
