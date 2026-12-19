import { describe, expect, it } from "@effect/vitest";

import {
  USAGE_SCAN_CACHE_NDJSON_VERSION,
  decodeScanCache,
  decodeScanCacheFilePayload,
  decodeScanCacheLineMeta,
  dedupeWithinFile,
  encodeScanCache,
  encodeScanCacheFileLine,
  encodeScanCacheHeaderLine,
  encodeScanCacheSourceLine,
  pruneScanCache,
  type CachedFile,
  type ScanCache,
} from "./usageScanCache.ts";
import type { UsageRecord } from "./usageTranscripts.ts";

function record(overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    provider: "claude",
    timestampMs: 1_786_000_000_000,
    model: "claude-fable-5",
    sessionId: "session-a",
    totals: {
      uncachedInputTokens: 2,
      cachedInputTokens: 1000,
      cacheCreationTokens: 10,
      outputTokens: 50,
      reasoningTokens: 0,
    },
    reportedCostUsd: null,
    dedupeKey: "msg_1:",
    ...overrides,
  };
}

function position(overrides: Partial<CachedFile["position"]> = {}): CachedFile["position"] {
  return {
    resumeOffset: 120,
    guardLength: 64,
    guardHash: 0xdeadbeef,
    codexState: null,
    ...overrides,
  };
}

function cacheWith(entries: readonly [string, number, readonly UsageRecord[]][]): ScanCache {
  const cache: ScanCache = new Map();
  for (const [path, mtimeMs, records] of entries) {
    cache.set(path, {
      size: records.length * 10,
      mtimeMs,
      provider: "claude",
      records,
      tailRecords: [],
      position: position(),
    });
  }
  return cache;
}

