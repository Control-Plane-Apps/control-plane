// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalDate:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  listArchive,
  listCurrent,
  listDropped,
  listInbox,
  readIndex,
  recall,
} from "./ledgerReader.ts";
import { LedgerWriter } from "./ledgerWriter.ts";

const gitStatus = (root: string) =>
  NodeChildProcess.execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });

const base = {
  type: "preference" as const,
  recordedBy: "sync test (claude-opus-5-5)",
  status: "current" as const,
};

let dirs: string[] = [];
let mac: LedgerWriter;
let pc: LedgerWriter;

const exchange = async (from: LedgerWriter, to: LedgerWriter, label: string) =>
  to.mergeBundle(await from.createBundle(), label);

/** One round, as the hub drives it: send ours, merge theirs back. */
const syncRound = async () => {
  await exchange(mac, pc, "MacBook");
  await exchange(pc, mac, "NickPC");
};

const ids = async (root: string) => (await listCurrent(root)).map((m) => m.id).toSorted();

beforeEach(async () => {
  const a = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ledger-mac-"));
  const b = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ledger-pc-"));
  dirs = [a, b];
  mac = new LedgerWriter({ root: a, machine: "mac", now: () => new Date("2026-12-10T12:00:00Z") });
  pc = new LedgerWriter({ root: b, machine: "pc", now: () => new Date("2026-12-10T13:00:00Z") });
  await mac.open();
  await pc.open();
});

afterEach(async () => {
  await mac.close();
  await pc.close();
  for (const dir of dirs) await NodeFSP.rm(dir, { recursive: true, force: true });
});

