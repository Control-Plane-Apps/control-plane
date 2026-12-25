// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalDate:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { HostProcessPlatform } from "@cp/shared/hostProcess";

import { processGeneration } from "../processGeneration.ts";
import { DEFAULT_INDEX_BUDGET_BYTES, renderIndex } from "./ledgerIndex.ts";
import {
  findById,
  listArchive,
  listCurrent,
  listInbox,
  readIndex,
  recall,
} from "./ledgerReader.ts";
import { LedgerConflictError, LedgerLockedError, LedgerWriter } from "./ledgerWriter.ts";
import { normalizeScope, parseMemoryFile, serializeMemory } from "./schema.ts";
import { scrubSecrets } from "./secrets.ts";

const gitLog = (root: string) =>
  NodeChildProcess.execFileSync("git", ["log", "--format=%s%n%b%n--"], {
    cwd: root,
    encoding: "utf8",
  });
const commitCount = (root: string) =>
  Number(
    NodeChildProcess.execFileSync("git", ["rev-list", "--count", "HEAD"], {
      cwd: root,
      encoding: "utf8",
    }).trim(),
  );
const gitStatus = (root: string) =>
  NodeChildProcess.execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });

let root: string;
let writer: LedgerWriter;

beforeEach(async () => {
  root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ledger-test-"));
  writer = new LedgerWriter({
    root,
    machine: "test-mac",
    now: () => new Date("2026-12-10T12:00:00Z"),
  });
  await writer.open();
});

afterEach(async () => {
  await writer.close();
  await NodeFSP.rm(root, { recursive: true, force: true });
});

const base = {
  type: "preference" as const,
  recordedBy: "Memory Ledger agent (claude-opus-5-5)",
  source: 'thread t-1, Nick, "remember this"',
};

describe("schema", () => {
  it("parses a Claude Code auto-memory file", () => {
    const memory = parseMemoryFile(
      "---\nname: browser-helium\ndescription: always use Helium\nmetadata:\n  type: feedback\n---\nUse Helium.\n",
      "browser-helium.md",
      { defaultScope: "projects/control-plane", defaultValidFrom: "2026-12-01" },
    );
    expect(memory).toMatchObject({
      id: "browser-helium",
      type: "correction",
      scope: "projects/control-plane",
      status: "current",
      title: "always use Helium",
      metadata: { type: "feedback" },
      body: "Use Helium.",
    });
    const again = parseMemoryFile(serializeMemory(memory), memory.path);
    expect({ ...again, path: "" }).toEqual({ ...memory, path: "" });
  });

  it("keeps the context loader's pinned and keywords fields", () => {
    const memory = parseMemoryFile(
      "---\nid: g-pref-1\ntitle: Sign off\ntype: preference\nscope: global\npinned: true\nkeywords: [email, signature]\n---\nSign as Nick.\n",
      "global/g-pref-1.md",
    );
    expect(memory).toMatchObject({ pinned: true, keywords: ["email", "signature"] });
    expect(serializeMemory(memory)).toContain("pinned: true");
  });

  it("rejects scopes that would escape the folder", () => {
    expect(() => normalizeScope("../etc")).toThrow();
    expect(() => normalizeScope("projects")).toThrow();
    expect(() => normalizeScope("global/a/b")).toThrow();
    expect(normalizeScope("Projects/Hometrace/Design")).toBe("projects/hometrace/design");
  });
});

describe("secrets", () => {
  it("redacts keys and keeps the label", () => {
    const { text, redacted } = scrubSecrets(
      "token=abcdef123456 and ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa plus postgres://u:hunter22@db/x",
    );
    expect(text).not.toContain("abcdef123456");
    expect(text).not.toContain("ghp_");
    expect(text).not.toContain("hunter22");
    expect(text).toContain("token=[REDACTED]");
    expect(redacted.length).toBe(3);
  });
});

