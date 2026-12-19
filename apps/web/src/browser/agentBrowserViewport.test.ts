import { describe, expect, it } from "vite-plus/test";

import {
  agentBrowserViewportApplies,
  beginAgentBrowserStep,
  readAgentBrowserViewport,
  resolveAgentBrowserViewport,
  setAgentBrowserViewport,
  setBrowserViewportShownInPanel,
} from "./agentBrowserViewport";

const saved = { _tag: "fill" } as const;
const agentSize = { _tag: "freeform", width: 1280, height: 800 } as const;

describe("agent browser viewports", () => {
  it("applies an agent size while the tab is hidden and the saved size in the panel", () => {
    const state = { viewport: agentSize, stepsInFlight: 0, panelOwned: false };
    expect(resolveAgentBrowserViewport(state, saved, false)).toEqual(agentSize);
    expect(resolveAgentBrowserViewport(state, saved, true)).toEqual(saved);
    expect(resolveAgentBrowserViewport({ ...state, viewport: null }, saved, false)).toEqual(saved);
  });

  it("holds the agent size for a tab opened mid-step, then switches once the step ends", () => {
    const tabId = "agent-tab-1";
    setAgentBrowserViewport(tabId, agentSize);
    const endStep = beginAgentBrowserStep(tabId);

    setBrowserViewportShownInPanel(tabId, true);
    expect(agentBrowserViewportApplies(tabId)).toBe(true);

    endStep();
    expect(agentBrowserViewportApplies(tabId)).toBe(false);
    // The agent keeps its size for when the tab is hidden again.
    expect(readAgentBrowserViewport(tabId)).toEqual(agentSize);

    setBrowserViewportShownInPanel(tabId, false);
    expect(agentBrowserViewportApplies(tabId)).toBe(true);
    setAgentBrowserViewport(tabId, null);
  });

  it("never shrinks a tab the user is already looking at when an agent resizes it", () => {
    const tabId = "agent-tab-2";
    setBrowserViewportShownInPanel(tabId, true);
    const endStep = beginAgentBrowserStep(tabId);
    setAgentBrowserViewport(tabId, agentSize);

    expect(agentBrowserViewportApplies(tabId)).toBe(false);
    endStep();
    expect(agentBrowserViewportApplies(tabId)).toBe(false);

    setBrowserViewportShownInPanel(tabId, false);
    setAgentBrowserViewport(tabId, null);
  });
});
