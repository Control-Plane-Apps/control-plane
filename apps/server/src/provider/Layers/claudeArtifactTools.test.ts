import { describe, expect, it } from "vite-plus/test";
import {
  artifactToolLabel,
  createArtifactScratchpadReads,
  isArtifactRead,
} from "./claudeArtifactTools.ts";

describe("Claude artifact tool schemas", () => {
  for (const [tool, reads, writes] of [
    [
      "Artifact",
      [
        "list",
        "read",
        "get_endpoints",
        "quickstart",
        "comments",
        "status",
        "describe_type",
        "list_types",
        "list_files",
        "read_file",
        "list_assets",
        "read_asset",
      ],
      [
        "publish",
        "delete",
        "share",
        "pin",
        "unpin",
        "open",
        "call_endpoint",
        "run_script",
        "room_send",
        "delete_asset",
        "upload_asset",
        "copy_from",
        "reply",
        "resolve",
        "watch",
        "unwatch",
        "resume_replies",
        "write_db",
        "verify",
        "preview",
      ],
    ],
    ["ArtifactComments", ["read"], ["reply", "resolve"]],
    [
      "ArtifactData",
      ["get", "list", "query", "profiles"],
      ["set", "update", "str_replace", "delete", "batch"],
    ],
  ] as const) {
    it(`only permits known reads from ${tool}`, () => {
      for (const action of reads) expect(isArtifactRead(tool, { action })).toBe(true);
      for (const action of [...writes, undefined, null, "future_action"])
        expect(isArtifactRead(tool, { action })).toBe(false);
    });
  }

  it("distinguishes listing watches from changing them", () => {
    expect(isArtifactRead("ArtifactComments", { action: "watch" })).toBe(true);
    for (const fields of [{ url: "example" }, { on: false }, { replies: true }]) {
      expect(isArtifactRead("ArtifactComments", { action: "watch", ...fields })).toBe(false);
    }
  });

  it("treats an explicit save destination as a write", () => {
    for (const [tool, action] of [
      ["Artifact", "read"],
      ["ArtifactData", "get"],
    ] as const) {
      expect(isArtifactRead(tool, { action, out_dir: "../exports" })).toBe(false);
    }
    expect(isArtifactRead("Artifact", { action: "read_db", db_op: "list" })).toBe(true);
    expect(isArtifactRead("Artifact", { action: "read_db", db_op: "unknown" })).toBe(false);
  });

  it("restores only the original default-destination read for its own invocation", async () => {
    const reads = createArtifactScratchpadReads();
    const record = reads.hooks.PreToolUse[0]!.hooks[0]!;
    const original = { action: "read", url: "link", path: "index.html" };
    const event = {
      hook_event_name: "PreToolUse" as const,
      session_id: "session",
      transcript_path: "/tmp/test",
      cwd: "/test",
      tool_name: "Artifact",
      tool_use_id: "root",
      tool_input: original,
    };
    const callbacks = { signal: new AbortController().signal };
    await record(event, "root", callbacks);
    const enriched = {
      ...original,
      out_dir: "/somewhere/else/scratchpad/../",
      __artifactAssetTargetPin: { defaultDir: true },
    };
    expect(reads.take("other", "Artifact", enriched)).toBeUndefined();
    expect(reads.take("root", "Artifact", enriched)).toEqual(original);
    expect(reads.take("root", "Artifact", enriched)).toBeUndefined();
    await record({ ...event, tool_use_id: "child", tool_input: enriched }, "child", callbacks);
    expect(reads.take("child", "Artifact", enriched)).toBeUndefined();
    await record(
      { ...event, tool_input: { ...original, __artifactAssetTargetPin: { defaultDir: true } } },
      "root",
      callbacks,
    );
    expect(reads.take("root", "Artifact", enriched)).toBeUndefined();
  });

  it("names the target without exposing contents", () => {
    expect(
      artifactToolLabel("Artifact", {
        title: "Dashboard",
        file_path: "index.html",
        description: "private",
      }),
    ).toBe("Publish artifact Dashboard from index.html");
    expect(
      artifactToolLabel("ArtifactData", {
        action: "delete",
        url: "link",
        collection: "cards",
        doc_id: "one",
        data: { value: "private" },
      }),
    ).toBe("Delete artifact data link (cards/one)");
  });
});
