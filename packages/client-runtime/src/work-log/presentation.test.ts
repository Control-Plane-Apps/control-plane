import { describe, expect, it } from "vite-plus/test";

import { ThreadId } from "@t3tools/contracts";

import {
  commandDetailRepeatsCommand,
  extractCommandOutputText,
  isControlPlaneCoordinationCall,
  resolveViewedImageAsset,
  resolveWorkEntryToolPresentation,
  singleEntryUsesSummaryLabel,
  summarizeToolGroup,
  toolGroupAction,
  toolGroupSummaryKind,
  type WorkLogPresentationEntry,
  workEntryRowToolIcon,
  workEntryViewedImagePath,
  workEntryIndicatesToolFailure,
  workEntryDisplayIndicatesToolFailure,
  workEntryIndicatesToolSuccess,
} from "./presentation.js";

describe("workEntryIndicatesToolFailure", () => {
  const base = {
    id: "w1",
    createdAt: "2026-01-01T00:00:00.000Z",
    label: "Read",
  };

  it("is true for error tone", () => {
    expect(
      workEntryIndicatesToolFailure({
        ...base,
        tone: "error",
        detail: "nothing special",
      }),
    ).toBe(true);
  });

  it("is true when lifecycle says failed even if detail is empty", () => {
    expect(
      workEntryIndicatesToolFailure({
        ...base,
        tone: "tool",
        toolLifecycleStatus: "failed",
      }),
    ).toBe(true);
  });

  it("detects file-not-found style tool output with completed lifecycle", () => {
    expect(
      workEntryIndicatesToolFailure({
        ...base,
        tone: "tool",
        toolLifecycleStatus: "completed",
        detail: "File not found: C:\\foo\\nonexistent.ts",
      }),
    ).toBe(true);
  });

  it("detects glob no files and PowerShell command errors", () => {
    expect(
      workEntryIndicatesToolFailure({
        ...base,
        label: "Glob",
        tone: "tool",
        detail: "No files found",
      }),
    ).toBe(true);
    expect(
      workEntryIndicatesToolFailure({
        ...base,
        label: "Bash",
        tone: "tool",
        detail:
          "The term 'this_is_not_a_command' is not recognized as the name of a cmdlet, function, script file, or operable program.",
      }),
    ).toBe(true);
  });

  it("is false for successful completed tools", () => {
    expect(
      workEntryIndicatesToolFailure({
        ...base,
        tone: "tool",
        toolLifecycleStatus: "completed",
        detail: "Found 3 matching files",
      }),
    ).toBe(false);
  });

  it("does not treat error text in a command as rendered failure", () => {
    const entry = {
      label: "Ran command",
      tone: "tool",
      toolLifecycleStatus: "completed",
      command: 'rg "file not found"',
      detail: "Found 3 matches",
    } satisfies WorkLogPresentationEntry;

    expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(false);
    // Older activities can store output in this field, so that path stays separate.
    expect(workEntryIndicatesToolFailure(entry)).toBe(true);
    expect(workEntryDisplayIndicatesToolFailure({ ...entry, detail: "File not found" })).toBe(true);
  });

  it("treats successful tool rows as success candidates", () => {
    expect(
      workEntryIndicatesToolSuccess({
        ...base,
        tone: "tool",
        toolLifecycleStatus: "completed",
        detail: "ok",
      }),
    ).toBe(true);
    expect(
      workEntryIndicatesToolSuccess({
        ...base,
        tone: "tool",
        toolLifecycleStatus: "inProgress",
        detail: "…",
      }),
    ).toBe(false);
    expect(workEntryIndicatesToolSuccess({ ...base, tone: "thinking", detail: "…" })).toBe(false);
    expect(
      workEntryIndicatesToolSuccess({ ...base, tone: "tool", toolLifecycleStatus: "stopped" }),
    ).toBe(false);
  });

  it("does not run heuristics on non-tool info rows", () => {
    expect(
      workEntryIndicatesToolFailure({
        ...base,
        label: "Context compacted",
        tone: "info",
        detail: "File not found in conversation",
      }),
    ).toBe(false);
  });
});

