// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalDate:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { findById, listArchive, listCurrent, listDropped, listInbox } from "./ledgerReader.ts";
import { renderIndex } from "./ledgerIndex.ts";
import {
  ARCHIVE_DIR,
  archivePathOf,
  droppedPathOf,
  INBOX_DIR,
  INDEX_FILE,
  inboxPathOf,
  indexDirOf,
  indexScopeOf,
  isExactDuplicate,
  isoDate,
  isValidMemoryId,
  type LedgerMemory,
  livePathOf,
  type MemoryType,
  newMemoryId,
  normalizeScope,
  parseMemoryFile,
  serializeMemory,
} from "./schema.ts";
import { acquireWriterLock } from "./writerLock.ts";
import { scrubSecrets } from "./secrets.ts";

// Fork-owned. The only code that changes the Memory Ledger. One writer per
// machine: an in-process queue serializes every change, and a lock in .git
// (writerLock.ts), held for one change at a time, stops a second server
// process from writing the same folder at once. Each
// change is exactly one git commit, and a failed change is rolled back to the
// last commit so the folder never holds half a supersede. Agents never
// delete: superseded memories move to archive/ and dropped proposals move to
// dropped/, each in one commit, so every file stays readable in the folder.

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

export const LEDGER_GIT_NAME = "Control Plane Memory Ledger";
export const LEDGER_GIT_EMAIL = "memory-ledger@control-plane.local";
export { LedgerLockedError } from "./writerLock.ts";

/** A git lock file is in the way: a git command is running here, or one was killed. */
export class LedgerGitLockError extends Error {
  constructor(path: string, cause: unknown) {
    super(
      `Git's lock file ${path} is in the way, so the memory folder can't be changed. Try again in a moment. If it stays, delete that file, but only when no git process and no Control Plane is using the folder.`,
      { cause },
    );
    this.name = "LedgerGitLockError";
  }
}

export class LedgerConflictError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "LedgerConflictError";
  }
}

export interface RecordInput {
  readonly scope: string;
  readonly type: MemoryType;
  readonly title: string;
  readonly body: string;
  readonly description?: string | undefined;
  readonly design?: string | undefined;
  /** Where it came from: "thread <id>, Nick, \"quote\"". */
  readonly source?: string | undefined;
  /** "<agent title> (<model>)". */
  readonly recordedBy: string;
  /** current saves straight to the ledger; proposed goes to inbox/ for Keep or Drop. */
  readonly status: "current" | "proposed";
  /** Ids this memory replaces. Applied on write when current, on Keep when proposed. */
  readonly supersedes?: ReadonlyArray<string> | undefined;
  /** Defaults to a fresh unique id. */
  readonly id?: string | undefined;
}

export interface WriteResult {
  readonly memory: LedgerMemory;
  readonly superseded: ReadonlyArray<string>;
  readonly commit: string;
  /** Kinds of secret removed before the write. */
  readonly redacted: ReadonlyArray<string>;
}

/** Who kept a proposal, and Nick's words when an agent did it for him. */
export interface KeepDecision {
  readonly decidedBy: string;
  /** "thread <id>, Nick, \"...\"". Absent when Nick pressed Keep himself. */
  readonly quote?: string | undefined;
}

/** Who dropped a proposal and why. */
export interface DropDecision {
  readonly decidedBy: string;
  readonly reason: string;
  /** "thread <id>, Nick, \"...\"" when an agent drops on Nick's word. */
  readonly quote?: string | undefined;
  /** A current memory that already covers the proposal. Must be live. */
  readonly duplicateOf?: string | undefined;
  /** Refuse unless the proposal is an exact duplicate of duplicateOf. */
  readonly requireExactDuplicate?: boolean | undefined;
}

export interface LedgerWriterOptions {
  readonly root: string;
  /** Machine label for commit trailers; defaults to the host name. */
  readonly machine?: string;
  readonly now?: () => Date;
  /** Index byte budget per scope; defaults to 16 KB. */
  readonly indexBudgetBytes?: number;
  /** Called after each commit, for sync. Errors are ignored. */
  readonly onCommit?: (commit: string) => void;
}

const README = `# Memory Ledger

Nick's decisions, preferences, corrections, facts and designs, one Markdown
file per memory. Control Plane writes this folder; edit it by hand only when
no Control Plane server is running on this machine, and commit your change.

- global/ and projects/<project>/: current memories, each folder with its generated INDEX.md.
- archive/: superseded memories, kept for history. Never shown to agents.
- inbox/: memories a model proposed, waiting for Keep or Drop.
- dropped/: proposals that were dropped, kept for history. Never shown to agents.
`;