describe("scan cache round trip", () => {
  it("restores records unchanged", () => {
    const original = cacheWith([
      ["/a.jsonl", 100, [record(), record({ dedupeKey: "msg_2:", model: "claude-opus-5" })]],
      ["/b.jsonl", 200, [record({ sessionId: "session-b", reportedCostUsd: 1.5 })]],
    ]);
    original.set("/grok.jsonl", {
      size: 40,
      mtimeMs: 300,
      provider: "grok",
      records: [
        record({ provider: "grok", model: "grok-4.5-build", dedupeKey: "s:p:grok-4.5-build" }),
      ],
      tailRecords: [record({ provider: "grok", model: "grok-4.5-build", dedupeKey: null })],
      position: position({ resumeOffset: 30, guardLength: 30, guardHash: 123 }),
    });
    original.set("/codex.jsonl", {
      size: 80,
      mtimeMs: 400,
      provider: "codex",
      records: [record({ provider: "codex", model: "gpt-5.2-codex", dedupeKey: null })],
      tailRecords: [],
      position: position({
        codexState: {
          model: "gpt-5.2-codex",
          sessionId: "session-c",
          lastUsageSignature: '{"input_tokens":1}',
          sawSessionMeta: true,
          suppressingForkCopies: false,
          forkCopyAnchorMs: 0,
        },
      }),
    });

    const restored = decodeScanCache(JSON.parse(JSON.stringify(encodeScanCache(original))));

    expect(restored.size).toBe(4);
    expect(restored.get("/a.jsonl")).toEqual(original.get("/a.jsonl"));
    expect(restored.get("/b.jsonl")).toEqual(original.get("/b.jsonl"));
    expect(restored.get("/grok.jsonl")).toEqual(original.get("/grok.jsonl"));
    expect(restored.get("/codex.jsonl")).toEqual(original.get("/codex.jsonl"));
  });

  it("drops an entry whose persisted parse state is corrupt", () => {
    // Resuming with a bad reducer state would attach appended usage to the
    // wrong model or replay fork-copied history; that entry must cold parse.
    const encoded = encodeScanCache(cacheWith([["/a.jsonl", 100, [record()]]]));
    const poisoned = {
      ...encoded,
      files: {
        "/a.jsonl": { ...encoded.files["/a.jsonl"]!, cs: { model: 42 } },
      },
    };

    expect(decodeScanCache(JSON.parse(JSON.stringify(poisoned))).has("/a.jsonl")).toBe(false);
  });

  it("drops an entry whose guard length is outside the supported range", () => {
    // The guard length sizes a Buffer in the reader; a bogus value would make
    // every parse of that file fail and silently drop its usage.
    const encoded = encodeScanCache(cacheWith([["/a.jsonl", 100, [record()]]]));
    const poisoned = {
      ...encoded,
      files: { "/a.jsonl": { ...encoded.files["/a.jsonl"]!, gl: 1e20 } },
    };

    expect(decodeScanCache(JSON.parse(JSON.stringify(poisoned))).has("/a.jsonl")).toBe(false);
  });

  it("rejects a document from the previous cache version", () => {
    const encoded = encodeScanCache(cacheWith([["/a.jsonl", 100, [record()]]]));
    const previous = { ...encoded, version: 2 };

    expect(decodeScanCache(JSON.parse(JSON.stringify(previous))).size).toBe(0);
  });

  it("interns repeated model and session strings", () => {
    const encoded = encodeScanCache(
      cacheWith([["/a.jsonl", 100, [record(), record({ dedupeKey: "msg_2:" }), record()]]]),
    );

    expect(encoded.models).toEqual(["claude-fable-5"]);
    expect(encoded.sessions).toEqual(["session-a"]);
  });

  it("treats a corrupt or foreign document as an empty cache", () => {
    // A bad cache should cost one cold scan, never a broken page.
    expect(decodeScanCache(null).size).toBe(0);
    expect(decodeScanCache("nonsense").size).toBe(0);
    expect(decodeScanCache({ version: 999, models: [], sessions: [], files: {} }).size).toBe(0);
  });

  it("skips malformed file entries but keeps good ones", () => {
    const encoded = encodeScanCache(cacheWith([["/good.jsonl", 100, [record()]]]));
    const withJunk = {
      ...encoded,
      files: { ...encoded.files, "/bad.jsonl": { s: "nope", m: 1, p: "claude", r: [] } },
    };

    const restored = decodeScanCache(JSON.parse(JSON.stringify(withJunk)));
    expect([...restored.keys()]).toEqual(["/good.jsonl"]);
  });

  it("rejects the whole cache when an intern table holds a non-string", () => {
    // models: [1] would pass the undefined guard, put a number in a record's
    // model, and crash lookupRate at aggregate time.
    const encoded = encodeScanCache(cacheWith([["/a.jsonl", 100, [record()]]]));
    const poisoned = { ...encoded, models: [1] };

    expect(decodeScanCache(JSON.parse(JSON.stringify(poisoned))).size).toBe(0);
  });

  it("drops the whole entry when any row is corrupt, forcing a cold re-parse", () => {
    // Keeping the surviving rows under the original (size, mtime) would read
    // as a valid warm hit and the file would never be re-parsed.
    const encoded = encodeScanCache(
      cacheWith([["/a.jsonl", 100, [record(), record({ dedupeKey: "msg_2:" })]]]),
    );
    const rows = encoded.files["/a.jsonl"]!.r;
    const poisoned = {
      ...encoded,
      files: {
        "/a.jsonl": {
          ...encoded.files["/a.jsonl"]!,
          r: [rows[0]!, [...rows[1]!.slice(0, 3), "not-a-number", ...rows[1]!.slice(4)]],
        },
      },
    };

    const restored = decodeScanCache(JSON.parse(JSON.stringify(poisoned)));
    expect(restored.has("/a.jsonl")).toBe(false);
  });
});

