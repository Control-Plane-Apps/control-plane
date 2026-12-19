/**
 * Durable per-file scan cache.
 *
 * Transcripts are append-only and a file that has not changed can never yield
 * different usage, so parsed records are keyed by `(size, mtime)` and reused.
 * Without this every server restart re-parses the whole window: roughly 3.5s
 * for a 30-day scan here, against ~11ms to reload this cache.
 *
 * Caching *per file* rather than per day is deliberate. It is timezone
 * independent, so changing the reporting zone does not invalidate anything, and
 * it keeps cross-file de-duplication exact: cached entries are de-duplicated
 * within their own file only, and the aggregator still applies the global
 * dedupe pass over the small surviving key set.
 *
 * v4 stores entries in an indexed NDJSON file (`usage-scan-cache.ndjson`) with
 * one `<metaJson>\t<payloadJson>` line per cached transcript file. Indexing
 * reads only the small metadata prefix before `\t`, queries stream only
 * window-overlapping payloads on demand, and dirty scans append only changed
 * files instead of re-serializing the entire corpus.
 *
 * @module usageScanCache
 */
import type { UsageProviderKind } from "@t3tools/contracts";

import { GUARD_LENGTH, type TranscriptParsePosition } from "./usageTranscriptReader.ts";
import type { CodexScanState, UsageRecord } from "./usageTranscripts.ts";

// v2: Codex fork-copy suppression changed what a file parses to, so v1
// entries would keep serving double-counted records forever.
// v3: entries carry the parse position and reducer state so a grown file
// re-parses only its appended bytes instead of starting over.
// v4: indexed NDJSON format (`<metaJson>\t<payloadJson>` per file) supporting
// byte-offset lazy reads, append-only dirty flushes, and raw-byte compaction.
const USAGE_SCAN_CACHE_VERSION = 3 as const;
export const USAGE_SCAN_CACHE_NDJSON_VERSION = 4 as const;

export interface CachedFile {
  readonly size: number;
  readonly mtimeMs: number;
  readonly provider: UsageProviderKind;
  /** Records from newline-terminated lines, up to `position.resumeOffset`. */
  readonly records: readonly UsageRecord[];
  /**
   * Records from a trailing segment the writer had not newline-terminated at
   * parse time. Kept apart from `records` because an incremental parse
   * re-reads that segment and would otherwise double count it.
   */
  readonly tailRecords: readonly UsageRecord[];
  readonly position: TranscriptParsePosition;
}

export type ScanCache = Map<string, CachedFile>;

export interface CachedSourceEntry {
  readonly dir: string;
  readonly volumeId: string;
}

/**
 * Lightweight per-file metadata retained in the in-memory index while the
 * record payload itself stays on disk.
 */
export interface CachedFileMeta {
  readonly path: string;
  readonly provider: UsageProviderKind;
  readonly size: number;
  readonly mtimeMs: number;
  readonly recordCount: number;
  readonly minTimestampMs: number | null;
  readonly maxTimestampMs: number | null;
}

export type ParsedScanCacheMetaLine =
  | { readonly kind: "header"; readonly version: number }
  | { readonly kind: "source"; readonly id: string; readonly source: CachedSourceEntry }
  | { readonly kind: "file"; readonly meta: CachedFileMeta };

export interface EncodedScanCacheFileLine {
  readonly line: string;
  readonly meta: CachedFileMeta;
  /** Byte offset of the `\t` separator within the UTF-8 encoded `line`. */
  readonly tabByteOffset: number;
  /** Total UTF-8 byte length of `line` (excluding trailing `\n`). */
  readonly lineByteLength: number;
}

/**
 * Row layout for the serialised form. Positional and interned rather than
 * object-per-record: on a 30-day window that is the difference between a file
 * measured in tens of megabytes and one under six.
 */
type SerializedRecord = readonly [
  timestampMs: number,
  modelIndex: number,
  sessionIndex: number,
  uncachedInputTokens: number,
  cachedInputTokens: number,
  cacheCreationTokens: number,
  outputTokens: number,
  reasoningTokens: number,
  dedupeKey: string | null,
  reportedCostUsd: number | null,
];

/**
 * Compact v4 row layout: omits trailing nulls (length 8 when both `dedupeKey`
 * and `reportedCostUsd` are null; length 9 when `reportedCostUsd` is null).
 */
