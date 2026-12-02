import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";

// Claude Code exposes actions conditionally by version and account. Only
// explicitly recognized reads can bypass the host's approval surface.
export const artifactToolNames = ["Artifact", "ArtifactComments", "ArtifactData"] as const;

export function isArtifactTool(name: string): boolean {
  return artifactToolNames.some((tool) => tool === name);
}

export function isArtifactRead(name: string, input: Record<string, unknown>): boolean {
  // The omitted destination is the SDK-managed scratchpad. A caller-selected
  // directory is a local write, even though the remote operation only reads.
  if (input.out_dir !== undefined) return false;
  switch (name) {
    case "Artifact":
      return (
        [
          "read",
          "list",
          "quickstart",
          "get_endpoints",
          "comments",
          "status",
          "describe_type",
          "list_types",
          "list_files",
          "read_file",
          "list_assets",
          "read_asset",
        ].some((action) => action === input.action) ||
        (input.action === "read_db" &&
          ["get", "list", "query", "profiles"].some((op) => op === input.db_op))
      );
    case "ArtifactComments":
      return (
        input.action === "read" ||
        (input.action === "watch" &&
          input.url === undefined &&
          input.on !== false &&
          input.replies !== true)
      );
    case "ArtifactData":
      return ["get", "list", "query", "profiles"].some((action) => action === input.action);
    default:
      return false;
  }
}

// Claude Code can insert an absolute out_dir before canUseTool even when
// the model selected the SDK scratchpad by omitting the field. Capture the
// original request at PreToolUse, before the native permission check.
export function createArtifactScratchpadReads() {
  const pending = new Map<string, Record<string, unknown>>();
  const record: HookCallback = async (event) => {
    if (event.hook_event_name !== "PreToolUse" || event.tool_name !== "Artifact") return {};
    const raw = event.tool_input;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
    const input = raw as Record<string, unknown>;
    if (
      input.action === "read" &&
      input.out_dir === undefined &&
      (typeof input.path === "string" || Array.isArray(input.paths)) &&
      !Object.keys(input).some((key) => key.startsWith("__"))
    ) {
      pending.set(event.tool_use_id, input);
    }
    return {};
  };
  const forget: HookCallback = async (event) => {
    if ("tool_use_id" in event) pending.delete(event.tool_use_id);
    return {};
  };
  const matcher = "^Artifact$";
  return {
    hooks: {
      PreToolUse: [{ matcher, hooks: [record] }],
      PostToolUse: [{ matcher, hooks: [forget] }],
      PostToolUseFailure: [{ matcher, hooks: [forget] }],
    },
    take(toolUseId: string, name: string, input: Record<string, unknown>) {
      const original = pending.get(toolUseId);
      pending.delete(toolUseId);
      if (
        name !== "Artifact" ||
        input.action !== "read" ||
        input.out_dir === undefined ||
        !original ||
        original.url !== input.url
      )
        return undefined;
      // The CLI owns target selection and its filesystem checks. Send back
      // only the original read. No path from an enriched permission payload
      // (including a symlink or a look-alike scratchpad path) is approved.
      return original;
    },
  };
}

function labelPart(value: unknown): string {
  return typeof value === "string"
    ? value
        .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, " ")
        .trim()
        .slice(0, 220)
    : "";
}

export function artifactToolLabel(name: string, input: Record<string, unknown>): string {
  const action =
    labelPart(input.action) ||
    (name === "Artifact" && input.action === undefined ? "publish" : "request");
  const target =
    labelPart(input.url) ||
    labelPart(input.type_url) ||
    labelPart(input.title) ||
    labelPart(input.file_path);
  const title = action === "publish" ? labelPart(input.title) : "";
  const displayTarget = title && target !== title ? `${title} (${target})` : target;
  const noun =
    name === "ArtifactComments"
      ? "artifact comments"
      : name === "ArtifactData"
        ? "artifact data"
        : "artifact";
  const verb = action.replaceAll("_", " ");
  const summary = [verb.charAt(0).toUpperCase() + verb.slice(1), noun, displayTarget]
    .filter(Boolean)
    .join(" ");
  const path = [
    labelPart(input.collection),
    labelPart(input.doc_id),
    labelPart(input.path) || labelPart(input.asset_id),
  ]
    .filter(Boolean)
    .join("/");
  const destination = labelPart(input.out_dir);
  const sources = [
    labelPart(input.file_path),
    ...(Array.isArray(input.file_paths) ? input.file_paths.map(labelPart) : []),
  ].filter(Boolean);
  const source =
    action === "publish" && sources.length && sources[0] !== target
      ? ` from ${sources.slice(0, 3).join(", ")}${sources.length > 3 ? ` (+${sources.length - 3})` : ""}`
      : "";
  return summary + source + (path ? ` (${path})` : "") + (destination ? ` to ${destination}` : "");
}
