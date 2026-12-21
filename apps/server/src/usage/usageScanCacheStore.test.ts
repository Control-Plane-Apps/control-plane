// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";

import { encodeScanCache, type CachedFile, type ScanCache } from "./usageScanCache.ts";
import { createUsageScanCacheStore } from "./usageScanCacheStore.ts";
import type { UsageRecord } from "./usageTranscripts.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cp-usage-store-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await NodeFSP.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function makeRecord(overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    provider: "claude",
    timestampMs: 1_786_000_000_000,
    model: "claude-fable-5",
    sessionId: "session-a",
    totals: {
      uncachedInputTokens: 10,
      cachedInputTokens: 100,
      cacheCreationTokens: 5,
      outputTokens: 40,
      reasoningTokens: 0,
    },
    reportedCostUsd: null,
    dedupeKey: "msg_1:req_1",
    ...overrides,
  };
}

function makeEntry(overrides: Partial<CachedFile> = {}): CachedFile {
  return {
    size: 200,
    mtimeMs: 1_786_000_050_000,
    provider: "claude",
    records: [makeRecord()],
    tailRecords: [],
    position: {
      resumeOffset: 180,
      guardLength: 64,
      guardHash: 0x12345678,
      codexState: null,
    },
    ...overrides,
  };
}

describe("usageScanCacheStore", () => {
  it("appends only changed entries on dirty flush and reloads across restarts", async () => {
    const dir = await makeTempDir();
    const ndjsonPath = NodePath.join(dir, "usage-scan-cache.ndjson");
    const legacyJsonPath = NodePath.join(dir, "usage-scan-cache.json");

    const store = createUsageScanCacheStore({ ndjsonPath, legacyJsonPath });
    await store.ensureLoaded();
    store.setSource("claude\0/home/u/.claude/projects", {
      dir: "/home/u/.claude/projects",
      volumeId: "vol-1",
    });
    const entryA = makeEntry({ size: 200, mtimeMs: 1_786_000_010_000 });
    const entryB = makeEntry({
      size: 300,
      mtimeMs: 1_786_000_020_000,
      records: [makeRecord({ sessionId: "session-b", dedupeKey: "msg_b:req_b" })],
    });
    store.stageFile("/home/u/.claude/projects/a.jsonl", entryA);
    store.stageFile("/home/u/.claude/projects/b.jsonl", entryB);
    await store.flush();

    const firstStat = await NodeFSP.stat(ndjsonPath);
    const firstRaw = await NodeFSP.readFile(ndjsonPath, "utf8");
    const firstLines = firstRaw.trimEnd().split("\n");
    expect(firstLines).toHaveLength(4); // header + 1 source + 2 files

    // Update only one file: flush should append a single delta line rather than
    // rewriting the whole file.
    const updatedB = makeEntry({
      size: 420,
      mtimeMs: 1_786_000_090_000,
      records: [
        makeRecord({ sessionId: "session-b", dedupeKey: "msg_b:req_b" }),
        makeRecord({
          sessionId: "session-b",
          timestampMs: 1_786_000_080_000,
          dedupeKey: "msg_b2:req_b2",
        }),
      ],
    });
    store.stageFile("/home/u/.claude/projects/b.jsonl", updatedB);
    await store.flush();

    const secondRaw = await NodeFSP.readFile(ndjsonPath, "utf8");
    expect(secondRaw.startsWith(firstRaw)).toBe(true);
    expect(secondRaw.length).toBeGreaterThan(firstStat.size);
    expect(secondRaw.trimEnd().split("\n")).toHaveLength(5);

    await store.close();

    // Fresh store instance indexes from disk and reads the latest version of b.jsonl.
    const reloaded = createUsageScanCacheStore({ ndjsonPath, legacyJsonPath });
    await reloaded.ensureLoaded();
    expect(reloaded.indexedFileCount()).toBe(2);
    expect(reloaded.getSource("claude\0/home/u/.claude/projects")).toEqual({
      dir: "/home/u/.claude/projects",
      volumeId: "vol-1",
    });
    expect(await reloaded.readEntry("/home/u/.claude/projects/a.jsonl")).toEqual(entryA);
    expect(await reloaded.readEntry("/home/u/.claude/projects/b.jsonl")).toEqual(updatedB);
    await reloaded.close();
  });

  it("compacts raw bytes after pruning and shrinks the file on disk", async () => {
    const dir = await makeTempDir();
    const ndjsonPath = NodePath.join(dir, "usage-scan-cache.ndjson");
    const legacyJsonPath = NodePath.join(dir, "usage-scan-cache.json");

    const store = createUsageScanCacheStore({ ndjsonPath, legacyJsonPath });
    await store.ensureLoaded();
    const oldEntry = makeEntry({ mtimeMs: 1_000 });
    const freshEntry = makeEntry({
      mtimeMs: 5_000,
      records: [makeRecord({ timestampMs: 4_500, dedupeKey: "fresh:1" })],
    });
    store.stageFile("/old.jsonl", oldEntry);
    store.stageFile("/fresh.jsonl", freshEntry);
    await store.flush();

    const beforeBytes = (await NodeFSP.stat(ndjsonPath)).size;
    expect(store.prune(2_000)).toBe(1);
    await store.flush();

    const afterBytes = (await NodeFSP.stat(ndjsonPath)).size;
    expect(afterBytes).toBeLessThan(beforeBytes);
    expect(store.getMeta("/old.jsonl")).toBeUndefined();
    expect(await store.readEntry("/fresh.jsonl")).toEqual(freshEntry);
    await store.close();
  });

  it("recovers cleanly from a truncated trailing NDJSON line", async () => {
    const dir = await makeTempDir();
    const ndjsonPath = NodePath.join(dir, "usage-scan-cache.ndjson");
    const legacyJsonPath = NodePath.join(dir, "usage-scan-cache.json");

    const store = createUsageScanCacheStore({ ndjsonPath, legacyJsonPath });
    await store.ensureLoaded();
    const entryA = makeEntry({ mtimeMs: 1_786_000_010_000 });
    store.stageFile("/a.jsonl", entryA);
    await store.flush();
    await store.close();

    // Simulate a crash mid-append leaving a partial line without trailing newline.
    await NodeFSP.appendFile(ndjsonPath, '{"k":"f","p":"/corrupt.jsonl","pr":"clau', "utf8");

    const recovered = createUsageScanCacheStore({ ndjsonPath, legacyJsonPath });
    await recovered.ensureLoaded();
    expect(recovered.indexedFileCount()).toBe(1);
    expect(await recovered.readEntry("/a.jsonl")).toEqual(entryA);

    // Next flush compacts away the partial tail cleanly instead of appending onto it.
    const entryB = makeEntry({
      mtimeMs: 1_786_000_020_000,
      records: [makeRecord({ dedupeKey: "msg_b:1" })],
    });
    recovered.stageFile("/b.jsonl", entryB);
    await recovered.flush();
    await recovered.close();

    const verified = createUsageScanCacheStore({ ndjsonPath, legacyJsonPath });
    await verified.ensureLoaded();
    expect(verified.indexedFileCount()).toBe(2);
    expect(await verified.readEntry("/a.jsonl")).toEqual(entryA);
    expect(await verified.readEntry("/b.jsonl")).toEqual(entryB);
    await verified.close();
  });

  it("stream-migrates a legacy v3 usage-scan-cache.json file and removes it", async () => {
    const dir = await makeTempDir();
    const ndjsonPath = NodePath.join(dir, "usage-scan-cache.ndjson");
    const legacyJsonPath = NodePath.join(dir, "usage-scan-cache.json");

    const legacyCache: ScanCache = new Map([
      ["/claude/a.jsonl", makeEntry({ mtimeMs: 1_786_000_010_000 })],
      [
        "/codex/b.jsonl",
        makeEntry({
          provider: "codex",
          mtimeMs: 1_786_000_020_000,
          records: [makeRecord({ provider: "codex", model: "gpt-5.2-codex", dedupeKey: null })],
          position: {
            resumeOffset: 90,
            guardLength: 64,
            guardHash: 42,
            codexState: {
              model: "gpt-5.2-codex",
              sessionId: "sess-codex",
              lastUsageSignature: '{"input_tokens":5}',
              sawSessionMeta: true,
              suppressingForkCopies: false,
              forkCopyAnchorMs: 0,
            },
          },
        }),
      ],
    ]);
    const legacyDoc = {
      ...encodeScanCache(legacyCache),
      sources: {
        "claude\0/claude": { dir: "/claude", volumeId: "vol-claude" },
      },
    };
    await NodeFSP.writeFile(legacyJsonPath, JSON.stringify(legacyDoc), "utf8");

    const store = createUsageScanCacheStore({ ndjsonPath, legacyJsonPath });
    await store.ensureLoaded();

    expect(store.indexedFileCount()).toBe(2);
    expect(store.getSource("claude\0/claude")).toEqual({ dir: "/claude", volumeId: "vol-claude" });
    expect(await store.readEntry("/claude/a.jsonl")).toEqual(legacyCache.get("/claude/a.jsonl"));
    expect(await store.readEntry("/codex/b.jsonl")).toEqual(legacyCache.get("/codex/b.jsonl"));

    // Legacy file was cleaned up and v4 NDJSON file exists on disk.
    await expect(NodeFSP.stat(ndjsonPath)).resolves.toBeDefined();
    await expect(NodeFSP.stat(legacyJsonPath)).rejects.toMatchObject({ code: "ENOENT" });
    await store.close();
  });

  it("migrates legacy v3 JSON even when files appear before models/sessions", async () => {
    const dir = await makeTempDir();
    const ndjsonPath = NodePath.join(dir, "usage-scan-cache.ndjson");
    const legacyJsonPath = NodePath.join(dir, "usage-scan-cache.json");

    const legacyCache: ScanCache = new Map([["/a.jsonl", makeEntry()]]);
    const encoded = encodeScanCache(legacyCache);
    // Deliberately put `files` before `models` and `sessions` to exercise fallback.
    const reordered = {
      version: encoded.version,
      files: encoded.files,
      models: encoded.models,
      sessions: encoded.sessions,
      sources: { "claude\0/": { dir: "/", volumeId: "vol-root" } },
    };
    await NodeFSP.writeFile(legacyJsonPath, JSON.stringify(reordered), "utf8");

    const store = createUsageScanCacheStore({ ndjsonPath, legacyJsonPath });
    await store.ensureLoaded();
    expect(store.indexedFileCount()).toBe(1);
    expect(await store.readEntry("/a.jsonl")).toEqual(legacyCache.get("/a.jsonl"));
    expect(store.getSource("claude\0/")).toEqual({ dir: "/", volumeId: "vol-root" });
    await store.close();
  });

  it("evicts all in-memory index state and reloads cleanly on demand", async () => {
    const dir = await makeTempDir();
    const ndjsonPath = NodePath.join(dir, "usage-scan-cache.ndjson");
    const legacyJsonPath = NodePath.join(dir, "usage-scan-cache.json");

    const store = createUsageScanCacheStore({ ndjsonPath, legacyJsonPath });
    await store.ensureLoaded();
    const entry = makeEntry();
    store.stageFile("/a.jsonl", entry);
    await store.flush();
    expect(store.isLoaded()).toBe(true);
    expect(store.indexedFileCount()).toBe(1);

    await store.evict();
    expect(store.isLoaded()).toBe(false);
    expect(store.indexedFileCount()).toBe(0);
    expect(store.getMeta("/a.jsonl")).toBeUndefined();

    await store.ensureLoaded();
    expect(store.isLoaded()).toBe(true);
    expect(store.indexedFileCount()).toBe(1);
    expect(await store.readEntry("/a.jsonl")).toEqual(entry);
    await store.close();
  });
});
