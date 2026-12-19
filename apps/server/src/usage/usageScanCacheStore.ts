/**
 * Disk-backed indexed NDJSON scan cache store.
 *
 * Instead of retaining hundreds of thousands of decoded `UsageRecord` objects
 * permanently in the V8 heap and re-serializing a 50+ MiB JSON blob on every
 * dirty scan, this store keeps only a tiny per-file metadata + byte-offset
 * index in memory (`< 1 MiB` for ~5,000 files) while payloads stay on disk in
 * `usage-scan-cache.ndjson`:
 *
 * - Cold load / post-eviction reload streams only the ~120-byte `<metaJson>`
 *   prefix before `\t` on each line (zero record parsing on load).
 * - Queries read only payloads for files overlapping the requested window, one
 *   file at a time, so decoded records die immediately in young generation.
 * - Dirty flushes append only changed files instead of rewriting the corpus.
 * - Periodic compaction stream-copies untouched lines as raw bytes directly
 *   between file handles without parsing or re-encoding them.
 * - Legacy v3 `usage-scan-cache.json` files are stream-migrated once via
 *   `stream-json` so upgrades preserve cached history without a heap spike.
 *
 * Direct `node:fs/promises` I/O is isolated here (mirroring
 * `usageTranscriptReader.ts`) so `UsageService` stays on Effect primitives.
 *
 * @module usageScanCacheStore
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeStringDecoder from "node:string_decoder";

import type { UsageProviderKind } from "@t3tools/contracts";
import { isMany, none, type Many } from "stream-chain/defs.js";
import { Assembler } from "stream-json/core/assembler.js";
import * as StreamJson from "stream-json/core/parser.js";
import type { ParserOptions, Token } from "stream-json/core/parser.js";

import {
  USAGE_SCAN_CACHE_NDJSON_VERSION,
  computeCachedFileMeta,
  decodeCachedFileEntry,
  decodeScanCache,
  decodeScanCacheFilePayload,
  decodeScanCacheLineMeta,
  encodeScanCacheFileLine,
  encodeScanCacheHeaderLine,
  encodeScanCacheSourceLine,
  type CachedFile,
  type CachedFileMeta,
  type CachedSourceEntry,
} from "./usageScanCache.ts";
import type { UsageRecord } from "./usageTranscripts.ts";

const READ_CHUNK_BYTES = 64 * 1024;
/** Compact once dead/superseded lines exceed both 2 MiB and 35% overhead. */
const COMPACT_MIN_DEAD_BYTES = 2 * 1024 * 1024;
const COMPACT_DEAD_RATIO = 1.35;
/** Cap on metadata prefix bytes before `\t` to guard against corrupt huge lines. */
const MAX_META_LINE_BYTES = 64 * 1024;

let tmpCounter = 0;

interface IndexedFileEntry extends CachedFileMeta {
  readonly lineOffset: number;
  readonly lineLength: number;
  readonly payloadOffset: number;
  readonly payloadLength: number;
}

export interface UsageScanCacheStoreOptions {
  readonly ndjsonPath: string;
  readonly legacyJsonPath: string;
}

export interface UsageScanCacheStore {
  readonly ensureLoaded: () => Promise<void>;
  readonly isLoaded: () => boolean;
  readonly indexedFileCount: () => number;
  readonly getMeta: (filePath: string) => CachedFileMeta | undefined;
  readonly getSource: (id: string) => CachedSourceEntry | undefined;
  readonly setSource: (id: string, source: CachedSourceEntry) => void;
  readonly hasRetainedHistory: (
    provider: UsageProviderKind,
    dir: string,
    retentionCutoffMs: number,
    isWithinDirectory: (filePath: string, dir: string) => boolean,
  ) => boolean;
  readonly listRetainedPaths: (
    provider: UsageProviderKind,
    dir: string,
    minMtimeMs: number,
    livePaths: ReadonlySet<string>,
    isWithinDirectory: (filePath: string, dir: string) => boolean,
  ) => readonly string[];
  readonly readEntry: (filePath: string) => Promise<CachedFile | null>;
  readonly readRecords: (filePath: string) => Promise<readonly UsageRecord[] | null>;
  readonly stageFile: (filePath: string, entry: CachedFile) => void;
  readonly prune: (retentionCutoffMs: number) => number;
  readonly flush: (options?: { readonly allowCompact?: boolean }) => Promise<void>;
  readonly releaseReadHandle: () => Promise<void>;
  readonly evict: () => Promise<void>;
  readonly close: () => Promise<void>;
}

const { jsonParser } = StreamJson as typeof StreamJson & {
  jsonParser: (
    options: ParserOptions,
  ) => (input: string | typeof none) => Token | Many<Token> | typeof none;
};

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function makeTempPath(targetPath: string): string {
  tmpCounter += 1;
  return `${targetPath}.${process.pid}.${tmpCounter}.tmp`;
}

