// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";

import { overlapNotes, recallGroups } from "../memory/recallGroups.ts";
import { capUtf8 } from "../orchestration/agentProtocol.ts";

// Fork-owned. Project memory for every agent, worker or coordinator.
//
// A memory scope is a folder with an index file and topic files:
//
//   <project>/MEMORY.md          index (Claude Code's auto-memory layout)
//   <project>/memory/**/*.md     one memory per file, with frontmatter
//
// The Memory Ledger keeps the same shape with INDEX.md as the index, one
// folder per scope (global, projects/<slug>), so it plugs in through
// MemoryScopeDir without changing this file. A MEMORY.md with no topic files
// (the legacy single file) is read as one memory per `## ` section.
//
// What an agent gets, built once per session so the text stays cache-stable:
//   1. Pinned: the index (minus lines for retired memories) and every
//      `pinned: true` memory, within PINNED budget.
//   2. Task-matched: whole memories whose title, description, keywords or
//      path match the agent's brief, within MATCHED budget.
//   3. The rest by path, to read on demand.
// Superseded, proposed, archived and inbox memories never reach an agent.

/** Standing rules: the index file's prose sections plus `pinned: true` memories, per scope. */
export const MEMORY_PINNED_BUDGET_BYTES = 8_192;
/** The index's link lines (one per memory), per agent across scopes. */
export const MEMORY_INDEX_BUDGET_BYTES = 16_384;
/**
 * The Ledger's global index takes at most this much of the index budget; the
 * Project's own scopes (its folder, then its Ledger scope) share the rest.
 */
export const MEMORY_GLOBAL_INDEX_BUDGET_BYTES = 6_144;
/** Task-matched memories inlined in full, per agent across scopes. */
export const MEMORY_MATCHED_BUDGET_BYTES = 16_384;
/** Possible conflicts between task-matched memories, out of the index budget. */
const MEMORY_OVERLAP_BUDGET_BYTES = 2_048;
/** The same list in the pointer, which some adapters resend with every prompt. */
const MEMORY_POINTER_OVERLAP_BUDGET_BYTES = 1_024;
/** One memory or section never takes more than this. */
export const MEMORY_ENTRY_CAP_BYTES = 6_144;
/** A single MEMORY.md with no topic files: whole sections, matched first, up to this. */
export const MEMORY_LEGACY_BUDGET_BYTES = MEMORY_PINNED_BUDGET_BYTES + MEMORY_MATCHED_BUDGET_BYTES;
/** The index file's preamble (text before its first heading). */
const MEMORY_PREAMBLE_CAP_BYTES = 2_048;
/** Pointer form (resent every prompt): at most this many matched paths. */
const POINTER_MATCHED_PATHS = 8;

/** Folders that hold memories no agent should be given. */
const RETIRED_FOLDERS = new Set(["archive", "inbox", "dropped"]);
const RETIRED_STATUSES = new Set([
  "superseded",
  "proposed",
  "archived",
  "retired",
  "dropped",
  "inbox",
]);

export interface MemoryScopeDir {
  /** "projects/hometrace", "global", or "project" for a Project folder. */
  readonly scope: string;
  /** Absolute folder holding the index. */
  readonly root: string;
  /** INDEX.md in the Ledger, MEMORY.md in a Project folder. */
  readonly indexName: string;
  /** Where topic files live, relative to root. "" for the whole root (Ledger), "memory" in a Project folder. */
  readonly topicDir: string;
  /**
   * Read the index's prose only: no topic files, and index lines that link to
   * them are dropped. Set on a Project folder once the Ledger holds that Project,
   * so the same memories are not delivered twice.
   */
  readonly indexOnly?: boolean | undefined;
  /** A Memory Ledger scope. Its memories win over a Project folder's copies with the same id. */
  readonly ledger?: boolean | undefined;
  /** The Ledger's archive folder for this scope: ids filed there are retired everywhere. */
  readonly archiveDir?: string | undefined;
  /** At most this much of the shared index budget; defaults to all that is left. */
  readonly indexBudgetBytes?: number | undefined;
}

/**
 * The Memory Ledger's scopes for one Project: global for every agent, then
 * projects/<slug>. Each is a folder with INDEX.md and its memories; inbox/ and
 * archive/ sit beside them at the Ledger root, so proposals are never loaded
 * and archived ids retire any copy of them.
 */
