import { describe, expect, it } from "@effect/vitest";

import { LAUNCHER_THREAD_POOL_ENV, releaseLauncherThreadPoolSize } from "./threadPoolEnv.ts";

describe("releaseLauncherThreadPoolSize", () => {
  it("hides only a launcher-chosen size from child processes", () => {
    const launched = { UV_THREADPOOL_SIZE: "16", [LAUNCHER_THREAD_POOL_ENV]: "1", PATH: "/bin" };
    releaseLauncherThreadPoolSize(launched);
    expect(launched).toEqual({ PATH: "/bin" });
    const user = { UV_THREADPOOL_SIZE: "8" };
    releaseLauncherThreadPoolSize(user);
    expect(user).toEqual({ UV_THREADPOOL_SIZE: "8" });
  });
});