describe("summarizeToolGroup", () => {
  it.each(["command", "file-read", "file-change"])(
    "keeps %s approvals out of tool execution counts",
    (requestKind) => {
      const approvals = [
        {
          label: "Approval requested",
          sourceActivityKind: "approval.requested",
          tone: "info",
          requestKind,
        },
        {
          label: "Approval resolved",
          sourceActivityKind: "approval.resolved",
          tone: "info",
          requestKind,
        },
        {
          label: "Provider approval response failed",
          sourceActivityKind: "provider.approval.respond.failed",
          tone: "error",
        },
      ] satisfies WorkLogPresentationEntry[];

      expect(
        summarizeToolGroup([
          ...approvals,
          { label: "Read", tone: "tool", itemType: "dynamic_tool_call" },
        ]),
      ).toBe("Received 3 updates and used 1 tool");
      expect(summarizeToolGroup(approvals)).toBe("Received 3 updates");
      expect(toolGroupSummaryKind(approvals)).toBe("update");
    },
  );

  it("deduplicates named sources ahead of ordinary actions", () => {
    const source = { key: "browser-use:chrome", name: "Chrome", kind: "integration" as const };
    expect(
      summarizeToolGroup([
        { label: "Open page", tone: "tool", toolSource: source },
        { label: "Inspect page", tone: "tool", toolSource: source },
        {
          label: "Ran command",
          tone: "tool",
          itemType: "command_execution",
          command: "git status",
        },
      ]),
    ).toBe("Used Chrome integration and ran 1 command");
  });

  it("omits the integration suffix for special browser and computer sources", () => {
    expect(
      summarizeToolGroup([
        {
          label: "Inspect page",
          tone: "tool",
          toolSource: { key: "browser-use", name: "Browser", kind: "browser" },
        },
        {
          label: "Click",
          tone: "tool",
          toolSource: { key: "computer-use", name: "Computer Use", kind: "computer" },
        },
      ]),
    ).toBe("Used Browser and Computer Use");
  });
});

