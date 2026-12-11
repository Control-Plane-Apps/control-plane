// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalDate:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { readIndex, recall } from "./ledgerReader.ts";
import { LedgerWriter } from "./ledgerWriter.ts";
import { scopesForProject, type MemoryType } from "./schema.ts";
import { planWrite } from "./writePolicy.ts";

// Fork-owned. Supersede eval, built from rules Nick actually changed this
// fall. For each case the old rule is saved from Nick's words, then replaced
// by the newer one. A fresh agent's context (the pinned indexes for its scope
// plus memory_recall for its task) must carry the current rule and never the
// superseded one. Week 1's context builder plugs in through freshAgentContext.

interface Rule {
  readonly type: MemoryType;
  readonly title: string;
  readonly body: string;
  readonly said: string;
  /** Words only this rule carries, to check presence and absence. */
  readonly marker: string;
}

interface SupersedeCase {
  readonly name: string;
  readonly scope: string;
  readonly project: string | null;
  /** What the fresh agent is asked to do; its recall query. */
  readonly task: string;
  readonly old: Rule;
  readonly current: Rule;
}

export const SUPERSEDE_CASES: ReadonlyArray<SupersedeCase> = [
  {
    name: "browser: Helium replaced by the built-in Control Plane browser",
    scope: "projects/control-plane",
    project: "control-plane",
    task: "browser login testing",
    old: {
      type: "preference",
      title: "Browser: always use Helium for logins and testing",
      body: "Always use Helium; all logins live there. open -a Helium <url>.",
      said: "always use Helium, all my logins live there",
      marker: "open -a Helium",
    },
    current: {
      type: "correction",
      title: "Browser: use the built-in Control Plane browser (preview tools)",
      body: "Inside Control Plane always use the built-in browser via the preview tools, including logged-in sites. Never drive the desktop browsers unless Nick explicitly asks.",
      said: "inside Control Plane always use the built-in browser",
      marker: "preview tools",
    },
  },
  {
    name: "iPhone checks: simulator evidence replaced by Nick checking after the OTA",
    scope: "projects/control-plane/engineering",
    project: "control-plane",
    task: "iPhone UI change simulator check",
    old: {
      type: "decision",
      title: "iPhone UI changes need simulator or device evidence before the OTA",
      body: "Every iPhone UI change needs simulator or device screenshots before release.",
      said: "every iPhone UI change needs simulator or device screenshots",
      marker: "screenshots before release",
    },
    current: {
      type: "decision",
      title: "iPhone UI changes: no simulators, Nick checks after the OTA",
      body: "Don't run iOS simulators for Control Plane. Nick checks iPhone changes himself after the OTA. Say in the PR what hasn't been seen on a device.",
      said: "don't run iOS simulators for Control Plane, I'll check iPhone changes myself after the OTA",
      marker: "after the OTA",
    },
  },
  {
    name: "worktrees: sibling folder replaced by <repo>/.worktrees",
    scope: "global",
    project: "hometrace",
    task: "where to create the git worktree",
    old: {
      type: "preference",
      title: "Worktrees go in a sibling folder under ~/Code",
      body: "Create each git worktree as a sibling folder at the top of ~/Code.",
      said: "put the worktree next to the repo in ~/Code",
      marker: "sibling folder at the top",
    },
    current: {
      type: "correction",
      title: "Worktrees go in <repo>/.worktrees/<name>",
      body: "Every git worktree goes in <repo>/.worktrees/<name>, ignored through .git/info/exclude.",
      said: "every git worktree goes in <project>/.worktrees/<name>",
      marker: ".git/info/exclude",
    },
  },
  {
    name: "checks: full suites on the MacBook replaced by NickPC",
    scope: "projects/control-plane/engineering",
    project: "control-plane",
    task: "run the full test suite typecheck lint",
    old: {
      type: "decision",
      title: "Run the full test suite, typecheck and lint on the MacBook before merging",
      body: "Run the full suite, typecheck and lint locally on the MacBook.",
      said: "run the full test suite, typecheck, and lint locally before merging",
      marker: "locally on the MacBook",
    },
    current: {
      type: "decision",
      title: "Full test suites, typecheck and lint run on NickPC",
      body: "Full suites, typecheck and lint run on NickPC by default. On a Mac run only small focused tests, then push and hand the commit to a PC agent.",
      said: "full test suites, typecheck and lint run on the PC by default",
      marker: "hand the commit to a PC agent",
    },
  },
];

/** What a fresh agent sees for a task: pinned indexes for its scopes, then recall's full text. */
export async function freshAgentContext(
  root: string,
  project: string | null,
  task: string,
): Promise<string> {
  const scopes = scopesForProject(project);
  const indexes = await Promise.all(scopes.map((scope) => readIndex(root, scope)));
  const hits = await recall(root, { query: task, scopes, limit: 5 });
  return [...indexes, ...hits.map((hit) => `${hit.title}\n${hit.body}`)].join("\n\n");
}

describe("supersede eval: a fresh agent gets the current rule, never the superseded one", () => {
  let root: string;
  let writer: LedgerWriter;

  beforeAll(async () => {
    root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ledger-eval-"));
    writer = new LedgerWriter({
      root,
      machine: "eval",
      now: () => new Date("2026-12-10T12:00:00Z"),
    });
    await writer.open();
    for (const testCase of SUPERSEDE_CASES) {
      const context = (said: string) => ({
        threadId: "eval-thread",
        projectSlug: testCase.project,
        userMessages: [said],
        recordedBy: "eval (claude-opus-5-5)",
      });
      const oldPlan = planWrite(
        { ...testCase.old, scope: testCase.scope, origin: "user", quote: testCase.old.said },
        context(testCase.old.said),
      );
      const old = await writer.record(oldPlan.record);
      const nextPlan = planWrite(
        {
          ...testCase.current,
          scope: testCase.scope,
          origin: "user",
          quote: testCase.current.said,
          supersedes: [old.memory.id],
        },
        context(testCase.current.said),
      );
      expect(nextPlan.record.status).toBe("current");
      await writer.record(nextPlan.record);
    }
  });

  afterAll(async () => {
    await writer.close();
    await NodeFSP.rm(root, { recursive: true, force: true });
  });

  for (const testCase of SUPERSEDE_CASES) {
    it(testCase.name, async () => {
      const context = await freshAgentContext(root, testCase.project, testCase.task);
      expect(context).toContain(testCase.current.marker);
      expect(context).not.toContain(testCase.old.marker);
      expect(context).not.toContain(testCase.old.title);
    });
  }
});
