import { EventId, TurnId } from "@cp/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  coordinatorActivity,
  coordinatorActivityElapsed,
  findAgentTitle,
  holdCoordinatorActivity,
  type CoordinatorActivity,
} from "./coordinatorActivity.ts";

const turnId = TurnId.make("turn-1");
const agentId = "e9abdcfc-c989-4fa9-8931-533f39444fc3";
const at = (second: number) => `2026-12-23T12:00:${String(second).padStart(2, "0")}.000Z`;
const turn = {
  turnId,
  state: "running" as const,
  requestedAt: at(0),
  startedAt: at(0),
  completedAt: null,
};

let count = 0;
function event(
  kind: "tool.started" | "tool.updated" | "tool.completed",
  toolCallId: string,
  payload: Record<string, unknown>,
  second = 1,
  forTurn = turnId,
) {
  const status = kind === "tool.completed" ? "completed" : "inProgress";
  return {
    id: EventId.make(`event-${++count}`),
    kind,
    turnId: forTurn,
    createdAt: at(second),
    payload: { toolCallId, status, ...payload },
  };
}
const read = (
  activities: Parameters<typeof coordinatorActivity>[0]["activities"],
  over: Partial<Parameters<typeof coordinatorActivity>[0]> = {},
) =>
  coordinatorActivity({
    activities,
    turn,
    sessionActivity: null,
    agentTitle: (idOrTitle) =>
      findAgentTitle(
        idOrTitle,
        [
          { id: agentId, title: "Fix the sidebar" },
          { id: "release", title: "Release 144" },
        ],
        [],
      ),
    ...over,
  });
const label = (payload: Record<string, unknown>) =>
  read([event("tool.started", "a", payload)])?.label;
const claude = (toolName: string, itemType: string, data: Record<string, unknown> = {}) => ({
  itemType,
  title: "Tool call",
  data: { toolName, ...data },
});
const codex = (server: string, tool: string, args: Record<string, unknown> = {}) => ({
  itemType: "mcp_tool_call",
  title: `${server} · ${tool}`,
  data: { item: { type: "mcpToolCall", server, tool, arguments: args } },
});
const command = (text: string, description?: string) => ({
  itemType: "command_execution",
  title: "Command run",
  detail: `Bash: ${text}`,
  data: { toolName: "Bash", command: text, ...(description && { activityHint: { description } }) },
});

