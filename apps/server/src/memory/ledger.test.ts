// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalDate:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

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

describe("writer leases", () => {
  const marker = () => NodePath.join(root, ".git", "ledger-writer.lock");
  const input = {
    ...base,
    title: "Lease",
    body: "Test",
    scope: "global",
    status: "current" as const,
  };
  const child = (code: string) =>
    new Promise<void>((resolve, reject) => {
      NodeChildProcess.execFile(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import {LedgerWriter} from ${JSON.stringify(new URL("./ledgerWriter.ts", import.meta.url).href)};
       const writer=new LedgerWriter({root:${JSON.stringify(root)}});
       const input=${JSON.stringify(input)};
       ${code}`,
        ],
        { env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" } },
        (error) => (error ? reject(error) : resolve()),
      );
    });

  /** A lock someone left behind, written `ageMs` ago. */
  const leave = async (holder: string, ageMs = 60_000) => {
    await NodeFSP.writeFile(marker(), holder);
    const at = new Date(Date.now() - ageMs);
    await NodeFSP.utimes(marker(), at, at);
  };
  const deadPid = () => NodeChildProcess.spawnSync(process.execPath, ["-e", ""]).pid;

  it("recovers a crashed child after a hostname change and serializes process races", async () => {
    await writer.close();
    await child("await writer.open(); process.exit(0)");
    const dead = JSON.parse(await NodeFSP.readFile(marker(), "utf8"));
    await leave(JSON.stringify({ ...dead, host: "previous.local" }));
    await Promise.all(
      ["first", "second"].map((id) => child(`await writer.record({...input,id:"${id}"});`)),
    );
    expect((await listCurrent(root)).map((m) => m.id)).toEqual(["first", "second"]);
    expect(commitCount(root)).toBe(3);
    expect(gitStatus(root)).toBe("");
  }, 15000);

  it("clears a lock nobody can still hold", async () => {
    await writer.close();
    const token = "left-by-a-version-with-the-guard";
    // Written well before the process that has its pid now started.
    const reused = process.uptime() * 1000 + 24 * 3_600_000;
    for (const [holder, ageMs] of [
      // The guard is free, so the pid being in use again means nothing.
      [JSON.stringify({ pid: process.ppid, host: "elsewhere", token })],
      // Older versions, on this host name and on the one before it changed.
      [JSON.stringify({ pid: deadPid(), host: NodeOS.hostname() })],
      [JSON.stringify({ pid: deadPid(), host: "previous.local" })],
      [JSON.stringify({ pid: process.pid, host: NodeOS.hostname() })],
      [JSON.stringify({ pid: process.ppid, host: "previous.local" }), reused],
      // The same, and the process there now belongs to another user.
      [JSON.stringify({ pid: 1, host: "previous.local" }), Date.now() - 1e12],
      ["{"],
    ] as const) {
      await leave(holder, ageMs);
      await writer.open();
      expect(JSON.parse(await NodeFSP.readFile(marker(), "utf8")).pid).toBe(process.pid);
      await writer.close();
      await expect(NodeFSP.stat(marker())).rejects.toMatchObject({ code: "ENOENT" });
    }
  }, 15000);

  it("never takes a lock that may be held", async () => {
    const owner = await NodeFSP.readFile(marker(), "utf8");
    await NodeFSP.rename(marker(), marker() + ".old");
    await NodeFSP.writeFile(marker(), owner);
    await expect(writer.record(input)).rejects.toBeInstanceOf(LedgerLockedError);
    await writer.close();
    expect(await NodeFSP.readFile(marker(), "utf8")).toBe(owner);
    for (const [holder, ageMs] of [
      // An older version that is running, whatever the host name is now.
      [JSON.stringify({ pid: process.ppid, host: NodeOS.hostname() })],
      [JSON.stringify({ pid: process.ppid, host: "previous.local" })],
      [JSON.stringify({ pid: 0, host: NodeOS.hostname() })],
      [JSON.stringify({ pid: 1, host: NodeOS.hostname() })],
      // An older version may be writing it right now.
      ["{", 0],
    ] as const) {
      await leave(holder, ageMs);
      await expect(writer.open()).rejects.toBeInstanceOf(LedgerLockedError);
      expect(await NodeFSP.readFile(marker(), "utf8")).toBe(holder);
    }
  });

  it("keeps an uncommitted hand edit between changes, and discards a crashed one", async () => {
    await writer.close();
    const next = new LedgerWriter({ root });
    const { memory } = await next.record({ ...input, id: "edited" });
    const file = NodePath.join(root, memory.path);
    await NodeFSP.appendFile(file, "\nBy hand\n");
    await next.record({ ...input, id: "later" });
    expect(await NodeFSP.readFile(file, "utf8")).toContain("By hand");
    await NodeFSP.appendFile(file, "\nHalf a change\n");
    await leave(JSON.stringify({ pid: deadPid(), host: NodeOS.hostname() }));
    await next.record({ ...input, id: "last" });
    expect(await NodeFSP.readFile(file, "utf8")).not.toContain("Half a change");
    await next.close();
    expect(gitStatus(root)).toBe("");
  });

  it("refuses a guard it can't lock, and says which file", async () => {
    await writer.close();
    const guard = NodePath.join(root, ".git", "ledger-writer.guard");
    await NodeFSP.chmod(guard, 0o444);
    await expect(writer.open()).rejects.toThrow(guard);
    await NodeFSP.chmod(guard, 0o644);
    await writer.open();
    await writer.close();
    await NodeFSP.writeFile(guard, "damaged");
    await expect(writer.open()).rejects.toThrow(/close every Control Plane .* then delete it/);
    expect(await NodeFSP.readFile(guard, "utf8")).toBe("damaged");
  });

  it("never commits half a change after a rollback that failed", async () => {
    await writer.close();
    const blocker = NodePath.join(root, ".git", "index.lock");
    const next = new LedgerWriter({ root });
    const { memory } = await next.record({ ...input, id: "whole" });
    const file = NodePath.join(root, memory.path);
    // A crashed owner, then a save and its own rollback failing in this process.
    for (const crashed of [true, false]) {
      if (crashed) {
        await NodeFSP.appendFile(file, "\nHalf a change\n");
        await leave(JSON.stringify({ pid: deadPid(), host: NodeOS.hostname() }));
      }
      await NodeFSP.writeFile(blocker, "");
      const failed = { ...input, id: "failed", supersedes: ["whole"] };
      await expect(next.record(failed)).rejects.toThrow(`Git's lock file ${blocker} is in the way`);
      expect(await NodeFSP.readFile(marker(), "utf8")).toContain("token");
      await NodeFSP.unlink(blocker);
      // Another process has to notice too.
      const id = crashed ? "other-process" : "same-process";
      if (crashed) await child(`await writer.record({...input,id:"${id}"});`);
      else await next.record({ ...input, id });
      expect(await NodeFSP.readFile(file, "utf8")).not.toContain("Half a change");
      expect(gitStatus(root)).toBe("");
      await expect(NodeFSP.stat(marker())).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect((await listCurrent(root)).map((m) => m.id).toSorted()).toEqual([
      "other-process",
      "same-process",
      "whole",
    ]);
    // The same inside one long session.
    await next.open();
    await NodeFSP.writeFile(blocker, "");
    await expect(next.record({ ...input, id: "failed" })).rejects.toThrow();
    await NodeFSP.unlink(blocker);
    await next.record({ ...input, id: "session" });
    await next.close();
    expect((await listCurrent(root)).map((m) => m.id)).not.toContain("failed");
  }, 15000);

  it("never reports a save that an older version's reset removed", async () => {
    await writer.record({ ...input, id: "before" });
    const git = (writer as any).git.bind(writer);
    for (const step of ["add", "commit"]) {
      const commits = commitCount(root);
      let reset = false;
      (writer as any).git = async (args: string[]) => {
        if (args.includes(step) && !reset) {
          reset = true;
          await git(["reset", "-q", "--hard"]);
          await git(["clean", "-qfd"]);
        }
        return git(args);
      };
      await expect(
        writer.supersede({ ...input, id: "lost", supersedes: ["before"] }),
      ).rejects.toThrow();
      expect(reset).toBe(true);
      expect(commitCount(root)).toBe(commits);
    }
    expect((await listCurrent(root)).map((m) => m.id)).toEqual(["before"]);
    expect(await writer.reindex()).toEqual({ commit: null });
    await writer.supersede({ ...input, id: "kept", supersedes: ["before"] });
    expect((await listCurrent(root)).map((m) => m.id)).toEqual(["kept"]);
  });

  it("undoes a save when only its memory file goes missing", async () => {
    await writer.record({ ...input, id: "before" });
    const git = (writer as any).git.bind(writer);
    const commits = commitCount(root);
    // Lost from the folder before staging, then from the staged files before the commit.
    for (const [step, lose] of [
      ["add", () => NodeFSP.unlink(NodePath.join(root, "global", "lost.md"))],
      ["commit", () => git(["rm", "-q", "--cached", "global/lost.md"])],
    ] as const) {
      let lost = false;
      let committed = false;
      (writer as any).git = async (args: string[]) => {
        if (args.includes(step) && !lost) {
          lost = true;
          await lose();
        }
        committed ||= args.includes("commit");
        return git(args);
      };
      await expect(
        writer.supersede({ ...input, id: "lost", supersedes: ["before"] }),
      ).rejects.toThrow(/so it was undone/);
      expect(lost).toBe(true);
      // Half a change that shows before the commit is never committed at all.
      expect(committed).toBe(step === "commit");
      expect(commitCount(root)).toBe(commits);
      expect(gitStatus(root)).toBe("");
      expect((await listCurrent(root)).map((m) => m.id)).toEqual(["before"]);
    }
  });

  it("drops nobody else's commit when it undoes a save", async () => {
    await writer.record({ ...input, id: "before" });
    const git = (writer as any).git.bind(writer);
    const other = NodePath.join(root, "global", "other.md");
    (writer as any).git = async (args: string[]) => {
      if (args.includes("commit")) await git(["rm", "-q", "--cached", "global/lost.md"]);
      const out = await git(args);
      if (args.includes("commit")) {
        // A program that ignores the lock commits on top straight away.
        await NodeFSP.writeFile(other, "From someone else\n");
        await git(["add", "global/other.md"]);
        await git(["commit", "-qm", "someone else"]);
      }
      return out;
    };
    await expect(writer.record({ ...input, id: "lost" })).rejects.toThrow(/could not be undone/);
    (writer as any).git = git;
    expect(await git(["log", "-1", "--format=%s"])).toBe("someone else\n");
    expect(await NodeFSP.readFile(other, "utf8")).toBe("From someone else\n");
    expect(gitStatus(root)).toBe("");
  });

  it("reports a save whatever encoding git prints its log in", async () => {
    const commits = commitCount(root);
    for (const encoding of ["UTF-16", "UTF-32"]) {
      await writer.withExclusiveGit((git) =>
        git(["config", "--local", "i18n.logOutputEncoding", encoding]),
      );
      await writer.record({ ...input, id: encoding.toLowerCase() });
    }
    expect(commitCount(root)).toBe(commits + 2);
    expect((await listCurrent(root)).map((m) => m.id).toSorted()).toEqual(["utf-16", "utf-32"]);
  });

  it("gives the lock file advice only for a lock file that is there", async () => {
    const folder = NodePath.join(root, "it's here");
    const quoted = new LedgerWriter({ root: folder });
    await quoted.record({ ...input, id: "first" });
    const blocker = NodePath.join(folder, ".git", "index.lock");
    await NodeFSP.writeFile(blocker, "");
    await expect(quoted.record({ ...input, id: "second" })).rejects.toThrow(
      `Git's lock file ${blocker} is in the way`,
    );
    await NodeFSP.unlink(blocker);
    await quoted.record({ ...input, id: "third" });
    const git = (quoted as any).git.bind(quoted);
    const heads = NodePath.join(folder, ".git", "refs", "heads");
    await NodeFSP.chmod(heads, 0o555);
    try {
      const denied = git(["update-ref", "refs/heads/new", "HEAD"]);
      await expect(denied).rejects.toThrow(/Permission denied/);
      await expect(denied).rejects.not.toThrow(/is in the way/);
    } finally {
      await NodeFSP.chmod(heads, 0o755);
    }
  });

  it("creates and reopens a ledger where git defaults to the reftable format", async () => {
    const folder = NodePath.join(root, "nested");
    process.env.GIT_DEFAULT_REF_FORMAT = "reftable";
    try {
      await new LedgerWriter({ root: folder }).record({ ...input, id: "first" });
      await new LedgerWriter({ root: folder }).record({ ...input, id: "second" });
      expect((await listCurrent(folder)).map((m) => m.id)).toEqual(["first", "second"]);
      expect(commitCount(folder)).toBe(3);
    } finally {
      delete process.env.GIT_DEFAULT_REF_FORMAT;
    }
  });

  it("refuses a damaged or missing main branch instead of starting a new ledger over it", async () => {
    await writer.record({ ...input, id: "listed" });
    await writer.close();
    const main = NodePath.join(root, ".git", "refs", "heads", "main");
    const commit = await NodeFSP.readFile(main);
    for (const damage of ["", "damaged", null]) {
      if (damage === null) await NodeFSP.unlink(main);
      else await NodeFSP.writeFile(main, damage);
      await expect(new LedgerWriter({ root }).record({ ...input, id: "new" })).rejects.toThrow();
      expect(await readIndex(root, "global")).toContain("listed");
    }
    await NodeFSP.writeFile(main, commit);
    await new LedgerWriter({ root }).record({ ...input, id: "new" });
    expect(commitCount(root)).toBe(3);
  });

  it("drains queued writes and never replays a conflicting supersede", async () => {
    await writer.record({ ...input, id: "before" });
    await writer.close();
    const next = new LedgerWriter({ root });
    const changes = Promise.allSettled([
      next.supersede({ ...input, id: "after", supersedes: ["before"] }),
      next.supersede({ ...input, id: "rival", supersedes: ["before"] }),
      next.record({ ...input, id: "other" }),
    ]);
    await next.close();
    expect((await changes).map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
    expect(commitCount(root)).toBe(4);
    expect((await listCurrent(root)).map((m) => m.id)).toEqual(["after", "other"]);
    await expect(NodeFSP.stat(marker())).rejects.toMatchObject({ code: "ENOENT" });
  }, 10000);
});

it("recalls everything live in the usual order, whatever a hand edit changed", async () => {
  const rule = { ...base, status: "current" as const, scope: "global", body: "Text" };
  await writer.record({ ...rule, id: "plain", title: "Nightly report" });
  await writer.close();
  const file = (id: string, fields: string) =>
    NodeFSP.writeFile(
      NodePath.join(root, "global", `${id}.md`),
      `---\nid: ${id}\ntitle: Nightly report\n${fields}\n---\nText of ${id}\n`,
    );
  await file(
    "mutual-a",
    "type: decision\nscope: global\nvalid_from: 2026-12-11\nsupersedes: [mutual-b]",
  );
  await file(
    "mutual-b",
    "type: decision\nscope: global\nvalid_from: 2026-12-12\nsupersedes: [mutual-a]",
  );
  await file("moved", "type: decision\nscope: projects/demo\nvalid_from: 2026-12-13");
  await file("capitals", "type: decision\nscope: Global\nvalid_from: 2026-12-14");
  await file(
    "active",
    "type: decision\nscope: global\nstatus: active # by hand\nvalid_from: 2026-12-15",
  );
  await file("newest", "type: preference\nscope: global\nvalid_from: 2026-12-16");
  await file("correction", "type: correction\nscope: global\nvalid_from: 2026-12-09");
  const hits = await recall(root, { query: "nightly", scopes: ["global", "projects/demo"] });
  expect(hits.map((hit) => hit.id)).toEqual([
    "newest",
    "active",
    "capitals",
    "moved",
    "mutual-b",
    "mutual-a",
    "plain",
    "correction",
  ]);
  const [mutual] = await recall(root, { query: "mutual" });
  expect(mutual!.notes.join()).toContain("mutual-b, 2026-12-12 | mutual-a, 2026-12-11");
});

it("keeps every copy as its own result and says they are the same", async () => {
  const rule = { ...base, status: "current" as const, title: "Nightly format", body: "CSV" };
  await writer.record({ ...rule, id: "first", scope: "global" });
  await writer.record({ ...rule, id: "second", scope: "projects/demo" });
  await writer.record({ ...rule, id: "private", scope: "projects/other" });
  await writer.record({ ...rule, id: "json", scope: "global", body: "JSON" });
  await writer.record({ ...rule, id: "pending", scope: "global", status: "proposed" });
  const hits = await recall(root, { query: "nightly", scopes: ["global", "projects/demo"] });
  expect(hits.map((hit) => [hit.id, hit.scope, hit.notes])).toEqual([
    [
      "first",
      "global",
      [
        "Same text: first, 2026-12-10 | second, 2026-12-10",
        "Possible conflict: first, 2026-12-10 | json, 2026-12-10, Nightly format",
      ],
    ],
    [
      "json",
      "global",
      ["Possible conflict: json, 2026-12-10 | second, 2026-12-10, Nightly format"],
    ],
    ["second", "projects/demo", []],
  ]);
});

it("names a few conflicts per result and counts the rest", async () => {
  for (let i = 0; i < 6; i++) {
    await writer.record({
      ...base,
      id: `rule-${i}`,
      scope: "global",
      status: "current",
      title: `Nightly report format ${i}`,
      body: `Use ${i}`,
    });
  }
  const [hit] = await recall(root, { query: "nightly", limit: 1 });
  expect(hit!.notes.filter((note) => note.startsWith("Possible conflict"))).toHaveLength(3);
  expect(hit!.notes.at(-1)).toBe("2 more possible conflicts");
  const notes = (await recall(root, { query: "nightly" })).flatMap((h) => h.notes);
  expect(notes.at(-1)).toBe("More possible conflicts not listed");
  expect(Buffer.byteLength(notes.join(""))).toBeLessThanOrEqual(1_024);
});

it("recovers with the same instance after a failed start", async () => {
  await writer.close();
  const head = NodePath.join(root, ".git", "HEAD");
  const original = await NodeFSP.readFile(head);
  await NodeFSP.writeFile(head, "corrupt");
  await expect(writer.open()).rejects.toThrow();
  await NodeFSP.writeFile(head, original);
  await writer.open();
  expect(commitCount(root)).toBe(1);
});
