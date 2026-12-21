import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { killProcessGroup } from "./opencodeRuntime.ts";

describe("killProcessGroup", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("never signals pid 1, 0, our own pid or a non-number", () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    for (const pid of [1, 0, -5, process.pid, undefined, null, "abc", Number.NaN, 1.5]) {
      expect(killProcessGroup(pid, "SIGKILL")).toBe(false);
    }
    expect(kill).not.toHaveBeenCalled();
  });

  it("signals the group of a real child pid", () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    expect(killProcessGroup(424242, "SIGTERM")).toBe(true);
    expect(kill).toHaveBeenCalledWith(-424242, "SIGTERM");
  });
});