describe("coordinator activity label", () => {
  it.each([
    [
      claude("mcp__cplane__cp_thread_send", "mcp_tool_call", { input: { threadId: agentId } }),
      "Messaging Fix the sidebar",
    ],
    [
      claude("mcp__cplane__cp_agent_message", "collab_agent_tool_call", {
        activityHint: { agent: agentId },
      }),
      "Messaging Fix the sidebar",
    ],
    [codex("cplane", "cp_agent_message", { to: "Release 144" }), "Messaging Release 144"],
    [
      codex("cplane", "cp_agent_message", { to: "11111111-2222-4333-8444-555555555555" }),
      "Messaging an agent",
    ],
    [codex("cplane", "cp_agent_create", { title: "Review the plan" }), "Starting Review the plan"],
    [
      claude("mcp__cplane__cp_agent_create", "collab_agent_tool_call", {
        activityHint: { agent: "Review the plan" },
      }),
      "Starting Review the plan",
    ],
    [codex("cplane", "cp_agent_create", { title: agentId }), "Starting an agent"],
    [codex("cplane", "cp_agent_list"), "Checking agents"],
    [claude("mcp__cplane__cp_agent_peers", "collab_agent_tool_call"), "Checking agents"],
    [codex("cplane", "cp_status_set"), "Updating the Status board"],
    // Claude files anything with "create" in its name as a file change.
    [claude("mcp__cplane__cp_schedule_create", "file_change"), "Updating schedules"],
    [codex("cplane", "brand_new_tool"), "Working in Control Plane"],
    [codex("codex_apps", "github.get_pr_info"), "Using a connected app"],
    [
      {
        ...codex("codex_apps", "gmail.search"),
        toolSource: { kind: "integration", key: "g", name: "Gmail" },
      },
      "Using Gmail",
    ],
    [claude("Read", "dynamic_tool_call"), "Reading a file"],
    [claude("Edit", "file_change"), "Editing files"],
    [claude("WebSearch", "web_search"), "Searching the web"],
    [claude("SomethingInternal", "dynamic_tool_call"), "Using a tool"],
  ])("names the step in plain words %#", (payload, expected) => {
    expect(label(payload)).toBe(expected);
  });

  it.each([
    "e9abdcfc",
    "/home/someone/notes",
    "cp-agent-message:c31bd951:r145-integrator-1",
    "Some agent nobody knows",
  ])("does not show an agent name it cannot match: %s", (to) => {
    expect(label(codex("cplane", "cp_agent_message", { to }))).toBe("Messaging an agent");
    expect(
      label(
        claude("mcp__cplane__cp_agent_read", "collab_agent_tool_call", {
          activityHint: { agent: to },
        }),
      ),
    ).toBe("Checking on an agent");
  });

  it("prefers a command's own description, in the present tense", () => {
    expect(label(command("cat RELEASE.md", "Read the release notes"))).toBe(
      "Reading the release notes",
    );
    expect(label(command("x", "Run tests for 0.0.143."))).toBe("Running tests for 0.0.143");
    expect(label(command("x", "Commit changes"))).toBe("Committing changes");
    expect(label(command("x", "Check the keyboard shortcuts"))).toBe(
      "Checking the keyboard shortcuts",
    );
    expect(label(command("x", "Final look at the plan"))).toBe("Final look at the plan");
  });

  it("names a common command without a description, else stays generic", () => {
    expect(label(command("/bin/zsh -lc 'pnpm test'"))).toBe("Running tests");
    expect(label(command("rg vitest"))).toBe("Searching files");
    expect(label(command("git push origin main"))).toBe("Running a command");
    expect(label({ itemType: "command_execution", title: "Command run" })).toBe(
      "Running a command",
    );
  });

  it.each([
    "Run curl -H 'x: y'",
    "Read /home/someone/notes",
    "Check state.sqlite",
    "Use API_KEY=abc",
    "Deploy c87e244b8ecb",
    "Send the token hunter2",
    "Use key sk-abc123",
    "Log in with sk-abc123",
    "Setting key to AKIA1234567",
    "Log in as AKIA1234567",
    "Send bearer abc",
    "Enter pin 4821",
    "Connect to 192.168.1.20",
    "Ping 10.0.0.1:8080",
    "Ping fe80::1",
    "Open https://example.com",
    `Read ${agentId}`,
    "deploy everything",
  ])(
    "falls back when a description looks like a command, path, address, id or secret: %s",
    (description) => {
      expect(label(command("deploy everything --force", description))).toBe("Running a command");
    },
  );

  it("keeps the label to one short line", () => {
    const long = label(command("x", `Check ${"many words ".repeat(20)}`))!;
    expect(long.length).toBeLessThanOrEqual(72);
    expect(long.endsWith("…")).toBe(true);
    expect(label(codex("cplane", "cp_agent_create", { title: `a\n${"b ".repeat(80)}` }))).toMatch(
      /^Starting a b [b ]+…$/,
    );
  });
});

describe("coordinator activity choice", () => {
  const reading = claude("Read", "dynamic_tool_call");
  const editing = claude("Edit", "file_change");

  it("follows the newest running call, then the newest finished one", () => {
    const start = [event("tool.started", "a", editing, 1), event("tool.started", "b", reading, 2)];
    expect(read(start)).toMatchObject({ id: "b", startedAt: at(2), running: true });
    const one = [...start, event("tool.completed", "b", reading, 3)];
    expect(read(one)).toMatchObject({ id: "a", startedAt: at(1), running: true });
    // A replayed update cannot reopen a finished call.
    const both = [
      ...one,
      event("tool.completed", "a", editing, 4),
      event("tool.updated", "a", editing, 5),
    ];
    expect(read(both)).toMatchObject({ id: "b", running: false });
  });

  it("is empty without a live turn, and ignores other turns and subagent steps", () => {
    const running = [event("tool.started", "a", reading)];
    expect(read(running, { turn: null })).toBeNull();
    expect(read(running, { turn: { ...turn, state: "completed", completedAt: at(9) } })).toBeNull();
    expect(read(running, { turn: { ...turn, state: "interrupted" } })).toBeNull();
    expect(read([event("tool.started", "a", reading, 1, TurnId.make("old"))])).toBeNull();
    expect(read([event("tool.started", "a", { ...reading, parentToolUseId: "p" })])).toBeNull();
    expect(read([])).toBeNull();
  });

  it("keeps the same object until something visible changes", () => {
    const start = [event("tool.started", "a", reading, 1)];
    const first = read(start);
    expect(read([...start, event("tool.updated", "a", reading, 2)])).toBe(first);
    expect(read([...start, event("tool.completed", "a", reading, 3)])).not.toBe(first);
  });

  it("lets a session phase take the line", () => {
    expect(
      read([event("tool.started", "a", reading)], { sessionActivity: "Compacting context…" }),
    ).toEqual({ id: "session", label: "Compacting context…", startedAt: null, running: true });
  });
});

