// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalDate:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { HostProcessPlatform } from "@cp/shared/hostProcess";

import { processGeneration } from "../processGeneration.ts";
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
import { scrubSecrets } from "./secrets.ts";

// Fork-owned. The only code that changes the Memory Ledger. One writer per
// machine: an in-process queue serializes every change, and a lock file in
// .git stops a second server process from writing the same folder. Each
// change is exactly one git commit, and a failed change is rolled back to the
// last commit so the folder never holds half a supersede. Agents never
// delete: superseded memories move to archive/ and dropped proposals move to
// dropped/, each in one commit, so every file stays readable in the folder.

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

export const LEDGER_GIT_NAME = "Control Plane Memory Ledger";
export const LEDGER_GIT_EMAIL = "memory-ledger@control-plane.local";
const LOCK_FILE = "ledger-writer.lock";

export class LedgerLockedError extends Error {
  readonly holder: string;
  constructor(holder: string) {
    super(`Another Memory Ledger writer holds the lock (${holder}).`);
    this.holder = holder;
    this.name = "LedgerLockedError";
  }
}

export class LedgerConflictError extends Error {
  constructor(message: string) {
    super(message);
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
  /** Who takes the lock; defaults to this process on this machine. Tests stand in for others. */
  readonly lockOwner?: Partial<LockOwner>;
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
  private lockPath: string | null = null;
  private readonly lockOwner: Partial<LockOwner>;

  constructor(options: LedgerWriterOptions) {
    this.root = options.root;
    this.machine = options.machine ?? NodeOS.hostname();
    this.now = options.now ?? (() => new Date());
    this.indexBudgetBytes = options.indexBudgetBytes;
    this.onCommit = options.onCommit;
    this.lockOwner = options.lockOwner ?? {};
  }

  get rootDir(): string {
    return this.root;
  }

  /** Creates the repo when missing and takes the writer lock. */
  async open(): Promise<void> {
    await NodeFSP.mkdir(this.root, { recursive: true });
    const hasRepo = await NodeFSP.stat(NodePath.join(this.root, ".git")).then(
      () => true,
      () => false,
    );
    if (!hasRepo) {
      await this.git(["init", "-q", "-b", "main"]);
    }
    await this.acquireLock();
    if (!hasRepo) {
      await this.writeFile("README.md", README);
      await this.writeFile(
        NodePath.posix.join(indexDirOf("global"), INDEX_FILE),
        renderIndex("global", [], this.indexBudgetBytes),
      );
      await this.commit("memory: create ledger", []);
    } else {
      // A crash can leave a change half applied; the last commit is the truth.
      await this.rollback();
    }
  }

  async close(): Promise<void> {
    await this.queue.catch(() => undefined);
    if (this.lockPath) {
      await NodeFSP.rm(this.lockPath, { force: true });
      this.lockPath = null;
    }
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
        await this.archive(superseded, id, now);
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
        const commit = await this.commit(subject, this.trailers(memory));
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
        await this.archive(superseded, id, now);
        await this.regenerateIndexes(
          new Set([indexScopeOf(memory.scope), ...superseded.map((m) => indexScopeOf(m.scope))]),
        );
        const commit = await this.commit(`memory: keep proposal ${id}`, [
          ...this.trailers(memory),
          `Decided-by: ${decidedBy}`,
        ]);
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
          existing.add(id);
        }
        if (imported.length === 0) return { imported, skipped, redacted, commit: null };
        await this.regenerateIndexes(new Set([indexScopeOf(scope)]));
        const commit = await this.commit(
          `memory: import ${imported.length} memories into ${scope}`,
          [`Recorded-by: ${input.recordedBy}`, `Machine: ${this.machine}`],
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
   * stays archived), and otherwise this machine's copy wins. Returns null
   * when there was nothing new.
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
        } catch {
          const conflicted = (await this.git(["diff", "--name-only", "--diff-filter=U"]))
            .split("\n")
            .filter(Boolean);
          if (conflicted.length === 0) throw new Error("git merge failed without conflicts");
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

  /** Runs a git command in the ledger, for sync. Holds the writer queue. */
  withExclusiveGit<T>(fn: (git: (args: string[]) => Promise<string>) => Promise<T>): Promise<T> {
    return this.exclusive(() => fn((args) => this.git(args)));
  }

  // Internals

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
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

  private async archive(memories: ReadonlyArray<LedgerMemory>, byId: string, now: Date) {
    for (const old of memories) {
      const { path, ...rest } = old;
      await this.removeFile(path);
      await this.writeFile(
        archivePathOf(old.scope, old.id),
        serializeMemory({
          ...rest,
          status: "superseded",
          supersededBy: byId,
          validTo: isoDate(now),
        }),
      );
    }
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

  private async commit(subject: string, trailers: ReadonlyArray<string>): Promise<string> {
    await this.git(["add", "-A"]);
    const message = trailers.length > 0 ? `${subject}\n\n${trailers.join("\n")}` : subject;
    await this.git(["commit", "-q", "--no-verify", "--allow-empty", "-m", message]);
    const commit = (await this.git(["rev-parse", "HEAD"])).trim();
    try {
      this.onCommit?.(commit);
    } catch {
      // Sync is best effort; the commit stands.
    }
    return commit;
  }

  private async rollback() {
    const hasHead = await this.git(["rev-parse", "--verify", "-q", "HEAD"]).then(
      () => true,
      () => false,
    );
    if (!hasHead) return;
    await this.git(["reset", "-q", "--hard", "HEAD"]);
    await this.git(["clean", "-q", "-fd"]);
  }

  private async git(args: string[]): Promise<string> {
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
        ...args,
      ],
      {
        cwd: this.root,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        maxBuffer: 16 * 1024 * 1024,
      },
    );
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

  private async acquireLock() {
    const lockPath = NodePath.join(this.root, ".git", LOCK_FILE);
    const me: LockOwner = {
      pid: process.pid,
      host: NodeOS.hostname(),
      machine: await machineIdentity(),
      started: processGeneration(HostProcessPlatform.defaultValue(), process.pid),
      ...this.lockOwner,
    };
    for (let attempt = 0; attempt < 3; attempt++) {
      if (await createLock(lockPath, JSON.stringify(me))) {
        this.lockPath = lockPath;
        return;
      }
      const holder = await readLock(lockPath);
      // Released since the attempt above.
      if (!holder) continue;
      if (!isStaleLock(holder, me)) throw new LedgerLockedError(holder.text);
      await removeStaleLock(lockPath, holder.text);
    }
    throw new LedgerLockedError("unknown");
  }
}

interface LockOwner {
  readonly pid: number;
  /** Shown to people. It changes with the network, so it can't identify the machine. */
  readonly host: string;
  /** Stays the same for this machine. Null when the system doesn't say. */
  readonly machine: string | null;
  /** When the process started, which tells a reused pid from the original. */
  readonly started: string | null;
}

/** Hashed, because the lock's contents appear in error messages. */
const machineIdentity = async (): Promise<string | null> => {
  let id: string | undefined;
  try {
    if (HostProcessPlatform.defaultValue() === "darwin") {
      const { stdout } = await execFile(
        "/usr/sbin/ioreg",
        ["-rd1", "-c", "IOPlatformExpertDevice"],
        { timeout: 2000 },
      );
      id = /"IOPlatformUUID" = "([^"]+)"/.exec(stdout)?.[1];
    } else if (HostProcessPlatform.defaultValue() === "linux") {
      const machine = (await NodeFSP.readFile("/etc/machine-id", "utf8")).trim();
      // Containers can share a machine id but can't see each other's processes.
      if (machine) id = `${machine}/${await NodeFSP.readlink("/proc/self/ns/pid")}`;
    }
  } catch {
    // Unknown. The host name has to match instead.
  }
  return id ? NodeCrypto.createHash("sha256").update(id).digest("hex").slice(0, 16) : null;
};

