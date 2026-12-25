import { describe, expect, it } from "vite-plus/test";
import type { OrchestrationThreadActivity, OrchestrationThreadDetailSnapshot } from "@cp/contracts";
import {
  hasCheckpointedEdit,
  markActivitiesProjected,
  projectActivityPayload,
  projectThreadDetailSnapshot,
} from "./ActivityPayloadProjection.ts";

function activity(payload: Record<string, unknown>): OrchestrationThreadActivity {
  return {
    id: "activity-1",
    tone: "tool",
    kind: "tool.completed",
    summary: "Tool",
    payload,
    turnId: null,
    createdAt: "2026-08-01T10:00:00.000Z",
  } as unknown as OrchestrationThreadActivity;
}

/**
 * Wire-survival regression: the slimming pass rewrites payload.data but must
 * never strip the top-level per-agent fields the subagent fold depends on.
 * If slimming ever moves to an allowlist over the whole payload, these
 * assertions are the tripwire.
 */
describe("projectActivityPayload", () => {
  it("preserves tool attribution (agentId/parentToolUseId) through data slimming", () => {
    const projected = projectActivityPayload(
      activity({
        itemType: "command_execution",
        agentId: "task-123",
        parentToolUseId: "toolu_abc",
        data: {
          toolName: "Bash",
          input: { command: "ls" },
          command: "ls",
          rawOutput: { content: "x".repeat(10) },
          somethingClientNeverReads: { big: "blob" },
        },
      }),
    );
    const payload = projected.payload as Record<string, unknown>;
    expect(payload.agentId).toBe("task-123");
    expect(payload.parentToolUseId).toBe("toolu_abc");
    // Slimming itself still applies to data.
    const data = payload.data as Record<string, unknown>;
    expect(data.somethingClientNeverReads).toBeUndefined();
  });

  it("keeps what a coordinator's live line needs, through repeated projection", () => {
    const hint = (itemType: string, toolName: string, input: Record<string, unknown>) => {
      const once = projectActivityPayload(activity({ itemType, data: { toolName, input } }));
      const twice = projectActivityPayload(once);
      expect(twice.payload).toEqual(once.payload);
      const data = (once.payload as { data: Record<string, unknown> }).data;
      if (itemType !== "mcp_tool_call") expect(data.input).toBeUndefined();
      return data.activityHint;
    };
    expect(hint("command_execution", "Bash", { command: "ls", description: "List files" })).toEqual(
      { description: "List files" },
    );
    expect(hint("command_execution", "Bash", { command: "ls" })).toBeUndefined();
    expect(
      hint("collab_agent_tool_call", "mcp__cplane__cp_agent_message", { to: "Site", message: "m" }),
    ).toEqual({ agent: "Site" });
    expect(
      hint("collab_agent_tool_call", "Agent", { title: "x", prompt: "private" }),
    ).toBeUndefined();
  });

  it("keeps a bounded Codex command output summary", () => {
    const projected = projectActivityPayload(
      activity({
        itemType: "command_execution",
        data: {
          item: {
            command: "/bin/zsh -lc 'printf hello'",
            aggregatedOutput: `hello from codex\n${"x".repeat(5000)}`,
          },
        },
      }),
    );
    const data = (projected.payload as Record<string, unknown>).data as Record<string, unknown>;
    expect(data.item).toEqual({
      command: "/bin/zsh -lc 'printf hello'",
      aggregatedOutput: "hello from codex",
    });
    expect(JSON.stringify(projected.payload).length).toBeLessThan(500);
  });

  it("keeps preview normalization and fence-only fallback while scanning lines", () => {
    const preview = projectActivityPayload(
      activity({
        itemType: "command_execution",
        data: { rawOutput: `\`\`\`\n  actual\tresult  \n${"x".repeat(5000)}` },
      }),
    );
    const fences = projectActivityPayload(
      activity({
        itemType: "command_execution",
        data: { rawOutput: "```\r\n \t \n```\n" },
      }),
    );

    expect((preview.payload as { data: { rawOutput: unknown } }).data.rawOutput).toEqual({
      content: "actual result",
    });
    expect((fences.payload as { data: { rawOutput: unknown } }).data.rawOutput).toEqual({
      content: "2 lines",
    });
  });

  it("keeps bounded Claude and ACP command output summaries", () => {
    const claude = projectActivityPayload(
      activity({
        itemType: "command_execution",
        data: {
          command: "printf hello",
          rawOutput: { stdout: `hello from claude\n${"y".repeat(5000)}` },
        },
      }),
    );
    const acp = projectActivityPayload(
      activity({
        itemType: "command_execution",
        data: {
          command: "printf hello",
          content: [
            {
              type: "content",
              content: { type: "text", text: `hello from acp\n${"z".repeat(5000)}` },
            },
          ],
        },
      }),
    );

    const claudeData = (claude.payload as Record<string, unknown>).data as Record<string, unknown>;
    const acpData = (acp.payload as Record<string, unknown>).data as Record<string, unknown>;
    expect(claudeData.rawOutput).toEqual({ content: "hello from claude" });
    expect(acpData.rawOutput).toEqual({ content: "hello from acp" });
    expect(JSON.stringify(claude.payload).length).toBeLessThan(500);
    expect(JSON.stringify(acp.payload).length).toBeLessThan(500);
  });

  it("keeps bounded Claude command input and result summaries", () => {
    const claude = projectActivityPayload(
      activity({
        itemType: "command_execution",
        toolCallId: "claude-call-1",
        data: {
          toolName: "Bash",
          input: { command: "vp test run" },
          result: {
            type: "tool_result",
            content: [
              { type: "text", text: "tests passed" },
              { type: "text", text: "x".repeat(5_000) },
            ],
          },
        },
      }),
    );
    const openCode = projectActivityPayload(
      activity({
        itemType: "command_execution",
        toolCallId: "opencode-call-1",
        data: {
          tool: "bash",
          state: {
            status: "running",
            input: { command: "vp lint" },
            output: "x".repeat(5_000),
          },
        },
      }),
    );

    expect(claude.payload).toMatchObject({
      toolCallId: "claude-call-1",
      data: {
        toolName: "Bash",
        command: "vp test run",
        rawOutput: { content: "tests passed" },
      },
    });
    expect(openCode.payload).toMatchObject({
      toolCallId: "opencode-call-1",
      data: { command: "vp lint" },
    });
    expect(JSON.stringify(claude.payload).length).toBeLessThan(250);
    expect(JSON.stringify(openCode.payload).length).toBeLessThan(200);
  });

  it("keeps full Claude Read image paths through repeated projection", () => {
    const imagePath = `/workspace/${"nested folder/".repeat(16)}reference image.webp`;
    const projected = projectActivityPayload(
      activity({
        itemType: "dynamic_tool_call",
        detail: 'Read: {"file_path":"truncated..."}',
        data: {
          toolName: "Read",
          input: { file_path: imagePath },
          result: { content: "Image Size: 1280x720." },
        },
      }),
    );
    const projectedAgain = projectActivityPayload(projected);

    expect(projected.payload).toMatchObject({ data: { imagePath } });
    expect(projectedAgain.payload).toMatchObject({ data: { imagePath } });

    const textRead = projectActivityPayload(
      activity({
        itemType: "dynamic_tool_call",
        data: { toolName: "Read", input: { file_path: "/workspace/src/index.ts" } },
      }),
    );
    expect(textRead.payload).not.toMatchObject({ data: { imagePath: expect.anything() } });
  });

  it("slims Codex-shaped mcp_tool_call items to rendered fields plus a result summary", () => {
    const projected = projectActivityPayload(
      activity({
        itemType: "mcp_tool_call",
        data: {
          item: {
            type: "mcpToolCall",
            id: "item-1",
            tool: "fetch_pr",
            server: "github",
            status: "completed",
            arguments: { pr: 42 },
            durationMs: 1200,
            result: {
              content: [{ type: "text", text: `PR body line one\n${"x".repeat(5000)}` }],
              structuredContent: { huge: "y".repeat(5000) },
            },
            _meta: { internal: true },
          },
        },
      }),
    );
    const data = (projected.payload as Record<string, unknown>).data as Record<string, unknown>;
    const item = data.item as Record<string, unknown>;
    expect(item.tool).toBe("fetch_pr");
    expect(item.server).toBe("github");
    expect(item.arguments).toEqual({ pr: 42 });
    expect(item._meta).toBeUndefined();
    expect(item.result).toEqual({ content: "PR body line one" });
    expect(JSON.stringify(projected.payload).length).toBeLessThan(500);
  });

  it("slims Claude-shaped mcp_tool_call data (toolName/input/result block)", () => {
    const projected = projectActivityPayload(
      activity({
        itemType: "mcp_tool_call",
        data: {
          toolName: "mcp__github__fetch_pr",
          input: { pr: 42 },
          result: {
            type: "tool_result",
            tool_use_id: "toolu_1",
            content: [{ type: "text", text: `first line of output\n${"z".repeat(5000)}` }],
          },
        },
      }),
    );
    const data = (projected.payload as Record<string, unknown>).data as Record<string, unknown>;
    expect(data.toolName).toBe("mcp__github__fetch_pr");
    expect(data.input).toEqual({ pr: 42 });
    expect(data.result).toEqual({ content: "first line of output" });
    expect(JSON.stringify(projected.payload).length).toBeLessThan(500);
  });

  it.each([
    {
      item: {
        server: "t3-code",
        tool: "preview_open",
        result: { structuredContent: { url: "https://example.com/" } },
      },
    },
    {
      toolName: "mcp__t3-code__preview_navigate",
      result: { content: '{"url":"https://example.com/"}' },
    },
    { tool: "t3-code_preview_status", state: { output: '{"url":"https://example.com/"}' } },
    {
      item: {
        server: "cplane",
        tool: "preview_open",
        result: { structuredContent: { url: "https://example.com/" } },
      },
    },
    {
      toolName: "mcp__cplane__preview_navigate",
      result: { content: '{"url":"https://example.com/"}' },
    },
    { tool: "cplane_preview_status", state: { output: '{"url":"https://example.com/"}' } },
    {
      toolName: "mcp__cplane__preview_click",
      result: { content: '{"toolIcon":{"_tag":"website","pageUrl":"https://example.com/"}}' },
    },
    {
      toolName: "mcp__t3_code__preview_snapshot",
      result: {
        content: [
          { type: "text", text: '{"url":"https://example.com/"}' },
          { type: "text", text: "Snapshot text was bounded. Omitted: accessibilityTree." },
        ],
      },
    },
    {
      toolName: "mcp__t3-code__preview_click",
      result: { content: '{"toolIcon":{"_tag":"website","pageUrl":"https://example.com/"}}' },
    },
    {
      toolName: "mcp__t3_code__preview_snapshot",
      result: { content: '{"url":"https://example.com/"}\n{"accessibilityTree":"truncated' },
    },
    ...[false, true].map((truncated) => ({
      toolName: "mcp__t3_code__preview_snapshot",
      result: {
        content: JSON.stringify({
          content: [{ type: "text", text: '{"url":"https://example.com/"}' }],
          structuredContent: { url: "https://example.com/", visibleText: "page" },
        }).slice(0, truncated ? -5 : undefined),
      },
    })),
    ...[
      "type",
      "press",
      "scroll",
      "resize",
      "set_appearance",
      "evaluate",
      "wait_for",
      "recording_start",
      "recording_stop",
    ].map((action) => ({
      toolName: `mcp__t3_code__preview_${action}`,
      result: { content: '{"toolIcon":{"_tag":"website","pageUrl":"https://example.com/"}}' },
    })),
  ])("preserves the preview page favicon through result slimming", (data) => {
    const projected = projectActivityPayload(activity({ itemType: "mcp_tool_call", data }));
    const icon = { _tag: "website", pageUrl: "https://example.com/" };
    expect(projected.payload).toMatchObject({ toolIcon: icon });
    expect(projectActivityPayload(projected).payload).toMatchObject({ toolIcon: icon });
  });

  it.each([
    { toolName: "mcp__other__preview_open", result: { content: '{"url":"https://example.com/"}' } },
    {
      toolName: "mcp__t3-code__preview_evaluate",
      result: { content: '{"url":"https://example.com/"}' },
    },
    {
      toolName: "mcp__t3-code__preview_open",
      result: { isError: true, content: '{"url":"https://example.com/"}' },
    },
    { toolName: "mcp__t3-code__preview_open", result: { content: "malformed JSON" } },
    { toolName: "mcp__t3-code__preview_open", result: { content: '{"url":"about:blank"}' } },
  ])("keeps the fallback for unrelated tools, failed navigation, and missing page URLs", (data) => {
    expect(
      projectActivityPayload(activity({ itemType: "mcp_tool_call", data })).payload,
    ).not.toHaveProperty("toolIcon");
  });

  it("passes task lifecycle payloads (no data field) through untouched", () => {
    const source = activity({
      taskId: "task-9",
      title: "Audit auth",
      role: "explorer",
      model: "opus",
      effort: "high",
      workflowName: "audit-flow",
      phases: [{ index: 0, title: "Audit" }],
      typedUsage: { totalTokens: 1200 },
      runHandles: { runId: "run-1", scriptPath: "/tmp/wf.js" },
      timelineBypass: true,
    });
    const projected = projectActivityPayload(source);
    expect(projected.payload).toEqual(source.payload);
  });

  it("preserves minimal Claude Edit/Write corroboration for hasCheckpointedEdit while stripping file contents", () => {
    const huge = "z".repeat(40_000);
    const checkpoint = [
      { path: "src/a.ts", kind: "modified" as const, additions: 2, deletions: 1 },
    ];

    for (const toolName of ["Edit", "Write"] as const) {
      const source = activity({
        itemType: "file_change",
        status: "completed",
        toolCallId: "tool-1",
        data: {
          toolName,
          input: {
            file_path: "/repo/src/a.ts",
            old_string: huge,
            new_string: huge,
            content: huge,
          },
          result: {
            type: "tool_result",
            tool_use_id: "tool-1",
            is_error: false,
            content: huge,
          },
        },
      });
      const projected = projectActivityPayload(source);
      expect(projected.payload).toEqual({
        itemType: "file_change",
        status: "completed",
        toolCallId: "tool-1",
        data: {
          toolName,
          input: { file_path: "/repo/src/a.ts" },
          result: { type: "tool_result", tool_use_id: "tool-1", is_error: false },
        },
      });
      expect(hasCheckpointedEdit(checkpoint, [projected.payload], "/repo")).toBe(true);
      expect(projectActivityPayload(projected)).toEqual(projected);
    }
  });

  it("rejects non-corroborated Claude file_change payloads after projection", () => {
    const checkpoint = [
      { path: "src/a.ts", kind: "modified" as const, additions: 2, deletions: 0 },
    ];
    const cases: Array<Record<string, unknown>> = [
      {
        itemType: "file_change",
        status: "completed",
        toolCallId: "tool-1",
        data: { toolName: "Edit", input: { file_path: "src/a.ts" } },
      },
      {
        itemType: "file_change",
        status: "completed",
        toolCallId: "tool-1",
        data: {
          toolName: "Edit",
          input: { file_path: "src/a.ts" },
          result: { type: "tool_result", tool_use_id: "tool-1", is_error: true, content: "err" },
        },
      },
      {
        itemType: "file_change",
        status: "completed",
        toolCallId: "tool-1",
        data: {
          toolName: "Edit",
          input: { file_path: "src/a.ts" },
          result: { type: "tool_result", tool_use_id: "tool-other", is_error: false },
        },
      },
      {
        itemType: "file_change",
        status: "completed",
        toolCallId: "tool-1",
        data: {
          toolName: "Read",
          input: { file_path: "src/a.ts" },
          result: { type: "tool_result", tool_use_id: "tool-1", is_error: false },
        },
      },
      {
        itemType: "file_change",
        status: "completed",
        data: { files: [{ path: "src/a.ts" }] },
      },
    ];

    for (const payload of cases) {
      const projected = projectActivityPayload(activity(payload));
      expect(hasCheckpointedEdit(checkpoint, [projected.payload], undefined)).toBe(false);
    }
  });

  it("preserves minimal Codex fileChange corroboration while stripping diffs", () => {
    const checkpoint = [
      { path: "src/a.ts", kind: "modified" as const, additions: 4, deletions: 0 },
    ];
    const source = activity({
      itemType: "file_change",
      status: "completed",
      data: {
        item: {
          type: "fileChange",
          id: "fc-1",
          status: "completed",
          changes: [{ path: "src/a.ts", kind: "update", diff: "d".repeat(50_000) }],
        },
      },
    });
    const projected = projectActivityPayload(source);
    expect(projected.payload).toEqual({
      itemType: "file_change",
      status: "completed",
      data: {
        item: {
          type: "fileChange",
          status: "completed",
          changes: [{ path: "src/a.ts" }],
        },
        files: [{ path: "src/a.ts" }],
      },
    });
    expect(hasCheckpointedEdit(checkpoint, [projected.payload], undefined)).toBe(true);
    expect(projectActivityPayload(projected)).toEqual(projected);

    const failedCodex = projectActivityPayload(
      activity({
        itemType: "file_change",
        status: "completed",
        data: {
          item: {
            type: "fileChange",
            status: "failed",
            changes: [{ path: "src/a.ts", diff: "d".repeat(10_000) }],
          },
        },
      }),
    );
    expect(failedCodex.payload).toMatchObject({ status: "failed" });
    expect(hasCheckpointedEdit(checkpoint, [failedCodex.payload], undefined)).toBe(false);
  });
});

