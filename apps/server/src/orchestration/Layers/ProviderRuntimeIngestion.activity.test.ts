import {
  EventId,
  ProviderDriverKind,
  RuntimeItemId,
  RuntimeTaskId,
  ThreadId,
  type ProviderRuntimeEvent,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { hasCheckpointedEdit, projectActivityPayload } from "../ActivityPayloadProjection.ts";
import { runtimeEventToActivities } from "./ProviderRuntimeIngestion.ts";

const base = {
  provider: ProviderDriverKind.make("codex"),
  createdAt: "2026-08-06T00:00:00.000Z",
  threadId: ThreadId.make("thread-1"),
};

describe("runtimeEventToActivities task progress", () => {
  it("persists usage independently from replaceable activity", () => {
    const taskId = RuntimeTaskId.make("agent-1");
    const usageOnly = {
      ...base,
      type: "task.progress",
      eventId: EventId.make("evt-usage"),
      payload: {
        taskId,
        description: "Agent one",
        typedUsage: { totalTokens: 73_700_000 },
      },
    } satisfies ProviderRuntimeEvent;
    const command = {
      ...base,
      type: "task.progress",
      eventId: EventId.make("evt-command"),
      payload: {
        taskId,
        description: "Agent one",
        summary: "Running tests",
        lastToolName: "exec_command",
      },
    } satisfies ProviderRuntimeEvent;

    const usageActivities = runtimeEventToActivities(usageOnly);
    const commandActivities = runtimeEventToActivities(command);

    expect(usageActivities.map((activity) => activity.id)).toEqual(["task-usage:thread-1:agent-1"]);
    expect(commandActivities.map((activity) => activity.id)).toEqual([
      "task-progress:thread-1:agent-1",
    ]);
    const usagePayload = usageActivities[0]?.payload as Record<string, unknown> | undefined;
    expect(usagePayload?.typedUsage).toEqual({ totalTokens: 73_700_000 });
    expect(usagePayload?.usageSnapshot).toBe(true);
  });

  it("splits combined progress and usage into their independent snapshots", () => {
    const event = {
      ...base,
      type: "task.progress",
      eventId: EventId.make("evt-combined"),
      payload: {
        taskId: RuntimeTaskId.make("agent-2"),
        description: "Agent two",
        summary: "Inspecting the panel",
        typedUsage: { totalTokens: 4_200, toolUses: 7 },
        status: "running",
      },
    } satisfies ProviderRuntimeEvent;

    const activities = runtimeEventToActivities(event);
    const progressPayload = activities[0]?.payload as Record<string, unknown>;
    const usagePayload = activities[1]?.payload as Record<string, unknown>;

    expect(activities.map((activity) => activity.id)).toEqual([
      "task-progress:thread-1:agent-2",
      "task-usage:thread-1:agent-2",
    ]);
    expect(progressPayload.summary).toBe("Inspecting the panel");
    expect(progressPayload.status).toBe("running");
    expect(progressPayload).not.toHaveProperty("typedUsage");
    expect(usagePayload.typedUsage).toEqual({ totalTokens: 4_200, toolUses: 7 });
    expect(usagePayload.usageSnapshot).toBe(true);
    expect(usagePayload).not.toHaveProperty("status");
  });
});
describe("runtimeEventToActivities tool streaming persistence", () => {
  const accumulatedStdout = [
    "first line of output",
    ...Array.from({ length: 500 }, (_, index) => `Capturing frame ${index}/9028`),
  ].join("\n");
  const streamingData = {
    toolCallId: "tool-call-1",
    kind: "execute",
    command: "blender --render",
    rawOutput: { stdout: accumulatedStdout },
    content: [{ type: "content", content: { type: "text", text: accumulatedStdout } }],
  };

  it("persists tool.updated with the wire projection of data, not the accumulated stream", () => {
    const event = {
      ...base,
      type: "item.updated",
      eventId: EventId.make("evt-tool-streaming-updated"),
      payload: {
        itemType: "command_execution",
        status: "inProgress",
        title: "Render",
        detail: accumulatedStdout,
        data: streamingData,
      },
    } satisfies ProviderRuntimeEvent;

    const activities = runtimeEventToActivities(event);

    expect(activities).toHaveLength(1);
    const payload = activities[0]?.payload as Record<string, unknown>;
    const data = payload.data as Record<string, unknown>;
    expect(payload.status).toBe("inProgress");
    expect(data.toolCallId).toBe("tool-call-1");
    expect(data.command).toBe("blender --render");
    expect(data.rawOutput).toEqual({ content: "first line of output" });
    expect(data.content).toBeUndefined();
    expect(JSON.stringify(data).length).toBeLessThan(1_000);
  });

  it("persists tool.completed with the slimmed projection of data, not raw output", () => {
    const event = {
      ...base,
      type: "item.completed",
      eventId: EventId.make("evt-tool-streaming-completed"),
      payload: {
        itemType: "command_execution",
        status: "completed",
        title: "Render",
        detail: accumulatedStdout,
        data: streamingData,
      },
    } satisfies ProviderRuntimeEvent;

    const activities = runtimeEventToActivities(event);

    expect(activities).toHaveLength(1);
    const activity = activities[0]!;
    const payload = activity.payload as Record<string, unknown>;
    const data = payload.data as Record<string, unknown>;
    expect(activity.kind).toBe("tool.completed");
    expect(payload.status).toBe("completed");
    expect(data.toolCallId).toBe("tool-call-1");
    expect(data.kind).toBe("execute");
    expect(data.command).toBe("blender --render");
    expect(data.rawOutput).toEqual({ content: "first line of output" });
    expect(data.content).toBeUndefined();
    expect(JSON.stringify(payload).length).toBeLessThan(1_000);
    expect(projectActivityPayload(activity)).toEqual(activity);
  });

  it("persists tool.started with the slimmed projection of data, dropping large raw inputs", () => {
    const largeFileContent = "export const line = 1;\n".repeat(3_000);
    const event = {
      ...base,
      type: "item.started",
      eventId: EventId.make("evt-tool-write-started"),
      itemId: RuntimeItemId.make("toolu_write_1"),
      payload: {
        itemType: "file_change",
        status: "inProgress",
        title: "Write file",
        detail: "Write: src/large.ts",
        data: {
          toolName: "Write",
          input: {
            file_path: "/repo/src/large.ts",
            content: largeFileContent,
          },
        },
      },
    } satisfies ProviderRuntimeEvent;

    const activities = runtimeEventToActivities(event);

    expect(activities).toHaveLength(1);
    const activity = activities[0]!;
    const payload = activity.payload as Record<string, unknown>;
    const data = payload.data as Record<string, unknown>;
    expect(activity.kind).toBe("tool.started");
    expect(payload.toolCallId).toBe("toolu_write_1");
    expect(payload.title).toBe("Write file");
    expect(payload.detail).toBe("Write: src/large.ts");
    expect(data.toolName).toBe("Write");
    expect(data.input).toBeUndefined();
    expect(JSON.stringify(payload).length).toBeLessThan(1_000);
    expect(projectActivityPayload(activity)).toEqual(activity);
  });

  it("slims completed file_change payloads while preserving hasCheckpointedEdit corroboration", () => {
    const hugeBody = "x".repeat(64_000);
    const checkpointFiles = [
      { path: "src/app.ts", kind: "modified" as const, additions: 3, deletions: 1 },
    ];

    const claudeEdit = runtimeEventToActivities({
      ...base,
      provider: ProviderDriverKind.make("claudeAgent"),
      type: "item.completed",
      eventId: EventId.make("evt-claude-edit"),
      itemId: RuntimeItemId.make("toolu_edit_1"),
      payload: {
        itemType: "file_change",
        status: "completed",
        title: "Edit",
        detail: "Edit: src/app.ts",
        data: {
          toolName: "Edit",
          input: {
            file_path: "/repo/src/app.ts",
            old_string: hugeBody,
            new_string: hugeBody,
          },
          result: {
            type: "tool_result",
            tool_use_id: "toolu_edit_1",
            is_error: false,
            content: hugeBody,
          },
        },
      },
    } satisfies ProviderRuntimeEvent)[0]!;

    expect(JSON.stringify(claudeEdit.payload).length).toBeLessThan(1_000);
    expect(hasCheckpointedEdit(checkpointFiles, [claudeEdit.payload], "/repo")).toBe(true);
    expect(projectActivityPayload(claudeEdit)).toEqual(claudeEdit);

    const claudeFailedEdit = runtimeEventToActivities({
      ...base,
      provider: ProviderDriverKind.make("claudeAgent"),
      type: "item.completed",
      eventId: EventId.make("evt-claude-edit-failed"),
      itemId: RuntimeItemId.make("toolu_edit_err"),
      payload: {
        itemType: "file_change",
        status: "completed",
        title: "Edit",
        data: {
          toolName: "Edit",
          input: { file_path: "/repo/src/app.ts", old_string: hugeBody, new_string: hugeBody },
          result: {
            type: "tool_result",
            tool_use_id: "toolu_edit_err",
            is_error: true,
            content: hugeBody,
          },
        },
      },
    } satisfies ProviderRuntimeEvent)[0]!;

    expect(JSON.stringify(claudeFailedEdit.payload).length).toBeLessThan(1_000);
    expect(hasCheckpointedEdit(checkpointFiles, [claudeFailedEdit.payload], "/repo")).toBe(false);

    const codexFileChange = runtimeEventToActivities({
      ...base,
      type: "item.completed",
      eventId: EventId.make("evt-codex-file-change"),
      itemId: RuntimeItemId.make("fc-1"),
      payload: {
        itemType: "file_change",
        status: "completed",
        title: "File change",
        detail: "src/app.ts",
        data: {
          item: {
            type: "fileChange",
            id: "fc-1",
            status: "completed",
            changes: [{ path: "src/app.ts", kind: "update", diff: hugeBody }],
          },
        },
      },
    } satisfies ProviderRuntimeEvent)[0]!;

    expect(JSON.stringify(codexFileChange.payload).length).toBeLessThan(1_000);
    expect(hasCheckpointedEdit(checkpointFiles, [codexFileChange.payload], "/repo")).toBe(true);
    expect(projectActivityPayload(codexFileChange)).toEqual(codexFileChange);
  });
});

describe("live context compaction", () => {
  const item = {
    ...base,
    eventId: EventId.make("auto-boundary"),
    itemId: RuntimeItemId.make("boundary"),
    payload: { itemType: "context_compaction", status: "inProgress" },
  } as const;
  it("projects the actual start independently of the token reset", () => {
    const start = { ...item, type: "item.started" } as const;
    const [activity] = runtimeEventToActivities(start);
    expect(activity).toMatchObject({
      kind: "context-compaction.started",
      id: start.eventId,
      payload: { state: "compacting" },
    });
    expect(runtimeEventToActivities(start)).toEqual([activity]);
    expect(runtimeEventToActivities({ ...item, type: "item.updated" })).toEqual([]);
    expect(
      runtimeEventToActivities({
        ...item,
        type: "item.completed",
        payload: { ...item.payload, status: "completed" },
      }),
    ).toEqual([]);
    expect(
      runtimeEventToActivities({
        ...base,
        eventId: EventId.make("compacted"),
        type: "thread.state.changed",
        payload: { state: "compacted" },
      }).map((a) => a.kind),
    ).toEqual(["context-compaction"]);
  });

  it("distinguishes Claude compaction from ordinary waiting and status resets", () => {
    const event = {
      ...base,
      provider: ProviderDriverKind.make("claudeAgent"),
      type: "session.state.changed",
      eventId: EventId.make("status"),
    } as const;
    expect(
      runtimeEventToActivities({ ...event, payload: { state: "waiting", reason: "approval" } }),
    ).toEqual([]);
    expect(
      runtimeEventToActivities({
        ...event,
        payload: { state: "waiting", reason: "status:compacting" },
      })[0]?.kind,
    ).toBe("context-compaction.started");
    expect(
      runtimeEventToActivities({
        ...event,
        payload: { state: "running", reason: "status:compaction-ended" },
      })[0]?.kind,
    ).toBe("context-compaction.ended");
  });

  it("projects only successful Muse outcomes as compactions", () => {
    for (const status of ["failed", "declined", "completed"] as const) {
      const activities = runtimeEventToActivities({
        ...item,
        provider: ProviderDriverKind.make("muse"),
        type: "item.completed",
        payload: { ...item.payload, status },
      });
      expect(activities.map((a) => a.kind)).toEqual([
        status === "completed" ? "context-compaction" : "context-compaction.failed",
      ]);
    }
  });
});
