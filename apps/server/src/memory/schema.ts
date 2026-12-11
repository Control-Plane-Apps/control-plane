// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

// Fork-owned. The Memory Ledger file format: one Markdown file per memory with
// YAML frontmatter. It is a superset of the Claude Code auto-memory format
// (name, description, metadata.type), so those files import as they are.

export const MEMORY_TYPES = ["decision", "preference", "correction", "fact", "design"] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];

export const MEMORY_STATUSES = ["current", "superseded", "proposed", "dropped"] as const;
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

/** Claude Code auto-memory kinds, kept so an imported file round-trips. */
export const CLAUDE_MEMORY_KINDS = ["user", "feedback", "project", "reference"] as const;
export type ClaudeMemoryKind = (typeof CLAUDE_MEMORY_KINDS)[number];

/** Folders under the ledger root that never hold live memories. */
export const ARCHIVE_DIR = "archive";
export const INBOX_DIR = "inbox";
/** Proposals Nick (or the proposing agent, for an exact duplicate) dropped. Never shown to agents. */
export const DROPPED_DIR = "dropped";
export const INDEX_FILE = "INDEX.md";

export interface LedgerMemory {
  readonly id: string;
  readonly type: MemoryType;
  /** "global", "global/<area>", "projects/<slug>" or "projects/<slug>/<area>". */
  readonly scope: string;
  readonly status: MemoryStatus;
  readonly title: string;
  readonly description?: string | undefined;
  /** Claude auto-memory slug, kept from imports. */
  readonly name?: string | undefined;
  readonly supersedes: ReadonlyArray<string>;
  /** Set on archived files: the memory that replaced this one. */
  readonly supersededBy?: string | undefined;
  /** YYYY-MM-DD */
  readonly validFrom: string;
  /** YYYY-MM-DD, set when superseded. */
  readonly validTo?: string | undefined;
  readonly source?: string | undefined;
  readonly recordedBy?: string | undefined;
  /** A linked design, when there is one. */
  readonly design?: string | undefined;
  readonly metadata?: { readonly type?: ClaudeMemoryKind | undefined } | undefined;
  /** Inline the full body for every agent in this scope (read by the context loader). */
  readonly pinned?: boolean | undefined;
  /** Extra match terms for task-matched loading and recall. */
  readonly keywords?: ReadonlyArray<string> | undefined;
  /** Who kept or dropped a proposal: "Nick (Control Plane app)" or "<thread> (<model>) for Nick". */
  readonly decidedBy?: string | undefined;
  /** YYYY-MM-DD of the keep or drop. */
  readonly decidedOn?: string | undefined;
  /** Nick's words that decided it: "thread <id>, Nick, \"...\"". */
  readonly decisionQuote?: string | undefined;
  /** Why a proposal was dropped. */
  readonly dropReason?: string | undefined;
  /** The current memory a dropped proposal duplicated. */
  readonly duplicateOf?: string | undefined;
  readonly body: string;
  /** Path relative to the ledger root, with forward slashes. */
  readonly path: string;
}

export class LedgerFormatError extends Error {
  readonly path: string;
  constructor(path: string, detail: string) {
    super(`${path}: ${detail}`);
    this.path = path;
    this.name = "LedgerFormatError";
  }
}

const SCOPE_SEGMENT = /^[a-z0-9][a-z0-9._-]*$/;

/** Scopes name a folder, so they are a closed, path-safe shape. */
export function normalizeScope(raw: string): string {
  const scope = raw
    .trim()
    .toLowerCase()
    .replace(/^\/+|\/+$/g, "");
  const parts = scope.split("/");
  const ok =
    parts.every((part) => SCOPE_SEGMENT.test(part)) &&
    ((parts[0] === "global" && parts.length <= 2) ||
      (parts[0] === "projects" && parts.length >= 2 && parts.length <= 3));
  if (!ok) {
    throw new Error(
      `Invalid scope "${raw}". Use global, global/<area>, projects/<project> or projects/<project>/<area> (lowercase letters, digits, dot, dash, underscore).`,
    );
  }
  return parts.join("/");
}

/** The scope whose INDEX.md lists a memory: the ledger root for global, projects/<slug> otherwise. */
export function indexScopeOf(scope: string): "global" | `projects/${string}` {
  const parts = scope.split("/");
  return parts[0] === "projects" ? `projects/${parts[1]}` : "global";
}

