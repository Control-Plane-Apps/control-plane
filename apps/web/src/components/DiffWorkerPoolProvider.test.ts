import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("@pierre/diffs/worker/worker.js?worker", () => ({
  default: function MockDiffsWorker() {},
}));

import {
  DIFF_WORKER_AST_LRU_CACHE_SIZE,
  DIFF_WORKER_IDLE_TTL_MS,
  resolveDiffWorkerPoolSize,
} from "./DiffWorkerPoolProvider";

describe("DiffWorkerPoolProvider memory bounds", () => {
  it("caps worker pool size at 2 across high-core machines", () => {
    expect(resolveDiffWorkerPoolSize(1)).toBe(1);
    expect(resolveDiffWorkerPoolSize(4)).toBe(1);
    expect(resolveDiffWorkerPoolSize(8)).toBe(2);
    expect(resolveDiffWorkerPoolSize(10)).toBe(2);
    expect(resolveDiffWorkerPoolSize(16)).toBe(2);
    expect(resolveDiffWorkerPoolSize(32)).toBe(2);
    expect(resolveDiffWorkerPoolSize(undefined)).toBe(1);
  });

  it("keeps AST LRU cache size and idle TTL tightly bounded", () => {
    expect(DIFF_WORKER_AST_LRU_CACHE_SIZE).toBe(48);
    expect(DIFF_WORKER_IDLE_TTL_MS).toBe(15_000);
  });
});