/** The lock appears complete or not at all, so nobody reads a half-written one. */
async function createLock(lockPath: string, contents: string): Promise<boolean> {
  const temp = `${lockPath}.${NodeCrypto.randomUUID()}`;
  try {
    await NodeFSP.writeFile(temp, contents, { flag: "wx" });
    try {
      await NodeFSP.link(temp, lockPath);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "EEXIST") throw cause;
      // No hard links on this file system.
      await NodeFSP.writeFile(lockPath, contents, { flag: "wx" });
    }
    return true;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
    return false;
  } finally {
    await NodeFSP.rm(temp, { force: true });
  }
}

interface HeldLock {
  readonly text: string;
  readonly ageMs: number;
}

async function readLock(lockPath: string): Promise<HeldLock | null> {
  try {
    const { mtimeMs } = await NodeFSP.stat(lockPath);
    return { text: await NodeFSP.readFile(lockPath, "utf8"), ageMs: Date.now() - mtimeMs };
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw cause;
  }
}

/** Another starting process may have replaced the stale lock with its own. Put that one back. */
async function removeStaleLock(lockPath: string, stale: string) {
  const aside = `${lockPath}.${NodeCrypto.randomUUID()}`;
  try {
    await NodeFSP.rename(lockPath, aside);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return;
    throw cause;
  }
  try {
    const taken = await NodeFSP.readFile(aside, "utf8");
    if (taken !== stale) await createLock(lockPath, taken);
  } finally {
    await NodeFSP.rm(aside, { force: true });
  }
}

/** True only when the holder ran on this machine and is certainly gone. */
function isStaleLock({ text, ageMs }: HeldLock, me: LockOwner): boolean {
  let holder: Partial<LockOwner> | null;
  try {
    holder = JSON.parse(text) as Partial<LockOwner> | null;
  } catch {
    // An older version crashed while writing it, unless it is writing it right now.
    return ageMs > 10_000;
  }
  const pid = holder?.pid;
  if (!holder || typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return false;
  // Locks from before 0.0.143 only name the host.
  const sameMachine =
    holder.machine && me.machine ? holder.machine === me.machine : holder.host === me.host;
  if (!sameMachine) return false;
  try {
    process.kill(pid, 0);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ESRCH") return true;
  }
  // The pid is in use, but maybe by a process that started later.
  const started = processGeneration(HostProcessPlatform.defaultValue(), pid);
  return !!holder.started && !!started && holder.started !== started;
}

/** Proposals in the inbox, newest first, for the morning brief. */
export async function pendingProposals(root: string): Promise<LedgerMemory[]> {
  const items = await listInbox(root);
  return items.toSorted(
    (a, b) => b.validFrom.localeCompare(a.validFrom) || a.id.localeCompare(b.id),
  );
}
