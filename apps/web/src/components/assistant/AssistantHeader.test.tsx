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
          rightPanelOpen={false}
        />,
      );
    });
    const root = renderer.root;
    const buttons = root.findAllByType("button");
    expect(buttons.map((button) => button.props["aria-label"])).toEqual(["Pings"]);
    expect(root.findAllByProps({ role: "group" })).toHaveLength(0);
    expect(root.findAllByType("input")).toHaveLength(0);
    const pings = buttons[0];
    const badges = pings!.findAllByProps({ "data-testid": "assistant-inbox-badge" });
    expect(badges.map((badge) => badge.children.join(""))).toEqual(label === null ? [] : [label]);
    await act(async () => renderer.unmount());
  });

  it("opens Pings from the bell", async () => {
    const onInboxOpenChange = vi.fn();
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <AssistantHeader
          description=""
          inboxCount={0}
          inbox={<div>Example ping</div>}
          onInboxOpenChange={onInboxOpenChange}
          rightPanelOpen
        />,
      );
    });
    await act(async () => renderer.root.findByType("button").props.onClick());
    expect(onInboxOpenChange).toHaveBeenCalledWith(true);
    expect(renderer.root.findByProps({ role: "dialog" }).findByType("h2").children).toEqual([
      "Pings",
    ]);
    expect(JSON.stringify(renderer.toJSON())).toContain("Example ping");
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

  it("keeps Show earlier chats off the title on a phone, centred on the row above that", async () => {
    const showEarlier = vi.fn();
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <AssistantHeader
          description=""
          inboxCount={0}
          inbox={null}
          onInboxOpenChange={noop}
          rightPanelOpen={false}
          onShowEarlier={showEarlier}
        />,
      );
    });
    const pill = renderer.root.findByProps({ onClick: showEarlier });
    const classes = String(pill?.props.className).split(" ");
    // Desktop: centred on the header row, as before.
    expect(classes).toEqual(
      expect.arrayContaining(["absolute", "top-1/2", "left-1/2", "-translate-y-1/2"]),
    );
    // Phone: just below the row, over the content, so it never covers the title.
    expect(classes).toEqual(
      expect.arrayContaining(["max-sm:top-full", "max-sm:translate-y-0", "max-sm:z-10"]),
    );
    await act(async () => renderer.unmount());
  });
});