export function ledgerMemoryDirs(ledgerRoot: string, projectSlug: string): MemoryScopeDir[] {
  const dir = (scope: string): MemoryScopeDir => ({
    scope,
    root: NodePath.join(ledgerRoot, ...scope.split("/")),
    indexName: "INDEX.md",
    topicDir: "",
    ledger: true,
    archiveDir: NodePath.join(ledgerRoot, "archive", ...scope.split("/")),
  });
  return [
    { ...dir("global"), indexBudgetBytes: MEMORY_GLOBAL_INDEX_BUDGET_BYTES },
    ...(projectSlug ? [dir(`projects/${projectSlug}`)] : []),
  ];
}

/** The Project folder as a memory scope. */
export function projectMemoryDir(workspaceRoot: string): MemoryScopeDir {
  return { scope: "project", root: workspaceRoot, indexName: "MEMORY.md", topicDir: "memory" };
}

export interface MemoryEntry {
  readonly source?: string | undefined;
  readonly recordedBy?: string | undefined;
  readonly design?: string | undefined;
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly type: string | null;
  readonly scope: string;
  readonly status: string;
  readonly supersedes: ReadonlyArray<string>;
  readonly validFrom: string | null;
  readonly pinned: boolean;
  readonly keywords: ReadonlyArray<string>;
  /** Absolute path. */
  readonly path: string;
  readonly body: string;
}

export interface LoadedMemoryScope {
  readonly dir: MemoryScopeDir;
  readonly indexPath: string;
  readonly indexText: string;
  /** Topic files; empty for a single MEMORY.md. */
  readonly entries: ReadonlyArray<MemoryEntry>;
  /** True when the index is a legacy single file with no topic files. */
  readonly legacy: boolean;
  /** Ledger only: ids filed in this scope's archive. */
  readonly archivedIds?: ReadonlyArray<string> | undefined;
}

export interface MemoryIo {
  /** Reads an absolute path; a missing file succeeds with "". */
  readonly readFile: (absolutePath: string) => Effect.Effect<string>;
  /** Relative paths of every file under an absolute folder; a missing folder succeeds with []. */
  readonly listFiles?: ((absoluteDir: string) => Effect.Effect<ReadonlyArray<string>>) | undefined;
}

// ---------------------------------------------------------------------------
// Parsing

/** A small YAML subset: `key: value`, `key: [a, b]`, block lists, one nested map level. */
export function parseFrontmatter(text: string): {
  readonly data: Record<string, unknown>;
  readonly body: string;
} {
  const normalized = text.replace(/^﻿/, "").replaceAll("\r\n", "\n");
  const match = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(normalized);
  if (!match) return { data: {}, body: normalized };
  const data: Record<string, unknown> = {};
  let listKey: string | null = null;
  let mapKey: string | null = null;
  for (const raw of (match[1] ?? "").split("\n")) {
    if (!raw.trim() || raw.trimStart().startsWith("#")) continue;
    const indented = /^\s+/.test(raw);
    const item = /^\s*-\s+(.*)$/.exec(raw);
    if (item && listKey) {
      (data[listKey] as BlockValue).items.push(scalar(item[1] ?? ""));
      continue;
    }
    const pair = /^\s*([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(raw);
    if (!pair) continue;
    const key = pair[1] ?? "";
    const value = stripComment(pair[2] ?? "");
    if (indented && mapKey) {
      (data[mapKey] as BlockValue).map[key] = parseValue(value);
      continue;
    }
    listKey = null;
    mapKey = null;
    if (value === "") {
      // A block list or a nested map follows.
      listKey = key;
      mapKey = key;
      data[key] = new BlockValue();
      continue;
    }
    data[key] = parseValue(value);
  }
  for (const [key, value] of Object.entries(data)) {
    if (value instanceof BlockValue) data[key] = value.resolve();
  }
  return { data, body: normalized.slice(match[0].length) };
}

/** Collects either list items or nested keys under a bare `key:` line. */
class BlockValue {
  readonly items: unknown[] = [];
  readonly map: Record<string, unknown> = {};
  resolve(): unknown {
    if (this.items.length > 0) return this.items;
    if (Object.keys(this.map).length > 0) return this.map;
    return "";
  }
}

function stripComment(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) return trimmed;
  const hash = trimmed.search(/\s#/);
  return hash === -1 ? trimmed : trimmed.slice(0, hash).trim();
}

function parseValue(value: string): unknown {
  if (value.startsWith("[") && value.endsWith("]")) {
    return value
      .slice(1, -1)
      .split(",")
      .map((part) => scalar(part))
      .filter((part) => part !== "");
  }
  return scalar(value);
}

function scalar(value: string): unknown {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  return trimmed;
}

function asString(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return null;
}

function asList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => asString(item)).filter(isPresent);
  const single = asString(value);
  return single ? [single] : [];
}