/**
 * Materializes a fresh flat V8 string with no parent `SlicedString` reference.
 * Without this, short keys/paths sliced out of 64 KiB streaming read chunks pin
 * the entire chunk buffers in memory for the lifetime of the index.
 */
function detachString(value: string): string {
  return value.length === 0 ? "" : Buffer.from(value, "utf8").toString("utf8");
}

function parseCachedSourceEntry(value: unknown): CachedSourceEntry | null {
  if (typeof value !== "object" || value === null) return null;
  const obj = value as Record<string, unknown>;
  if (typeof obj.dir !== "string" || typeof obj.volumeId !== "string") return null;
  return { dir: detachString(obj.dir), volumeId: detachString(obj.volumeId) };
}

export function createUsageScanCacheStore(
  options: UsageScanCacheStoreOptions,
): UsageScanCacheStore {
  const { ndjsonPath, legacyJsonPath } = options;

  let loaded = false;
  let fileExists = false;
  let fileSize = 0;
  let liveBytes = 0;
  let needsCompaction = false;
  let hasTruncatedTail = false;

  let index = new Map<string, IndexedFileEntry>();
  const sources = new Map<string, CachedSourceEntry>();
  const sourceLineBytes = new Map<string, number>();

  const stagedFiles = new Map<string, CachedFile>();
  const stagedMeta = new Map<string, CachedFileMeta>();
  const stagedSources = new Map<string, CachedSourceEntry>();

  let readHandle: NodeFSP.FileHandle | null = null;

  const closeReadHandle = async (): Promise<void> => {
    const handle = readHandle;
    readHandle = null;
    if (handle !== null) {
      await handle.close().catch(() => undefined);
    }
  };

  const resetInMemoryState = (): void => {
    loaded = false;
    fileExists = false;
    fileSize = 0;
    liveBytes = 0;
    needsCompaction = false;
    hasTruncatedTail = false;
    index = new Map();
    sources.clear();
    sourceLineBytes.clear();
    stagedFiles.clear();
    stagedMeta.clear();
    stagedSources.clear();
  };

  const indexNdjsonFile = async (): Promise<boolean> => {
    await closeReadHandle();
    index = new Map();
    sources.clear();
    sourceLineBytes.clear();
    fileExists = false;
    fileSize = 0;
    liveBytes = 0;
    needsCompaction = false;
    hasTruncatedTail = false;

    let handle: NodeFSP.FileHandle;
    try {
      handle = await NodeFSP.open(ndjsonPath, "r");
    } catch (error) {
      if (isEnoent(error)) return false;
      throw error;
    }

    try {
      const stat = await handle.stat();
      fileExists = true;
      fileSize = stat.size;
      if (stat.size === 0) {
        needsCompaction = true;
        return true;
      }

      const chunkBuf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
      let readPos = 0;
      let lineIndex = 0;
      let lineStartOffset = 0;
      let lineBytesSoFar = 0;
      let tabOffsetInLine = -1;
      let metaOverflow = false;
      let metaParts: Buffer[] = [];
      let metaByteLen = 0;
      let headerValid = false;

      const appendMetaSlice = (slice: Buffer): void => {
        if (metaOverflow) return;
        if (metaByteLen + slice.length > MAX_META_LINE_BYTES) {
          metaOverflow = true;
          metaParts = [];
          metaByteLen = 0;
          return;
        }
        // Copy out of the reused read chunk buffer.
        const copy = Buffer.allocUnsafe(slice.length);
        slice.copy(copy);
        metaParts.push(copy);
        metaByteLen += copy.length;
      };

      const finishLine = (lineLength: number): boolean => {
        const metaStr =
          metaOverflow || metaByteLen === 0
            ? null
            : (metaParts.length === 1
                ? metaParts[0]!
                : Buffer.concat(metaParts, metaByteLen)
              ).toString("utf8");

        const parsed = metaStr === null ? null : decodeScanCacheLineMeta(metaStr);
        if (lineIndex === 0) {
          if (
            tabOffsetInLine !== -1 ||
            parsed === null ||
            parsed.kind !== "header" ||
            parsed.version !== USAGE_SCAN_CACHE_NDJSON_VERSION
          ) {
            // Incompatible or corrupt cache version: discard and rewrite cleanly on next flush.
            index.clear();
            sources.clear();
            sourceLineBytes.clear();
            liveBytes = 0;
            needsCompaction = true;
            return false;
          }
          headerValid = true;
          liveBytes += lineLength + 1;
        } else if (parsed === null) {
          needsCompaction = true;
        } else if (parsed.kind === "source" && tabOffsetInLine === -1) {
          const prevBytes = sourceLineBytes.get(parsed.id) ?? 0;
          liveBytes += lineLength + 1 - prevBytes;
          sourceLineBytes.set(parsed.id, lineLength + 1);
          sources.set(parsed.id, parsed.source);
        } else if (parsed.kind === "file" && tabOffsetInLine > 0) {
          const payloadOffset = lineStartOffset + tabOffsetInLine + 1;
          const payloadLength = lineLength - (tabOffsetInLine + 1);
          if (payloadLength > 0) {
            const prev = index.get(parsed.meta.path);
            if (prev !== undefined) liveBytes -= prev.lineLength + 1;
            const entry: IndexedFileEntry = {
              ...parsed.meta,
              lineOffset: lineStartOffset,
              lineLength,
              payloadOffset,
              payloadLength,
            };
            index.set(entry.path, entry);
            liveBytes += lineLength + 1;
          } else {
            needsCompaction = true;
          }
        } else {
          needsCompaction = true;
        }

        lineIndex += 1;
        lineStartOffset += lineLength + 1;
        lineBytesSoFar = 0;
        tabOffsetInLine = -1;
        metaOverflow = false;
        metaParts = [];
        metaByteLen = 0;
        return true;
      };

      let aborted = false;
      while (readPos < stat.size && !aborted) {
        const { bytesRead } = await handle.read(chunkBuf, 0, chunkBuf.length, readPos);
        if (bytesRead === 0) break;
        readPos += bytesRead;

        let cursor = 0;
        while (cursor < bytesRead) {
          const nlPos = chunkBuf.indexOf(0x0a, cursor);
          const segEnd = nlPos !== -1 && nlPos < bytesRead ? nlPos : bytesRead;

          if (tabOffsetInLine === -1) {
            const tabPos = chunkBuf.indexOf(0x09, cursor);
            if (tabPos !== -1 && tabPos < segEnd) {
              if (tabPos > cursor) {
                appendMetaSlice(chunkBuf.subarray(cursor, tabPos));
              }
              tabOffsetInLine = lineBytesSoFar + (tabPos - cursor);
            } else if (segEnd > cursor) {
              appendMetaSlice(chunkBuf.subarray(cursor, segEnd));
            }
          }

          lineBytesSoFar += segEnd - cursor;

          if (nlPos !== -1 && nlPos < bytesRead) {
            const ok = finishLine(lineBytesSoFar);
            if (!ok) {
              aborted = true;
              break;
            }
            cursor = nlPos + 1;
          } else {
            cursor = bytesRead;
          }
        }
      }

      if (!aborted && (!headerValid || lineBytesSoFar > 0)) {
        // Trailing partial line from an interrupted append: keep all complete
        // preceding lines and force compaction before any future append.
        hasTruncatedTail = true;
        needsCompaction = true;
      }

      return true;
    } finally {
      await handle.close().catch(() => undefined);
    }
  };

  /**
   * Streams a legacy v3 `usage-scan-cache.json` file into a fresh v4 NDJSON
   * cache file one entry at a time, avoiding a full 55+ MiB in-memory parse.
   */
  const migrateLegacyJson = async (): Promise<void> => {
    let legacyHandle: NodeFSP.FileHandle;
    try {
      legacyHandle = await NodeFSP.open(legacyJsonPath, "r");
    } catch (error) {
      if (isEnoent(error)) return;
      throw error;
    }

    const tmpPath = makeTempPath(ndjsonPath);
    let outHandle: NodeFSP.FileHandle | null = null;
    let migrated = false;

    const writeLine = async (line: string): Promise<{ offset: number; byteLength: number }> => {
      const buf = Buffer.from(`${line}\n`, "utf8");
      const offset = nextOffset;
      await outHandle!.write(buf, 0, buf.length, offset);
      nextOffset += buf.length;
      return { offset, byteLength: buf.length - 1 };
    };

    let nextOffset = 0;
    const nextIndex = new Map<string, IndexedFileEntry>();
    const nextSources = new Map<string, CachedSourceEntry>();
    const nextSourceLineBytes = new Map<string, number>();
    let nextLiveBytes = 0;

    const recordMigratedFile = async (filePath: string, entry: CachedFile): Promise<void> => {
      const encoded = encodeScanCacheFileLine(filePath, entry);
      const { offset } = await writeLine(encoded.line);
      const indexed: IndexedFileEntry = {
        ...encoded.meta,
        lineOffset: offset,
        lineLength: encoded.lineByteLength,
        payloadOffset: offset + encoded.tabByteOffset + 1,
        payloadLength: encoded.lineByteLength - (encoded.tabByteOffset + 1),
      };
      const prev = nextIndex.get(filePath);
      if (prev !== undefined) nextLiveBytes -= prev.lineLength + 1;
      nextIndex.set(filePath, indexed);
      nextLiveBytes += encoded.lineByteLength + 1;
    };

    const recordMigratedSource = async (id: string, source: CachedSourceEntry): Promise<void> => {
      const line = encodeScanCacheSourceLine(id, source);
      const { byteLength } = await writeLine(line);
      const prev = nextSourceLineBytes.get(id) ?? 0;
      nextLiveBytes += byteLength + 1 - prev;
      nextSourceLineBytes.set(id, byteLength + 1);
      nextSources.set(id, source);
    };

    try {
      await NodeFSP.mkdir(NodePath.dirname(ndjsonPath), { recursive: true });
      outHandle = await NodeFSP.open(tmpPath, "w");
      const header = await writeLine(encodeScanCacheHeaderLine());
      nextLiveBytes += header.byteLength + 1;

      const parse = jsonParser({
        streamKeys: false,
        streamStrings: false,
        streamNumbers: false,
      });
      const decoder = new NodeStringDecoder.StringDecoder("utf8");
      const chunkBuf = Buffer.allocUnsafe(READ_CHUNK_BYTES);

      let depth = 0;
      let topKey: string | null = null;
      let version: number | null = null;
      let models: string[] | null = null;
      let sessions: string[] | null = null;
      let collectingArray: string[] | null = null;
      let inFiles = false;
      let currentFilePath: string | null = null;
      let fileAssembler: Assembler | null = null;
      let inSources = false;
      let currentSourceKey: string | null = null;
      let sourceAssembler: Assembler | null = null;
      let abortReason: "invalid" | "outOfOrder" | null = null;

      const handleToken = async (token: Token): Promise<void> => {
        if (abortReason !== null) return;

        // Collecting one entry inside `files`
        if (fileAssembler !== null) {
          fileAssembler.consume(token);
          if (token.name === "startObject" || token.name === "startArray") depth += 1;
          else if (token.name === "endObject" || token.name === "endArray") depth -= 1;

          if (fileAssembler.done) {
            const rawEntry = fileAssembler.current;
            const filePath = currentFilePath!;
            fileAssembler = null;
            currentFilePath = null;
            if (models !== null && sessions !== null) {
              const decoded = decodeCachedFileEntry(rawEntry, models, sessions);
              if (decoded !== null) {
                await recordMigratedFile(filePath, decoded);
              }
            }
          }
          return;
        }

        // Collecting one entry inside `sources`
        if (sourceAssembler !== null) {
          sourceAssembler.consume(token);
          if (token.name === "startObject" || token.name === "startArray") depth += 1;
          else if (token.name === "endObject" || token.name === "endArray") depth -= 1;

          if (sourceAssembler.done) {
            const parsedSource = parseCachedSourceEntry(sourceAssembler.current);
            const sourceId = currentSourceKey!;
            sourceAssembler = null;
            currentSourceKey = null;
            if (parsedSource !== null) {
              await recordMigratedSource(sourceId, parsedSource);
            }
          }
          return;
        }

        // Collecting `models` or `sessions` string array
        if (collectingArray !== null) {
          if (token.name === "stringValue" && typeof token.value === "string") {
            collectingArray.push(detachString(token.value));
            return;
          }
          if (token.name === "endArray") {
            depth -= 1;
            if (topKey === "models") models = collectingArray;
            else if (topKey === "sessions") sessions = collectingArray;
            collectingArray = null;
            topKey = null;
            return;
          }
          abortReason = "invalid";
          return;
        }

        // Inside `files` object at depth 2
        if (inFiles && depth === 2) {
          if (token.name === "keyValue" && typeof token.value === "string") {
            currentFilePath = detachString(token.value);
            return;
          }
          if (token.name === "endObject") {
            depth -= 1;
            inFiles = false;
            topKey = null;
            return;
          }
          if (currentFilePath !== null) {
            fileAssembler = new Assembler();
            fileAssembler.consume(token);
            if (token.name === "startObject" || token.name === "startArray") depth += 1;
            if (fileAssembler.done) {
              // Scalar value for a file entry -> invalid entry, skip
              fileAssembler = null;
              currentFilePath = null;
            }
            return;
          }
          abortReason = "invalid";
          return;
        }

        // Inside `sources` object at depth 2
        if (inSources && depth === 2) {
          if (token.name === "keyValue" && typeof token.value === "string") {
            currentSourceKey = detachString(token.value);
            return;
          }
          if (token.name === "endObject") {
            depth -= 1;
            inSources = false;
            topKey = null;
            return;
          }
          if (currentSourceKey !== null) {
            sourceAssembler = new Assembler();
            sourceAssembler.consume(token);
            if (token.name === "startObject" || token.name === "startArray") depth += 1;
            if (sourceAssembler.done) {
              sourceAssembler = null;
              currentSourceKey = null;
            }
            return;
          }
          return;
        }

        // Top-level object navigation
        if (depth === 0) {
          if (token.name === "startObject") {
            depth = 1;
            return;
          }
          abortReason = "invalid";
          return;
        }

        if (depth === 1) {
          if (token.name === "keyValue" && typeof token.value === "string") {
            topKey = token.value;
            return;
          }
          if (token.name === "endObject") {
            depth = 0;
            return;
          }
          if (topKey === "version") {
            if (token.name !== "numberValue") {
              abortReason = "invalid";
              return;
            }
            version = Number(token.value);
            if (version !== 3) {
              abortReason = "invalid";
              return;
            }
            topKey = null;
            return;
          }
          if (topKey === "models" || topKey === "sessions") {
            if (token.name !== "startArray") {
              abortReason = "invalid";
              return;
            }
            depth += 1;
            collectingArray = [];
            return;
          }
          if (topKey === "files") {
            if (token.name !== "startObject") {
              abortReason = "invalid";
              return;
            }
            if (models === null || sessions === null) {
              abortReason = "outOfOrder";
              return;
            }
            depth += 1;
            inFiles = true;
            return;
          }
          if (topKey === "sources") {
            if (token.name === "startObject") {
              depth += 1;
              inSources = true;
              return;
            }
            if (token.name === "startArray") {
              depth += 1;
            }
            topKey = null;
            return;
          }
          // Unknown top-level key: skip its value cleanly
          if (token.name === "startObject" || token.name === "startArray") {
            depth += 1;
          } else {
            topKey = null;
          }
          return;
        }

        // Skipping unknown nested value at depth >= 2
        if (token.name === "startObject" || token.name === "startArray") {
          depth += 1;
        } else if (token.name === "endObject" || token.name === "endArray") {
          depth -= 1;
          if (depth === 1) topKey = null;
        }
      };

      const feed = async (input: string | typeof none): Promise<void> => {
        const result = parse(input);
        if (result === none) return;
        if (isMany(result)) {
          for (const token of result.values) {
            await handleToken(token);
            if (abortReason !== null) return;
          }
        } else {
          await handleToken(result);
        }
      };

      let readPos = 0;
      const stat = await legacyHandle.stat();
      while (readPos < stat.size) {
        const { bytesRead } = await legacyHandle.read(chunkBuf, 0, chunkBuf.length, readPos);
        if (bytesRead === 0) break;
        readPos += bytesRead;
        const text = decoder.write(chunkBuf.subarray(0, bytesRead));
        if (text.length > 0) await feed(text);
        if (abortReason !== null) break;
      }
      if (abortReason === null) {
        const tail = decoder.end();
        if (tail.length > 0) await feed(tail);
        await feed(none);
      }

      if (abortReason === "outOfOrder") {
        // Hand-edited legacy JSON where `files` preceded `models`/`sessions`:
        // fall back to full parse + v4 encode once.
        await outHandle.close().catch(() => undefined);
        outHandle = null;
        await NodeFSP.rm(tmpPath, { force: true }).catch(() => undefined);

        const rawText = await NodeFSP.readFile(legacyJsonPath, "utf8");
        const parsedDoc = JSON.parse(rawText) as unknown;
        const decodedCache = decodeScanCache(parsedDoc);
        if (decodedCache.size === 0) return;

        nextOffset = 0;
        nextIndex.clear();
        nextSources.clear();
        nextSourceLineBytes.clear();
        nextLiveBytes = 0;

        outHandle = await NodeFSP.open(tmpPath, "w");
        const h = await writeLine(encodeScanCacheHeaderLine());
        nextLiveBytes += h.byteLength + 1;

        if (
          typeof parsedDoc === "object" &&
          parsedDoc !== null &&
          "sources" in parsedDoc &&
          typeof (parsedDoc as { sources?: unknown }).sources === "object" &&
          (parsedDoc as { sources?: unknown }).sources !== null
        ) {
          for (const [id, rawSource] of Object.entries(
            (parsedDoc as { sources: Record<string, unknown> }).sources,
          )) {
            const parsedSource = parseCachedSourceEntry(rawSource);
            if (parsedSource !== null) await recordMigratedSource(detachString(id), parsedSource);
          }
        }
        for (const [filePath, entry] of decodedCache) {
          await recordMigratedFile(detachString(filePath), entry);
        }
      } else if (
        abortReason === "invalid" ||
        version !== 3 ||
        models === null ||
        sessions === null
      ) {
        return;
      }

      await outHandle.close();
      outHandle = null;
      await NodeFSP.rename(tmpPath, ndjsonPath);
      migrated = true;

      index = nextIndex;
      sources.clear();
      sourceLineBytes.clear();
      for (const [id, source] of nextSources) {
        sources.set(id, source);
        sourceLineBytes.set(id, nextSourceLineBytes.get(id) ?? 0);
      }
      fileExists = true;
      fileSize = nextOffset;
      liveBytes = nextLiveBytes;
      needsCompaction = false;
      hasTruncatedTail = false;
    } catch {
      // Corrupt or unreadable legacy cache: start fresh rather than failing reads.
      return;
    } finally {
      await legacyHandle.close().catch(() => undefined);
      if (outHandle !== null) {
        await outHandle.close().catch(() => undefined);
      }
      if (!migrated) {
        await NodeFSP.rm(tmpPath, { force: true }).catch(() => undefined);
      } else {
        // Best-effort cleanup of the migrated legacy file so we don't keep a
        // duplicate 55+ MiB cache file on disk.
        await NodeFSP.unlink(legacyJsonPath).catch(() => undefined);
      }
    }
  };

  const ensureLoaded = async (): Promise<void> => {
    if (loaded) return;
    try {
      const foundNdjson = await indexNdjsonFile();
      if (!foundNdjson) {
        await migrateLegacyJson();
      }
    } catch {
      resetInMemoryState();
    }
    loaded = true;
  };

  const getReadHandle = async (): Promise<NodeFSP.FileHandle | null> => {
    if (readHandle !== null) return readHandle;
    if (!fileExists) return null;
    try {
      readHandle = await NodeFSP.open(ndjsonPath, "r");
      return readHandle;
    } catch {
      return null;
    }
  };

  const readIndexedEntry = async (
    filePath: string,
    allowReindex: boolean,
  ): Promise<CachedFile | null> => {
    const entry = index.get(filePath);
    if (entry === undefined) return null;

    const handle = await getReadHandle();
    if (handle === null) return null;

    try {
      const buf = Buffer.allocUnsafe(entry.payloadLength);
      let totalRead = 0;
      while (totalRead < entry.payloadLength) {
        const { bytesRead } = await handle.read(
          buf,
          totalRead,
          entry.payloadLength - totalRead,
          entry.payloadOffset + totalRead,
        );
        if (bytesRead === 0) break;
        totalRead += bytesRead;
      }
      if (totalRead === entry.payloadLength) {
        const decoded = decodeScanCacheFilePayload(entry, buf.toString("utf8"));
        if (decoded !== null) return decoded;
      }
    } catch {
      // Fall through to reindex/evict.
    }

    // Another instance may have compacted the cache file underneath us; try
    // re-indexing once before invalidating this entry.
    if (allowReindex) {
      await indexNdjsonFile().catch(() => undefined);
      return await readIndexedEntry(filePath, false);
    }

    const existing = index.get(filePath);
    if (existing !== undefined) {
      liveBytes -= existing.lineLength + 1;
      index.delete(filePath);
      needsCompaction = true;
    }
    return null;
  };

  const shouldCompact = (): boolean => {
    if (!fileExists) return false;
    if (needsCompaction || hasTruncatedTail) return true;
    const deadBytes = fileSize - liveBytes;
    return deadBytes >= COMPACT_MIN_DEAD_BYTES && fileSize > liveBytes * COMPACT_DEAD_RATIO;
  };

  const compactToDisk = async (): Promise<void> => {
    await closeReadHandle();
    await NodeFSP.mkdir(NodePath.dirname(ndjsonPath), { recursive: true });

    const tmpPath = makeTempPath(ndjsonPath);
    let oldHandle: NodeFSP.FileHandle | null = null;
    let outHandle: NodeFSP.FileHandle | null = null;
    let committed = false;

    const filesToWrite = new Map(stagedFiles);
    const sourcesToWrite = new Map(stagedSources);
    try {
      if (fileExists && index.size > 0) {
        oldHandle = await NodeFSP.open(ndjsonPath, "r").catch(() => null);
      }
      outHandle = await NodeFSP.open(tmpPath, "w");

      let nextOffset = 0;
      let nextLiveBytes = 0;
      const nextIndex = new Map<string, IndexedFileEntry>();
      const nextSourceLineBytes = new Map<string, number>();

      const writeBuf = async (buf: Buffer): Promise<number> => {
        const offset = nextOffset;
        await outHandle!.write(buf, 0, buf.length, offset);
        nextOffset += buf.length;
        return offset;
      };

      const headerBuf = Buffer.from(`${encodeScanCacheHeaderLine()}\n`, "utf8");
      await writeBuf(headerBuf);
      nextLiveBytes += headerBuf.length;

      for (const [id, source] of sources) {
        const sourceBuf = Buffer.from(`${encodeScanCacheSourceLine(id, source)}\n`, "utf8");
        await writeBuf(sourceBuf);
        nextSourceLineBytes.set(id, sourceBuf.length);
        nextLiveBytes += sourceBuf.length;
      }

      // Raw-copy untouched live lines directly from the old cache file without
      // parsing or re-encoding their record payloads.
      let copyBuf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
      if (oldHandle !== null) {
        for (const [filePath, entry] of index) {
          if (filesToWrite.has(filePath)) continue;
          const totalBytes = entry.lineLength + 1; // include trailing '\n'
          if (copyBuf.length < totalBytes) {
            copyBuf = Buffer.allocUnsafe(totalBytes);
          }
          let copied = 0;
          while (copied < totalBytes) {
            const { bytesRead } = await oldHandle.read(
              copyBuf,
              copied,
              totalBytes - copied,
              entry.lineOffset + copied,
            );
            if (bytesRead === 0) break;
            copied += bytesRead;
          }
          if (copied !== totalBytes || copyBuf[entry.lineLength] !== 0x0a) {
            // Skip unreadable entry so it cold-parses on next access.
            continue;
          }
          const newLineOffset = await writeBuf(copyBuf.subarray(0, totalBytes));
          const tabDelta = entry.payloadOffset - entry.lineOffset;
          nextIndex.set(filePath, {
            ...entry,
            lineOffset: newLineOffset,
            payloadOffset: newLineOffset + tabDelta,
          });
          nextLiveBytes += totalBytes;
        }
      }

      // Encode and write newly updated/added files one at a time.
      for (const [filePath, entry] of filesToWrite) {
        const encoded = encodeScanCacheFileLine(filePath, entry);
        const lineBuf = Buffer.from(`${encoded.line}\n`, "utf8");
        const newLineOffset = await writeBuf(lineBuf);
        nextIndex.set(filePath, {
          ...encoded.meta,
          lineOffset: newLineOffset,
          lineLength: encoded.lineByteLength,
          payloadOffset: newLineOffset + encoded.tabByteOffset + 1,
          payloadLength: encoded.lineByteLength - (encoded.tabByteOffset + 1),
        });
        nextLiveBytes += lineBuf.length;
      }

      await outHandle.close();
      outHandle = null;
      if (oldHandle !== null) {
        await oldHandle.close().catch(() => undefined);
        oldHandle = null;
      }

      await NodeFSP.rename(tmpPath, ndjsonPath);
      committed = true;

      index = nextIndex;
      sourceLineBytes.clear();
      for (const [id, bytes] of nextSourceLineBytes) sourceLineBytes.set(id, bytes);
      fileExists = true;
      fileSize = nextOffset;
      liveBytes = nextLiveBytes;
      needsCompaction = false;
      hasTruncatedTail = false;
      for (const [filePath, entry] of filesToWrite) {
        if (stagedFiles.get(filePath) === entry) {
          stagedFiles.delete(filePath);
          stagedMeta.delete(filePath);
        }
      }
      for (const [id, source] of sourcesToWrite) {
        if (stagedSources.get(id) === source) {
          stagedSources.delete(id);
        }
      }
    } finally {
      if (oldHandle !== null) await oldHandle.close().catch(() => undefined);
      if (outHandle !== null) await outHandle.close().catch(() => undefined);
      if (!committed) await NodeFSP.rm(tmpPath, { force: true }).catch(() => undefined);
    }
  };

  const appendStagedToDisk = async (): Promise<void> => {
    await NodeFSP.mkdir(NodePath.dirname(ndjsonPath), { recursive: true });
    let appendHandle: NodeFSP.FileHandle;
    try {
      appendHandle = await NodeFSP.open(ndjsonPath, "a");
    } catch (error) {
      if (isEnoent(error)) {
        fileExists = false;
        await compactToDisk();
        return;
      }
      throw error;
    }

    try {
      const stat = await appendHandle.stat();
      let offset = stat.size;
      if (offset === 0) {
        // File was truncated externally; rewrite cleanly with a header.
        await appendHandle.close();
        fileExists = false;
        await compactToDisk();
        return;
      }

      const sourcesToWrite = new Map(stagedSources);
      const filesToWrite = new Map(stagedFiles);

      for (const [id, source] of sourcesToWrite) {
        const buf = Buffer.from(`${encodeScanCacheSourceLine(id, source)}\n`, "utf8");
        await appendHandle.write(buf);
        const prev = sourceLineBytes.get(id) ?? 0;
        liveBytes += buf.length - prev;
        sourceLineBytes.set(id, buf.length);
        offset += buf.length;
      }

      for (const [filePath, entry] of filesToWrite) {
        const encoded = encodeScanCacheFileLine(filePath, entry);
        const buf = Buffer.from(`${encoded.line}\n`, "utf8");
        await appendHandle.write(buf);
        const prev = index.get(filePath);
        if (prev !== undefined) liveBytes -= prev.lineLength + 1;
        index.set(filePath, {
          ...encoded.meta,
          lineOffset: offset,
          lineLength: encoded.lineByteLength,
          payloadOffset: offset + encoded.tabByteOffset + 1,
          payloadLength: encoded.lineByteLength - (encoded.tabByteOffset + 1),
        });
        liveBytes += buf.length;
        offset += buf.length;
      }

      fileSize = offset;
      for (const [filePath, entry] of filesToWrite) {
        if (stagedFiles.get(filePath) === entry) {
          stagedFiles.delete(filePath);
          stagedMeta.delete(filePath);
        }
      }
      for (const [id, source] of sourcesToWrite) {
        if (stagedSources.get(id) === source) {
          stagedSources.delete(id);
        }
      }
    } finally {
      await appendHandle.close().catch(() => undefined);
    }
  };

  return {
    ensureLoaded,
    isLoaded: () => loaded,
    indexedFileCount: () => {
      let count = index.size;
      for (const path of stagedMeta.keys()) {
        if (!index.has(path)) count += 1;
      }
      return count;
    },
    getMeta: (filePath) => stagedMeta.get(filePath) ?? index.get(filePath),
    getSource: (id) => sources.get(id),
    setSource: (id, source) => {
      sources.set(id, source);
      stagedSources.set(id, source);
    },
    hasRetainedHistory: (provider, dir, retentionCutoffMs, isWithinDirectory) => {
      for (const [filePath, meta] of stagedMeta) {
        if (
          meta.provider === provider &&
          meta.mtimeMs >= retentionCutoffMs &&
          meta.recordCount > 0 &&
          isWithinDirectory(filePath, dir)
        ) {
          return true;
        }
      }
      for (const [filePath, meta] of index) {
        if (stagedMeta.has(filePath)) continue;
        if (
          meta.provider === provider &&
          meta.mtimeMs >= retentionCutoffMs &&
          meta.recordCount > 0 &&
          isWithinDirectory(filePath, dir)
        ) {
          return true;
        }
      }
      return false;
    },
    listRetainedPaths: (provider, dir, minMtimeMs, livePaths, isWithinDirectory) => {
      const paths: string[] = [];
      for (const [filePath, meta] of stagedMeta) {
        if (
          meta.provider === provider &&
          meta.mtimeMs >= minMtimeMs &&
          !livePaths.has(filePath) &&
          isWithinDirectory(filePath, dir)
        ) {
          paths.push(filePath);
        }
      }
      for (const [filePath, meta] of index) {
        if (stagedMeta.has(filePath)) continue;
        if (
          meta.provider === provider &&
          meta.mtimeMs >= minMtimeMs &&
          !livePaths.has(filePath) &&
          isWithinDirectory(filePath, dir)
        ) {
          paths.push(filePath);
        }
      }
      return paths;
    },
    readEntry: async (filePath) => {
      const staged = stagedFiles.get(filePath);
      if (staged !== undefined) return staged;
      return await readIndexedEntry(filePath, true);
    },
    readRecords: async (filePath) => {
      const staged = stagedFiles.get(filePath);
      if (staged !== undefined) {
        return staged.tailRecords.length === 0
          ? staged.records
          : [...staged.records, ...staged.tailRecords];
      }
      const meta = index.get(filePath);
      if (meta === undefined) return null;
      if (meta.recordCount === 0) return [];
      const entry = await readIndexedEntry(filePath, true);
      if (entry === null) return null;
      return entry.tailRecords.length === 0
        ? entry.records
        : [...entry.records, ...entry.tailRecords];
    },
    stageFile: (filePath, entry) => {
      stagedFiles.set(filePath, entry);
      stagedMeta.set(filePath, computeCachedFileMeta(filePath, entry));
    },
    prune: (retentionCutoffMs) => {
      let removed = 0;
      for (const [filePath, meta] of stagedMeta) {
        if (meta.mtimeMs < retentionCutoffMs) {
          stagedMeta.delete(filePath);
          stagedFiles.delete(filePath);
          if (!index.has(filePath)) removed += 1;
        }
      }
      for (const [filePath, entry] of index) {
        if (entry.mtimeMs < retentionCutoffMs) {
          index.delete(filePath);
          liveBytes -= entry.lineLength + 1;
          removed += 1;
        }
      }
      if (removed > 0) needsCompaction = true;
      return removed;
    },
    flush: async ({ allowCompact = true } = {}) => {
      const hasStaged = stagedFiles.size > 0 || stagedSources.size > 0;
      if (!fileExists) {
        if (!hasStaged) return;
        await compactToDisk();
        return;
      }
      if (allowCompact && shouldCompact()) {
        await compactToDisk();
        return;
      }
      if (hasStaged && !hasTruncatedTail) {
        await appendStagedToDisk();
      }
    },
    releaseReadHandle: closeReadHandle,
    evict: async () => {
      await closeReadHandle();
      resetInMemoryState();
    },
    close: closeReadHandle,
  };
}