describe("LedgerWriter", () => {
  it("creates a git repo with a global index", async () => {
    expect(await readIndex(root, "global")).toContain("# Memory index: global");
    expect(await NodeFSP.readFile(NodePath.join(root, "global", "INDEX.md"), "utf8")).toContain(
      "# Memory index: global",
    );
    expect(commitCount(root)).toBe(1);
  });

  it("records one commit per memory and lists it in its scope's index", async () => {
    const result = await writer.record({
      ...base,
      scope: "projects/hometrace/design",
      title: "Inspection nav uses vertical subsections",
      body: "Nick approved nav v16.",
      status: "current",
    });
    expect(result.memory.path).toBe(`projects/hometrace/design/${result.memory.id}.md`);
    expect(commitCount(root)).toBe(2);
    expect(gitStatus(root)).toBe("");
    const index = await readIndex(root, "projects/hometrace");
    expect(index).toContain("Inspection nav uses vertical subsections");
    expect(index).toContain(`(design/${result.memory.id}.md)`);
    expect(await readIndex(root, "global")).not.toContain("Inspection nav");
    expect(gitLog(root)).toContain("Recorded-by: Memory Ledger agent (claude-opus-5-5)");
    expect(gitLog(root)).toContain("Machine: test-mac");
  });

  it("supersedes atomically: the old file leaves index and recall in the same commit", async () => {
    const old = await writer.record({
      ...base,
      scope: "global",
      title: "Worktrees go in a sibling folder",
      body: "Put worktrees next to the repo in ~/Code.",
      status: "current",
    });
    const before = commitCount(root);
    const next = await writer.supersede({
      ...base,
      type: "correction",
      scope: "global",
      title: "Worktrees go in <repo>/.worktrees",
      body: "Every worktree goes in <repo>/.worktrees/<name>, never a sibling folder.",
      supersedes: [old.memory.id],
    });
    expect(commitCount(root)).toBe(before + 1);
    expect(next.superseded).toEqual([old.memory.id]);
    const index = await readIndex(root, "global");
    expect(index).toContain("Worktrees go in <repo>/.worktrees");
    expect(index).not.toContain("sibling folder");
    const hits = await recall(root, { query: "worktrees" });
    expect(hits.map((hit) => hit.id)).toEqual([next.memory.id]);
    const archived = await listArchive(root);
    expect(archived).toHaveLength(1);
    expect(archived[0]).toMatchObject({
      id: old.memory.id,
      status: "superseded",
      supersededBy: next.memory.id,
      validTo: "2026-12-10",
    });
    expect(archived[0]!.path).toBe(`archive/global/${old.memory.id}.md`);
  });

  it("refuses to supersede an archived memory and leaves no trace", async () => {
    const a = await writer.record({
      ...base,
      scope: "global",
      title: "A",
      body: "a",
      status: "current",
    });
    await writer.supersede({
      ...base,
      scope: "global",
      title: "B",
      body: "b",
      supersedes: [a.memory.id],
    });
    const commits = commitCount(root);
    await expect(
      writer.supersede({
        ...base,
        scope: "global",
        title: "C",
        body: "c",
        supersedes: [a.memory.id],
      }),
    ).rejects.toBeInstanceOf(LedgerConflictError);
    expect(commitCount(root)).toBe(commits);
    expect(gitStatus(root)).toBe("");
  });

  it("sends proposals to the inbox, out of the index, until kept", async () => {
    const old = await writer.record({
      ...base,
      scope: "global",
      title: "Sign off as Nick",
      body: "x",
      status: "current",
    });
    const proposal = await writer.record({
      ...base,
      scope: "global",
      title: "Sign off as N",
      body: "Proposed by a model.",
      status: "proposed",
      supersedes: [old.memory.id],
    });
    expect(proposal.memory.path).toBe(`inbox/global/${proposal.memory.id}.md`);
    expect(await readIndex(root, "global")).not.toContain("Sign off as N]");
    expect((await recall(root, { query: "sign off" })).map((h) => h.id)).toEqual([old.memory.id]);
    expect(await listInbox(root)).toHaveLength(1);

    const kept = await writer.keepProposal(proposal.memory.id, "Nick");
    expect(kept.superseded).toEqual([old.memory.id]);
    expect(await listInbox(root)).toHaveLength(0);
    expect((await recall(root, { query: "sign off" })).map((h) => h.id)).toEqual([
      proposal.memory.id,
    ]);
    expect(gitStatus(root)).toBe("");
  });

  it("drops a proposal without touching live memories", async () => {
    const proposal = await writer.record({
      ...base,
      scope: "global",
      title: "Junk",
      body: "x",
      status: "proposed",
    });
    const commits = commitCount(root);
    const dropped = await writer.dropProposal(proposal.memory.id, {
      decidedBy: "Nick (Control Plane app)",
      reason: "Not true",
    });
    expect(commitCount(root)).toBe(commits + 1);
    const found = await findById(root, proposal.memory.id);
    expect(found?.location).toBe("dropped");
    expect(found?.memory.path).toBe(`dropped/global/${proposal.memory.id}.md`);
    expect(found?.memory.status).toBe("dropped");
    expect(found?.memory.dropReason).toBe("Not true");
    expect(found?.memory.decidedBy).toBe("Nick (Control Plane app)");
    expect(found?.memory.recordedBy).toBe(proposal.memory.recordedBy);
    expect(dropped.memory.path).toBe(found?.memory.path);
    expect(await listInbox(root)).toHaveLength(0);
    expect(await recall(root, { query: "junk" })).toEqual([]);
    expect(gitLog(root)).toContain(`memory: drop proposal ${proposal.memory.id}`);
    expect(gitStatus(root)).toBe("");
    await expect(writer.dropProposal(proposal.memory.id, "Nick")).rejects.toThrow(/No proposal/);
    await expect(
      writer.record({
        ...base,
        id: proposal.memory.id,
        scope: "global",
        title: "t",
        body: "b",
        status: "current",
      }),
    ).rejects.toThrow(/already exists/);
  });

  it("keeps a proposal with its id, source and recorder plus the decision", async () => {
    const proposal = await writer.record({
      ...base,
      scope: "global",
      title: "Use plain rows",
      body: "Desktop Tasks uses plain rows.",
      source: "thread t-1, proposed by Agent (model)",
      status: "proposed",
    });
    const kept = await writer.keepProposal(proposal.memory.id, {
      decidedBy: "Assistant (model) for Nick",
      quote: 'thread t-2, Nick, "keep the plain rows one"',
    });
    expect(kept.memory.id).toBe(proposal.memory.id);
    expect(kept.memory.status).toBe("current");
    expect(kept.memory.source).toBe("thread t-1, proposed by Agent (model)");
    expect(kept.memory.recordedBy).toBe(proposal.memory.recordedBy);
    const found = await findById(root, proposal.memory.id);
    expect(found?.location).toBe("live");
    expect(found?.memory.decidedBy).toBe("Assistant (model) for Nick");
    expect(found?.memory.decisionQuote).toBe('thread t-2, Nick, "keep the plain rows one"');
    expect(await readIndex(root, "global")).toContain("Use plain rows");
  });

  it("drops an exact duplicate only when it matches the current memory", async () => {
    const current = await writer.record({
      ...base,
      scope: "global",
      title: "No em dashes",
      body: "Never use em dashes.",
      status: "current",
    });
    const same = await writer.record({
      ...base,
      scope: "global",
      title: "No  em dashes",
      body: "never use em dashes.",
      status: "proposed",
    });
    const different = await writer.record({
      ...base,
      scope: "global",
      title: "No em dashes",
      body: "Never use em dashes, also no en dashes.",
      status: "proposed",
    });
    const asDuplicate = {
      decidedBy: "Agent, its proposer",
      reason: "duplicate",
      duplicateOf: current.memory.id,
      requireExactDuplicate: true,
    };
    await expect(writer.dropProposal(different.memory.id, asDuplicate)).rejects.toThrow(
      /not an exact duplicate/,
    );
    await expect(
      writer.dropProposal(same.memory.id, { ...asDuplicate, duplicateOf: different.memory.id }),
    ).rejects.toThrow(/not a current memory/);
    await expect(
      writer.dropProposal(same.memory.id, { ...asDuplicate, duplicateOf: undefined }),
    ).rejects.toThrow(/duplicateOf/);
    await writer.dropProposal(same.memory.id, asDuplicate);
    const found = await findById(root, same.memory.id);
    expect(found?.memory.duplicateOf).toBe(current.memory.id);
    expect((await listInbox(root)).map((m) => m.id)).toEqual([different.memory.id]);
    expect(gitStatus(root)).toBe("");
  });

  it("scrubs secrets before the write", async () => {
    const result = await writer.record({
      ...base,
      scope: "global",
      title: "Neon login",
      body: "password: s3cretvalue99 for the db",
      status: "current",
    });
    expect(result.redacted).toEqual(["assigned-secret"]);
    const text = await NodeFSP.readFile(NodePath.join(root, result.memory.path), "utf8");
    expect(text).not.toContain("s3cretvalue99");
  });

  it("serializes concurrent writes into separate commits", async () => {
    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        writer.record({
          ...base,
          scope: "global",
          title: `Rule ${i}`,
          body: `body ${i}`,
          status: "current",
        }),
      ),
    );
    expect(commitCount(root)).toBe(9);
    expect(await listCurrent(root)).toHaveLength(8);
    expect(gitStatus(root)).toBe("");
  });

  it("allows one writer per folder", async () => {
    const second = new LedgerWriter({ root });
    await expect(second.open()).rejects.toBeInstanceOf(LedgerLockedError);
  });

  it("imports a Claude Code auto-memory folder once", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "claude-mem-"));
    await NodeFSP.writeFile(
      NodePath.join(dir, "MEMORY.md"),
      "- [Browser](browser-helium.md) - hook\n",
    );
    await NodeFSP.writeFile(
      NodePath.join(dir, "browser-helium.md"),
      "---\nname: browser-helium\ndescription: always use Helium\nmetadata:\n  type: feedback\n---\nUse Helium.\n",
    );
    await NodeFSP.writeFile(NodePath.join(dir, "notes.md"), "no frontmatter here\n");
    const first = await writer.importClaudeMemoryDir({
      dir,
      scope: "projects/control-plane",
      recordedBy: "import",
      idPrefix: "cp-",
    });
    expect(first.imported).toEqual(["cp-browser-helium"]);
    expect(first.skipped).toEqual(["notes.md"]);
    const again = await writer.importClaudeMemoryDir({
      dir,
      scope: "projects/control-plane",
      recordedBy: "import",
      idPrefix: "cp-",
    });
    expect(again.imported).toEqual([]);
    expect(await readIndex(root, "projects/control-plane")).toContain("always use Helium");
    await NodeFSP.rm(dir, { recursive: true, force: true });
  });
});

