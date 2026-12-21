import * as NodeSqlite from "node:sqlite";
import type { RemoteAgentRecord, ThreadPullRequestSnapshot } from "@t3tools/contracts";
import { quietProgressLine } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import type { AgentProgressRow } from "./agentProgress.ts";
import { deployProgress, type ProgressInput } from "./deployProgress.ts";
import { QuietThreadEngine } from "./engine.ts";

const snapshot = (
  state: "open" | "merged" | "closed",
  title: string,
  base = "main",
  extra: Partial<ThreadPullRequestSnapshot> = {},
): ThreadPullRequestSnapshot => ({
  state,
  title,
  headBranch: "feat/x",
  baseBranch: base,
  isDraft: false,
  updatedAt: null,
  syncedAt: "2026-12-21T00:00:00.000Z",
  ...extra,
});
const phase = (threadId: string, row: Partial<AgentProgressRow>): AgentProgressRow => ({
  threadId,
  projectId: "p",
  title: threadId,
  session: null,
  lastError: null,
  pendingInput: 0,
  turnState: null,
  turnAt: null,
  plan: null,
  planAt: null,
  updatedAt: "2026-12-21T00:00:00.000Z",
  ...row,
});
const base = (over: Partial<ProgressInput> = {}): ProgressInput => ({
  coordinator: "c",
  projectId: "p",
  threads: [],
  phases: new Map(),
  pullRequests: [],
  records: [],
  verified: true,
  self: { version: "0.0.138", label: "Mac mini" },
  ...over,
});

describe("deployProgress", () => {
  it("counts merged pull requests toward the version live work names", () => {
    const progress = deployProgress(
      base({
        threads: [
          { threadId: "m", creator: "c", title: "manager: 0.0.139 release", settled: false },
          { threadId: "w1", creator: "m", title: "Feature one", settled: false },
          { threadId: "w2", creator: "m", title: "Feature two", settled: true },
          { threadId: "w3", creator: "m", title: "Feature three", settled: false },
          { threadId: "old", creator: "c", title: "Earlier work", settled: true },
        ],
        phases: new Map([["w3", phase("w3", { session: "running" })]]),
        pullRequests: [
          { threadId: "w1", url: "https://x/1", number: 1, snapshot: snapshot("open", "One") },
          {
            threadId: "w2",
            url: "https://x/2",
            number: 2,
            snapshot: snapshot("merged", "Two", "integration/0.0.139"),
          },
          { threadId: "old", url: "https://x/0", number: 9, snapshot: snapshot("merged", "Old") },
        ],
      }),
    )!;
    expect(progress.kind).toBe("deploy");
    expect(progress.target).toBe("0.0.139");
    // The manager coordinates; its workers are the items. Old merged work stays out.
    expect(progress.items.map((i) => [i.title, i.stage])).toEqual([
      ["Feature three", "in-progress"],
      ["One", "pr-open"],
      ["Two", "merged"],
    ]);
    expect(progress.release?.stage).toBe("unknown");
    expect(quietProgressLine({ ...progress, updatedAt: "2026-12-21T00:00:00.000Z" })).toBe(
      "Next deploy 0.0.139: 1 of 3 items merged",
    );
  });

  it("never reports a finished turn or unverified linked agent as progress", () => {
    const record = {
      threadId: "r",
      homeProjectId: "p",
      creatorThreadId: "c",
      title: "Linked worker",
      state: "open",
      lastPhase: "running",
      lastActivityAt: null,
    } as unknown as RemoteAgentRecord;
    const progress = deployProgress(
      base({
        threads: [{ threadId: "w", creator: "c", title: "Docs pass", settled: false }],
        phases: new Map([["w", phase("w", { turnState: "completed", session: "ready" })]]),
        records: [record],
        verified: false,
      }),
    )!;
    expect(progress.kind).toBe("milestone");
    expect(progress.items.map((i) => i.stage)).toEqual(["unknown", "reported"]);
    expect(quietProgressLine({ ...progress, updatedAt: "2026-12-21T00:00:00.000Z" })).toBe(
      "Next milestone: 2 items",
    );
  });

  it("says installed only when this host runs the target version", () => {
    const progress = deployProgress(
      base({
        self: { version: "0.0.139", label: "Mac mini" },
        threads: [{ threadId: "w", creator: "c", title: "0.0.139 fix", settled: false }],
        pullRequests: [
          { threadId: "w", url: "https://x/1", number: 1, snapshot: snapshot("merged", "Fix") },
        ],
      }),
    )!;
    expect(progress.release).toMatchObject({ stage: "installed", title: "Installed on Mac mini" });
  });

  it("has nothing to say without scoped work", () => {
    expect(deployProgress(base())).toBeUndefined();
  });
});

describe("engine progress", () => {
  it("updates in place without a new revision and keeps its time when unchanged", () => {
    let now = 1000;
    const db = new NodeSqlite.DatabaseSync(":memory:");
    const engine = new QuietThreadEngine(db, () => now);
    const progress = {
      kind: "milestone" as const,
      items: [{ id: "w", title: "Work", stage: "in-progress" }],
    };
    const first = engine.sync("t", { progress });
    expect(first.revision).toBe(0);
    expect(first.progress?.items).toEqual(progress.items);
    now = 5000;
    const same = engine.sync("t", { progress });
    expect(same.progress?.updatedAt).toBe(first.progress?.updatedAt);
    const moved = engine.sync("t", {
      progress: { ...progress, items: [{ ...progress.items[0]!, stage: "reported" }] },
    });
    expect(moved.revision).toBe(0);
    expect(moved.progress?.updatedAt).not.toBe(first.progress?.updatedAt);
    expect(engine.sync("t", { progress: null }).progress).toBeUndefined();
    db.close();
  });
});