describe("resolveWorkEntryToolPresentation", () => {
  it.each([
    "mcp__t3-code__preview_click",
    "mcp__t3_code__preview_click",
    "mcp__t3code__preview_click",
    "T3-code.preview_click",
    "t3-code · preview_click completed",
    "t3_code/preview_click",
    "mcp__cplane__preview_click",
    "CPlane.preview_click",
    "cplane · preview_click completed",
    "cplane/preview_click",
    "cplane_preview_click",
    "t3-code_preview_click",
    "preview_click",
  ])("recognizes browser tool names across providers: %s", (label) => {
    expect(resolveWorkEntryToolPresentation({ label })).toEqual({
      displayName: "Clicking in the preview browser",
      icon: "browser",
    });
  });

  it.each([
    ["cplane_preview_click", { displayName: "Clicked in the preview browser", icon: "browser" }],
    ["t3-code_preview_click", { displayName: "Clicked in the preview browser", icon: "browser" }],
    ["cplane_cp_thread_send", { displayName: "Messaged an agent", icon: "agent-messages" }],
  ])("recognizes OpenCode's %s tool title, which carries no server field", (tool, expected) => {
    expect(
      resolveWorkEntryToolPresentation({
        label: "MCP tool call",
        toolTitle: tool,
        toolLifecycleStatus: "completed",
        toolData: { tool, state: { status: "completed" } },
      }),
    ).toEqual(expected);
  });

  it("labels device tools with the device icon", () => {
    expect(
      resolveWorkEntryToolPresentation({
        label: "mcp__t3-code__device_open",
        toolLifecycleStatus: "completed",
      }),
    ).toEqual({ displayName: "Opened a device in the Device panel", icon: "device" });
    expect(resolveWorkEntryToolPresentation({ label: "t3-code · device_screenshot" })).toEqual({
      displayName: "Taking a screenshot of the device",
      icon: "device",
    });
  });

  it("uses structured MCP identity when the provider supplies a custom title", () => {
    expect(
      resolveWorkEntryToolPresentation({
        label: "Tool call complete",
        toolTitle: "Inspect the current page",
        toolData: { server: "t3-code", tool: "preview_snapshot", result: { title: "Example" } },
      }),
    ).toEqual({ displayName: "Taking a snapshot of the preview page", icon: "browser" });
  });

  it.each([
    ["inProgress", "Clicking in the preview browser"],
    ["completed", "Clicked in the preview browser"],
    ["failed", "Failed to click in the preview browser"],
    ["declined", "Declined to click in the preview browser"],
    ["stopped", "Stopped clicking in the preview browser"],
    ["unknown", "Clicking in the preview browser"],
  ])("describes the tool's own %s state", (toolLifecycleStatus, displayName) => {
    expect(
      resolveWorkEntryToolPresentation({
        label: "T3-code.preview_click",
        toolLifecycleStatus,
      }),
    ).toEqual({ displayName, icon: "browser" });
  });

  it("uses the summary's state only when the provider omitted a lifecycle status", () => {
    const entry = { label: "T3-code.preview_click" };
    expect(resolveWorkEntryToolPresentation(entry, "inProgress")?.displayName).toBe(
      "Clicking in the preview browser",
    );
    expect(resolveWorkEntryToolPresentation(entry, "completed")?.displayName).toBe(
      "Clicked in the preview browser",
    );
    expect(
      resolveWorkEntryToolPresentation({ ...entry, toolLifecycleStatus: "completed" }, "inProgress")
        ?.displayName,
    ).toBe("Clicked in the preview browser");
    expect(
      resolveWorkEntryToolPresentation({ ...entry, toolLifecycleStatus: "failed" }, "completed")
        ?.displayName,
    ).toBe("Failed to click in the preview browser");
  });

  it.each([
    ["preview_type", "Typing in the preview browser", "Typed in the preview browser"],
    [
      "preview_set_appearance",
      "Setting preview browser appearance",
      "Set preview browser appearance",
    ],
    [
      "preview_snapshot",
      "Taking a snapshot of the preview page",
      "Took a snapshot of the preview page",
    ],
    [
      "preview_recording_stop",
      "Stopping recording the preview browser",
      "Stopped recording the preview browser",
    ],
    ["t3_thread_read", "Reading a Control Plane thread", "Read a Control Plane thread"],
    ["t3_thread_send", "Messaging an agent", "Messaged an agent"],
    ["cp_thread_send", "Messaging an agent", "Messaged an agent"],
    ["cp_agent_list", "Listing agents", "Listed agents"],
    ["cp_agent_read", "Reading an agent", "Read an agent"],
    ["cp_schedule_list", "Listing schedules", "Listed schedules"],
    ["cp_schedule_create", "Creating a schedule", "Created a schedule"],
    ["cp_schedule_update", "Updating a schedule", "Updated a schedule"],
    ["cp_schedule_delete", "Deleting a schedule", "Deleted a schedule"],
    [
      "t3_worktree_handoff",
      "Handing off thread to a git worktree",
      "Handed off thread to a git worktree",
    ],
  ])("preserves verb forms and the rest of %s's label", (tool, running, completed) => {
    const entry = { label: `t3-code.${tool}` };
    expect(
      resolveWorkEntryToolPresentation({ ...entry, toolLifecycleStatus: "inProgress" })
        ?.displayName,
    ).toBe(running);
    expect(
      resolveWorkEntryToolPresentation({ ...entry, toolLifecycleStatus: "completed" })?.displayName,
    ).toBe(completed);
  });

  it.each(["mcp__cplane__cp_thread_send", "cplane.cp_thread_send", "t3-code.t3_thread_send"])(
    "labels %s with the peer thread title, never a thread id",
    (label) => {
      expect(
        resolveWorkEntryToolPresentation({
          label,
          toolLifecycleStatus: "completed",
          toolData: {
            rawInput: {
              threadTitle: "Coordinator",
              threadId: "5f13b410-5497-44d6-af9c-6bfad3804593",
            },
          },
        })?.displayName,
      ).toBe("Messaged Coordinator");
      expect(
        resolveWorkEntryToolPresentation({
          label,
          toolLifecycleStatus: "completed",
          toolData: { arguments: { threadId: "5f13b410-5497-44d6-af9c-6bfad3804593" } },
        }),
      ).toEqual({
        displayName: "Messaged an agent",
        icon: "agent-messages",
        linkThreadId: "5f13b410-5497-44d6-af9c-6bfad3804593",
      });
    },
  );

  describe("cp_thread_send link target", () => {
    const targetThreadId = "5f13b410-5497-44d6-af9c-6bfad3804593";
    const resultText = JSON.stringify({ threadId: targetThreadId, threadTitle: "Sales" });

    it.each([
      [
        "a Codex item",
        {
          server: "cplane",
          tool: "cp_thread_send",
          arguments: { threadTitle: "Sales" },
          result: { content: resultText },
        },
      ],
      [
        "an unslimmed MCP result",
        {
          toolName: "mcp__cplane__cp_thread_send",
          input: { threadTitle: "Sales" },
          result: { content: [{ type: "text", text: resultText }] },
        },
      ],
      [
        "structured content",
        {
          toolName: "mcp__cplane__cp_thread_send",
          input: { threadTitle: "Sales" },
          result: { structuredContent: { threadId: targetThreadId, threadTitle: "Sales" } },
        },
      ],
      [
        "a result the server cut to its first 84 characters",
        {
          toolName: "mcp__cplane__cp_thread_send",
          input: { threadTitle: "Sales" },
          result: {
            content: `{"threadId":"${targetThreadId}","threadTitle":"Quarterly vendor renewa…`,
          },
        },
      ],
    ])("reads the target from %s when the call named only a title", (_case, toolData) => {
      const presentation = resolveWorkEntryToolPresentation({
        label: "MCP tool call",
        toolLifecycleStatus: "completed",
        toolData,
      });
      expect(presentation).toMatchObject({ displayName: "Messaged Sales" });
      expect(presentation?.linkThreadId).toBe(ThreadId.make(targetThreadId));
    });

    it("prefers the result over a threadId argument", () => {
      expect(
        resolveWorkEntryToolPresentation({
          label: "mcp__cplane__cp_thread_send",
          toolLifecycleStatus: "completed",
          toolData: {
            input: { threadId: "thread-from-arguments" },
            result: { content: resultText },
          },
        })?.linkThreadId,
      ).toBe(targetThreadId);
    });

    it("has no link when neither the result nor the arguments name a thread", () => {
      const presentation = resolveWorkEntryToolPresentation({
        label: "mcp__cplane__cp_thread_send",
        toolLifecycleStatus: "failed",
        toolData: {
          input: { threadTitle: "Sales" },
          result: { content: "Thread not found: Sales" },
        },
      });
      expect(presentation).toEqual({
        displayName: "Failed to message Sales",
        icon: "agent-messages",
      });
    });
  });

  describe("agent tools", () => {
    const agentThreadId = "5f13b410-5497-44d6-af9c-6bfad3804593";
    const agentResult = (fields: Record<string, unknown>) => ({
      content: [{ type: "text", text: JSON.stringify({ threadId: agentThreadId, ...fields }) }],
    });

    it("names the started agent from its title and links it from the result", () => {
      const toolData = {
        toolName: "mcp__cplane__cp_agent_create",
        input: { title: "WAL drawbacks", message: "List three drawbacks of WAL mode." },
        result: agentResult({ title: "WAL drawbacks", runtimeMode: "full-access", created: true }),
      };
      expect(
        resolveWorkEntryToolPresentation({
          label: "MCP tool call",
          toolLifecycleStatus: "completed",
          toolData,
        }),
      ).toEqual({
        displayName: "Started WAL drawbacks",
        icon: "t3-code",
        linkThreadId: ThreadId.make(agentThreadId),
      });
      expect(
        resolveWorkEntryToolPresentation({
          label: "MCP tool call",
          toolLifecycleStatus: "inProgress",
          toolData: { toolName: toolData.toolName, input: toolData.input },
        }),
      ).toEqual({ displayName: "Starting WAL drawbacks", icon: "t3-code" });
    });

    it.each([
      ["a title", "Research", "Stopped Research"],
      ["an opaque id", agentThreadId, "Stopped an agent"],
    ])("names a stopped agent addressed by %s", (_case, agent, displayName) => {
      expect(
        resolveWorkEntryToolPresentation({
          label: "cplane.cp_agent_stop",
          toolLifecycleStatus: "completed",
          toolData: {
            arguments: { agent },
            result: agentResult({ stopped: true, archived: false }),
          },
        }),
      ).toEqual({
        displayName,
        icon: "t3-code",
        linkThreadId: ThreadId.make(agentThreadId),
      });
    });
  });

  it.each(["mcp__cplane__task_status", "mcp__t3_code__task_status"])(
    "brands %s with the product mark and falls back to the original tool label",
    (label) => {
      expect(
        resolveWorkEntryToolPresentation({
          label,
          toolTitle: "Check the child task",
        }),
      ).toEqual({ displayName: "Getting delegated task status", icon: "t3-code" });
    },
  );

  it.each([
    ["cplane", "cp_thread_send"],
    ["t3-code", "t3_thread_send"],
  ])("uses structured identity from the %s server for %s", (server, tool) => {
    expect(
      resolveWorkEntryToolPresentation({
        label: "MCP tool call",
        toolLifecycleStatus: "completed",
        toolData: { server, tool, arguments: { threadTitle: "Reviewer" } },
      }),
    ).toEqual({ displayName: "Messaged Reviewer", icon: "agent-messages" });
  });

  it("does not brand unknown tools or another server's matching tool name", () => {
    for (const label of [
      "mcp__github__preview_click",
      "t3-code.unknown_tool",
      "t3-code.toString",
      "cplane.unknown_tool",
      "Search files",
    ]) {
      expect(resolveWorkEntryToolPresentation({ label })).toBeNull();
    }
    expect(
      resolveWorkEntryToolPresentation({
        label: "preview_click",
        toolData: { server: "another-server", tool: "preview_click" },
      }),
    ).toBeNull();
  });
});

