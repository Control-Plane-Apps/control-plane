import { createMemoryHistory } from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";
import { exitSettings, trackSettingsHistory } from "./settingsExit";

const thread = "/office/thread?panel=diff#message";

function fromApp() {
  const history = createMemoryHistory({ initialEntries: ["/", thread] });
  trackSettingsHistory(history);
  return history;
}

describe("leaving Settings", () => {
  it("skips pushed pages and section replacements while retaining normal Back and Forward", () => {
    const history = fromApp();
    history.push("/settings");
    history.replace("/settings/general");
    history.push("/settings/open-source-licenses");
    history.replace("/settings/appearance");
    history.back();
    expect(history.location.href).toBe("/settings/general");
    history.forward();
    expect(history.location.href).toBe("/settings/appearance");
    exitSettings(history);
    expect(history.location.href).toBe(thread);
    history.forward();
    expect(history.location.href).toBe("/settings/general");
    exitSettings(history);
    expect(history.location.href).toBe(thread);
    history.back();
    expect(history.location.href).toBe("/");
  });

  it.each([
    "/settings/providers?machine=other",
    "/settings/connections#agent-machines/id",
    "/projects/key",
  ])("restores the latest app context after entering via %s", (path) => {
    const history = fromApp();
    history.push("/settings/assistant");
    history.push("/tasks/today");
    history.push(path);
    history.replace("/settings/projects?project=key");
    history.push("/settings/providers");
    exitSettings(history);
    expect(history.location.href).toBe("/tasks/today");
  });

  it.each([["/settings/general"], [thread, "/settings/general", "/settings/diagnostics"]])(
    "falls back to home on direct entry or reload at %s",
    (...initialEntries) => {
      const history = createMemoryHistory({ initialEntries });
      trackSettingsHistory(history);
      history.replace("/settings/providers");
      history.push("/settings/general");
      exitSettings(history);
      expect(history.location.href).toBe("/");
    },
  );
});