describe("v4 NDJSON scan cache line codecs", () => {
  it("round-trips header, source, and file lines across all providers", () => {
    expect(decodeScanCacheLineMeta(encodeScanCacheHeaderLine())).toEqual({
      kind: "header",
      version: USAGE_SCAN_CACHE_NDJSON_VERSION,
    });
    expect(
      decodeScanCacheLineMeta(
        encodeScanCacheSourceLine("claude\0/home/u/.claude/projects", {
          dir: "/home/u/.claude/projects",
          volumeId: "dev:123",
        }),
      ),
    ).toEqual({
      kind: "source",
      id: "claude\0/home/u/.claude/projects",
      source: { dir: "/home/u/.claude/projects", volumeId: "dev:123" },
    });

    const entries: Array<[string, CachedFile]> = [
      [
        "/claude.jsonl",
        {
          size: 512,
          mtimeMs: 1_786_000_050_000,
          provider: "claude",
          records: [
            record({ timestampMs: 1_786_000_000_000, dedupeKey: "msg_1:req_1" }),
            record({
              timestampMs: 1_786_000_012_000,
              model: "claude-opus-5",
              dedupeKey: "msg_2:req_2",
            }),
          ],
          tailRecords: [record({ timestampMs: 1_786_000_020_000, dedupeKey: null })],
          position: position(),
        },
      ],
      [
        "/codex.jsonl",
        {
          size: 256,
          mtimeMs: 1_786_000_090_000,
          provider: "codex",
          records: [
            record({
              provider: "codex",
              model: "gpt-5.2-codex",
              timestampMs: 1_786_000_030_000,
              dedupeKey: null,
            }),
          ],
          tailRecords: [],
          position: position({
            codexState: {
              model: "gpt-5.2-codex",
              sessionId: "sess-1",
              lastUsageSignature: '{"input_tokens":10}',
              sawSessionMeta: true,
              suppressingForkCopies: false,
              forkCopyAnchorMs: 0,
            },
          }),
        },
      ],
      [
        "/grok/updates.jsonl",
        {
          size: 128,
          mtimeMs: 1_786_000_100_000,
          provider: "grok",
          records: [],
          tailRecords: [
            record({
              provider: "grok",
              model: "grok-4.5-build",
              timestampMs: 1_786_000_000_000.5,
              reportedCostUsd: 0.42,
              dedupeKey: "g:1",
            }),
          ],
          position: position({ resumeOffset: 0, guardLength: 0, guardHash: 0 }),
        },
      ],
      [
        "/empty.jsonl",
        {
          size: 10,
          mtimeMs: 1_786_000_110_000,
          provider: "claude",
          records: [],
          tailRecords: [],
          position: position({ resumeOffset: 10, guardLength: 10, guardHash: 7 }),
        },
      ],
    ];

    for (const [filePath, original] of entries) {
      const encoded = encodeScanCacheFileLine(filePath, original);
      const buf = Buffer.from(encoded.line, "utf8");
      expect(buf.byteLength).toBe(encoded.lineByteLength);
      expect(buf[encoded.tabByteOffset]).toBe(0x09);

      const metaStr = buf.subarray(0, encoded.tabByteOffset).toString("utf8");
      const payloadStr = buf.subarray(encoded.tabByteOffset + 1).toString("utf8");

      const decodedMeta = decodeScanCacheLineMeta(metaStr);
      expect(decodedMeta?.kind).toBe("file");
      if (decodedMeta?.kind !== "file") continue;
      expect(decodedMeta.meta).toEqual(encoded.meta);

      const decodedEntry = decodeScanCacheFilePayload(decodedMeta.meta, payloadStr);
      expect(decodedEntry).toEqual(original);
    }
  });

  it("rejects malformed metadata and payloads", () => {
    expect(decodeScanCacheLineMeta("not json")).toBeNull();
    expect(decodeScanCacheLineMeta('{"k":"h","v":3}')).toEqual({ kind: "header", version: 3 });
    // Inconsistent min/max vs recordCount
    expect(
      decodeScanCacheLineMeta(
        JSON.stringify({ k: "f", p: "/a", pr: "claude", s: 1, m: 1, n: 0, min: 10, max: 10 }),
      ),
    ).toBeNull();
    expect(
      decodeScanCacheLineMeta(
        JSON.stringify({ k: "f", p: "/a", pr: "claude", s: 1, m: 1, n: 2, min: 20, max: 10 }),
      ),
    ).toBeNull();

    const encoded = encodeScanCacheFileLine("/a.jsonl", {
      size: 10,
      mtimeMs: 100,
      provider: "claude",
      records: [record()],
      tailRecords: [],
      position: position(),
    });
    expect(decodeScanCacheFilePayload(encoded.meta, "{not valid json")).toBeNull();
    expect(decodeScanCacheFilePayload(encoded.meta, JSON.stringify({ o: "bad" }))).toBeNull();
  });
});

describe("pruneScanCache", () => {
  const retentionCutoffMs = 1000;

  it("drops entries older than retention", () => {
    const cache = cacheWith([["/old.jsonl", 500, [record()]]]);

    const removed = pruneScanCache(cache, retentionCutoffMs);

    expect(removed).toBe(1);
    expect(cache.size).toBe(0);
  });

  it("keeps entries whose file has disappeared", () => {
    const cache = cacheWith([["/gone.jsonl", 5000, [record()]]]);

    pruneScanCache(cache, retentionCutoffMs);

    expect(cache.size).toBe(1);
  });
});

describe("dedupeWithinFile", () => {
  it("keeps the first record per dedupe key", () => {
    const kept = dedupeWithinFile([
      record({ totals: { ...record().totals, outputTokens: 1 } }),
      record({ totals: { ...record().totals, outputTokens: 999 } }),
      record({ dedupeKey: "msg_2:" }),
    ]);

    expect(kept).toHaveLength(2);
    expect(kept[0]?.totals.outputTokens).toBe(1);
  });

  it("keeps every record that has no dedupe key", () => {
    expect(
      dedupeWithinFile([record({ dedupeKey: null }), record({ dedupeKey: null })]),
    ).toHaveLength(2);
  });
});