function isPresent<T>(value: T | null | undefined): value is T {
  return value !== null && value !== undefined;
}

function firstHeading(body: string): string | null {
  const heading = /^#{1,6}\s+(.+)$/m.exec(body);
  return heading?.[1]?.trim() ?? null;
}

/** One topic file. `relativePath` is from the scope root, with forward slashes. */
export function parseMemoryFile(input: {
  readonly scope: string;
  readonly root: string;
  readonly relativePath: string;
  readonly text: string;
}): MemoryEntry {
  const { data, body } = parseFrontmatter(input.text);
  const metadata =
    data.metadata && typeof data.metadata === "object" && !Array.isArray(data.metadata)
      ? (data.metadata as Record<string, unknown>)
      : {};
  const fileName = NodePath.posix.basename(input.relativePath, ".md");
  return {
    source: asString(data.source) ?? undefined,
    recordedBy: asString(data.recorded_by) ?? undefined,
    design: asString(data.design) ?? undefined,
    id: asString(data.id) ?? asString(data.name) ?? fileName,
    title: asString(data.title) ?? asString(data.name) ?? firstHeading(body) ?? fileName,
    description: asString(data.description) ?? "",
    type: asString(data.type) ?? asString(metadata.type),
    scope: asString(data.scope) ?? input.scope,
    status: (asString(data.status) ?? "current").toLowerCase(),
    supersedes: asList(data.supersedes),
    validFrom: asString(data.valid_from) ?? asString(data.date),
    pinned: data.pinned === true,
    keywords: asList(data.keywords),
    path: NodePath.join(input.root, ...input.relativePath.split("/")),
    body: body.trim(),
  };
}

// ---------------------------------------------------------------------------
// Loading

export const loadMemoryScope = Effect.fnUntraced(function* (dir: MemoryScopeDir, io: MemoryIo) {
  const indexPath = NodePath.join(dir.root, dir.indexName);
  const indexText = yield* io.readFile(indexPath);
  const archivedIds =
    dir.archiveDir && io.listFiles
      ? (yield* io.listFiles(dir.archiveDir))
          .map((path) => path.replaceAll("\\", "/"))
          .filter((path) => path.endsWith(".md"))
          .map((path) => NodePath.posix.basename(path, ".md"))
      : undefined;
  const topicRoot = dir.topicDir ? NodePath.join(dir.root, dir.topicDir) : dir.root;
  const listed = io.listFiles ? yield* io.listFiles(topicRoot) : [];
  const topicFiles = listed
    .map((path) => path.replaceAll("\\", "/"))
    .filter((path) => path.endsWith(".md"))
    .filter((path) => !path.split("/").some((part) => RETIRED_FOLDERS.has(part)))
    .map((path) => (dir.topicDir ? `${dir.topicDir}/${path}` : path))
    .filter((path) => path !== dir.indexName)
    .toSorted();
  if (topicFiles.length === 0 || dir.indexOnly) {
    // A single MEMORY.md stays legacy even when indexOnly, so it keeps its whole budget.
    // Otherwise indexOnly drops the topic files, and their index lines go as missing.
    return {
      dir,
      indexPath,
      indexText,
      entries: [],
      legacy: !dir.ledger && topicFiles.length === 0,
      archivedIds,
    } satisfies LoadedMemoryScope;
  }
  const entries: MemoryEntry[] = [];
  for (const relativePath of topicFiles) {
    const text = yield* io.readFile(NodePath.join(dir.root, ...relativePath.split("/")));
    if (!text.trim()) continue;
    const entry = parseMemoryFile({ scope: dir.scope, root: dir.root, relativePath, text });
    if (
      dir.ledger &&
      (entry.status !== "current" ||
        !(entry.scope === dir.scope || entry.scope.startsWith(dir.scope + "/")))
    )
      continue;
    entries.push(entry);
  }
  return {
    dir,
    indexPath,
    indexText,
    entries,
    legacy: false,
    archivedIds,
  } satisfies LoadedMemoryScope;
});