describe("browser group summaries", () => {
  const browserEntry: WorkLogPresentationEntry = {
    label: "MCP tool call",
    toolData: { server: "t3-code", tool: "preview_click" },
    itemType: "mcp_tool_call",
    toolLifecycleStatus: "completed",
    tone: "tool",
  };
  const commandEntry: WorkLogPresentationEntry = {
    label: "Ran command",
    command: "/bin/bash -lc 'vp test run'",
    itemType: "command_execution",
    toolLifecycleStatus: "completed",
    tone: "tool",
  };

  it.each([1, 18])("counts %s browser calls separately from generic tools", (count) => {
    const entries = Array.from({ length: count }, (_, index) => ({
      ...browserEntry,
      toolCallId: `browser-${index}`,
    }));
    // Icons board: "Used the browser", no count.
    expect(summarizeToolGroup(entries)).toBe("Used the browser");
    expect(toolGroupSummaryKind(entries)).toBe("browser");
  });

  it("combines command and browser counts in a single sentence", () => {
    const entries = [
      ...Array.from({ length: 4 }, () => commandEntry),
      ...Array.from({ length: 15 }, () => browserEntry),
    ];
    expect(summarizeToolGroup(entries)).toBe("Ran 4 commands and used the browser");
    expect(toolGroupSummaryKind(entries)).toBe("mixed");
  });

  it("preserves first-seen action ordering alongside non-browser tools", () => {
    expect(
      summarizeToolGroup([
        browserEntry,
        commandEntry,
        {
          ...browserEntry,
          toolData: { server: "t3-code", tool: "task_status" },
        },
      ]),
    ).toBe("Used the browser, ran 1 command, and used 1 tool");
  });

  it("recognizes Claude browser identity without treating script metadata as a shell command", () => {
    expect(
      summarizeToolGroup([
        {
          ...browserEntry,
          command: "node inspect-page.js",
          toolData: { toolName: "mcp__t3_code__preview_evaluate" },
        },
      ]),
    ).toBe("Used the browser");
  });

  it("keeps foreign tools and web searches out of the browser count", () => {
    expect(
      summarizeToolGroup([
        browserEntry,
        {
          ...browserEntry,
          label: "preview_click",
          toolData: { server: "another-server", tool: "preview_click" },
        },
        { label: "Search", tone: "tool", itemType: "web_search" },
      ]),
    ).toBe("Used the browser, used 1 tool, and searched the web");
  });

  it("keeps browser screenshots in the browser count while preserving their image path", () => {
    const entry = { ...browserEntry, viewedImagePath: "/workspace/page.png" };
    expect(summarizeToolGroup([entry])).toBe("Used the browser");
    expect(workEntryViewedImagePath(entry)).toBe("/workspace/page.png");
  });
});

