// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { displayOrder, overlapNotes, recallGroups } from "./recallGroups.ts";
import {
  ARCHIVE_DIR,
  DROPPED_DIR,
  INBOX_DIR,
  INDEX_FILE,
  indexDirOf,
  LedgerFormatError,
  type LedgerMemory,
  type MemoryType,
  parseMemoryFile,
} from "./schema.ts";

// Fork-owned. Read side of the Memory Ledger. Pure file reads, no git and no
// writer lock, so any process (the week 1 context loader, tests, the doctor)
// can call it. Search reads the live files directly: there is no separate
// search index to fall out of step, so a memory that moved to archive/ is
// gone from recall in the same commit that moved it.

export interface ReadIssue {
  readonly path: string;
  readonly message: string;
}

async function walkMarkdown(root: string, relativeDir: string, out: string[]): Promise<void> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await NodeFSP.readdir(NodePath.join(root, relativeDir), { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const rel = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      await walkMarkdown(root, rel, out);
    } else if (entry.isFile() && entry.name.endsWith(".md") && entry.name !== INDEX_FILE) {
      out.push(rel);
    }
  }
}

async function readMemories(
  root: string,
  dirs: ReadonlyArray<string>,
  issues?: ReadIssue[],
): Promise<LedgerMemory[]> {
  const paths: string[] = [];
  for (const dir of dirs) await walkMarkdown(root, dir, paths);
  const memories: LedgerMemory[] = [];
  for (const rel of paths.toSorted()) {
    try {
      const text = await NodeFSP.readFile(NodePath.join(root, rel), "utf8");
      memories.push(parseMemoryFile(text, rel));
    } catch (cause) {
      if (cause instanceof LedgerFormatError) issues?.push({ path: rel, message: cause.message });
      else issues?.push({ path: rel, message: String(cause) });
    }
  }
  return memories;
}

function scopeMatches(memoryScope: string, scopes: ReadonlyArray<string> | undefined): boolean {
  if (!scopes || scopes.length === 0) return true;
  return scopes.some((scope) => memoryScope === scope || memoryScope.startsWith(`${scope}/`));
}

/** Top-level folders that hold live memories: global/ and projects/. */
const LIVE_DIRS = ["global", "projects"];

export interface ListOptions {
  /** Prefix scopes: "projects/hometrace" also returns "projects/hometrace/design". Empty means all. */
  readonly scopes?: ReadonlyArray<string>;
  readonly types?: ReadonlyArray<MemoryType>;
  /** Collects files that failed to parse. */
  readonly issues?: ReadIssue[];
}

/** Current memories only. Archive and inbox are never returned. */
export async function listCurrent(
  root: string,
  options: ListOptions = {},
): Promise<LedgerMemory[]> {
  const all = await readMemories(root, LIVE_DIRS, options.issues);
  return all.filter(
    (memory) =>
      memory.status === "current" &&
      scopeMatches(memory.scope, options.scopes) &&
      (!options.types || options.types.includes(memory.type)),
  );
}

/** Model-proposed memories waiting for Nick's Keep or Drop. */
export async function listInbox(root: string, options: ListOptions = {}): Promise<LedgerMemory[]> {
  const all = await readMemories(root, [INBOX_DIR], options.issues);
  return all.filter((memory) => scopeMatches(memory.scope, options.scopes));
}

export async function listArchive(
  root: string,
  options: ListOptions = {},
): Promise<LedgerMemory[]> {
  const all = await readMemories(root, [ARCHIVE_DIR], options.issues);
  return all.filter((memory) => scopeMatches(memory.scope, options.scopes));
}

/** Proposals that were dropped, kept for history. Never shown to agents. */
export async function listDropped(
  root: string,
  options: ListOptions = {},
): Promise<LedgerMemory[]> {
  const all = await readMemories(root, [DROPPED_DIR], options.issues);
  return all.filter((memory) => scopeMatches(memory.scope, options.scopes));
}

export type MemoryLocation = "live" | "archive" | "inbox" | "dropped";