describe("projectThreadDetailSnapshot with markActivitiesProjected", () => {
  const makeSnapshot = (
    activities: ReadonlyArray<OrchestrationThreadActivity>,
  ): OrchestrationThreadDetailSnapshot =>
    ({
      snapshotSequence: 1,
      thread: {
        id: "thread-1",
        projectId: "project-1",
        title: "Test",
        messages: [],
        activities,
      },
    }) as unknown as OrchestrationThreadDetailSnapshot;

  it("skips redundant per-activity payload projection while still dropping superseded/stale rows", () => {
    const keptTool = {
      id: "tool-done",
      tone: "tool",
      kind: "tool.completed",
      summary: "Tool",
      payload: {
        itemType: "command_execution",
        data: { command: "ls", unstrippedMarker: "kept-without-reproject" },
      },
      turnId: "turn-1",
      createdAt: "2026-08-01T10:00:02.000Z",
    } as unknown as OrchestrationThreadActivity;
    const supersededToolUpdate = {
      id: "tool-upd",
      tone: "tool",
      kind: "tool.updated",
      summary: "Tool",
      payload: {
        itemType: "command_execution",
        data: { item: { id: "call-1" } },
      },
      turnId: "turn-1",
      createdAt: "2026-08-01T10:00:01.000Z",
    } as unknown as OrchestrationThreadActivity;
    const completedToolWithSameCallId = {
      id: "tool-done-call-1",
      tone: "tool",
      kind: "tool.completed",
      summary: "Tool",
      payload: {
        itemType: "command_execution",
        data: { item: { id: "call-1" } },
      },
      turnId: "turn-1",
      createdAt: "2026-08-01T10:00:03.000Z",
    } as unknown as OrchestrationThreadActivity;
    const staleCtx = {
      id: "ctx-1",
      tone: "info",
      kind: "context-window.updated",
      summary: "Context",
      payload: { usedTokens: 100 },
      turnId: "turn-1",
      createdAt: "2026-08-01T10:00:01.000Z",
    } as unknown as OrchestrationThreadActivity;
    const latestCtx = {
      id: "ctx-2",
      tone: "info",
      kind: "context-window.updated",
      summary: "Context",
      payload: { usedTokens: 200 },
      turnId: "turn-1",
      createdAt: "2026-08-01T10:00:04.000Z",
    } as unknown as OrchestrationThreadActivity;

    const activities = [
      supersededToolUpdate,
      keptTool,
      completedToolWithSameCallId,
      staleCtx,
      latestCtx,
    ];
    markActivitiesProjected(activities);

    const projected = projectThreadDetailSnapshot(makeSnapshot(activities));
    expect(projected.thread.activities.map((a) => a.id)).toEqual([
      "tool-done",
      "tool-done-call-1",
      "ctx-2",
    ]);
    // Kept activity object reference is preserved because payload projection was already done.
    expect(projected.thread.activities[0]).toBe(keptTool);

    // Unmarked snapshots still project payloads as before.
    const unmarked = projectThreadDetailSnapshot(makeSnapshot([keptTool]));
    const unmarkedPayload = unmarked.thread.activities[0]?.payload as
      | { readonly data?: Record<string, unknown> }
      | undefined;
    expect(unmarkedPayload?.data?.unstrippedMarker).toBeUndefined();
  });
});

describe("projectThreadDetailSnapshot hidden prompts", () => {
  it("never sends Control Plane's hidden progress check to a client, only its reply", () => {
    const message = (id: string, role: string, source?: Record<string, unknown>) => ({
      id,
      role,
      text: id,
      turnId: "turn-1",
      streaming: false,
      createdAt: "2026-12-21T10:00:00.000Z",
      updatedAt: "2026-12-21T10:00:00.000Z",
      ...(source ? { source } : {}),
    });
    const snapshot = {
      snapshotSequence: 1,
      thread: {
        id: "thread-1",
        projectId: "project-1",
        title: "Coordinator",
        messages: [
          message("cp-status:pulse:thread-1:1", "user", {
            kind: "agent",
            threadTitle: "Control Plane",
            hidden: true,
          }),
          message("reply", "assistant"),
        ],
        activities: [],
      },
    } as unknown as OrchestrationThreadDetailSnapshot;
    expect(projectThreadDetailSnapshot(snapshot).thread.messages.map((m) => m.id)).toEqual([
      "reply",
    ]);
  });
});
