import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { signalProcessGroup } from "./opencodeRuntime.ts";

describe("signalProcessGroup", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("never signals pid 1, 0, its own pid or a non-integer pid", () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    for (const pid of [1, 0, -1, process.pid, undefined, Number.NaN, 2.5, "1"]) {
      expect(signalProcessGroup(pid, "SIGKILL")).toBe(false);
    }
    expect(kill).not.toHaveBeenCalled();
  });

  it("signals the child's process group", () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    expect(signalProcessGroup(4242, "SIGTERM")).toBe(true);
    expect(kill).toHaveBeenCalledWith(-4242, "SIGTERM");
  });
});