type CompactRecordRow =
  | readonly [
      timestampOrDelta: number,
      modelIndex: number,
      sessionIndex: number,
      uncachedInputTokens: number,
      cachedInputTokens: number,
      cacheCreationTokens: number,
      outputTokens: number,
      reasoningTokens: number,
    ]
  | readonly [
      timestampOrDelta: number,
      modelIndex: number,
      sessionIndex: number,
      uncachedInputTokens: number,
      cachedInputTokens: number,
      cacheCreationTokens: number,
      outputTokens: number,
      reasoningTokens: number,
      dedupeKey: string | null,
    ]
  | SerializedRecord;

interface SerializedFile {
  readonly s: number;
  readonly m: number;
  readonly p: UsageProviderKind;
  readonly r: readonly SerializedRecord[];
  /** Tail records; see `CachedFile.tailRecords`. */
  readonly t: readonly SerializedRecord[];
  /** Parse position: resume offset, guard length, guard hash. */
  readonly o: number;
  readonly gl: number;
  readonly gh: number;
  /** Codex reducer state at `o`; `null` for stateless providers. */
  readonly cs: CodexScanState | null;
}

interface SerializedCache {
  readonly version: number;
  readonly models: readonly string[];
  readonly sessions: readonly string[];
  readonly files: Readonly<Record<string, SerializedFile>>;
}

interface SerializedNdjsonPayload {
  readonly o: number;
  readonly gl: number;
  readonly gh: number;
  readonly cs: CodexScanState | null;
  readonly md: readonly string[];
  readonly ss: readonly string[];
  /** Non-null when row timestamps are delta-encoded starting from `b`. */
  readonly b: number | null;
  readonly r: readonly CompactRecordRow[];
  readonly t: readonly CompactRecordRow[];
}

/** Serialises the cache, interning the repeated model and session strings. */
export function encodeScanCache(cache: ScanCache): SerializedCache {
  const models: string[] = [];
  const sessions: string[] = [];
  const modelIndex = new Map<string, number>();
  const sessionIndex = new Map<string, number>();

  const intern = (table: string[], index: Map<string, number>, value: string): number => {
    const existing = index.get(value);
    if (existing !== undefined) return existing;
    const next = table.length;
    table.push(value);
    index.set(value, next);
    return next;
  };

  const serializeRecord = (record: UsageRecord): SerializedRecord => [
    record.timestampMs,
    intern(models, modelIndex, record.model),
    intern(sessions, sessionIndex, record.sessionId),
    record.totals.uncachedInputTokens,
    record.totals.cachedInputTokens,
    record.totals.cacheCreationTokens,
    record.totals.outputTokens,
    record.totals.reasoningTokens,
    record.dedupeKey,
    record.reportedCostUsd,
  ];

  const files: Record<string, SerializedFile> = {};
  for (const [path, entry] of cache) {
    files[path] = {
      s: entry.size,
      m: entry.mtimeMs,
      p: entry.provider,
      r: entry.records.map(serializeRecord),
      t: entry.tailRecords.map(serializeRecord),
      o: entry.position.resumeOffset,
      gl: entry.position.guardLength,
      gh: entry.position.guardHash,
      cs: entry.position.codexState,
    };
  }

  return { version: USAGE_SCAN_CACHE_VERSION, models, sessions, files };
}

function isRecordArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function isProviderKind(value: unknown): value is UsageProviderKind {
  return value === "claude" || value === "codex" || value === "grok";
}

function isValidPosition(resumeOffset: unknown, guardLength: unknown, guardHash: unknown): boolean {
  return (
    typeof resumeOffset === "number" &&
    Number.isSafeInteger(resumeOffset) &&
    resumeOffset >= 0 &&
    typeof guardLength === "number" &&
    Number.isSafeInteger(guardLength) &&
    guardLength >= 0 &&
    guardLength <= GUARD_LENGTH &&
    guardLength <= resumeOffset &&
    typeof guardHash === "number" &&
    Number.isFinite(guardHash)
  );
}