/** Folder an index scope's INDEX.md lives in, relative to the root. */
/**
 * Every index scope is a self-contained folder (global/ or projects/<slug>/)
 * holding its INDEX.md and its memories, so a loader can treat each one as
 * one scope dir. archive/ and inbox/ sit outside all of them.
 */
export function indexDirOf(indexScope: string): string {
  return indexScope;
}

/** Every scope a project agent should see, broadest first. */
export function scopesForProject(projectSlug: string | null | undefined): string[] {
  return projectSlug ? ["global", `projects/${projectSlug}`] : ["global"];
}

/**
 * A Project's ledger slug: its folder name (control-plane, hometrace), which
 * survives a rename of the Project's title.
 */
export function projectSlugOf(project: { readonly workspaceRoot: string; readonly title: string }) {
  const folder =
    project.workspaceRoot
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .at(-1) ?? "";
  return slugifyProject(folder || project.title);
}

export function slugifyProject(title: string): string {
  const slug = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug.length > 0 ? slug.slice(0, 60) : "project";
}

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,79}$/;

export function isValidMemoryId(id: string): boolean {
  return ID_PATTERN.test(id);
}

/**
 * Ids are unique across machines without coordination: a scope prefix, the
 * date and a random suffix. Sequential numbers would collide when the
 * MacBook, mini and NickPC write on their own and sync later.
 */
export function newMemoryId(scope: string, type: MemoryType, now: Date): string {
  const parts = scope.split("/");
  const prefix = parts[0] === "projects" ? (parts[1] ?? "p").slice(0, 12) : "g";
  const area = parts[0] === "projects" ? parts[2] : parts[1];
  const kind = (area ?? type).slice(0, 8);
  const date = now.toISOString().slice(2, 10).replace(/-/g, "");
  const random = NodeCrypto.randomBytes(3).toString("hex");
  return `${prefix}-${kind}-${date}-${random}`.replace(/[^a-z0-9-]/g, "");
}

export function isoDate(now: Date): string {
  return now.toISOString().slice(0, 10);
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

function asString(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "number") return String(value);
  return undefined;
}

function asStringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(asString).filter((v): v is string => !!v);
  const single = asString(value);
  return single ? [single] : [];
}

/** Claude auto-memory kinds map onto Ledger types when the file has no type of its own. */
function typeFromClaudeKind(kind: string | undefined): MemoryType {
  switch (kind) {
    case "feedback":
      return "correction";
    case "user":
      return "preference";
    default:
      return "fact";
  }
}

/** Status words other memory formats use (Hometrace's split uses active). */
const STATUS_ALIASES: Record<string, MemoryStatus> = {
  active: "current",
  live: "current",
  archived: "superseded",
  inactive: "superseded",
  proposal: "proposed",
};

export interface ParseOptions {
  /** Used when the file has no id or name: the file name without .md. */
  readonly defaultId?: string;
  /** Used when the file has no scope (a plain Claude auto-memory file). */
  readonly defaultScope?: string;
  /** Used when the file has no valid_from. */
  readonly defaultValidFrom?: string;
}