export const loadMemoryScopes = Effect.fnUntraced(function* (
  dirs: ReadonlyArray<MemoryScopeDir>,
  io: MemoryIo,
) {
  const scopes: LoadedMemoryScope[] = [];
  for (const dir of dirs) scopes.push(yield* loadMemoryScope(dir, io));
  return scopes;
});

/**
 * The Ledger wins where it and a Project folder both hold a memory: a folder
 * memory whose id is in a Ledger scope (current there, or archived and so
 * retired) is dropped, along with its index line. Folder memories the Ledger
 * lacks stay, so a rule written to the folder after the import still reaches
 * agents. `diverged` names ids whose folder text differs from the Ledger copy:
 * the folder was edited after the import and the Ledger copy may be stale.
 */
export function shadowLedgerCopies(scopes: ReadonlyArray<LoadedMemoryScope>): {
  readonly scopes: ReadonlyArray<LoadedMemoryScope>;
  readonly shadowed: ReadonlyArray<string>;
  readonly diverged: ReadonlyArray<string>;
} {
  const ledgerBodies = new Map<string, string>();
  const ledgerArchived = new Set<string>();
  for (const scope of scopes) {
    if (!scope.dir.ledger) continue;
    for (const entry of scope.entries) ledgerBodies.set(entry.id, entry.body);
    for (const id of scope.archivedIds ?? []) ledgerArchived.add(id);
  }
  if (ledgerBodies.size === 0 && ledgerArchived.size === 0) {
    return { scopes, shadowed: [], diverged: [] };
  }
  const shadowed: string[] = [];
  const diverged: string[] = [];
  const normalize = (text: string) => text.replaceAll(/\s+/g, " ").trim();
  const result = scopes.map((scope) => {
    if (scope.dir.ledger) return scope;
    const entries = scope.entries.filter((entry) => {
      const ledgerBody = ledgerBodies.get(entry.id);
      if (ledgerBody === undefined && !ledgerArchived.has(entry.id)) return true;
      shadowed.push(entry.id);
      if (ledgerBody !== undefined && normalize(ledgerBody) !== normalize(entry.body)) {
        diverged.push(entry.id);
      }
      return false;
    });
    return entries.length === scope.entries.length ? scope : { ...scope, entries };
  });
  return { scopes: result, shadowed, diverged };
}

// ---------------------------------------------------------------------------
// Selection

/** Ids retired anywhere: by status, or named in a current memory's `supersedes`. */
export function retiredIds(scopes: ReadonlyArray<LoadedMemoryScope>): ReadonlySet<string> {
  const retired = new Set<string>();
  for (const scope of scopes) {
    for (const id of scope.archivedIds ?? []) retired.add(id);
    for (const entry of scope.entries) {
      if (RETIRED_STATUSES.has(entry.status)) retired.add(entry.id);
    }
  }
  for (const scope of scopes) {
    for (const entry of scope.entries) {
      if (RETIRED_STATUSES.has(entry.status) || scope.archivedIds?.includes(entry.id)) continue;
      for (const id of entry.supersedes) retired.add(id);
    }
  }
  return retired;
}

const STOPWORDS = new Set(
  (
    "the and for with that this from into your you are was were will have has had not but " +
    "can all any our out use using used its it's per via when what which who how why then " +
    "than them they their there here also only just each every more most some such very " +
    "make made does did done should would could about after before over under again agent " +
    "agents nick user please task work project"
  ).split(" "),
);

export function tokenize(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 3 || STOPWORDS.has(raw) || /^\d+$/.test(raw)) continue;
    tokens.add(raw);
    // Cheap stemming so "worktrees" meets "worktree" and "emails" meets "email".
    if (raw.length > 4 && raw.endsWith("s")) tokens.add(raw.slice(0, -1));
  }
  return tokens;
}

/** Weighted overlap between the brief and a memory. 0 means unrelated. */
export function scoreText(
  strongText: string,
  weakText: string,
  task: ReadonlySet<string>,
  pathText = "",
): number {
  if (task.size === 0) return 0;
  const strong = tokenize(strongText);
  const path = tokenize(pathText);
  const body = tokenize(weakText);
  let score = 0;
  let bodyHits = 0;
  for (const token of task) {
    if (strong.has(token)) score += 3;
    else if (path.has(token)) score += 2;
    else if (body.has(token)) bodyHits += 1;
  }
  // Body words alone count only when several line up, so one common word does not pull a file in.
  return score + (bodyHits >= 3 ? bodyHits : 0);
}

