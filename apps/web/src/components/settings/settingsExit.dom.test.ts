// @vitest-environment jsdom

import { createHashHistory } from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";
import { exitSettings, shouldExitSettings, trackSettingsHistory } from "./settingsExit";

describe("Settings keyboard navigation", () => {
  it.each([
    ["<input>", false],
    ["<textarea></textarea>", false],
    ['<div role="dialog"><button></button></div>', false],
    ["<button></button>", true],
  ] as const)("handles Escape from %s", (html, exits) => {
    const container = document.createElement("div");
    container.innerHTML = html;
    const target = container.querySelector("button, input, textarea")!;
    const event = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    target.dispatchEvent(event);
    expect(shouldExitSettings(event)).toBe(exits);
    event.preventDefault();
    expect(shouldExitSettings(event)).toBe(false);
  });

  it("returns to the coordinator thread with Electron hash history", async () => {
    const history = createHashHistory();
    const unsubscribe = trackSettingsHistory(history);
    try {
      history.replace("/office/coordinator?panel=diff#message");
      history.flush();
      history.push("/settings/general");
      history.flush();
      history.push("/settings/providers");
      history.flush();
      const popped = new Promise<void>((resolve) => {
        window.addEventListener("popstate", () => resolve(), { once: true });
      });
      exitSettings(history);
      await popped;
      expect(history.location.href).toBe("/office/coordinator?panel=diff#message");
    } finally {
      unsubscribe();
      history.destroy();
    }
  });
});