describe("command work-log details", () => {
  it("extracts Claude result blocks and projected output", () => {
    expect(
      extractCommandOutputText({
        result: {
          content: [
            { type: "text", text: "first" },
            { type: "text", text: "second" },
          ],
        },
      }),
    ).toBe("first\nsecond");
    expect(extractCommandOutputText({ rawOutput: { content: "projected summary" } })).toBe(
      "projected summary",
    );
  });

  it("only removes a detail with the matching tool-name prefix", () => {
    expect(
      commandDetailRepeatsCommand({
        detail: "Bash: printf hello",
        command: "printf hello",
        rawCommand: null,
        toolName: "Bash",
        data: { toolName: "Bash", command: "printf hello" },
      }),
    ).toBe(true);
    expect(
      commandDetailRepeatsCommand({
        detail: "warning: printf hello",
        command: "printf hello",
        rawCommand: null,
        toolName: "Bash",
        data: { toolName: "Bash", command: "printf hello" },
      }),
    ).toBe(false);
  });

  it("treats an ingestion-truncated echo of a long command as a repeat", () => {
    const command = `git add -A && git commit -m "${"x".repeat(200)}"`;
    const truncated = `Bash: ${command}`.slice(0, 177) + "...";
    expect(
      commandDetailRepeatsCommand({
        detail: truncated,
        command,
        rawCommand: null,
        toolName: "Bash",
        data: { toolName: "Bash", command },
      }),
    ).toBe(true);
    expect(
      commandDetailRepeatsCommand({
        detail: "Bash: printf hello...",
        command: "printf goodbye",
        rawCommand: null,
        toolName: "Bash",
        data: { toolName: "Bash", command: "printf goodbye" },
      }),
    ).toBe(false);
  });

  it("treats ACP command echoes as synthetic even without a tool kind", () => {
    expect(
      commandDetailRepeatsCommand({
        detail: "pnpm test",
        command: "pnpm test",
        rawCommand: null,
        toolName: undefined,
        data: { toolCallId: "tool-1", command: "pnpm test" },
      }),
    ).toBe(true);
    expect(
      commandDetailRepeatsCommand({
        detail: "pnpm test",
        command: "pnpm test",
        rawCommand: null,
        toolName: undefined,
        data: { command: "pnpm test" },
      }),
    ).toBe(false);
  });
});