export function scoreEntry(entry: MemoryEntry, task: ReadonlySet<string>): number {
  return scoreText(
    [entry.title, entry.keywords.join(" "), entry.description, entry.scope].join(" "),
    entry.body,
    task,
    entry.path,
  );
}

// ---------------------------------------------------------------------------
// Rendering

export interface RenderedMemory {
  /** Text for the inline (system or developer) block. */
  readonly inline: string;
  /** Short text for adapters that resend instructions every prompt. */
  readonly pointer: string;
  readonly stats: {
    /** Preamble, standing-rule sections and pinned memories. */
    readonly pinnedBytes: number;
    /** Index link lines. */
    readonly indexBytes: number;
    /** Task-matched memories and task-matched sections of a single MEMORY.md. */
    readonly matchedBytes: number;
    readonly inlinedIds: ReadonlyArray<string>;
    readonly listedIds: ReadonlyArray<string>;
    readonly retiredIds: ReadonlyArray<string>;
  };
}

function bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function escapeAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function renderEntry(entry: MemoryEntry): string {
  const attrs = [
    `path="${escapeAttribute(entry.path)}"`,
    `id="${escapeAttribute(entry.id)}"`,
    ...(entry.validFrom ? [`valid_from="${escapeAttribute(entry.validFrom)}"`] : []),
  ].join(" ");
  const body = capUtf8(
    entry.body,
    MEMORY_ENTRY_CAP_BYTES,
    `\n[truncated: read ${entry.path} for the rest]`,
  );
  return `<memory_file ${attrs}>\n${body}\n</memory_file>`;
}

/** `- [Title](path): hook`, also with " - " or an em dash before the hook. */
const INDEX_LINK = /^\s*[-*]\s*\[([^\]]*)\]\(([^)\s]+)\)/;

