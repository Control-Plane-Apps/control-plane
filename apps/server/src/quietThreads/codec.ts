// @effect-diagnostics nodeBuiltinImport:off - local SQLite storage codec.
import * as NodeZlib from "node:zlib";

// Small and unusually large states stay in their original format.
export const minPackedBytes = 1024;
const maxBytes = 16 * 1024 * 1024;

/**
 * Store a coordinator state compressed under its own key. Every row expands
 * alone, so retention can remove its neighbours. Servers before 0.0.142 ignore
 * the unknown key and read the row as an ordinary metadata update.
 */
export function packQuietPayload(payload: object) {
  if (!("quietThread" in payload) || !payload.quietThread) return payload;
  const source = Buffer.from(JSON.stringify(payload.quietThread));
  if (source.length < minPackedBytes || source.length > maxBytes) return payload;
  const data = NodeZlib.zstdCompressSync(source).toString("base64");
  if (data.length >= source.length) return payload;
  const { quietThread: _, ...rest } = payload;
  return { ...rest, quietThreadZstd: { data, bytes: source.length } };
}

/** Restore the original payload. A damaged row becomes null, which no event schema accepts. */
export function expandQuietPayload(payload: unknown) {
  if (!payload || typeof payload !== "object" || !("quietThreadZstd" in payload)) return payload;
  const { quietThreadZstd: packed, ...rest } = payload;
  try {
    const { data, bytes } = packed as { data: string; bytes: number };
    const source = NodeZlib.zstdDecompressSync(Buffer.from(data, "base64"), {
      maxOutputLength: maxBytes,
    });
    if (source.length !== bytes) return null;
    const quietThread: unknown = JSON.parse(source.toString());
    return { ...rest, quietThread };
  } catch {
    return null;
  }
}

/** SQL: the row carries a coordinator state, in either format. */
export const hasQuietState = `coalesce(json_type(payload_json,'$.quietThread'),
  json_type(payload_json,'$.quietThreadZstd'))='object'`;

/** SQL: payload size once expanded. The packed key name is four bytes longer. */
export const expandedPayloadBytes = `CASE
  WHEN event_type<>'thread.meta-updated' OR NOT json_valid(payload_json) THEN octet_length(payload_json)
  ELSE octet_length(payload_json)+coalesce(json_extract(payload_json,'$.quietThreadZstd.bytes')
    -octet_length(json_extract(payload_json,'$.quietThreadZstd'))-4,0) END`;