describe("workEntryViewedImagePath", () => {
  const entry = { label: "Read", tone: "tool" } as const;

  it("returns a single image path from supported read entries", () => {
    expect(
      workEntryViewedImagePath({ ...entry, requestKind: "file-read", detail: " assets/a.png " }),
    ).toBe("assets/a.png");
    expect(
      workEntryViewedImagePath({
        ...entry,
        itemType: "dynamic_tool_call",
        toolTitle: "Read file",
        detail: "C:\\workspace\\a.webp",
      }),
    ).toBe("C:\\workspace\\a.webp");
    expect(
      workEntryViewedImagePath({
        ...entry,
        itemType: "dynamic_tool_call",
        detail: 'Read: {"file_path":"truncated..."}',
        viewedImagePath: " /workspace/reference image.webp ",
      }),
    ).toBe("/workspace/reference image.webp");
  });

  it("rejects non-image, multi-line, and non-read details", () => {
    expect(
      workEntryViewedImagePath({ ...entry, itemType: "image_view", detail: "a.txt" }),
    ).toBeNull();
    expect(
      workEntryViewedImagePath({ ...entry, itemType: "image_view", detail: "a.png\nb.png" }),
    ).toBeNull();
    expect(workEntryViewedImagePath({ ...entry, detail: "a.png" })).toBeNull();
  });
});

describe("toolGroupAction", () => {
  it("groups legacy Claude image reads with other reads", () => {
    expect(
      toolGroupAction({
        label: "Tool call",
        tone: "tool",
        itemType: "dynamic_tool_call",
        viewedImagePath: "/workspace/reference.png",
      }),
    ).toBe("read");
  });
});

describe("resolveViewedImageAsset", () => {
  const threadId = ThreadId.make("thread-1");

  it("serves t3 attachment paths in place like any other host path", () => {
    const path = "/Users/demo/.t3/dev/attachments/11111111-1111-4111-8111-111111111111.png";
    expect(resolveViewedImageAsset(path, { threadId, workspaceRoot: "/workspace" })).toEqual({
      resource: { _tag: "media-file", threadId, path },
      alt: "11111111-1111-4111-8111-111111111111.png",
      srcFragment: "",
    });
  });

  it("normalizes workspace image sources", () => {
    expect(
      resolveViewedImageAsset("screens/logo.svg?v=2#mark", {
        threadId,
        workspaceRoot: "/workspace",
      }),
    ).toEqual({
      resource: {
        _tag: "media-file",
        threadId,
        path: "/workspace/screens/logo.svg",
      },
      alt: "logo.svg",
      srcFragment: "#mark",
    });
    expect(resolveViewedImageAsset("https://example.com/logo.png", { threadId })).toBeNull();
  });
});

describe("pull request tool presentation", () => {
  it.each([
    "mcp__t3-code__link_pull_request",
    "mcp__t3_code__link_pull_request",
    "T3-code · link_pull_request",
    "t3code/link_pull_request",
    "mcp__cplane__link_pull_request",
    "cplane · link_pull_request",
    "link_pull_request",
  ])("recognizes the native linking tool: %s", (label) => {
    const entry = { label, tone: "tool" as const, toolLifecycleStatus: "completed" };
    expect(resolveWorkEntryToolPresentation(entry)).toMatchObject({
      displayName: "Linked a pull request",
      icon: "pull-request",
    });
    expect(toolGroupAction(entry)).toBe("link-pr");
  });

  it.each([
    ["inProgress", "Linking PR #42"],
    ["completed", "Linked PR #42"],
    ["failed", "Failed to link PR #42"],
    ["declined", "Declined to link PR #42"],
    ["stopped", "Stopped linking PR #42"],
  ])("describes the target and %s status", (toolLifecycleStatus, displayName) => {
    expect(
      resolveWorkEntryToolPresentation({
        label: "MCP tool call",
        toolTitle: "Custom title",
        toolLifecycleStatus,
        toolData: {
          server: "t3-code",
          tool: "link_pull_request",
          arguments: { url: "https://github.com/acme/web/pull/42" },
        },
      })?.displayName,
    ).toBe(displayName);
  });

  it("recognizes unlink targets supplied as repository and number", () => {
    expect(
      resolveWorkEntryToolPresentation({
        label: "MCP tool call",
        toolLifecycleStatus: "completed",
        toolData: {
          toolName: "mcp__t3-code__unlink_pull_request",
          rawInput: { repository: "acme/web", number: 42 },
        },
      }),
    ).toMatchObject({ displayName: "Unlinked PR #42", icon: "pull-request", action: "unlink-pr" });
  });

  it("summarizes native PR work separately from ordinary tools and integration metadata", () => {
    const link: WorkLogPresentationEntry = {
      label: "T3-code · link_pull_request",
      tone: "tool",
      itemType: "mcp_tool_call",
      toolLifecycleStatus: "completed",
      toolSource: { key: "t3-code", name: "T3 Code", kind: "integration" },
    };
    const list: WorkLogPresentationEntry = {
      ...link,
      label: "T3-code · list_thread_pull_requests",
    };
    expect(summarizeToolGroup([link, link, list])).toBe(
      "Linked 2 pull requests and checked linked pull requests",
    );
    expect(summarizeToolGroup([{ ...link, label: "T3-code · unlink_pull_request" }])).toBe(
      "Unlinked 1 pull request",
    );
    expect(toolGroupSummaryKind([link, link, list])).toBe("pull-request");
    expect(summarizeToolGroup([list, list])).toBe("Checked linked pull requests 2 times");
    expect(
      resolveWorkEntryToolPresentation({ label: "mcp__another-server__link_pull_request" }),
    ).toBeNull();
  });
});