/** Parses one memory file. Throws LedgerFormatError for files that are not memories. */
export function parseMemoryFile(
  text: string,
  path: string,
  options: ParseOptions = {},
): LedgerMemory {
  const match = FRONTMATTER.exec(text);
  if (!match) throw new LedgerFormatError(path, "missing YAML frontmatter");
  let data: Record<string, unknown>;
  try {
    const parsed: unknown = parseYaml(match[1] ?? "");
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("frontmatter is not a mapping");
    }
    data = parsed as Record<string, unknown>;
  } catch (cause) {
    throw new LedgerFormatError(path, `bad frontmatter (${String(cause)})`);
  }
  const metadataRaw =
    data.metadata && typeof data.metadata === "object"
      ? (data.metadata as Record<string, unknown>)
      : undefined;
  const claudeKind = asString(metadataRaw?.type);
  const name = asString(data.name);
  const id = asString(data.id) ?? name ?? options.defaultId;
  if (!id || !isValidMemoryId(id)) {
    throw new LedgerFormatError(path, `missing or invalid id "${id ?? ""}"`);
  }
  const typeRaw = asString(data.type);
  const type = (MEMORY_TYPES as readonly string[]).includes(typeRaw ?? "")
    ? (typeRaw as MemoryType)
    : typeFromClaudeKind(claudeKind);
  const statusWord = (asString(data.status) ?? "current").toLowerCase();
  const statusRaw = STATUS_ALIASES[statusWord] ?? statusWord;
  if (!(MEMORY_STATUSES as readonly string[]).includes(statusRaw)) {
    throw new LedgerFormatError(path, `unknown status "${statusRaw}"`);
  }
  const scopeRaw = asString(data.scope) ?? options.defaultScope;
  if (!scopeRaw) throw new LedgerFormatError(path, "missing scope");
  let scope: string;
  try {
    scope = normalizeScope(scopeRaw);
  } catch (cause) {
    throw new LedgerFormatError(path, String((cause as Error).message));
  }
  const description = asString(data.description);
  const title = asString(data.title) ?? description ?? name ?? id;
  const validFrom =
    asString(data.valid_from) ?? asString(data.date) ?? options.defaultValidFrom ?? "1970-01-01";
  return {
    id,
    type,
    scope,
    status: statusRaw as MemoryStatus,
    title,
    description,
    name,
    supersedes: asStringList(data.supersedes),
    supersededBy: asString(data.superseded_by),
    validFrom,
    validTo: asString(data.valid_to),
    source: [asString(data.source), asString(data.origin)].filter(Boolean).join(", ") || undefined,
    recordedBy: asString(data.recorded_by),
    design: asString(data.design),
    pinned: data.pinned === true ? true : undefined,
    keywords: asStringList(data.keywords).length > 0 ? asStringList(data.keywords) : undefined,
    decidedBy: asString(data.decided_by),
    decidedOn: asString(data.decided_on),
    decisionQuote: asString(data.decision_quote),
    dropReason: asString(data.drop_reason),
    duplicateOf: asString(data.duplicate_of),
    metadata:
      claudeKind && (CLAUDE_MEMORY_KINDS as readonly string[]).includes(claudeKind)
        ? { type: claudeKind as ClaudeMemoryKind }
        : undefined,
    body: (match[2] ?? "").trim(),
    path,
  };
}

/** Writes a memory back as Markdown. Key order is fixed so diffs stay small. */
export function serializeMemory(memory: Omit<LedgerMemory, "path">): string {
  const data: Record<string, unknown> = { id: memory.id };
  if (memory.name) data.name = memory.name;
  if (memory.description) data.description = memory.description;
  data.title = memory.title;
  data.type = memory.type;
  if (memory.metadata?.type) data.metadata = { type: memory.metadata.type };
  data.scope = memory.scope;
  data.status = memory.status;
  if (memory.supersedes.length > 0) data.supersedes = [...memory.supersedes];
  if (memory.supersededBy) data.superseded_by = memory.supersededBy;
  data.valid_from = memory.validFrom;
  if (memory.validTo) data.valid_to = memory.validTo;
  if (memory.source) data.source = memory.source;
  if (memory.design) data.design = memory.design;
  if (memory.recordedBy) data.recorded_by = memory.recordedBy;
  if (memory.pinned) data.pinned = true;
  if (memory.keywords && memory.keywords.length > 0) data.keywords = [...memory.keywords];
  if (memory.decidedBy) data.decided_by = memory.decidedBy;
  if (memory.decidedOn) data.decided_on = memory.decidedOn;
  if (memory.decisionQuote) data.decision_quote = memory.decisionQuote;
  if (memory.dropReason) data.drop_reason = memory.dropReason;
  if (memory.duplicateOf) data.duplicate_of = memory.duplicateOf;
  const yaml = stringifyYaml(data, { lineWidth: 0 }).trimEnd();
  return `---\n${yaml}\n---\n${memory.body.trim()}\n`;
}

/** Live memories live at <scope>/<id>.md. */
export function livePathOf(scope: string, id: string): string {
  return `${scope}/${id}.md`;
}

export function archivePathOf(scope: string, id: string): string {
  return `${ARCHIVE_DIR}/${scope}/${id}.md`;
}

export function inboxPathOf(scope: string, id: string): string {
  return `${INBOX_DIR}/${scope}/${id}.md`;
}

export function droppedPathOf(scope: string, id: string): string {
  return `${DROPPED_DIR}/${scope}/${id}.md`;
}

const comparable = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * True when a proposal says exactly what a current memory says: same scope
 * and type, and the same title and body up to case and whitespace.
 */
export function isExactDuplicate(
  proposal: Pick<LedgerMemory, "scope" | "type" | "title" | "body">,
  current: Pick<LedgerMemory, "scope" | "type" | "title" | "body">,
): boolean {
  return (
    proposal.scope === current.scope &&
    proposal.type === current.type &&
    comparable(proposal.title) === comparable(current.title) &&
    comparable(proposal.body) === comparable(current.body)
  );
}
