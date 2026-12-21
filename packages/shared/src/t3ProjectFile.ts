import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import {
  type ProjectReadFileResult,
  ProjectReadFileError,
  CP_PROJECT_FILE_NAME,
  T3_PROJECT_FILE_NAME,
  T3ProjectFile,
  T3_PROJECT_FILE_SCHEMA_URL,
} from "@cp/contracts";

import { fromLenientJson } from "./schemaJson.ts";

/**
 * Codec between the raw `cp.json` or legacy `t3.json` file contents (lenient JSONC string) and the
 * decoded {@link T3ProjectFile}.
 */
export const T3ProjectFileFromJson = fromLenientJson(T3ProjectFile);

type ConfigRead = Pick<ProjectReadFileResult, "contents" | "truncated">;

type ConfigResult = ConfigRead | "unreadable" | null;

const isProjectReadFileError = Schema.is(ProjectReadFileError);

// Only a confirmed missing target permits fallback. A failed refresh can
// retain a previous value, so classify the failure before using cached data.
export function projectConfigRead(data: ConfigRead | null, error: unknown): ConfigResult {
  if (error == null) return data ?? "unreadable";
  if (isProjectReadFileError(error)) {
    if (error.targetMissing !== undefined) return error.targetMissing ? null : "unreadable";
    // Older servers serialize the native error as a nested Defect without its code.
    const native = error.cause instanceof Error ? error.cause.cause : null;
    if (
      error.operation === "realpath-target" &&
      native instanceof Error &&
      native.message.startsWith("ENOENT:")
    )
      return null;
  }
  return "unreadable";
}

/** Choose a single source before decoding so broken or truncated cp.json never revives legacy actions. */
export function resolveProjectConfig(preferred: ConfigResult, legacy: ConfigResult) {
  const data = preferred ?? legacy;
  return {
    fileName: preferred || !legacy ? CP_PROJECT_FILE_NAME : T3_PROJECT_FILE_NAME,
    hasConflict: Boolean(
      preferred && legacy && preferred !== "unreadable" && legacy !== "unreadable",
    ),
    file:
      data && data !== "unreadable" && !data.truncated ? parseT3ProjectFile(data.contents) : null,
  };
}

const decodeT3ProjectFile = Schema.decodeExit(T3ProjectFileFromJson);

/**
 * Decode raw `cp.json` or legacy `t3.json` contents, treating invalid or malformed files as
 * absent. Clients use this to read optional defaults (scripts, thread env
 * mode) without surfacing decode errors to the user.
 */
export function parseT3ProjectFile(contents: string): T3ProjectFile | null {
  const decoded = decodeT3ProjectFile(contents);
  return Exit.isSuccess(decoded) ? decoded.value : null;
}

/**
 * Build the publishable JSON Schema document for `cp.json` and `t3.json` (draft 2020-12).
 *
 * Served from the marketing site at {@link T3_PROJECT_FILE_SCHEMA_URL} so
 * editors get LSP support via a `$schema` reference.
 */
export function buildT3ProjectFileJsonSchema(): Record<string, unknown> {
  // Closed objects, as before effect rc.113 changed the generator default;
  // editors then flag unknown keys in t3.json.
  const document = Schema.toJsonSchemaDocument(T3ProjectFile, { onExcessProperty: "error" });
  const jsonSchema: Record<string, unknown> = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: T3_PROJECT_FILE_SCHEMA_URL,
    ...document.schema,
  };
  if (document.definitions && Object.keys(document.definitions).length > 0) {
    jsonSchema.$defs = document.definitions;
  }
  return jsonSchema;
}