describe("device group summaries", () => {
  const deviceEntry = (tool: string): WorkLogPresentationEntry => ({
    label: "MCP tool call",
    toolData: { server: "t3-code", tool },
    itemType: "mcp_tool_call",
    toolLifecycleStatus: "completed",
    tone: "tool",
  });

  it.each(["device_list", "device_open", "device_screenshot", "device_close"])(
    "recognizes %s as device controls",
    (tool) => {
      const entry = deviceEntry(tool);
      expect(summarizeToolGroup([entry])).toBe("Used device controls 1 time");
      expect(toolGroupSummaryKind([entry])).toBe("device");
    },
  );

  it("summarizes device calls alongside shell commands", () => {
    expect(
      summarizeToolGroup([
        { label: "Ran command", itemType: "command_execution", command: "pwd", tone: "tool" },
        deviceEntry("device_list"),
        deviceEntry("device_open"),
      ]),
    ).toBe("Ran 1 command and used device controls 2 times");
  });

  it("recognizes Claude tool names and preserves screenshot previews", () => {
    const entry = {
      ...deviceEntry("device_screenshot"),
      toolData: { toolName: "mcp__t3_code__device_screenshot" },
      viewedImagePath: "/workspace/device.png",
    };
    expect(summarizeToolGroup([entry])).toBe("Used device controls 1 time");
    expect(workEntryViewedImagePath(entry)).toBe("/workspace/device.png");
  });

  it("does not classify another server's tools as T3 device controls", () => {
    expect(
      summarizeToolGroup([
        {
          ...deviceEntry("device_open"),
          toolData: { server: "another-server", tool: "device_open" },
        },
      ]),
    ).toBe("Used 1 tool");
  });
});