describe("ledger sync", () => {
  it("a drop on one machine stays dropped on all, even if the other still had it in the inbox", async () => {
    const proposal = await mac.record({
      ...base,
      status: "proposed",
      scope: "global",
      title: "Maybe a rule",
      body: "Proposed by a model.",
    });
    const other = await mac.record({
      ...base,
      status: "proposed",
      scope: "global",
      title: "Another proposal",
      body: "Still waiting.",
    });
    await syncRound();
    expect((await listInbox(pc.rootDir)).map((m) => m.id).toSorted()).toEqual(
      [proposal.memory.id, other.memory.id].toSorted(),
    );
    await pc.dropProposal(proposal.memory.id, {
      decidedBy: "Nick (Control Plane app)",
      reason: "No",
    });
    // The MacBook changes something else meanwhile, so the merge is a real one.
    await mac.record({ ...base, scope: "global", title: "Unrelated", body: "x" });
    await syncRound();
    await syncRound();
    for (const root of [mac.rootDir, pc.rootDir]) {
      expect((await listInbox(root)).map((m) => m.id)).toEqual([other.memory.id]);
      expect((await listDropped(root)).map((m) => m.id)).toEqual([proposal.memory.id]);
      expect(gitStatus(root)).toBe("");
    }
  });

  it("a stale inbox copy merged back after a drop does not return to the inbox", async () => {
    const proposal = await mac.record({
      ...base,
      status: "proposed",
      scope: "global",
      title: "Stale",
      body: "Proposed.",
    });
    await syncRound();
    await mac.dropProposal(proposal.memory.id, { decidedBy: "Nick", reason: "No" });
    // The PC edits its inbox copy before it hears about the drop: a modify/delete conflict.
    await pc.withExclusiveGit(async (git) => {
      const path = NodePath.join(pc.rootDir, "inbox", "global", `${proposal.memory.id}.md`);
      const text = await NodeFSP.readFile(path, "utf8");
      await NodeFSP.writeFile(path, text.replace("Proposed.", "Proposed, edited."));
      await git(["commit", "-qam", "edit inbox copy"]);
      return null;
    });
    await syncRound();
    await syncRound();
    for (const root of [mac.rootDir, pc.rootDir]) {
      expect(await listInbox(root)).toEqual([]);
      expect((await listDropped(root)).map((m) => m.id)).toEqual([proposal.memory.id]);
    }
  });

  it("a merge never loses a live memory either machine still has", async () => {
    const kept = await mac.record({ ...base, scope: "global", title: "Kept", body: "Live." });
    await syncRound();
    // Whatever git decides (versions differ on rename handling), simulate the
    // worst case: the PC's tree loses the live file without archiving it.
    await pc.withExclusiveGit(async (git) => {
      await git(["rm", "-q", "--", `global/${kept.memory.id}.md`]);
      await git(["commit", "-qm", "lossy merge"]);
      return null;
    });
    await mac.record({ ...base, scope: "global", title: "Other", body: "x" });
    await syncRound();
    await syncRound();
    for (const root of [mac.rootDir, pc.rootDir]) {
      expect((await listCurrent(root)).map((m) => m.id)).toContain(kept.memory.id);
      expect(gitStatus(root)).toBe("");
    }
  });

  it("keep beats drop when two machines decide differently", async () => {
    const proposal = await mac.record({
      ...base,
      status: "proposed",
      scope: "global",
      title: "Contested",
      body: "Proposed.",
    });
    await syncRound();
    await mac.keepProposal(proposal.memory.id, { decidedBy: "Nick" });
    await pc.dropProposal(proposal.memory.id, { decidedBy: "Nick", reason: "No" });
    await syncRound();
    await syncRound();
    for (const root of [mac.rootDir, pc.rootDir]) {
      expect((await listCurrent(root)).map((m) => m.id)).toContain(proposal.memory.id);
      expect(await listDropped(root)).toEqual([]);
      expect(await listInbox(root)).toEqual([]);
    }
  });

  it("merges two independent ledgers and converges", async () => {
    await mac.record({
      ...base,
      scope: "global",
      title: "No em dashes",
      body: "Never use em dashes.",
    });
    await pc.record({
      ...base,
      scope: "projects/hometrace",
      title: "Say I, not we",
      body: "Write as I in Nick's emails.",
    });
    await syncRound();
    expect(await ids(mac.rootDir)).toEqual(await ids(pc.rootDir));
    expect(await ids(mac.rootDir)).toHaveLength(2);
    expect(await readIndex(pc.rootDir, "global")).toContain("No em dashes");
    expect(await readIndex(mac.rootDir, "projects/hometrace")).toContain("Say I, not we");
    expect(gitStatus(mac.rootDir)).toBe("");
    expect(gitStatus(pc.rootDir)).toBe("");
  });

  it("a supersede on one machine reaches the other: the old rule leaves recall there", async () => {
    const old = await mac.record({
      ...base,
      scope: "global",
      title: "Use Helium for logins",
      body: "Helium holds the logins.",
    });
    await syncRound();
    const next = await pc.supersede({
      ...base,
      type: "correction",
      scope: "global",
      title: "Use the built-in browser for logins",
      body: "Inside Control Plane use the built-in browser.",
      supersedes: [old.memory.id],
    });
    await syncRound();
    for (const root of [mac.rootDir, pc.rootDir]) {
      expect((await recall(root, { query: "logins" })).map((hit) => hit.id)).toEqual([
        next.memory.id,
      ]);
      expect(await readIndex(root, "global")).not.toContain("Helium");
      expect((await listArchive(root)).map((m) => m.id)).toEqual([old.memory.id]);
    }
  });

  it("the same memory superseded on both machines stays archived, both replacements live", async () => {
    const old = await mac.record({
      ...base,
      scope: "global",
      title: "Sign off as Nick",
      body: "x",
    });
    await syncRound();
    const a = await mac.supersede({
      ...base,
      scope: "global",
      title: "Sign off as N",
      body: "a",
      supersedes: [old.memory.id],
    });
    const b = await pc.supersede({
      ...base,
      scope: "global",
      title: "Sign off as Nick R",
      body: "b",
      supersedes: [old.memory.id],
    });
    await syncRound();
    await exchange(mac, pc, "MacBook");
    expect(await ids(mac.rootDir)).toEqual([a.memory.id, b.memory.id].toSorted());
    expect(await ids(pc.rootDir)).toEqual(await ids(mac.rootDir));
    expect(gitStatus(mac.rootDir)).toBe("");
  });

  const head = async (root: string) =>
    NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
  const save = (writer: LedgerWriter, id: string) =>
    writer.record({ ...base, scope: "global", title: `Rule ${id}`, body: `Text ${id}`, id });

  it("three machines reach one history, and idle rounds add no commit", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ledger-mini-"));
    dirs.push(root);
    const mini = new LedgerWriter({ root, machine: "mini" });
    const all = [mac, pc, mini];
    for (const [index, writer] of all.entries()) await save(writer, `rule-${index}`);
    const round = async (from: LedgerWriter, to: LedgerWriter) => {
      await exchange(from, to, "from");
      await exchange(to, from, "to");
    };
    await round(mac, pc);
    await round(mac, mini);
    await round(pc, mac);
    const settled = await head(mac.rootDir);
    for (const [from, to] of [
      [mini, pc],
      [pc, mini],
      [mac, mini],
      [mini, mac],
    ] as const) {
      await round(from, to);
    }
    for (const writer of all) {
      expect(await head(writer.rootDir)).toBe(settled);
      expect(await ids(writer.rootDir)).toEqual(["rule-0", "rule-1", "rule-2"]);
    }
  });

  it("two machines merging each other at the same moment end on one history", async () => {
    await save(mac, "from-mac");
    await save(pc, "from-pc");
    // Each merges what the other had before, then again.
    for (let i = 0; i < 2; i++) {
      const [macBundle, pcBundle] = [await mac.createBundle(), await pc.createBundle()];
      await Promise.all([
        mac.mergeBundle(pcBundle, "NickPC"),
        pc.mergeBundle(macBundle, "MacBook"),
      ]);
    }
    expect(await head(mac.rootDir)).toBe(await head(pc.rootDir));
    expect(await ids(mac.rootDir)).toEqual(["from-mac", "from-pc"]);
  });

  it.each(["the same proposal kept", "the same memory edited by hand"])(
    "settles crossing syncs when git replays old conflict answers: %s on both machines",
    async (change) => {
      const edited = change.includes("edited");
      await mac.record({
        ...base,
        status: edited ? "current" : "proposed",
        scope: "global",
        title: "Shared",
        body: "Text",
        id: "shared",
      });
      await syncRound();
      for (const [writer, who] of [
        [mac, "First"],
        [pc, "Second"],
      ] as const) {
        await writer.withExclusiveGit(async (git) => {
          await git(["config", "--local", "rerere.enabled", "true"]);
          await git(["config", "--local", "rerere.autoupdate", "true"]);
          if (!edited) return;
          const file = NodePath.join(writer.rootDir, "global", "shared.md");
          const text = await NodeFSP.readFile(file, "utf8");
          await NodeFSP.writeFile(file, text.replace("Text", `${who} text`));
          await git(["commit", "-qam", "edit by hand"]);
        });
        if (!edited) await writer.keepProposal("shared", { decidedBy: who });
      }
      for (let i = 0; i < 3; i++) {
        const [macBundle, pcBundle] = [await mac.createBundle(), await pc.createBundle()];
        await mac.mergeBundle(pcBundle, "NickPC");
        await pc.mergeBundle(macBundle, "MacBook");
      }
      await syncRound();
      expect(await head(mac.rootDir)).toBe(await head(pc.rootDir));
      for (const { rootDir } of [mac, pc]) {
        expect(await ids(rootDir)).toEqual(["shared"]);
        expect(await listInbox(rootDir)).toEqual([]);
        expect(gitStatus(rootDir)).toBe("");
      }
    },
  );

  /** Runs `during` just before `writer` moves to the shared history. */
  const beforeSettling = (writer: LedgerWriter, during: (git: any) => Promise<void>) => {
    const git = (writer as any).git.bind(writer);
    (writer as any).git = async (args: string[], env?: Record<string, string>) => {
      if (args[0] === "update-ref" && args[1] === "HEAD") {
        (writer as any).git = git;
        await during(git);
      }
      return git(args, env);
    };
  };

  it("keeps a hand edit made while it settles", async () => {
    await syncRound();
    await save(mac, "edited");
    const file = NodePath.join(pc.rootDir, "global", "edited.md");
    beforeSettling(pc, () => NodeFSP.appendFile(file, "By hand\n"));
    await exchange(mac, pc, "MacBook");
    expect(await head(pc.rootDir)).toBe(await head(mac.rootDir));
    expect(await NodeFSP.readFile(file, "utf8")).toContain("By hand");
    expect(gitStatus(pc.rootDir)).toBe(" M global/edited.md\n");
    await save(pc, "next");
    await syncRound();
    expect(
      await NodeFSP.readFile(NodePath.join(mac.rootDir, "global/edited.md"), "utf8"),
    ).toContain("By hand");
  });

  it("leaves a commit made while it settles, and settles in the next round", async () => {
    await syncRound();
    await save(mac, "from-mac");
    beforeSettling(pc, async (git) => {
      await git(["commit", "-q", "--allow-empty", "-m", "someone else"]);
    });
    await expect(exchange(mac, pc, "MacBook")).rejects.toThrow();
    const log = NodeChildProcess.execFileSync("git", ["log", "-1", "--format=%s"], {
      cwd: pc.rootDir,
      encoding: "utf8",
    });
    expect(log).toBe("someone else\n");
    await syncRound();
    expect(await ids(pc.rootDir)).toEqual(["from-mac"]);
    expect(await head(pc.rootDir)).toBe(await head(mac.rootDir));
  });

  it("joins histories in the same commit whatever each machine's git settings are", async () => {
    await save(mac, "from-mac");
    await save(pc, "from-pc");
    const cross = async () => {
      const [macBundle, pcBundle] = [await mac.createBundle(), await pc.createBundle()];
      await mac.mergeBundle(pcBundle, "NickPC");
      const names = [
        "GIT_AUTHOR_NAME",
        "GIT_AUTHOR_EMAIL",
        "GIT_COMMITTER_NAME",
        "GIT_COMMITTER_EMAIL",
      ];
      const before = names.map((name) => process.env[name]);
      for (const name of names) process.env[name] = "someone@example.invalid";
      try {
        await pc.mergeBundle(macBundle, "MacBook");
      } finally {
        for (const [index, name] of names.entries()) {
          if (before[index] === undefined) delete process.env[name];
          else process.env[name] = before[index];
        }
      }
    };
    await pc.withExclusiveGit(async (git) => {
      for (const who of ["author", "committer"]) {
        await git(["config", `${who}.name`, "Someone"]);
        await git(["config", `${who}.email`, "someone@example.invalid"]);
      }
      await git(["config", "i18n.commitEncoding", "ISO-8859-1"]);
    });
    await cross();
    expect(await head(mac.rootDir)).not.toBe(await head(pc.rootDir));
    await cross();
    expect(await head(mac.rootDir)).toBe(await head(pc.rootDir));
  });

  it("settles after a round that stopped halfway, keeping saves made since", async () => {
    await save(mac, "first");
    await exchange(mac, pc, "MacBook");
    // The answer never arrived.
    await save(mac, "second");
    await save(pc, "third");
    await syncRound();
    const settled = await head(mac.rootDir);
    await syncRound();
    expect(await head(mac.rootDir)).toBe(settled);
    expect(await head(pc.rootDir)).toBe(settled);
    expect(await ids(pc.rootDir)).toEqual(["first", "second", "third"]);
  });

  it("does not take the other side's history when it lost a live memory", async () => {
    await save(mac, "kept");
    await syncRound();
    await pc.withExclusiveGit(async (git) => {
      await git(["rm", "-q", "--", "global/kept.md"]);
      await git(["commit", "-qm", "lossy merge"]);
    });
    await exchange(pc, mac, "NickPC");
    await syncRound();
    expect(await ids(mac.rootDir)).toEqual(["kept"]);
    expect(await ids(pc.rootDir)).toEqual(["kept"]);
    expect(await head(mac.rootDir)).toBe(await head(pc.rootDir));
  });

  it("git has finished tidying when a save or a sync returns", async () => {
    await save(mac, "from-mac");
    for (const writer of [mac, pc]) {
      await writer.withExclusiveGit(async (git) => {
        // Makes tidying due after every command that checks for it.
        await git(["config", "maintenance.loose-objects.enabled", "true"]);
        await git(["config", "maintenance.loose-objects.auto", "-1"]);
      });
    }
    const packs = async (root: string) =>
      (await NodeFSP.readdir(NodePath.join(root, ".git", "objects", "pack"))).filter((name) =>
        name.endsWith(".pack"),
      );
    const trace = NodePath.join(mac.rootDir, ".git", "trace2.json");
    const before = process.env.GIT_TRACE2_EVENT;
    process.env.GIT_TRACE2_EVENT = trace;
    try {
      await save(pc, "from-pc");
      expect(await packs(pc.rootDir)).not.toEqual([]);
      await exchange(pc, mac, "NickPC");
      expect(await packs(mac.rootDir)).not.toEqual([]);
    } finally {
      if (before === undefined) delete process.env.GIT_TRACE2_EVENT;
      else process.env.GIT_TRACE2_EVENT = before;
    }
    const tidying = (await NodeFSP.readFile(trace, "utf8"))
      .split("\n")
      .filter((line) => line.includes('"child_start"') && line.includes('"--auto"'));
    expect(tidying).not.toEqual([]);
    expect(tidying.filter((line) => line.includes('"--detach"'))).toEqual([]);
  });

  it("names git's own reason when a merge fails without conflicts", async () => {
    await save(mac, "rule");
    await NodeFSP.writeFile(NodePath.join(pc.rootDir, "global", "rule.md"), "Not committed.");
    await expect(exchange(mac, pc, "MacBook")).rejects.toMatchObject({
      message: "git merge failed without conflicts",
      cause: { stderr: expect.stringContaining("would be overwritten by merge") },
    });
  });

  it("does nothing when the other side has nothing new", async () => {
    await mac.record({ ...base, scope: "global", title: "Rule", body: "x" });
    await syncRound();
    const again = await exchange(pc, mac, "NickPC");
    expect(again.commit).toBeNull();
  });
});