describe("importMemoryDir", () => {
  it("imports a split like Hometrace's: active, superseded, file names as ids", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "split-mem-"));
    await NodeFSP.mkdir(NodePath.join(dir, "design"), { recursive: true });
    await NodeFSP.mkdir(NodePath.join(dir, "archive"), { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(dir, "design", "room-scan-v1.md"),
      '---\ntitle: "Room scan 4-step flow"\ntype: design\ndate: 2026-12-04\nsource: "Nick"\nsupersedes: []\nstatus: superseded\nsuperseded_by: room-scan-v2\norigin: "MEMORY.md L1576"\n---\n- Four steps.\n',
    );
    await NodeFSP.writeFile(
      NodePath.join(dir, "design", "room-scan-v2.md"),
      '---\ntitle: "Room scan single step"\ntype: design\ndate: 2026-12-08\nsource: "Nick"\nsupersedes: [room-scan-v1]\nstatus: active\n---\n- One step.\n',
    );
    await NodeFSP.writeFile(NodePath.join(dir, "archive", "2026-09.md"), "# Archive 2026-09\n");
    const result = await writer.importMemoryDir({
      dir,
      scope: "projects/hometrace",
      recordedBy: "import",
      idPrefix: "ht-",
      recursive: true,
    });
    expect(result.imported.toSorted()).toEqual(["ht-room-scan-v1", "ht-room-scan-v2"]);
    expect(result.skipped).toEqual(["archive/2026-09.md"]);
    const live = await listCurrent(root);
    expect(live.map((m) => [m.id, m.validFrom, m.supersedes])).toEqual([
      ["ht-room-scan-v2", "2026-12-08", ["ht-room-scan-v1"]],
    ]);
    const archived = await listArchive(root);
    expect(archived.map((m) => [m.id, m.supersededBy, m.source])).toEqual([
      ["ht-room-scan-v1", "ht-room-scan-v2", "Nick, MEMORY.md L1576"],
    ]);
    const index = await readIndex(root, "projects/hometrace");
    expect(index).toContain("Room scan single step");
    expect(index).not.toContain("4-step");
    await NodeFSP.rm(dir, { recursive: true, force: true });
  });
});