function decodeV3Records(
  rows: readonly unknown[],
  provider: UsageProviderKind,
  models: readonly string[],
  sessions: readonly string[],
): UsageRecord[] | null {
  const records: UsageRecord[] = [];
  for (const row of rows) {
    if (!isRecordArray(row) || row.length < 10) return null;
    const [
      timestampMs,
      modelIndex,
      sessionIndex,
      uncached,
      cached,
      cacheCreation,
      output,
      reasoning,
      dedupeKey,
      reportedCostUsd,
    ] = row as SerializedRecord;

    const model = typeof modelIndex === "number" ? models[modelIndex] : undefined;
    if (
      typeof timestampMs !== "number" ||
      !Number.isFinite(timestampMs) ||
      model === undefined ||
      typeof uncached !== "number" ||
      !Number.isFinite(uncached) ||
      typeof cached !== "number" ||
      !Number.isFinite(cached) ||
      typeof cacheCreation !== "number" ||
      !Number.isFinite(cacheCreation) ||
      typeof output !== "number" ||
      !Number.isFinite(output) ||
      typeof reasoning !== "number" ||
      !Number.isFinite(reasoning)
    ) {
      return null;
    }

    records.push({
      provider,
      timestampMs,
      model,
      sessionId: (typeof sessionIndex === "number" ? sessions[sessionIndex] : undefined) ?? "",
      totals: {
        uncachedInputTokens: uncached,
        cachedInputTokens: cached,
        cacheCreationTokens: cacheCreation,
        outputTokens: output,
        reasoningTokens: reasoning,
      },
      reportedCostUsd:
        typeof reportedCostUsd === "number" && Number.isFinite(reportedCostUsd)
          ? reportedCostUsd
          : null,
      dedupeKey: typeof dedupeKey === "string" ? dedupeKey : null,
    });
  }
  return records;
}

/**
 * Decodes and validates a single v3 `SerializedFile` entry against already-validated
 * string intern tables. Used by both `decodeScanCache` and the streaming v3->v4 migrator.
 */
export function decodeCachedFileEntry(
  raw: unknown,
  models: readonly string[],
  sessions: readonly string[],
): CachedFile | null {
  if (typeof raw !== "object" || raw === null) return null;
  const entry = raw as Partial<SerializedFile>;
  if (
    typeof entry.s !== "number" ||
    !Number.isFinite(entry.s) ||
    typeof entry.m !== "number" ||
    !Number.isFinite(entry.m)
  ) {
    return null;
  }
  if (!isProviderKind(entry.p)) return null;
  if (!isRecordArray(entry.r) || !isRecordArray(entry.t)) return null;
  // Position fields feed byte offsets and a Buffer allocation in the reader,
  // so anything outside their real ranges must reject the entry: a bogus
  // guard length would otherwise fail every parse of the file, silently
  // dropping its usage instead of costing the documented cold re-parse.
  if (!isValidPosition(entry.o, entry.gl, entry.gh)) return null;
  const codexState = decodeCodexState(entry.cs);
  if (codexState === undefined) return null;

  const provider: UsageProviderKind = entry.p;
  const records = decodeV3Records(entry.r, provider, models, sessions);
  const tailRecords = decodeV3Records(entry.t, provider, models, sessions);
  if (records === null || tailRecords === null) return null;

  return {
    size: entry.s,
    mtimeMs: entry.m,
    provider,
    records,
    tailRecords,
    position: {
      resumeOffset: entry.o!,
      guardLength: entry.gl!,
      guardHash: entry.gh!,
      codexState,
    },
  };
}

/**
 * Rebuilds the cache from a parsed document.
 *
 * Anything malformed yields an empty cache rather than an error: a corrupt
 * cache should cost one cold scan, never a broken page.
 */
export function decodeScanCache(document: unknown): ScanCache {
  const cache: ScanCache = new Map();
  if (typeof document !== "object" || document === null) return cache;

  const root = document as Partial<SerializedCache>;
  if (root.version !== USAGE_SCAN_CACHE_VERSION) return cache;
  if (!isRecordArray(root.models) || !isRecordArray(root.sessions)) return cache;
  if (typeof root.files !== "object" || root.files === null) return cache;

  // The intern tables must be all strings: a numeric entry would pass the
  // undefined guard below, land in a record's model, and crash the aggregate
  // at lookupRate. A corrupt table rejects the whole cache.
  if (!root.models.every((value) => typeof value === "string")) return cache;
  if (!root.sessions.every((value) => typeof value === "string")) return cache;
  const models = root.models as readonly string[];
  const sessions = root.sessions as readonly string[];

  for (const [path, raw] of Object.entries(root.files)) {
    const decoded = decodeCachedFileEntry(raw, models, sessions);
    if (decoded !== null) cache.set(path, decoded);
  }

  return cache;
}

