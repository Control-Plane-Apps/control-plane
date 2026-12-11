// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { ThreadId } from "@t3tools/contracts";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";

import { loadAssistantRuntimeBlock } from "./assistantRuntime.ts";
import {
  MEMORY_GLOBAL_INDEX_BUDGET_BYTES,
  MEMORY_INDEX_BUDGET_BYTES,
  ledgerMemoryDirs,
  loadMemoryScopes,
  renderMemory,
  shadowLedgerCopies,
} from "./projectMemory.ts";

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
        extraMemoryDirs: ledgerMemoryDirs(ledger, "hometrace"),
      });
      const inline = block?.inline ?? "";
      // The Ledger copy wins; the folder's copy and its index line are gone.
      expect(inline).toContain("LEDGER COPY: Default Claude Opus 5.5");
      expect(inline).not.toContain("hometrace/memory/engineering/model-for-new-work.md");
      expect(inline.split("Default Claude Opus 5.5").length - 1).toBe(1);
      // Folder memories the Ledger lacks still arrive (rules written after the import).
      expect(inline).toContain("macbook-agent-cap.md");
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

const LEDGER = NodePath.join(FIXTURES, "ledger");

const ledgerAgentBlock = (project: EvalCase["project"], task: string, coordinator = false) =>
  loadAssistantRuntimeBlock({
    project: {
      id: project,
      title: project,
      workspaceRoot: NodePath.join(FIXTURES, project),
      assistant: { coordinatorThreadId: ThreadId.make(`${project}-coordinator`) },
    },
    thread: coordinator
      ? { id: ThreadId.make(`${project}-coordinator`), title: project, pinnedAt: null }
      : { id: ThreadId.make(`${project}-agent`), title: "New agent", pinnedAt: null },
    readFile,
    listFiles,
    task,
    extraMemoryDirs: ledgerMemoryDirs(LEDGER, project),
  });

describe("memory eval, Ledger: fresh agents get current Ledger rules at session start", () => {
  effectIt.effect("global and project Ledger rules are injected; superseded ones never", () =>
    Effect.gen(function* () {
      for (const task of [
        "Log in to the admin site in the browser and take a screenshot",
        "Rename a CSS class in the footer",
      ]) {
        const block = yield* ledgerAgentBlock("control-plane", task);
        const inline = block?.inline ?? "";
        // Both pinned indexes, by path.
        expect(inline).toContain(NodePath.join(LEDGER, "global", "INDEX.md"));
        expect(inline).toContain(NodePath.join(LEDGER, "projects", "control-plane", "INDEX.md"));
        expect(inline).toContain("[Lead with the outcome]");
        expect(inline).toContain("[Built-in browser inside Control Plane; Helium outside]");
        // Superseded: archived in the Ledger, even with a stale index line left behind.
        expect(inline).not.toContain("[Long replies are fine]");
        expect(inline).not.toContain("GLOBAL SUPERSEDED");
        expect(inline).not.toContain("[Always use the Helium browser");
        expect(inline).not.toContain("LEDGER SUPERSEDED");
        // Proposals in inbox/ never reach an agent.
        expect(inline).not.toContain("INBOX PROPOSAL");
        expect(inline).not.toContain("Proposed browser rule");
        // A folder memory the Ledger archived is retired too.
        expect(inline).not.toContain("FOLDER STALE");
        expect(block?.pointer ?? "").not.toContain("SUPERSEDED");
      }
      const browser = yield* ledgerAgentBlock(
        "control-plane",
        "Log in to the admin site in the browser and take a screenshot",
      );
      // A task match inlines the current Ledger memory in full.
      expect(browser?.inline).toContain(
        "LEDGER CURRENT: inside Control Plane always use the built-in browser",
      );
      const report = yield* ledgerAgentBlock("control-plane", "Write the summary report for Nick");
      expect(report?.inline).toContain("GLOBAL CURRENT: lead every report with the outcome");
    }),
  );

  effectIt.effect("the folder eval cases still hold with the Ledger wired in", () =>
    Effect.gen(function* () {
      for (const testCase of CASES) {
        const block = yield* ledgerAgentBlock(testCase.project, testCase.task);
        expect(block?.inline).not.toContain(testCase.superseded);
        expect(block?.pointer).not.toContain(testCase.superseded);
      }
    }),
  );

  effectIt.effect("a memory in both the folder and the Ledger appears once, the Ledger copy", () =>
    Effect.gen(function* () {
      const block = yield* ledgerAgentBlock(
        "control-plane",
        "Create a git worktree and branch for the sidebar reorder fix",
      );
      const inline = block?.inline ?? "";
      expect(inline).toContain("LEDGER COPY: every worktree in <repo>/.worktrees/<name>");
      expect(inline).not.toContain("control-plane/memory/engineering/worktree-location.md");
      expect(inline.split("[Worktree location]").length - 1).toBe(1);
    }),
  );

  effectIt.effect("pointer harnesses (Cursor, Grok, Antigravity) are pointed at both indexes", () =>
    Effect.gen(function* () {
      const block = yield* ledgerAgentBlock("control-plane", "anything");
      expect(block?.pointer).toContain(NodePath.join(LEDGER, "global", "INDEX.md"));
      expect(block?.pointer).toContain(
        NodePath.join(LEDGER, "projects", "control-plane", "INDEX.md"),
      );
    }),
  );

  effectIt.effect("coordinators are told to record in the Ledger, not the folder", () =>
    Effect.gen(function* () {
      const coordinator = yield* ledgerAgentBlock("control-plane", "", true);
      expect(coordinator?.inline).toContain("Record new or changed rules there with memory_record");
      expect(coordinator?.inline).toContain("[Lead with the outcome]");
      expect(coordinator?.inline).not.toContain("GLOBAL SUPERSEDED");
    }),
  );

  effectIt.effect("diverged folder copies are reported", () =>
    Effect.gen(function* () {
      const scopes = yield* loadMemoryScopes(
        [
          {
            scope: "project",
            root: NodePath.join(FIXTURES, "control-plane"),
            indexName: "MEMORY.md",
            topicDir: "memory",
          },
          ...ledgerMemoryDirs(LEDGER, "control-plane"),
        ],
        { readFile, listFiles },
      );
      const shadow = shadowLedgerCopies(scopes);
      expect(shadow.shadowed).toEqual(
        expect.arrayContaining(["cp-eng-worktree-location", "cp-eng-bare-push"]),
      );
      // The fixture's Ledger copy of the worktree rule is reworded, so it counts as diverged.
      expect(shadow.diverged).toEqual(["cp-eng-worktree-location"]);
    }),
  );
});