describe("renderIndex", () => {
  it("stays inside its byte budget and says what it left out", () => {
    const memories = Array.from({ length: 200 }, (_, i) => ({
      id: `g-pref-${String(i).padStart(4, "0")}`,
      type: "preference" as const,
      scope: "global",
      status: "current" as const,
      title: `A fairly long preference title number ${i} that takes some room`,
      supersedes: [],
      validFrom: "2026-12-10",
      body: "x",
      path: `global/g-pref-${i}.md`,
    }));
    const index = renderIndex("global", memories, 4096);
    expect(Buffer.byteLength(index, "utf8")).toBeLessThanOrEqual(4096);
    expect(index).toMatch(/- \d+ more not listed/);
  });

  it("defaults to the 16 KB budget the context loader uses", () => {
    expect(DEFAULT_INDEX_BUDGET_BYTES).toBe(16_384);
    const memories = Array.from({ length: 400 }, (_, i) => ({
      id: `g-pref-${String(i).padStart(4, "0")}`,
      type: "preference" as const,
      scope: "global",
      status: "current" as const,
      title: `A fairly long preference title number ${i} that takes some room`,
      supersedes: [],
      validFrom: "2026-12-10",
      body: "x",
      path: `global/g-pref-${i}.md`,
    }));
    const index = renderIndex("global", memories);
    const bytes = Buffer.byteLength(index, "utf8");
    expect(bytes).toBeLessThanOrEqual(16_384);
    expect(bytes).toBeGreaterThan(8 * 1024);
    expect(index).toMatch(/- \d+ more not listed/);
  });
});