export async function findById(
  root: string,
  id: string,
): Promise<{ memory: LedgerMemory; location: MemoryLocation } | null> {
  for (const [location, dirs] of [
    ["live", LIVE_DIRS],
    ["inbox", [INBOX_DIR]],
    ["archive", [ARCHIVE_DIR]],
    ["dropped", [DROPPED_DIR]],
  ] as const) {
    const found = (await readMemories(root, dirs)).find((memory) => memory.id === id);
    if (found) return { memory: found, location };
  }
  return null;
}

/** The pinned index for one scope root ("global" or "projects/<slug>"); "" when missing. */
export async function readIndex(root: string, indexScope: string): Promise<string> {
  try {
    return await NodeFSP.readFile(NodePath.join(root, indexDirOf(indexScope), INDEX_FILE), "utf8");
  } catch {
    return "";
  }
}

export interface RecallOptions {
  readonly query: string;
  readonly scopes?: ReadonlyArray<string>;
  readonly types?: ReadonlyArray<MemoryType>;
  readonly limit?: number;
}

export interface RecallHit {
  readonly notes: readonly string[];
  readonly id: string;
  readonly title: string;
  readonly type: MemoryType;
  readonly scope: string;
  readonly path: string;
  readonly validFrom: string;
  readonly score: number;
  /** The first lines of the body; read the file for the rest. */
  readonly excerpt: string;
  readonly body: string;
}

const STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "for",
  "how",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "the",
  "to",
  "what",
  "when",
  "with",
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 1 && !STOPWORDS.has(token));
}

/**
 * Keyword recall over current memories. Title and description matches weigh
 * more than body matches. Ties prefer corrections, Project scope, then date. Superseded memories
 * live only in archive/, which this never reads.
 */
/** All the notes in one recall answer together. The best hits get theirs first. */
const RECALL_NOTES_BUDGET_BYTES = 1_024;
const NOTES_CUT = "More possible conflicts not listed";

export async function recall(root: string, options: RecallOptions): Promise<RecallHit[]> {
  const terms = [...new Set(tokenize(options.query))];
  const current = (
    await listCurrent(root, options.scopes ? { scopes: options.scopes } : {})
  ).filter((m) => m.path.startsWith(m.scope + "/"));
  const retired = new Set(current.flatMap((m) => m.supersedes));
  const visible = current.filter(
    (m) => !retired.has(m.id) && (!options.types || options.types.includes(m.type)),
  );
  const relevance = (memory: LedgerMemory) => {
    const head = tokenize(
      `${memory.title} ${memory.description ?? ""} ${memory.name ?? ""} ${memory.id} ${memory.scope} ${(memory.keywords ?? []).join(" ")}`,
    );
    const body = tokenize(memory.body);
    let score = 0;
    for (const term of terms) {
      if (head.includes(term)) score += 3;
      else if (head.some((word) => word.startsWith(term))) score += 2;
      const bodyCount = body.filter((word) => word === term || word.startsWith(term)).length;
      score += Math.min(bodyCount, 3);
    }
    return score;
  };
  const groups = recallGroups(visible);
  const named = new Set<string>();
  let notesLeft = RECALL_NOTES_BUDGET_BYTES - NOTES_CUT.length;
  const notesFor = (group: (typeof groups)[number]) => {
    const notes: string[] = [];
    if (notesLeft < 0) return notes;
    for (const note of overlapNotes(group, groups, named)) {
      notesLeft -= Buffer.byteLength(note);
      if (notesLeft < 0) return [...notes, NOTES_CUT];
      notes.push(note);
    }
    return notes;
  };
  return groups
    .map((group) => ({ group, score: Math.max(...group.members.map(relevance)) }))
    .filter(({ score }) => terms.length === 0 || score > 0)
    .toSorted((a, b) => b.score - a.score || displayOrder(a.group.primary, b.group.primary))
    .slice(0, Math.max(1, Math.min(options.limit ?? 10, 50)))
    .map(({ group, score }) => {
      const memory = group.primary;
      return {
        notes: notesFor(group),
        id: memory.id,
        title: memory.title,
        type: memory.type,
        scope: memory.scope,
        path: memory.path,
        validFrom: memory.validFrom,
        score,
        excerpt: memory.body.split("\n").slice(0, 3).join("\n").slice(0, 400),
        body: memory.body,
      };
    });
}