function linkTarget(indexPath: string, line: string): string | null {
  const link = INDEX_LINK.exec(line);
  if (!link) return null;
  const target = link[2] ?? "";
  if (/^[a-z]+:\/\//i.test(target) || !target.endsWith(".md")) return null;
  try {
    return NodePath.resolve(NodePath.dirname(indexPath), decodeURI(target));
  } catch {
    return NodePath.resolve(NodePath.dirname(indexPath), target);
  }
}

/** Cuts at a line boundary so no line is half shown. */
function capLines(text: string, maxBytes: number, marker: string): string {
  if (bytes(text) <= maxBytes) return text;
  const kept: string[] = [];
  let used = bytes(marker) + 1;
  for (const line of text.split("\n")) {
    const size = bytes(line) + 1;
    if (used + size > maxBytes) break;
    kept.push(line);
    used += size;
  }
  return `${kept.join("\n")}\n${marker}`;
}

interface IndexSection {
  /** The heading line as written ("## Decisions"); "" for the preamble. */
  readonly heading: string;
  readonly title: string;
  /** 1-based line of the heading. */
  readonly line: number;
  readonly lines: ReadonlyArray<{ readonly text: string; readonly line: number }>;
}

/** Splits the index file at `#` and `##` headings, keeping line numbers. */
function indexSections(text: string): ReadonlyArray<IndexSection> {
  const sections: Array<{
    heading: string;
    title: string;
    line: number;
    lines: IndexSection["lines"][number][];
  }> = [{ heading: "", title: "", line: 0, lines: [] }];
  text
    .replaceAll("\r\n", "\n")
    .split("\n")
    .forEach((textLine, index) => {
      const heading = /^#{1,2}\s+(.+)$/.exec(textLine);
      if (heading) {
        sections.push({
          heading: textLine,
          title: (heading[1] ?? "").trim(),
          line: index + 1,
          lines: [],
        });
      } else {
        sections.at(-1)?.lines.push({ text: textLine, line: index + 1 });
      }
    });
  return sections;
}

function isLinkSection(section: IndexSection): boolean {
  const filled = section.lines.filter((item) => item.text.trim());
  const links = filled.filter((item) => INDEX_LINK.test(item.text));
  return links.length > 0 && links.length * 2 >= filled.length;
}

function sectionText(section: IndexSection): string {
  return [section.heading, ...section.lines.map((item) => item.text)].join("\n").trim();
}

interface ScopeRender {
  readonly parts: string[];
  readonly pinnedBytes: number;
  readonly indexBytes: number;
  readonly matchedBytes: number;
  readonly inlined: string[];
  readonly listed: string[];
  readonly matchedPaths: string[];
}

/**
 * One scope. The index file is read as three things: its preamble, prose
 * sections (standing rules) and link sections (the index proper). Link lines
 * for retired or missing memories are dropped first, so a retired title never
 * reaches an agent through the index either.
 */
function renderScope(
  scope: LoadedMemoryScope,
  task: ReadonlySet<string>,
  retired: ReadonlySet<string>,
  matchedLeftIn: number,
  indexPoolIn: number = MEMORY_INDEX_BUDGET_BYTES,
): ScopeRender & { readonly matchedLeft: number; readonly indexUsed: number } {
  const live = new Map<string, MemoryEntry>();
  for (const entry of scope.entries) {
    if (!retired.has(entry.id)) live.set(entry.path, entry);
  }
  const keepLine = (text: string) => {
    if (scope.legacy) return true;
    const target = linkTarget(scope.indexPath, text);
    return target === null || live.has(target);
  };
  const sections = indexSections(scope.indexText).map((section) => ({
    ...section,
    lines: section.lines.filter((item) => keepLine(item.text)),
  }));
  const [preambleSection, ...rest] = sections;
  // An index with no headings is all preamble: read it as index lines.
  const preambleIsIndex = preambleSection !== undefined && isLinkSection(preambleSection);
  const proseSections = rest.filter((section) => !isLinkSection(section));
  const linkSections = [
    ...(preambleIsIndex ? [preambleSection] : []),
    ...rest.filter((section) => isLinkSection(section)),
  ];
  const inlined: string[] = [];
  const listed: string[] = [];
  const matchedPaths: string[] = [];
  const where = (line: number) => `${scope.indexPath} (line ${line})`;

  // 1. Preamble, always.
  const preamble = capUtf8(
    (preambleIsIndex ? [] : (preambleSection?.lines ?? []))
      .map((item) => item.text)
      .join("\n")
      .trim(),
    // A single MEMORY.md with no headings is all preamble: give it the whole budget.
    scope.legacy && proseSections.length === 0
      ? MEMORY_LEGACY_BUDGET_BYTES
      : MEMORY_PREAMBLE_CAP_BYTES,
    `\n[truncated: read ${scope.indexPath} for the rest]`,
  );

  // 2. Standing rules: pinned memories, then prose sections (matched first, then
  //    in file order), whole, within the pinned budget. A single MEMORY.md has
  //    no other place for its rules, so it gets the matched budget too.
  const proseBudget = scope.legacy ? MEMORY_LEGACY_BUDGET_BYTES : MEMORY_PINNED_BUDGET_BYTES;
  let proseLeft = proseBudget - bytes(preamble);
  const pinnedParts: string[] = [];
  const chosenFiles = new Set<string>();
  for (const entry of [...live.values()].filter((item) => item.pinned)) {
    const text = renderEntry(entry);
    if (bytes(text) + 1 > proseLeft) continue;
    pinnedParts.push(text);
    proseLeft -= bytes(text) + 1;
    chosenFiles.add(entry.path);
    inlined.push(entry.id);
  }
  const scored = proseSections.map((section, order) => ({
    section,
    order,
    score: scoreText(section.title, sectionText(section), task),
  }));
  // Room for the list of sections left out.
  const listReserve = Math.min(2_048, 80 * scored.length);
  proseLeft -= listReserve;
  const chosenSections = new Map<number, string>();
  let legacyMatchedBytes = 0;
  for (const item of [
    ...scored
      .filter((entry) => entry.score > 0)
      .toSorted((a, b) => b.score - a.score || a.order - b.order),
    ...scored.filter((entry) => entry.score === 0),
  ]) {
    const text = capUtf8(
      sectionText(item.section),
      MEMORY_ENTRY_CAP_BYTES,
      `\n[truncated: read ${where(item.section.line)} for the rest]`,
    );
    if (bytes(text) + 2 > proseLeft) continue;
    chosenSections.set(item.order, text);
    proseLeft -= bytes(text) + 2;
    if (item.score > 0) {
      matchedPaths.push(where(item.section.line));
      if (scope.legacy) legacyMatchedBytes += bytes(text) + 2;
    }
  }
  const sectionId = (line: number) => `${scope.indexPath}#L${line}`;
  for (const item of scored) {
    (chosenSections.has(item.order) ? inlined : listed).push(sectionId(item.section.line));
  }
  const leftOut = scored
    .filter((item) => !chosenSections.has(item.order))
    .map((item) => `- ${item.section.title} (line ${item.section.line})`);
  const rules = [
    preamble,
    ...scored
      .filter((item) => chosenSections.has(item.order))
      .map((item) => chosenSections.get(item.order) ?? ""),
    ...(leftOut.length
      ? [
          `[Not inlined, read ${scope.indexPath} at these sections when relevant:]\n${capLines(leftOut.join("\n"), listReserve, "[more sections in the file]")}`,
        ]
      : []),
  ]
    .filter(Boolean)
    .join("\n\n");

  // 3. Index lines: task-matched first, then file order, grouped under their headings.
  const linkLines = linkSections.flatMap((section, sectionOrder) =>
    section.lines
      .filter((item) => item.text.trim())
      .map((item, lineOrder) => ({ section, sectionOrder, lineOrder, item })),
  );
  const lineScore = (text: string) => {
    const target = linkTarget(scope.indexPath, text);
    const entry = target ? live.get(target) : undefined;
    return entry
      ? Math.max(scoreEntry(entry, task), scoreText(text, "", task))
      : scoreText(text, "", task);
  };
  // Headings and "N more" lines come out of the same budget.
  const indexBudget = Math.max(
    0,
    Math.min(indexPoolIn, scope.dir.indexBudgetBytes ?? MEMORY_INDEX_BUDGET_BYTES),
  );
  let indexLeft =
    indexBudget -
    linkSections.reduce(
      (sum, section) => sum + bytes(section.heading) + 1 + 96 + bytes(scope.indexPath),
      0,
    );
  const keptLines = new Set<(typeof linkLines)[number]>();
  for (const candidate of [
    ...linkLines.filter((item) => lineScore(item.item.text) > 0),
    ...linkLines.filter((item) => lineScore(item.item.text) === 0),
  ]) {
    if (keptLines.has(candidate)) continue;
    const size = bytes(candidate.item.text) + 1;
    if (size > indexLeft) continue;
    keptLines.add(candidate);
    indexLeft -= size;
  }
  const indexText = linkSections
    .map((section) => {
      const lines = linkLines.filter((item) => item.section === section);
      const kept = lines.filter((item) => keptLines.has(item)).map((item) => item.item.text);
      const dropped = lines.length - kept.length;
      return [
        ...(section.heading ? [section.heading] : []),
        ...kept,
        ...(dropped > 0 ? [`(${dropped} more under this heading in ${scope.indexPath})`] : []),
      ].join("\n");
    })
    .join("\n");

  // 4. Task-matched memories, best first, whole files.
  let matchedLeft = matchedLeftIn;
  const matchedParts: string[] = [];
  const ranked = [...live.values()]
    .filter((entry) => !chosenFiles.has(entry.path))
    .map((entry) => ({ entry, score: scoreEntry(entry, task) }))
    .filter((item) => item.score > 0)
    .toSorted((a, b) => b.score - a.score || a.entry.path.localeCompare(b.entry.path));
  for (const { entry } of ranked) {
    const text = renderEntry(entry);
    if (bytes(text) + 1 > matchedLeft) continue;
    matchedParts.push(text);
    matchedLeft -= bytes(text) + 1;
    chosenFiles.add(entry.path);
    inlined.push(entry.id);
    matchedPaths.push(entry.path);
  }

  // 5. Live memories the index does not mention get a line, so none is invisible.
  const indexed = new Set(
    linkLines.map((item) => linkTarget(scope.indexPath, item.item.text)).filter(isPresent),
  );
  const unindexed: string[] = [];
  for (const entry of live.values()) {
    if (chosenFiles.has(entry.path)) continue;
    listed.push(entry.id);
    if (!indexed.has(entry.path)) unindexed.push(`- ${entry.title}: ${entry.path}`);
  }
  const unindexedText = unindexed.length
    ? `Not in the index:\n${capLines(unindexed.join("\n"), 2_048, "[more under the memory folder]")}`
    : "";

  const attrs = `path="${escapeAttribute(scope.indexPath)}"`;
  const parts = [
    ...(rules || pinnedParts.length
      ? [`<memory ${attrs}>\n${[rules, ...pinnedParts].filter(Boolean).join("\n\n")}\n</memory>`]
      : []),
    ...(indexText.trim() ? [`<memory_index ${attrs}>\n${indexText}\n</memory_index>`] : []),
    ...matchedParts,
    ...(unindexedText ? [unindexedText] : []),
  ];
  return {
    parts,
    pinnedBytes:
      bytes(rules) +
      pinnedParts.reduce((sum, part) => sum + bytes(part) + 1, 0) -
      legacyMatchedBytes,
    indexBytes: bytes(indexText),
    matchedBytes: matchedLeftIn - matchedLeft + legacyMatchedBytes,
    inlined,
    listed,
    matchedPaths,
    matchedLeft,
    indexUsed: linkLines.length > 0 ? bytes(indexText) : 0,
  };
}

export function renderMemory(input: {
  readonly scopes: ReadonlyArray<LoadedMemoryScope>;
  /** The agent's brief or thread title; "" matches nothing. */
  readonly task: string;
}): RenderedMemory {
  const retired = retiredIds(input.scopes);
  const task = tokenize(input.task);
  const parts: string[] = [];
  const inlinedIds: string[] = [];
  const listedIds: string[] = [];
  const matchedPaths: string[] = [];
  let pinnedBytes = 0;
  let indexBytes = 0;
  let matchedBytes = 0;
  let matchedLeft = MEMORY_MATCHED_BUDGET_BYTES;
  // One index budget for the agent: the global scope is capped, the rest share what is left.
  let indexPool = MEMORY_INDEX_BUDGET_BYTES;
  const groups = recallGroups(
    input.scopes.flatMap((scope) => scope.entries.filter((entry) => !retired.has(entry.id))),
  );
  const selected = new Map(
    groups.map(({ primary, members }) => [
      primary.path,
      {
        ...primary,
        pinned: members.some((entry) => entry.pinned),
        keywords: [
          ...primary.keywords,
          ...members
            .slice(1)
            .flatMap((entry) => [...entry.keywords, entry.description, entry.scope, entry.path]),
        ],
      },
    ]),
  );
  // Only overlaps among memories that match the task, each pair once.
  const named = new Set<string>();
  const matchedGroups = groups
    .map((group) => ({
      group,
      score: Math.max(...group.members.map((entry) => scoreEntry(entry, task))),
    }))
    .filter((item) => item.score > 0)
    .toSorted((a, b) => b.score - a.score);
  let notes = "";
  for (const { group } of matchedGroups) {
    // Each group is compared with every other, so stop once the budget is spent.
    if (bytes(notes) > MEMORY_OVERLAP_BUDGET_BYTES) break;
    notes = [...(notes ? [notes] : []), ...overlapNotes(group, groups, { named })].join("\n");
  }
  const overlaps = (budget: number) =>
    notes && capLines(notes, budget, "[More overlaps. Use memory_recall for details.]");
  const guidance = overlaps(MEMORY_OVERLAP_BUDGET_BYTES);
  const pointerGuidance = overlaps(MEMORY_POINTER_OVERLAP_BUDGET_BYTES);
  if (guidance) {
    parts.push(guidance);
    indexPool -= bytes(guidance);
    indexBytes += bytes(guidance);
  }
  for (const original of input.scopes) {
    const scope = {
      ...original,
      entries: original.entries.map((entry) => selected.get(entry.path)).filter(isPresent),
    };
    const rendered = renderScope(scope, task, retired, matchedLeft, indexPool);
    matchedLeft = rendered.matchedLeft;
    indexPool = Math.max(0, indexPool - rendered.indexUsed);
    parts.push(...rendered.parts);
    pinnedBytes += rendered.pinnedBytes;
    indexBytes += rendered.indexBytes;
    matchedBytes += rendered.matchedBytes;
    inlinedIds.push(...rendered.inlined);
    listedIds.push(...rendered.listed);
    matchedPaths.push(...rendered.matchedPaths);
  }
  const indexPaths = input.scopes.map((scope) => `\`${scope.indexPath}\``).join(", ");
  const pointer = [
    `Project memory (the user's standing rules and decisions; they override your defaults): read ${indexPaths} before acting.`,
    ...(pointerGuidance ? [pointerGuidance] : []),
    ...(matchedPaths.length
      ? [
          `Read these too, they match your task: ${matchedPaths
            .slice(0, POINTER_MATCHED_PATHS)
            .map((path) => `\`${path}\``)
            .join(", ")}`,
        ]
      : []),
  ].join("\n");
  return {
    inline: parts.join("\n"),
    pointer,
    stats: {
      pinnedBytes,
      indexBytes,
      matchedBytes,
      inlinedIds,
      listedIds,
      retiredIds: [...retired],
    },
  };
}