/** Computes the lightweight index metadata for a cached file entry. */
export function computeCachedFileMeta(filePath: string, entry: CachedFile): CachedFileMeta {
  let minTimestampMs = Infinity;
  let maxTimestampMs = -Infinity;
  const recordCount = entry.records.length + entry.tailRecords.length;
  for (const record of entry.records) {
    if (record.timestampMs < minTimestampMs) minTimestampMs = record.timestampMs;
    if (record.timestampMs > maxTimestampMs) maxTimestampMs = record.timestampMs;
  }
  for (const record of entry.tailRecords) {
    if (record.timestampMs < minTimestampMs) minTimestampMs = record.timestampMs;
    if (record.timestampMs > maxTimestampMs) maxTimestampMs = record.timestampMs;
  }
  return {
    path: filePath,
    provider: entry.provider,
    size: entry.size,
    mtimeMs: entry.mtimeMs,
    recordCount,
    minTimestampMs: recordCount === 0 ? null : minTimestampMs,
    maxTimestampMs: recordCount === 0 ? null : maxTimestampMs,
  };
}

export function encodeScanCacheHeaderLine(): string {
  return JSON.stringify({ k: "h", v: USAGE_SCAN_CACHE_NDJSON_VERSION });
}

export function encodeScanCacheSourceLine(id: string, source: CachedSourceEntry): string {
  return JSON.stringify({ k: "s", id, dir: source.dir, vol: source.volumeId });
}

/**
 * Encodes one file entry as `<metaJson>\t<payloadJson>` (no trailing newline).
 *
 * `JSON.stringify` escapes control characters (including `\t` and `\n`), so
 * splitting a line at literal ASCII `0x09` is unambiguous for any file path or
 * transcript payload.
 */
export function encodeScanCacheFileLine(
  filePath: string,
  entry: CachedFile,
): EncodedScanCacheFileLine {
  const meta = computeCachedFileMeta(filePath, entry);
  const models: string[] = [];
  const sessions: string[] = [];
  const modelIndex = new Map<string, number>();
  const sessionIndex = new Map<string, number>();

  const intern = (table: string[], index: Map<string, number>, value: string): number => {
    const existing = index.get(value);
    if (existing !== undefined) return existing;
    const next = table.length;
    table.push(value);
    index.set(value, next);
    return next;
  };

  let allSafeIntegerTimestamps = meta.recordCount > 0;
  let firstTimestampMs: number | null = null;
  for (const record of entry.records) {
    if (firstTimestampMs === null) firstTimestampMs = record.timestampMs;
    if (!Number.isSafeInteger(record.timestampMs)) {
      allSafeIntegerTimestamps = false;
      break;
    }
  }
  if (allSafeIntegerTimestamps) {
    for (const record of entry.tailRecords) {
      if (firstTimestampMs === null) firstTimestampMs = record.timestampMs;
      if (!Number.isSafeInteger(record.timestampMs)) {
        allSafeIntegerTimestamps = false;
        break;
      }
    }
  }
  const baseTs = allSafeIntegerTimestamps ? firstTimestampMs : null;

  const encodeRows = (records: readonly UsageRecord[]): CompactRecordRow[] => {
    const out: CompactRecordRow[] = [];
    let prevTs = baseTs ?? 0;
    for (const record of records) {
      let tsField: number;
      if (baseTs !== null) {
        tsField = record.timestampMs - prevTs;
        prevTs = record.timestampMs;
      } else {
        tsField = record.timestampMs;
      }
      const mIdx = intern(models, modelIndex, record.model);
      const sIdx = intern(sessions, sessionIndex, record.sessionId);
      const t = record.totals;
      if (record.reportedCostUsd !== null) {
        out.push([
          tsField,
          mIdx,
          sIdx,
          t.uncachedInputTokens,
          t.cachedInputTokens,
          t.cacheCreationTokens,
          t.outputTokens,
          t.reasoningTokens,
          record.dedupeKey,
          record.reportedCostUsd,
        ]);
      } else if (record.dedupeKey !== null) {
        out.push([
          tsField,
          mIdx,
          sIdx,
          t.uncachedInputTokens,
          t.cachedInputTokens,
          t.cacheCreationTokens,
          t.outputTokens,
          t.reasoningTokens,
          record.dedupeKey,
        ]);
      } else {
        out.push([
          tsField,
          mIdx,
          sIdx,
          t.uncachedInputTokens,
          t.cachedInputTokens,
          t.cacheCreationTokens,
          t.outputTokens,
          t.reasoningTokens,
        ]);
      }
    }
    return out;
  };

  const metaJson = JSON.stringify({
    k: "f",
    p: meta.path,
    pr: meta.provider,
    s: meta.size,
    m: meta.mtimeMs,
    n: meta.recordCount,
    min: meta.minTimestampMs,
    max: meta.maxTimestampMs,
  });

  const payload: SerializedNdjsonPayload = {
    o: entry.position.resumeOffset,
    gl: entry.position.guardLength,
    gh: entry.position.guardHash,
    cs: entry.position.codexState,
    md: models,
    ss: sessions,
    b: baseTs,
    r: encodeRows(entry.records),
    t: encodeRows(entry.tailRecords),
  };
  const payloadJson = JSON.stringify(payload);
  const line = `${metaJson}\t${payloadJson}`;
  const tabByteOffset = Buffer.byteLength(metaJson, "utf8");
  const lineByteLength = tabByteOffset + 1 + Buffer.byteLength(payloadJson, "utf8");
  return { line, meta, tabByteOffset, lineByteLength };
}

