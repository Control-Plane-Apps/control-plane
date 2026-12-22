// @effect-diagnostics nodeBuiltinImport:off - local SQLite storage codec.
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";

// Each row is independently replayable, even after retention removes its neighbours.
// Leave small and unusually large records in their original format.
const maxBytes = 16 * 1024 * 1024;

export function packQuietPayload(payload: object) {
  if (!("quietThread" in payload) || !payload.quietThread) return payload;
  const source = Buffer.from(JSON.stringify(payload.quietThread));
  if (source.length < 1024 || source.length > maxBytes) return payload;
  const zstdV1 = zstdCompressSync(source).toString("base64");
  if (zstdV1.length + 64 >= source.length) return payload;
  return { ...payload, quietThread: { zstdV1, bytes: source.length } };
}

export function expandQuietPayload(payload: unknown) {
  if (!payload || typeof payload !== "object" || !("quietThread" in payload)) return payload;
  const value = payload.quietThread;
  if (!value || typeof value !== "object" || !("zstdV1" in value)) return payload;
  if (typeof value.zstdV1 !== "string" || !("bytes" in value) ||
      typeof value.bytes !== "number" || !Number.isSafeInteger(value.bytes) ||
      value.bytes <= 0 || value.bytes > maxBytes) throw new Error("Invalid quiet snapshot");
  const bytes = zstdDecompressSync(Buffer.from(value.zstdV1, "base64"), { maxOutputLength: value.bytes });
  if (bytes.length !== value.bytes) throw new Error("Invalid quiet snapshot length");
  const quietThread: unknown = JSON.parse(bytes.toString());
  return { ...payload, quietThread };
}

// Count the original JSON including the ordinary metadata fields.
export const expandedPayloadBytes = `CASE WHEN event_type='thread.meta-updated'
  AND CASE WHEN json_valid(payload_json) THEN json_type(payload_json,'$.quietThread.zstdV1')='text' END
  THEN octet_length(payload_json)-octet_length(json_extract(payload_json,'$.quietThread'))
    +json_extract(payload_json,'$.quietThread.bytes')
  ELSE octet_length(payload_json) END`;
