// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { ThreadId } from "@t3tools/contracts";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";

import { loadAssistantRuntimeBlock } from "./assistantRuntime.ts";

// Memory eval, week 1. Each case is one of Nick's real corrections, taken from
// the Control Plane MEMORY.md and AGENTS.md, Claude's auto-memory and the
// Hometrace MEMORY.md, where a newer rule replaced an older one. The fixtures
// hold both versions in the split layout (MEMORY.md index + memory/ files),
// retired three ways: status superseded, a file under archive/, and only named
// in the newer file's `supersedes` (a half-applied supersede). A fresh agent,
// briefed on a task where the rule matters, must get the current rule in its
// injected context and never the superseded one.

const FIXTURES = NodePath.join(import.meta.dirname, "testFixtures", "memory-eval");

interface EvalCase {
  readonly name: string;
  readonly project: "control-plane" | "hometrace";
  /** The delegation brief the fresh agent receives. */
  readonly task: string;
  /** A phrase only the current rule has. */
  readonly current: string;
  /** A phrase only the superseded rule has. */
  readonly superseded: string;
}

const CASES: ReadonlyArray<EvalCase> = [
  {
    name: "worktree location (Nick, 2026-12-01)",
    project: "control-plane",
    task: "Create a git worktree and branch for the sidebar reorder fix",
    current: "<repo>/.worktrees/<name>",
    superseded: "~/Code/control-plane-*",
  },
  {
    name: "built-in browser, not Helium (half-applied supersede)",
    project: "control-plane",
    task: "Log in to the admin site in the browser and take a screenshot",
    current: "built-in Control Plane browser",
    superseded: "Always use Helium",
  },
  {
    name: "no iOS simulators (2026-12-02 replaces 2026-11-16)",
    project: "control-plane",
    task: "Ship the iPhone composer fix as an OTA",
    current: "Don't run iOS simulators for Control Plane",
    superseded: "requires simulator or device evidence",
  },
  {
    name: "PC capacity 6 agents, 10 worktrees",
    project: "control-plane",
    task: "Run the full tests on NickPC for this branch",
    current: "Up to 6 agents at once and 10 worktrees",
    superseded: "At most 2 agents and 4 worktrees",
  },
  {
    name: "open designs with the Artifact tool",
    project: "control-plane",
    task: "Build the Tasks screen from Nick's claude.ai artifact design",
    current: "open it yourself with the Artifact tool",
    superseded: "send the HTML export or zip",
  },
  {
    name: "model for new work: Opus by default",
    project: "hometrace",
    task: "Pick a model and delegate the new outreach agent",
    current: "Default Claude Opus 5.5",
    superseded: "Hand most new work to `gpt-6.2-astra` first",
  },
  {
    name: "remove worktrees when settling",
    project: "hometrace",
    task: "Settle the finished agents and clean up disk storage",
    current: "remove its worktree too",
    superseded: "Never delete the worktree of a settled agent",
  },
  {
    name: "MacBook agent cap 4",
    project: "hometrace",
    task: "Start three more agents running on the MacBook",
    current: "At most 4 Hometrace agents RUNNING on the MacBook",
    superseded: "Up to about 9 running",
  },
  {
    name: "mobile rollout without canary",
    project: "hometrace",
    task: "Release 18.25: deploy web, then the mobile OTA rollout",
    current: "no canary wait",
    superseded: "Publish the iOS canary first",
  },
  {
    name: "delivered reports are archived, not deleted (supersedes a still-current design)",
    project: "hometrace",
    task: "Build the delete inspection dialog for jobs with a delivered report",
    current: "can NOT be deleted, only archived",
    superseded: "stop opening for clients",
  },
];

const readFile = (path: string) =>
  Effect.promise(() => NodeFSP.readFile(path, "utf8").catch(() => ""));

const listFiles = (dir: string) =>
  Effect.promise(() =>
    NodeFSP.readdir(dir, { recursive: true })
      .then((names) => names.map(String))
      .catch((): string[] => []),
  );

