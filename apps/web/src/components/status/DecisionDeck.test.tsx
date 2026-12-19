import type { ProjectStatus } from "@t3tools/contracts";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const media = vi.hoisted(() => ({ sheet: false }));
vi.mock("../../hooks/useMediaQuery", () => ({ useMediaQuery: () => media.sheet }));
vi.mock("../ProjectMark", () => ({ ProjectMark: () => null }));
const { DecisionDeck } = await import("./DecisionDeck");

const status = {
  id: "release-notes",
  title: "Release notes copy",
  decision: {
    question: "Ship the release notes draft?",
    recommendation: "Ship it",
    openedAt: "2026-12-18T10:00:00.000Z",
  },
} as unknown as ProjectStatus;

function renderDeck(handlers: { onAnswer?: () => void; onOther?: () => void } = {}) {
  return create(
    <DecisionDeck
      status={status}
      project={{ id: "control-plane", title: "control-plane" }}
      position={1}
      total={2}
      sending={false}
      onAnswer={handlers.onAnswer ?? (() => undefined)}
      onOther={handlers.onOther ?? (() => undefined)}
      onClose={() => undefined}
      inPanelClassName="px-3"
    />,
  );
}

describe("DecisionDeck", () => {
  afterEach(() => {
    media.sheet = false;
  });

  it("renders nothing in place on a wide window: the card goes above the composer", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = renderDeck();
    });
    // No composer slot is mounted here, so nothing renders at all.
    expect(renderer.toJSON()).toBeNull();
    await act(async () => renderer.unmount());
  });

  it("renders in the panel when the right panel is a sheet, and answers from there", async () => {
    media.sheet = true;
    const onAnswer = vi.fn();
    const onOther = vi.fn();
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = renderDeck({ onAnswer, onOther });
    });
    const wrapper = renderer.root.findByProps({ "data-decision-deck-in-panel": true });
    expect(String(wrapper.props.className)).toContain("px-3");
    expect(JSON.stringify(renderer.toJSON())).toContain("Ship the release notes draft?");
    const buttons = renderer.root.findAllByType("button");
    const recommended = buttons.find((button) =>
      String(button.props["aria-label"]).endsWith("the recommended answer to Release notes copy"),
    );
    const other = buttons.find((button) => button.props["aria-label"]?.startsWith("Other"));
    await act(async () => recommended?.props.onClick());
    await act(async () => other?.props.onClick());
    expect(onAnswer).toHaveBeenCalledWith(status);
    expect(onOther).toHaveBeenCalledWith(status);
    await act(async () => renderer.unmount());
  });
});