export class LedgerWriter {
  private readonly root: string;
  private readonly machine: string;
  private readonly now: () => Date;
  private readonly indexBudgetBytes: number | undefined;
  private readonly onCommit: ((commit: string) => void) | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private lock: Awaited<ReturnType<typeof acquireWriterLock>> | null = null;
  private closed = false;
  /** The folder may hold half a change. True until a rollback succeeds. */
  private needsRecovery = true;

  constructor(options: LedgerWriterOptions) {
    this.root = options.root;
    this.machine = options.machine ?? NodeOS.hostname();
    this.now = options.now ?? (() => new Date());
    this.indexBudgetBytes = options.indexBudgetBytes;
    this.onCommit = options.onCommit;
  }

  get rootDir(): string {
    return this.root;
  }

  /** Explicit sessions are for batch callers. Services lease per queued operation. */
  async open(): Promise<void> {
    this.closed = false;
    const run = this.queue.then(async () => {
      if (!this.lock) await this.start();
    });
    this.queue = run.catch(() => undefined);
    await run;
  }

  private async start() {
    const lock = await acquireWriterLock(this.root);
    if (lock.recovered) this.needsRecovery = true;
    try {
      const head = NodePath.join(this.root, ".git", "HEAD");
      await NodeFSP.access(head).catch(async (error) => {
        if (error.code !== "ENOENT") throw error;
        await this.git(["init", "-q", "-b", "main"]);
      });
      // Also refuses a folder git can't read, before anything is written to it.
      const hasMain = await this.git(["show-ref", "--verify", "--quiet", "refs/heads/main"]).then(
        () => true,
        (error) => {
          if (error.code !== 1) throw error;
          return false;
        },
      );
      // A main that can't be read but has a history log is damage, not a new ledger.
      const unborn =
        !hasMain &&
        (await this.git(["symbolic-ref", "-q", "HEAD"]).catch(() => "")).trim() ===
          "refs/heads/main" &&
        (await this.git(["reflog", "exists", "refs/heads/main"]).then(
          () => false,
          (error) => {
            if (error.code !== 1) throw error;
            return true;
          },
        ));
      if (unborn) {
        await this.writeFile("README.md", README);
        await this.writeFile(
          NodePath.posix.join(indexDirOf("global"), INDEX_FILE),
          renderIndex("global", [], this.indexBudgetBytes),
        );
        await this.commit("memory: create ledger", []);
        this.needsRecovery = false;
      } else if (this.needsRecovery) {
        // A crash can leave a change half applied; the last commit is the truth.
        // Not on every lease: that would discard a hand edit made in between.
        await this.rollback();
      }
      this.lock = lock;
    } catch (error) {
      await lock.release(this.needsRecovery);
      throw error;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.queue;
    await this.finish();
  }

  private async finish() {
    const lock = this.lock;
    this.lock = null;
    await lock?.release(this.needsRecovery);
  }

  /** Saves a memory: current goes live (applying supersedes), proposed goes to inbox/. */
  record(input: RecordInput): Promise<WriteResult> {
    return this.exclusive(async () => {
      const now = this.now();
      const scope = normalizeScope(input.scope);
      const id = input.id ?? newMemoryId(scope, input.type, now);
      if (!isValidMemoryId(id)) throw new Error(`Invalid memory id "${id}".`);
      if (await findById(this.root, id)) {
        throw new LedgerConflictError(`A memory with id ${id} already exists.`);
      }
      const redacted: string[] = [];
      const clean = (text: string | undefined) => {
        if (text === undefined) return undefined;
        const result = scrubSecrets(text);
        redacted.push(...result.redacted);
        return result.text;
      };
      const supersedes = [...new Set(input.supersedes ?? [])];
      const title = clean(input.title.trim()) ?? "";
      const body = clean(input.body.trim()) ?? "";
      if (!title) throw new Error("A memory needs a title.");
      if (!body) throw new Error("A memory needs a body.");
      const memory: Omit<LedgerMemory, "path"> = {
        id,
        type: input.type,
        scope,
        status: input.status,
        title,
        description: clean(input.description?.trim() || undefined),
        supersedes,
        validFrom: isoDate(now),
        source: clean(input.source?.trim() || undefined),
        recordedBy: clean(input.recordedBy.trim()),
        design: clean(input.design?.trim() || undefined),
        body,
      };
      const superseded =
        input.status === "current" ? await this.checkSupersedable(supersedes, id) : [];
      try {
        const path = input.status === "current" ? livePathOf(scope, id) : inboxPathOf(scope, id);
        await this.writeFile(path, serializeMemory(memory));
        const archived = await this.archive(superseded, id, now);
        const touched = new Set([
          indexScopeOf(scope),
          ...superseded.map((m) => indexScopeOf(m.scope)),
        ]);
        if (input.status === "current") await this.regenerateIndexes(touched);
        const verb = input.status === "current" ? "record" : "propose";
        const subject =
          superseded.length > 0
            ? `memory: ${verb} ${id}, supersede ${superseded.map((m) => m.id).join(", ")}`
            : `memory: ${verb} ${id} (${input.type}) in ${scope}`;
        const commit = await this.commit(subject, this.trailers(memory), {
          added: [path, ...archived],
          removed: superseded.map((m) => m.path),
        });
        return {
          memory: { ...memory, path },
          superseded: superseded.map((m) => m.id),
          commit,
          redacted,
        };
      } catch (cause) {
        await this.rollback();
        throw cause;
      }
    });
  }

  /** Replaces one or more current memories with a new current one, in one commit. */
  supersede(
    input: Omit<RecordInput, "status" | "supersedes"> & {
      readonly supersedes: ReadonlyArray<string>;
    },
  ) {
    if (input.supersedes.length === 0) {
      return Promise.reject(new Error("supersede needs at least one id to replace."));
    }
    return this.record({ ...input, status: "current" });
  }

  /**
   * A proposal is kept: it goes live and applies its supersedes. It keeps its
   * id, source and recorded_by, and gains who decided and Nick's words.
   */
  keepProposal(id: string, decision: KeepDecision | string): Promise<WriteResult> {
    const { decidedBy, quote } =
      typeof decision === "string" ? { decidedBy: decision, quote: undefined } : decision;
    return this.exclusive(async () => {
      const found = await findById(this.root, id);
      if (!found || found.location !== "inbox") {
        throw new LedgerConflictError(`No proposal ${id} in the inbox.`);
      }
      const now = this.now();
      const proposal = found.memory;
      const superseded = await this.checkSupersedable(proposal.supersedes, id);
      const { path: inboxPath, ...rest } = proposal;
      const memory: Omit<LedgerMemory, "path"> = {
        ...rest,
        status: "current",
        validFrom: isoDate(now),
        decidedBy: scrubSecrets(decidedBy.trim()).text,
        decidedOn: isoDate(now),
        decisionQuote: quote ? scrubSecrets(quote.trim()).text : undefined,
      };
      try {
        await this.removeFile(inboxPath);
        await this.writeFile(livePathOf(memory.scope, id), serializeMemory(memory));
        const archived = await this.archive(superseded, id, now);
        await this.regenerateIndexes(
          new Set([indexScopeOf(memory.scope), ...superseded.map((m) => indexScopeOf(m.scope))]),
        );
        const commit = await this.commit(
          `memory: keep proposal ${id}`,
          [...this.trailers(memory), `Decided-by: ${decidedBy}`],
          {
            added: [livePathOf(memory.scope, id), ...archived],
            removed: [inboxPath, ...superseded.map((m) => m.path)],
          },
        );
        return {
          memory: { ...memory, path: livePathOf(memory.scope, id) },
          superseded: superseded.map((m) => m.id),
          commit,
          redacted: [],
        };
      } catch (cause) {
        await this.rollback();
        throw cause;
      }
    });
  }

  /**
   * A proposal is dropped: it moves from inbox/ to dropped/ with who decided
   * and why, in one commit. Nothing live changes and nothing is deleted.
   */
  dropProposal(
    id: string,
    decision: DropDecision | string,
  ): Promise<{ commit: string; memory: LedgerMemory }> {
    const drop: DropDecision =
      typeof decision === "string" ? { decidedBy: decision, reason: "Dropped" } : decision;
    return this.exclusive(async () => {
      const found = await findById(this.root, id);
      if (!found || found.location !== "inbox") {
        throw new LedgerConflictError(`No proposal ${id} in the inbox.`);
      }
      const reason = drop.reason.trim();
      if (!reason) throw new Error("A drop needs a reason.");
      if (drop.duplicateOf !== undefined) {
        const covering = await findById(this.root, drop.duplicateOf);
        if (!covering || covering.location !== "live") {
          throw new LedgerConflictError(`${drop.duplicateOf} is not a current memory.`);
        }
        if (drop.requireExactDuplicate && !isExactDuplicate(found.memory, covering.memory)) {
          throw new LedgerConflictError(
            `${id} is not an exact duplicate of ${drop.duplicateOf} (scope, type, title and body must match).`,
          );
        }
      } else if (drop.requireExactDuplicate) {
        throw new LedgerConflictError("Name the current memory it duplicates in duplicateOf.");
      }
      const now = this.now();
      const { path: inboxPath, ...rest } = found.memory;
      const memory: Omit<LedgerMemory, "path"> = {
        ...rest,
        status: "dropped",
        decidedBy: scrubSecrets(drop.decidedBy.trim()).text,
        decidedOn: isoDate(now),
        decisionQuote: drop.quote ? scrubSecrets(drop.quote.trim()).text : undefined,
        dropReason: scrubSecrets(reason).text,
        duplicateOf: drop.duplicateOf,
      };
      const path = droppedPathOf(memory.scope, id);
      try {
        await this.removeFile(inboxPath);
        await this.writeFile(path, serializeMemory(memory));
        const commit = await this.commit(
          `memory: drop proposal ${id}${drop.duplicateOf ? `, duplicate of ${drop.duplicateOf}` : ""}`,
          [
            `Decided-by: ${memory.decidedBy}`,
            `Reason: ${memory.dropReason!.replace(/\n/g, " ")}`,
            `Machine: ${this.machine}`,
          ],
          { added: [path], removed: [inboxPath] },
        );
        return { commit, memory: { ...memory, path } };
      } catch (cause) {
        await this.rollback();
        throw cause;
      }
    });
  }

  /**
   * Imports a memory folder into one scope, in one commit: a Claude Code
   * auto-memory folder (MEMORY.md plus files with name, description and
   * metadata.type) or a split like Hometrace's (one file per memory in
   * subfolders, title, type, date, status active or superseded, file names
   * as ids). Superseded files go straight to archive/. Files whose id already
   * exists are skipped, so it is safe to rerun. Files without frontmatter
   * (index files, monthly logs) are skipped.
   */
  importMemoryDir(input: {
    readonly dir: string;
    readonly scope: string;
    readonly recordedBy: string;
    /** Prefixed to each id (and its supersedes links) to keep ids unique across projects. */
    readonly idPrefix?: string;
    /** Walk subfolders too. */
    readonly recursive?: boolean;
  }): Promise<{
    imported: string[];
    skipped: string[];
    redacted: string[];
    commit: string | null;
  }> {
    return this.exclusive(async () => {
      const scope = normalizeScope(input.scope);
      const now = this.now();
      const prefix = input.idPrefix ?? "";
      const withPrefix = (id: string) => `${prefix}${id}`.slice(0, 80);
      const imported: string[] = [];
      const added: string[] = [];
      const skipped: string[] = [];
      const redacted: string[] = [];
      const files: string[] = [];
      const walk = async (relative: string) => {
        for (const entry of await NodeFSP.readdir(NodePath.join(input.dir, relative), {
          withFileTypes: true,
        })) {
          const rel = relative ? `${relative}/${entry.name}` : entry.name;
          if (entry.isDirectory() && input.recursive && !entry.name.startsWith("."))
            await walk(rel);
          else if (entry.isFile() && entry.name.endsWith(".md") && entry.name !== "MEMORY.md")
            files.push(rel);
        }
      };
      await walk("");
      const existing = new Set(
        [
          ...(await listCurrent(this.root)),
          ...(await listInbox(this.root)),
          ...(await listArchive(this.root)),
          ...(await listDropped(this.root)),
        ].map((memory) => memory.id),
      );
      try {
        for (const rel of files.toSorted()) {
          const text = await NodeFSP.readFile(NodePath.join(input.dir, rel), "utf8");
          let parsed: LedgerMemory;
          try {
            parsed = parseMemoryFile(text, rel, {
              defaultScope: scope,
              defaultValidFrom: isoDate(now),
              defaultId: NodePath.posix.basename(rel, ".md").toLowerCase(),
            });
          } catch {
            skipped.push(rel);
            continue;
          }
          const id = withPrefix(parsed.id);
          if (!isValidMemoryId(id) || existing.has(id)) {
            skipped.push(rel);
            continue;
          }
          const scrubbedBody = scrubSecrets(parsed.body);
          const scrubbedTitle = scrubSecrets(parsed.title);
          redacted.push(...scrubbedBody.redacted, ...scrubbedTitle.redacted);
          const { path: _path, ...rest } = parsed;
          const memory: Omit<LedgerMemory, "path"> = {
            ...rest,
            id,
            scope,
            title: scrubbedTitle.text,
            body: scrubbedBody.text,
            supersedes: parsed.supersedes.map(withPrefix),
            supersededBy: parsed.supersededBy ? withPrefix(parsed.supersededBy) : undefined,
            recordedBy: parsed.recordedBy ?? input.recordedBy,
            source: parsed.source ?? `import ${NodePath.basename(input.dir)}/${rel}`,
          };
          const target =
            memory.status === "superseded"
              ? archivePathOf(scope, id)
              : memory.status === "proposed"
                ? inboxPathOf(scope, id)
                : livePathOf(scope, id);
          await this.writeFile(target, serializeMemory(memory));
          imported.push(id);
          added.push(target);
          existing.add(id);
        }
        if (imported.length === 0) return { imported, skipped, redacted, commit: null };
        await this.regenerateIndexes(new Set([indexScopeOf(scope)]));
        const commit = await this.commit(
          `memory: import ${imported.length} memories into ${scope}`,
          [`Recorded-by: ${input.recordedBy}`, `Machine: ${this.machine}`],
          { added, removed: [] },
        );
        return { imported, skipped, redacted, commit };
      } catch (cause) {
        await this.rollback();
        throw cause;
      }
    });
  }

  /** A Claude Code auto-memory folder: flat, MEMORY.md as its index. */
  importClaudeMemoryDir(input: {
    readonly dir: string;
    readonly scope: string;
    readonly recordedBy: string;
    readonly idPrefix?: string;
  }) {
    return this.importMemoryDir({ ...input, recursive: false });
  }

  /** Rebuilds every INDEX.md from the files, for after a hand edit or a sync merge. */
  reindex(): Promise<{ commit: string | null }> {
    return this.exclusive(async () => {
      const current = await listCurrent(this.root);
      const scopes = new Set<string>(["global", ...current.map((m) => indexScopeOf(m.scope))]);
      try {
        await this.regenerateIndexes(scopes);
        const status = await this.git(["status", "--porcelain"]);
        if (!status.trim()) return { commit: null };
        return { commit: await this.commit("memory: rebuild indexes", []) };
      } catch (cause) {
        await this.rollback();
        throw cause;
      }
    });
  }

  /** This ledger's history as a git bundle, for a linked machine to merge. */
  createBundle(): Promise<Buffer> {
    return this.exclusive(async () => {
      const bundlePath = NodePath.join(this.root, ".git", `sync-out-${process.pid}.bundle`);
      try {
        await this.git(["bundle", "create", "-q", bundlePath, "main"]);
        return await NodeFSP.readFile(bundlePath);
      } finally {
        await NodeFSP.rm(bundlePath, { force: true });
      }
    });
  }

  /**
   * Merges a linked machine's bundle into this ledger as one commit. This
   * machine's writer makes the commit, so each folder keeps a single writer.
   * Memory files have unique ids, so real conflicts are rare: indexes are
   * rebuilt, superseded wins over live (a memory archived on either machine
   * stays archived), and otherwise this machine's copy wins.
   *
   * Only files that differ make a merge commit of our own. Otherwise machines would
   * answer each other's merge with another merge in every round, for ever: `settle`
   * moves to a history both sides share. `commit` is where this ledger moved to, or
   * null when there was nothing new.
   */
  mergeBundle(
    bundle: Uint8Array,
    peerLabel: string,
  ): Promise<{ commit: string | null; resolved: ReadonlyArray<string> }> {
    return this.exclusive(async () => {
      const bundlePath = NodePath.join(this.root, ".git", `sync-in-${process.pid}.bundle`);
      const ref = "refs/sync/incoming";
      await NodeFSP.writeFile(bundlePath, bundle);
      try {
        await this.git(["fetch", "-q", bundlePath, `+refs/heads/main:${ref}`]);
        const contained = await this.git(["merge-base", "--is-ancestor", ref, "HEAD"]).then(
          () => true,
          () => false,
        );
        if (contained) return { commit: null, resolved: [] };
        const resolved: string[] = [];
        try {
          await this.git([
            "merge",
            "-q",
            "--no-ff",
            "--no-commit",
            "--allow-unrelated-histories",
            // Moves between inbox/, live, archive/ and dropped/ are adds and
            // deletes to us; rename detection turns two machines deciding the
            // same proposal into a rename/rename conflict.
            "-Xno-renames",
            ref,
          ]);
        } catch (cause) {
          const conflicted = (await this.git(["diff", "--name-only", "--diff-filter=U"]))
            .split("\n")
            .filter(Boolean);
          if (conflicted.length === 0) {
            throw new Error("git merge failed without conflicts", { cause });
          }
          for (const path of conflicted) {
            await this.resolveConflict(path, ref);
            resolved.push(path);
          }
        }
        await this.restoreLiveFromEitherSide(ref);
        await this.enforceArchiveWins();
        const current = await listCurrent(this.root);
        await this.regenerateIndexes(
          new Set<string>(["global", ...current.map((m) => indexScopeOf(m.scope))]),
        );
        const settled = await this.settle(ref);
        if (settled) return { commit: settled, resolved };
        const label = peerLabel.replace(/[\r\n]/g, " ").slice(0, 80);
        const commit = await this.commit(`memory: sync from ${label}`, [
          `Machine: ${this.machine}`,
          ...(resolved.length > 0 ? [`Resolved: ${resolved.join(", ")}`] : []),
        ]);
        return { commit, resolved };
      } catch (cause) {
        await this.git(["merge", "--abort"]).catch(() => undefined);
        await this.rollback();
        throw cause;
      } finally {
        await NodeFSP.rm(bundlePath, { force: true });
        await this.git(["update-ref", "-d", ref]).catch(() => undefined);
      }
    });
  }

  /**
   * Ends a merge whose files are exactly the other side's without a commit of our own.
   * If they already have our history, theirs is taken. If both sides had the same files
   * all along, the histories are joined in a commit that depends on nothing local, so
   * two machines doing this at the same moment make the same one.
   */
  private async settle(theirs: string): Promise<string | null> {
    await this.git(["add", "-A"]);
    const files = (await this.git(["write-tree"])).trim();
    const read = async (rev: string) => {
      const [commit = "", tree = "", date = ""] = (
        await this.git(["show", "-s", "--format=%H %T %ct", rev])
      )
        .trim()
        .split(" ");
      return { commit, tree, date: Number(date) };
    };
    const [own, other] = [await read("HEAD"), await read(theirs)];
    if (files !== other.tree) return null;
    const contained = await this.git([
      "merge-base",
      "--is-ancestor",
      own.commit,
      other.commit,
    ]).then(
      () => true,
      () => false,
    );
    let target = other.commit;
    if (!contained) {
      if (files !== own.tree) return null;
      const parents = [own.commit, other.commit].toSorted().flatMap((commit) => ["-p", commit]);
      const date = `${Math.max(own.date, other.date)} +0000`;
      target = (
        await this.git(
          [
            "-c",
            "i18n.commitEncoding=UTF-8",
            "commit-tree",
            files,
            ...parents,
            "-m",
            "memory: join histories with the same files",
          ],
          // The environment outranks every name a machine may have in its git config.
          {
            GIT_AUTHOR_NAME: LEDGER_GIT_NAME,
            GIT_AUTHOR_EMAIL: LEDGER_GIT_EMAIL,
            GIT_AUTHOR_DATE: date,
            GIT_COMMITTER_NAME: LEDGER_GIT_NAME,
            GIT_COMMITTER_EMAIL: LEDGER_GIT_EMAIL,
            GIT_COMMITTER_DATE: date,
          },
        )
      ).trim();
    }
    // The folder already holds these files, so only HEAD moves and a hand edit made
    // meanwhile stays. Git refuses if HEAD is no longer the commit read above, and the
    // next round tries again.
    await this.git(["update-ref", "HEAD", target, own.commit]);
    await this.git(["merge", "--quit"]);
    return target;
  }

  /** Runs a git command in the ledger, for sync. Holds the writer queue. */
  withExclusiveGit<T>(fn: (git: (args: string[]) => Promise<string>) => Promise<T>): Promise<T> {
    return this.exclusive(() => fn((args) => this.git(args)));
  }

  // Internals

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error("Memory Ledger writer closed"));
    const run = this.queue.then(async () => {
      if (this.lock) {
        await this.lock.check();
        if (this.needsRecovery) await this.rollback();
        return fn();
      }
      await this.start();
      try {
        return await fn();
      } finally {
        await this.finish();
      }
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async checkSupersedable(
    ids: ReadonlyArray<string>,
    newId: string,
  ): Promise<LedgerMemory[]> {
    const out: LedgerMemory[] = [];
    for (const oldId of ids) {
      if (oldId === newId) throw new LedgerConflictError("A memory cannot supersede itself.");
      const found = await findById(this.root, oldId);
      if (!found) throw new LedgerConflictError(`No memory ${oldId} to supersede.`);
      if (found.location === "archive") {
        throw new LedgerConflictError(
          `${oldId} is already superseded${found.memory.supersededBy ? ` by ${found.memory.supersededBy}` : ""}. Supersede the current memory instead.`,
        );
      }
      if (found.location === "inbox") {
        throw new LedgerConflictError(`${oldId} is a proposal, not a current memory.`);
      }
      if (found.location === "dropped") {
        throw new LedgerConflictError(`${oldId} is a dropped proposal, not a current memory.`);
      }
      out.push(found.memory);
    }
    return out;
  }

  /** Moves memories to archive/ and returns their paths there. */
  private async archive(memories: ReadonlyArray<LedgerMemory>, byId: string, now: Date) {
    const archived: string[] = [];
    for (const old of memories) {
      const { path, ...rest } = old;
      const target = archivePathOf(old.scope, old.id);
      await this.removeFile(path);
      archived.push(target);
      await this.writeFile(
        target,
        serializeMemory({
          ...rest,
          status: "superseded",
          supersededBy: byId,
          validTo: isoDate(now),
        }),
      );
    }
    return archived;
  }

  private async regenerateIndexes(indexScopes: ReadonlySet<string>) {
    for (const indexScope of indexScopes) {
      const memories = await listCurrent(this.root, { scopes: [indexScope] });
      // global's index lists only global/; each project gets its own.
      const own =
        indexScope === "global"
          ? memories.filter((m) => m.scope.split("/")[0] === "global")
          : memories;
      await this.writeFile(
        NodePath.posix.join(indexDirOf(indexScope), INDEX_FILE),
        renderIndex(indexScope, own, this.indexBudgetBytes),
      );
    }
  }

  /**
   * Takes this machine's copy of a conflicted file, else the peer's, from
   * each side's commit and never from the index. git 2.43's ort finds a
   * rename/rename even with -Xno-renames and stages one content-merged blob,
   * conflict markers included, as both "ours" and "theirs" at both paths.
   */
  private async resolveConflict(path: string, theirs: string) {
    const id = NodePath.posix.basename(path, ".md");
    const archivedHere = path.startsWith(`${ARCHIVE_DIR}/`)
      ? false
      : (await listArchive(this.root)).some((memory) => memory.id === id);
    if (!archivedHere) {
      for (const side of ["HEAD", theirs]) {
        const has = await this.git(["cat-file", "-e", `${side}:${path}`]).then(
          () => true,
          () => false,
        );
        if (has) {
          await this.git(["checkout", side, "--", path]);
          return;
        }
      }
    }
    await this.git(["rm", "-q", "--force", "--", path]).catch(() => undefined);
  }

  /**
   * A merge never loses a live memory that either machine still has, unless
   * one of them archived it. git's own result depends on its version and
   * rename handling (a keep on one machine and a drop on another moved the
   * same inbox file to two places), so this checks the outcome itself.
   */
  private async restoreLiveFromEitherSide(theirs: string) {
    const archived = new Set<string>();
    const live = new Map<string, { side: string; path: string }>();
    for (const side of [theirs, "HEAD"]) {
      const paths = (await this.git(["ls-tree", "-r", "--name-only", side]))
        .split("\n")
        .filter((path) => path.endsWith(".md") && NodePath.posix.basename(path) !== INDEX_FILE);
      for (const path of paths) {
        const top = path.split("/")[0];
        const id = NodePath.posix.basename(path, ".md");
        if (top === ARCHIVE_DIR) archived.add(id);
        else if (top === "global" || top === "projects") live.set(path, { side, path });
      }
    }
    for (const { side, path } of live.values()) {
      if (archived.has(NodePath.posix.basename(path, ".md"))) continue;
      const present = await NodeFSP.stat(NodePath.join(this.root, path)).then(
        () => true,
        () => false,
      );
      if (!present) await this.git(["checkout", side, "--", path]);
    }
  }

  /**
   * A memory archived on either machine leaves the live folders, and a
   * proposal decided on either machine leaves the inbox: dropped stays
   * dropped. If one machine kept a proposal while another dropped it, keep
   * wins, so nothing Nick kept disappears.
   */
  private async enforceArchiveWins() {
    const archived = new Set((await listArchive(this.root)).map((memory) => memory.id));
    const current = await listCurrent(this.root);
    for (const memory of current) {
      if (archived.has(memory.id)) await this.removeFile(memory.path);
    }
    const live = new Set(current.filter((m) => !archived.has(m.id)).map((m) => m.id));
    const dropped = await listDropped(this.root);
    for (const memory of dropped) {
      if (live.has(memory.id) || archived.has(memory.id)) await this.removeFile(memory.path);
    }
    const decided = new Set([...archived, ...live, ...dropped.map((memory) => memory.id)]);
    for (const memory of await listInbox(this.root)) {
      if (decided.has(memory.id)) await this.removeFile(memory.path);
    }
  }

  private trailers(memory: Omit<LedgerMemory, "path">): string[] {
    return [
      ...(memory.recordedBy ? [`Recorded-by: ${memory.recordedBy}`] : []),
      ...(memory.source ? [`Source: ${memory.source.replace(/\n/g, " ")}`] : []),
      `Machine: ${this.machine}`,
    ];
  }

  /**
   * Commits the folder. A save names the files it `added` and `removed`: an older
   * version starting up resets the folder without looking, so they are checked before
   * the commit, to keep out half a change, and in it, before success is reported.
   */
  private async commit(
    subject: string,
    trailers: ReadonlyArray<string>,
    save?: { readonly added: ReadonlyArray<string>; readonly removed: ReadonlyArray<string> },
  ): Promise<string> {
    const confirm = async (list: string[]) => {
      if (!save) return;
      const listed = await this.git([...list, "--", ...save.added, ...save.removed]);
      const found = new Set(listed.split("\0"));
      if (
        save.added.some((path) => !found.has(path)) ||
        save.removed.some((path) => found.has(path))
      ) {
        throw new LedgerConflictError(
          "Something else changed the memory folder during this save, so it was undone. Try again.",
        );
      }
    };
    await this.git(["add", "-A"]);
    await confirm(["ls-files", "-z"]);
    const message = trailers.length > 0 ? `${subject}\n\n${trailers.join("\n")}` : subject;
    // Git names the commit it made as "[main <id>] subject". HEAD may already be another one.
    const made = await this.git([
      "-c",
      "core.abbrev=40",
      "-c",
      "i18n.logOutputEncoding=UTF-8",
      "commit",
      "--no-verify",
      "-m",
      message,
    ]);
    const id = /^\[[^\]\n]* ([0-9a-f]{40,})\]/m.exec(made)?.[1];
    if (!id) throw new Error("git commit did not name the commit it made");
    const commit = (await this.git(["rev-parse", "--verify", id])).trim();
    await confirm(["ls-tree", "-r", "-z", "--name-only", commit]).catch(async (error) => {
      // The caller's rollback goes to HEAD, which must not be this commit. Git refuses
      // when HEAD has moved on, so nobody else's commit is dropped.
      await this.git(["update-ref", "HEAD", `${commit}^`, commit]).catch((cause) => {
        throw new LedgerConflictError(
          "Something else changed the memory folder during this save, and it could not be undone. Check which memories are there before trying again.",
          { cause },
        );
      });
      throw error;
    });
    try {
      this.onCommit?.(commit);
    } catch {
      // Sync is best effort; the commit stands.
    }
    return commit;
  }

  private async rollback() {
    this.needsRecovery = true;
    await this.git(["reset", "-q", "--hard", "HEAD"]);
    await this.git(["clean", "-q", "-fd"]);
    this.needsRecovery = false;
  }

  private async git(args: string[], env: Record<string, string> = {}): Promise<string> {
    const { stdout } = await execFile(
      "git",
      [
        "-c",
        `user.name=${LEDGER_GIT_NAME}`,
        "-c",
        `user.email=${LEDGER_GIT_EMAIL}`,
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.autocrlf=false",
        // Sync resolves conflicts itself. A replayed old answer would hide them from it.
        "-c",
        "rerere.enabled=false",
        // Git tidies its store after some commands. In the background it can remove an
        // empty object folder the next command is about to write to, which then fails.
        // Older versions of git only know the second name.
        "-c",
        "maintenance.autoDetach=false",
        "-c",
        "gc.autoDetach=false",
        ...args,
      ],
      {
        cwd: this.root,
        // Git's own words, not translated: the lock error below is read from them.
        env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", ...env },
        maxBuffer: 16 * 1024 * 1024,
      },
    ).catch((error) => {
      const lock = /Unable to create '(.+\.lock)': File exists/.exec(String(error.stderr))?.[1];
      throw lock ? new LedgerGitLockError(lock, error) : error;
    });
    return stdout;
  }

  private async writeFile(relative: string, contents: string) {
    const target = NodePath.join(this.root, relative);
    await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true });
    const temp = `${target}.${process.pid}.tmp`;
    await NodeFSP.writeFile(temp, contents, "utf8");
    await NodeFSP.rename(temp, target);
  }

  private async removeFile(relative: string) {
    await NodeFSP.rm(NodePath.join(this.root, relative), { force: true });
    // Drop empty scope folders so an emptied area does not linger.
    let dir = NodePath.dirname(relative);
    while (dir && dir !== "." && dir !== INBOX_DIR) {
      const full = NodePath.join(this.root, dir);
      const left = await NodeFSP.readdir(full).catch(() => null);
      if (left === null || left.length > 0) break;
      await NodeFSP.rmdir(full).catch(() => undefined);
      dir = NodePath.dirname(dir);
    }
  }
}

/** Proposals in the inbox, newest first, for the morning brief. */
export async function pendingProposals(root: string): Promise<LedgerMemory[]> {
  const items = await listInbox(root);
  return items.toSorted(
    (a, b) => b.validFrom.localeCompare(a.validFrom) || a.id.localeCompare(b.id),
  );
}