describe("holding the line steady", () => {
  const step = (id: string, second: number, running = true): CoordinatorActivity => ({
    id,
    label: `Step ${id}`,
    startedAt: at(second),
    running,
  });

  it("keeps a finished label briefly, then returns to Thinking", () => {
    const running = holdCoordinatorActivity(null, step("a", 1), 0);
    const ended = holdCoordinatorActivity(running, step("a", 1, false), 5_000);
    expect(ended).toMatchObject({ shown: { label: "Step a", running: false }, wakeAt: 7_500 });
    // Unrelated thread updates must not extend it.
    expect(holdCoordinatorActivity(ended, step("a", 1, false), 6_000).wakeAt).toBe(7_500);
    expect(holdCoordinatorActivity(ended, step("a", 1, false), 7_500).shown).toBeNull();
  });

  it("shows a call that finished before it was seen, but not an old one on open", () => {
    const thinking = holdCoordinatorActivity(null, null, 0);
    expect(holdCoordinatorActivity(thinking, step("a", 1, false), 10).shown?.label).toBe("Step a");
    const opened = holdCoordinatorActivity(null, step("a", 1, false), 0);
    expect(opened.shown).toBeNull();
    expect(holdCoordinatorActivity(opened, step("a", 1, false), 10).shown).toBeNull();
  });

  it("does not flash through quick calls", () => {
    const first = holdCoordinatorActivity(null, step("a", 1), 0);
    const early = holdCoordinatorActivity(first, step("b", 2), 100);
    expect(early).toMatchObject({ shown: { label: "Step a" }, wakeAt: 700 });
    const finished = holdCoordinatorActivity(early, step("b", 2, false), 200);
    expect(finished.shown?.label).toBe("Step a");
    expect(holdCoordinatorActivity(finished, step("b", 2, false), 700)).toMatchObject({
      shown: { label: "Step b" },
      wakeAt: 3_200,
    });
  });

  it("clears at once when the turn ends or a session phase finishes", () => {
    const running = holdCoordinatorActivity(null, step("a", 1), 0);
    expect(holdCoordinatorActivity(running, null, 10)).toMatchObject({ shown: null, wakeAt: null });
    const session = { id: "session", label: "Compacting context…", startedAt: null, running: true };
    const compacting = holdCoordinatorActivity(running, session, 1_000);
    expect(compacting.shown?.label).toBe("Compacting context…");
    expect(holdCoordinatorActivity(compacting, step("a", 1, false), 1_100).shown).toBeNull();
    // Opened on a phase line, a finished call may be minutes old.
    const opened = holdCoordinatorActivity(null, session, 0);
    const behind = holdCoordinatorActivity(opened, step("a", 1, false), 1_000);
    expect(behind.shown).toBeNull();
    expect(holdCoordinatorActivity(behind, step("b", 2, false), 1_100).shown?.label).toBe("Step b");
  });

  it("mentions running time only for a long step that is still running", () => {
    const start = Date.parse(at(1));
    expect(coordinatorActivityElapsed(step("a", 1), start + 9_999)).toBeNull();
    expect(coordinatorActivityElapsed(step("a", 1), start + 10_000)).toBe(10_000);
    expect(coordinatorActivityElapsed(step("a", 1, false), start + 60_000)).toBeNull();
  });
});

it("finds an agent here or on a linked machine", () => {
  const projects = [{ remoteAgents: [{ threadId: "r", title: "Remote" }] }, {}];
  expect(findAgentTitle("l", [{ id: "l", title: "Local" }], projects)).toBe("Local");
  expect(findAgentTitle("r", [], projects)).toBe("Remote");
  expect(findAgentTitle("Remote", [], projects)).toBe("Remote");
  expect(findAgentTitle("x", [], projects)).toBeUndefined();
});