/** Parses only the metadata prefix of an NDJSON line (or a header/source line). */
export function decodeScanCacheLineMeta(metaJson: string): ParsedScanCacheMetaLine | null {
  let raw: unknown;
  try {
    raw = JSON.parse(metaJson);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;

  if (obj.k === "h") {
    if (typeof obj.v !== "number" || !Number.isSafeInteger(obj.v)) return null;
    return { kind: "header", version: obj.v };
  }

  if (obj.k === "s") {
    if (typeof obj.id !== "string" || typeof obj.dir !== "string" || typeof obj.vol !== "string") {
      return null;
    }
    return { kind: "source", id: obj.id, source: { dir: obj.dir, volumeId: obj.vol } };
  }

  if (obj.k === "f") {
    if (
      typeof obj.p !== "string" ||
      !isProviderKind(obj.pr) ||
      typeof obj.s !== "number" ||
      !Number.isFinite(obj.s) ||
      typeof obj.m !== "number" ||
      !Number.isFinite(obj.m) ||
      typeof obj.n !== "number" ||
      !Number.isSafeInteger(obj.n) ||
      obj.n < 0 ||
      (obj.min !== null && (typeof obj.min !== "number" || !Number.isFinite(obj.min))) ||
      (obj.max !== null && (typeof obj.max !== "number" || !Number.isFinite(obj.max))) ||
      (obj.n === 0
        ? obj.min !== null || obj.max !== null
        : obj.min === null || obj.max === null || obj.min > obj.max)
    ) {
      return null;
    }
    return {
      kind: "file",
      meta: {
        path: obj.p,
        provider: obj.pr,
        size: obj.s,
        mtimeMs: obj.m,
        recordCount: obj.n,
        minTimestampMs: obj.min,
        maxTimestampMs: obj.max,
      },
    };
  }

  return null;
}

/** Decodes and strictly validates the payload half of a v4 NDJSON file line. */
export function decodeScanCacheFilePayload(
  meta: CachedFileMeta,
  payloadJson: string,
): CachedFile | null {
  let raw: unknown;
  try {
    raw = JSON.parse(payloadJson);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const payload = raw as Partial<SerializedNdjsonPayload>;
  if (!isValidPosition(payload.o, payload.gl, payload.gh)) return null;
  const codexState = decodeCodexState(payload.cs);
  if (codexState === undefined) return null;
  if (!isRecordArray(payload.md) || !isRecordArray(payload.ss)) return null;
  if (!payload.md.every((value) => typeof value === "string")) return null;
  if (!payload.ss.every((value) => typeof value === "string")) return null;
  if (!isRecordArray(payload.r) || !isRecordArray(payload.t)) return null;
  if (payload.b !== null && (typeof payload.b !== "number" || !Number.isSafeInteger(payload.b))) {
    return null;
  }

  const models = payload.md as readonly string[];
  const sessions = payload.ss as readonly string[];
  const baseTs = payload.b;

  const decodeRows = (rows: readonly unknown[]): UsageRecord[] | null => {
    const out: UsageRecord[] = [];
    let prevTs = baseTs ?? 0;
    for (const row of rows) {
      if (!isRecordArray(row) || row.length < 8 || row.length > 10) return null;
      const [
        tsOrDelta,
        modelIndex,
        sessionIndex,
        uncached,
        cached,
        cacheCreation,
        output,
        reasoning,
        rawDedupeKey,
        rawReportedCostUsd,
      ] = row;

      const model = typeof modelIndex === "number" ? models[modelIndex] : undefined;
      if (
        typeof tsOrDelta !== "number" ||
        !Number.isFinite(tsOrDelta) ||
        model === undefined ||
        typeof uncached !== "number" ||
        !Number.isFinite(uncached) ||
        typeof cached !== "number" ||
        !Number.isFinite(cached) ||
        typeof cacheCreation !== "number" ||
        !Number.isFinite(cacheCreation) ||
        typeof output !== "number" ||
        !Number.isFinite(output) ||
        typeof reasoning !== "number" ||
        !Number.isFinite(reasoning)
      ) {
        return null;
      }

      let timestampMs: number;
      if (baseTs !== null) {
        timestampMs = prevTs + tsOrDelta;
        if (!Number.isFinite(timestampMs)) return null;
        prevTs = timestampMs;
      } else {
        timestampMs = tsOrDelta;
      }

      const dedupeKey =
        row.length >= 9
          ? rawDedupeKey === null
            ? null
            : typeof rawDedupeKey === "string"
              ? rawDedupeKey
              : undefined
          : null;
      if (dedupeKey === undefined) return null;

      const reportedCostUsd =
        row.length >= 10
          ? rawReportedCostUsd === null
            ? null
            : typeof rawReportedCostUsd === "number" && Number.isFinite(rawReportedCostUsd)
              ? rawReportedCostUsd
              : undefined
          : null;
      if (reportedCostUsd === undefined) return null;

      out.push({
        provider: meta.provider,
        timestampMs,
        model,
        sessionId: (typeof sessionIndex === "number" ? sessions[sessionIndex] : undefined) ?? "",
        totals: {
          uncachedInputTokens: uncached,
          cachedInputTokens: cached,
          cacheCreationTokens: cacheCreation,
          outputTokens: output,
          reasoningTokens: reasoning,
        },
        reportedCostUsd,
        dedupeKey,
      });
    }
    return out;
  };

  const records = decodeRows(payload.r);
  const tailRecords = decodeRows(payload.t);
  if (records === null || tailRecords === null) return null;
  if (records.length + tailRecords.length !== meta.recordCount) return null;

  return {
    size: meta.size,
    mtimeMs: meta.mtimeMs,
    provider: meta.provider,
    records,
    tailRecords,
    position: {
      resumeOffset: payload.o!,
      guardLength: payload.gl!,
      guardHash: payload.gh!,
      codexState,
    },
  };
}

/**
 * Validates a persisted Codex reducer state. Returns `undefined` for a corrupt
 * value, which disqualifies the entry: resuming with a bad state would attach
 * appended usage to the wrong model or replay fork-copied history.
 */
function decodeCodexState(value: unknown): CodexScanState | null | undefined {
  if (value === null) return null;
  if (typeof value !== "object") return undefined;
  const state = value as Partial<CodexScanState>;
  if (
    typeof state.model !== "string" ||
    typeof state.sessionId !== "string" ||
    (state.lastUsageSignature !== null && typeof state.lastUsageSignature !== "string") ||
    typeof state.sawSessionMeta !== "boolean" ||
    typeof state.suppressingForkCopies !== "boolean" ||
    typeof state.forkCopyAnchorMs !== "number" ||
    !Number.isFinite(state.forkCopyAnchorMs)
  ) {
    return undefined;
  }
  return {
    model: state.model,
    sessionId: state.sessionId,
    lastUsageSignature: state.lastUsageSignature ?? null,
    sawSessionMeta: state.sawSessionMeta,
    suppressingForkCopies: state.suppressingForkCopies,
    forkCopyAnchorMs: state.forkCopyAnchorMs,
  };
}

/** Keeps saved usage after transcript cleanup, until the reporting retention expires. */
export function pruneScanCache(cache: ScanCache, retentionCutoffMs: number): number {
  let removed = 0;
  for (const [path, entry] of cache) {
    if (entry.mtimeMs < retentionCutoffMs) {
      cache.delete(path);
      removed += 1;
    }
  }
  return removed;
}

/**
 * Within-file de-duplication, applied before an entry is cached.
 *
 * Callers stitching an incremental parse together pass one `seen` set across
 * the line and tail record batches so the whole file stays deduplicated as a
 * unit; the set is mutated in place.
 */
export function dedupeWithinFile(
  records: readonly UsageRecord[],
  seen: Set<string> = new Set(),
): readonly UsageRecord[] {
  const kept: UsageRecord[] = [];
  for (const record of records) {
    if (record.dedupeKey !== null) {
      if (seen.has(record.dedupeKey)) continue;
      seen.add(record.dedupeKey);
    }
    kept.push(record);
  }
  return kept;
}