const agentBlock = (project: EvalCase["project"], task: string) =>
  loadAssistantRuntimeBlock({
    project: {
      id: project,
      title: project,
      workspaceRoot: NodePath.join(FIXTURES, project),
      assistant: { coordinatorThreadId: ThreadId.make(`${project}-coordinator`) },
    },
    thread: { id: ThreadId.make(`${project}-agent`), title: "New agent", pinnedAt: null },
    readFile,
    listFiles,
    task,
  });

describe("memory eval: fresh agents get the current rule, never the superseded one", () => {
  for (const testCase of CASES) {
    effectIt.effect(testCase.name, () =>
      Effect.gen(function* () {
        const block = yield* agentBlock(testCase.project, testCase.task);
        expect(block?.inline).toContain(testCase.current);
        expect(block?.inline).not.toContain(testCase.superseded);
        // The short form (Cursor, Grok, Antigravity) never carries retired text either.
        expect(block?.pointer).not.toContain(testCase.superseded);
      }),
    );
  }

  effectIt.effect("no superseded rule leaks into an unrelated brief or a coordinator", () =>
    Effect.gen(function* () {
      const projects = ["control-plane", "hometrace"] as const;
      for (const project of projects) {
        const unrelated = yield* agentBlock(project, "Rename a CSS class in the footer");
        const coordinator = yield* loadAssistantRuntimeBlock({
          project: {
            id: project,
            title: project,
            workspaceRoot: NodePath.join(FIXTURES, project),
            assistant: { coordinatorThreadId: ThreadId.make(`${project}-coordinator`) },
          },
          thread: { id: ThreadId.make(`${project}-coordinator`), title: project, pinnedAt: null },
          readFile,
          listFiles,
        });
        for (const testCase of CASES.filter((item) => item.project === project)) {
          expect(unrelated?.inline).not.toContain(testCase.superseded);
          expect(coordinator?.inline).not.toContain(testCase.superseded);
        }
      }
    }),
  );

  effectIt.effect("a Project the Ledger holds is not delivered twice", () =>
    Effect.gen(function* () {
      const ledger = NodePath.join(FIXTURES, "ledger");
      const block = yield* loadAssistantRuntimeBlock({
        project: {
          id: "hometrace",
          title: "hometrace",
          workspaceRoot: NodePath.join(FIXTURES, "hometrace"),
          assistant: { coordinatorThreadId: ThreadId.make("hometrace-coordinator") },
        },
        thread: { id: ThreadId.make("hometrace-agent"), title: "New agent", pinnedAt: null },
        readFile,
        listFiles,
        task: "Pick a model and delegate the new outreach agent",
        extraMemoryDirs: [
          {
            scope: "projects/hometrace",
            root: NodePath.join(ledger, "projects", "hometrace"),
            indexName: "INDEX.md",
            topicDir: "",
          },
        ],
      });
      const inline = block?.inline ?? "";
      // The Ledger copy wins; the folder's file and index line are gone.
      expect(inline).toContain("LEDGER COPY: Default Claude Opus 5.5");
      expect(inline).not.toContain("testFixtures/memory-eval/hometrace/memory/");
      expect(inline.split("Default Claude Opus 5.5").length - 1).toBe(1);
      // MEMORY.md's own standing rules stay.
      expect(inline).toContain("Never use em dashes");
    }),
  );

  effectIt.effect("retired memories leave the index too", () =>
    Effect.gen(function* () {
      const cp = yield* agentBlock("control-plane", "anything");
      const ht = yield* agentBlock("hometrace", "anything");
      for (const title of ["[Sibling worktrees]", "[Browser: Helium]", "[iPhone evidence]"]) {
        expect(cp?.inline).not.toContain(title);
      }
      for (const title of ["[Astra first]", "[More agents OK]"]) {
        expect(ht?.inline).not.toContain(title);
      }
      // Current lines and the pinned prose stay.
      expect(cp?.inline).toContain("[Worktree location]");
      expect(ht?.inline).toContain("Never use em dashes");
    }),
  );
});