describe("writer lock", () => {
  const lockFile = () => NodePath.join(root, ".git", "ledger-writer.lock");
  const heldBy = (lock: object | string) =>
    NodeFSP.writeFile(lockFile(), typeof lock === "string" ? lock : JSON.stringify(lock));
  const here = { host: "Studio.home.local", machine: "machine-a" };
  const open = async (lockOwner: { host: string; machine: string | null } = here) => {
    const next = new LedgerWriter({ root, lockOwner });
    try {
      await next.open();
      return JSON.parse(await NodeFSP.readFile(lockFile(), "utf8")) as { pid: number };
    } finally {
      await next.close();
    }
  };
  const deadPid = () => NodeChildProcess.spawnSync(process.execPath, ["-e", ""]).pid;
  const withLiveProcess = async (use: (pid: number) => Promise<void>) => {
    const child = NodeChildProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
    try {
      await use(child.pid!);
    } finally {
      child.kill();
    }
  };
  const started = (pid: number) => processGeneration(HostProcessPlatform.defaultValue(), pid);
  const expectKept = async (lock: object) => {
    await heldBy(lock);
    await expect(open()).rejects.toBeInstanceOf(LedgerLockedError);
    expect(JSON.parse(await NodeFSP.readFile(lockFile(), "utf8"))).toEqual(lock);
  };

  beforeEach(() => writer.close());

  it("recovers a dead writer's lock on the same host, also one from an older version", async () => {
    for (const lock of [{ ...here, started: "then" }, { host: here.host }]) {
      await heldBy({ ...lock, pid: deadPid() });
      expect((await open()).pid).toBe(process.pid);
    }
  });

  it("recovers a dead writer's lock after this machine's host name changed", async () => {
    await heldBy({ ...here, pid: deadPid(), started: "then" });
    const renamed = await open({ ...here, host: "Nicks-Studio.local" });
    expect(renamed).toMatchObject({ pid: process.pid, host: "Nicks-Studio.local" });
  });

  it("never takes a live writer's lock, whatever the host is called now", async () => {
    await withLiveProcess(async (pid) => {
      await expectKept({ ...here, pid, started: started(pid) });
      await expectKept({ ...here, host: "Old-Name.local", pid, started: started(pid) });
      // Without a start time there is no telling, so it counts as live.
      await expectKept({ host: here.host, pid });
    });
    await expectKept({ ...here, pid: process.pid, started: started(process.pid) });
  });

  it("recovers a lock whose pid now belongs to a later process", async () => {
    await withLiveProcess(async (pid) => {
      await heldBy({ ...here, pid, started: "an earlier start" });
      expect((await open()).pid).toBe(process.pid);
    });
  });

  it("never takes a lock that is or may be another machine's", async () => {
    const pid = deadPid();
    await expectKept({ ...here, machine: "machine-b", pid, started: "then" });
    await expectKept({ host: "Other.local", pid });
    await expectKept({ host: "Other.local", machine: null, pid, started: "then" });
  });

  it("recovers a half-written lock only once nobody can still be writing it", async () => {
    await heldBy('{"pid":');
    await expect(open()).rejects.toBeInstanceOf(LedgerLockedError);
    const past = new Date(Date.now() - 60_000);
    await NodeFSP.utimes(lockFile(), past, past);
    expect((await open()).pid).toBe(process.pid);
  });

  it("lets exactly one of several starting writers recover a stale lock", async () => {
    for (let round = 0; round < 10; round++) {
      await heldBy({ ...here, pid: deadPid(), started: "then" });
      const writers = Array.from({ length: 2 }, () => new LedgerWriter({ root, lockOwner: here }));
      const results = await Promise.allSettled(writers.map((next) => next.open()));
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      await Promise.all(writers.map((next) => next.close()));
    }
    const files = await NodeFSP.readdir(NodePath.join(root, ".git"));
    expect(files.filter((file) => file.includes("ledger-writer"))).toEqual([]);
  });

  it("names this real machine the same way each time", async () => {
    const real = async () => {
      const next = new LedgerWriter({ root });
      await next.open();
      const lock = JSON.parse(await NodeFSP.readFile(lockFile(), "utf8")) as object;
      await next.close();
      return lock;
    };
    const first = await real();
    expect(first).toEqual(await real());
    if (HostProcessPlatform.defaultValue() === "darwin")
      expect(first).toMatchObject({ machine: expect.stringMatching(/^[0-9a-f]{16}$/) });
  });
});