describe("Icons board row labels (screenshot pass 5)", () => {
  const threadId = "5f13b410-5497-44d6-af9c-6bfad3804593";

  it("names a peer messaged by id from the result's threadTitle, capitalised", () => {
    const toolData = {
      toolName: "mcp__cplane__cp_thread_send",
      input: { threadId },
      result: {
        content: [
          {
            type: "text",
            text: JSON.stringify({ threadId, threadTitle: "manager: ChatGPT look phase 2" }),
          },
        ],
      },
    };
    expect(
      resolveWorkEntryToolPresentation({
        label: "MCP tool call",
        toolLifecycleStatus: "completed",
        toolData,
      })?.displayName,
    ).toBe("Messaged manager: ChatGPT look phase 2");
    expect(
      resolveWorkEntryToolPresentation({
        label: "MCP tool call",
        toolLifecycleStatus: "inProgress",
        toolData,
      })?.displayName,
    ).toBe("Messaging manager: ChatGPT look phase 2");
  });

  it("reads a structured threadTitle and ignores a cut-off or opaque one", () => {
    const resolve = (result: unknown) =>
      resolveWorkEntryToolPresentation({
        label: "mcp__cplane__cp_thread_send",
        toolLifecycleStatus: "completed",
        toolData: { input: { threadId }, result },
      })?.displayName;
    expect(resolve({ structuredContent: { threadId, threadTitle: "Site" } })).toBe("Messaged Site");
    expect(
      resolve({ content: `{"threadId":"${threadId}","threadTitle":"Quarterly vendor renewa…` }),
    ).toBe("Messaged an agent");
    expect(resolve({ structuredContent: { threadId, threadTitle: threadId } })).toBe(
      "Messaged an agent",
    );
  });

  it("treats a Claude Grep call with a path as a code search, not an edit", () => {
    const grep: WorkLogPresentationEntry = {
      label: "Tool call",
      toolTitle: "Tool call",
      tone: "tool",
      itemType: "dynamic_tool_call",
      detail: 'Grep: {"pattern":"settings-row","path":"apps/web/src"}',
      changedFiles: ["apps/web/src"],
      toolData: { toolName: "Grep", input: { pattern: "settings-row", path: "apps/web/src" } },
    };
    expect(toolGroupAction(grep)).toBe("code-search");
    expect(toolGroupSummaryKind([grep])).toBe("code-search");
    expect(summarizeToolGroup([grep])).toBe("Searched code");
    expect(singleEntryUsesSummaryLabel(grep)).toBe(true);
  });

  it.each([
    'rg -n "settings-row" apps/web/src',
    "/bin/zsh -lc 'rg --files apps/web'",
    "grep -rn foo src",
    "git grep -n foo",
  ])("classifies %s as a code search before a command", (command) => {
    const entry: WorkLogPresentationEntry = {
      label: "Command run",
      tone: "tool",
      itemType: "command_execution",
      command,
    };
    expect(toolGroupAction(entry)).toBe("code-search");
    expect(summarizeToolGroup([entry])).toBe("Searched code");
  });

  it("keeps other commands as commands", () => {
    const entry: WorkLogPresentationEntry = {
      label: "Command run",
      tone: "tool",
      itemType: "command_execution",
      command: "pnpm test",
    };
    expect(toolGroupAction(entry)).toBe("command");
    expect(singleEntryUsesSummaryLabel(entry)).toBe(false);
  });

  it("uses the board's labels for edits, web searches and the browser", () => {
    const edit: WorkLogPresentationEntry = {
      label: "File change",
      tone: "tool",
      itemType: "file_change",
      changedFiles: ["a.ts", "b.ts"],
    };
    expect(summarizeToolGroup([edit])).toBe("Edited 2 files");
    expect(summarizeToolGroup([{ ...edit, changedFiles: ["a.ts"] }])).toBe("Edited 1 file");
    const web: WorkLogPresentationEntry = {
      label: "Web search",
      tone: "tool",
      itemType: "web_search",
    };
    expect(summarizeToolGroup([web, web])).toBe("Searched the web");
    expect(singleEntryUsesSummaryLabel(web)).toBe(true);
    const browser: WorkLogPresentationEntry = {
      label: "mcp__cplane__preview_snapshot",
      tone: "tool",
      itemType: "mcp_tool_call",
    };
    expect(summarizeToolGroup([browser, browser])).toBe("Used the browser");
  });

  it("labels gh pr create as opening a pull request and keeps link_pull_request as a link", () => {
    const open: WorkLogPresentationEntry = {
      label: "Command run",
      tone: "tool",
      itemType: "command_execution",
      command: 'gh pr create --title "Restyle settings" --body x',
    };
    expect(toolGroupAction(open)).toBe("open-pr");
    expect(summarizeToolGroup([open])).toBe("Opened a pull request");
    expect(singleEntryUsesSummaryLabel(open)).toBe(true);
    expect(
      resolveWorkEntryToolPresentation({
        label: "mcp__cplane__link_pull_request",
        toolLifecycleStatus: "completed",
        toolData: { input: { url: "https://github.com/o/r/pull/251" } },
      })?.displayName,
    ).toBe("Linked PR #251");
  });

  it("draws the browser glyph instead of a page favicon on browser rows", () => {
    const favicon = { _tag: "website", pageUrl: "http://localhost:5173/" } as const;
    expect(
      workEntryRowToolIcon({
        label: "mcp__cplane__preview_navigate",
        tone: "tool",
        itemType: "mcp_tool_call",
        toolIcon: favicon,
      }),
    ).toBeUndefined();
    expect(
      workEntryRowToolIcon({
        label: "Browser",
        tone: "tool",
        toolSurface: "browser",
        toolIcon: favicon,
      }),
    ).toBeUndefined();
    expect(workEntryRowToolIcon({ label: "Slack", tone: "tool", toolIcon: favicon })).toEqual(
      favicon,
    );
  });
});

describe("isControlPlaneCoordinationCall", () => {
  it("matches Control Plane coordination calls from every provider shape", () => {
    const yes = [
      { label: "x", toolData: { server: "cplane", tool: "cp_agent_message" } },
      { label: "x", toolData: { toolName: "mcp__cplane__cp_status_set" } },
      { label: "cplane · memory_record" },
      { label: "x", toolTitle: "cplane_cp_thread_send" },
      { label: "t3-code.t3_thread_read", itemType: "mcp_tool_call" },
    ];
    for (const entry of yes) expect(isControlPlaneCoordinationCall(entry)).toBe(true);
  });
  it("leaves hands-on tools, task proposals and other servers visible", () => {
    const no = [
      { label: "x", toolData: { server: "cplane", tool: "preview_click" } },
      { label: "x", toolData: { server: "cplane", tool: "link_pull_request" } },
      { label: "x", toolData: { server: "cplane", tool: "cp_task_propose" } },
      { label: "x", toolData: { server: "notes", tool: "memory_record" } },
      { label: "x", toolData: { server: "cplane", tool: "cp_progress_update" } },
      { label: "x", toolData: { server: "cplane", tool: "cp_assistant_ping" } },
      { label: "memory_record" },
      { label: "cplane · cp_agent_list", itemType: "command_execution" },
    ];
    for (const entry of no) expect(isControlPlaneCoordinationCall(entry)).toBe(false);
  });
});