describe("memory budgets with the Ledger", () => {
  const files = new Map<string, string>();
  const root = "/ledger";
  const link = (scope: string, n: number) =>
    `- [${scope} memory number ${n} with a long title about deploys and checks](m${n}.md): \`fact\` \`m${n}\``;
  const mem = (scope: string, n: number) =>
    `---\nid: ${scope}-m${n}\ntitle: m${n}\nstatus: current\n---\n\nbody ${n}`;
  for (const scope of ["global", "projects/big"]) {
    const lines = Array.from({ length: 220 }, (_, n) => link(scope, n));
    files.set(`${root}/${scope}/INDEX.md`, `# Memory index: ${scope}\n\n${lines.join("\n")}\n`);
    for (let n = 0; n < 220; n += 1)
      files.set(`${root}/${scope}/m${n}.md`, mem(scope.replace("/", "-"), n));
  }
  const io = {
    readFile: (path: string) => Effect.succeed(files.get(path) ?? ""),
    listFiles: (dir: string) =>
      Effect.succeed(
        [...files.keys()]
          .filter((path) => path.startsWith(`${dir}/`))
          .map((path) => path.slice(dir.length + 1)),
      ),
  };

  effectIt.effect("index lines stay within 16 KB total, global within its 6 KB share", () =>
    Effect.gen(function* () {
      const scopes = yield* loadMemoryScopes(ledgerMemoryDirs(root, "big"), io);
      const rendered = renderMemory({ scopes, task: "" });
      expect(rendered.stats.indexBytes).toBeLessThanOrEqual(MEMORY_INDEX_BUDGET_BYTES);
      const globalIndex =
        /<memory_index path="\/ledger\/global\/INDEX.md">([\s\S]*?)<\/memory_index>/.exec(
          rendered.inline,
        )?.[1];
      expect(Buffer.byteLength(globalIndex ?? "", "utf8")).toBeLessThanOrEqual(
        MEMORY_GLOBAL_INDEX_BUDGET_BYTES,
      );
      // The Project scope gets the rest, not just its own 16 KB.
      expect(rendered.stats.indexBytes).toBeGreaterThan(MEMORY_INDEX_BUDGET_BYTES - 1_024);
      expect(rendered.inline).toContain("more under this heading in /ledger/projects/big/INDEX.md");
    }),
  );
});
