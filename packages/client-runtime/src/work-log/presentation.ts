import {
  agentMessageToolLabel,
  agentThreadNameFromUnknown,
  isOpaqueThreadId,
  isToolLifecycleItemType,
  type AssetResource,
  type RuntimeItemStatus,
  ThreadId,
  type ToolActivityIcon,
  type ToolActivitySource,
  type ToolLifecycleItemType,
} from "@cp/contracts";
import { classifyMarkdownImageSource } from "@cp/client-runtime/markdown-images";
import { commandProgramName } from "@cp/client-runtime/work-log/command-label";
import { resolveMediaSource } from "@cp/client-runtime/media-source";
import { parseChangeRequestUrl } from "@cp/shared/changeRequestUrl";
import { isWorkspaceImagePreviewPath } from "@cp/shared/filePreview";

/**
 * Activities the worktree setup card already represents. The settled record
 * is rendered by the card on web and mobile, never as a
 * worklog entry, so it is hidden from the activity feed even when it failed.
 */
export function isWorktreeSetupActivity(kind: string): boolean {
  return (
    kind === "setup-script.requested" ||
    kind === "setup-script.started" ||
    kind === "worktree-setup"
  );
}

export type WorkLogToolLifecycleStatus = RuntimeItemStatus | "stopped";

export interface WorkLogPresentationEntry {
  readonly label: string;
  readonly toolTitle?: string;
  readonly toolData?: unknown;
  readonly tone: "thinking" | "tool" | "info" | "error";
  readonly command?: string;
  readonly detail?: string;
  readonly viewedImagePath?: string;
  readonly changedFiles?: ReadonlyArray<string>;
  readonly itemType?: ToolLifecycleItemType;
  readonly requestKind?: string;
  readonly turnId?: string | null;
  readonly toolCallId?: string;
  readonly toolLifecycleStatus?: string;
  readonly sourceActivityKind?: string;
  readonly taskId?: string;
  readonly toolSource?: ToolActivitySource;
}

export type ToolGroupAction =
  | "open-pr"
  | "link-pr"
  | "unlink-pr"
  | "list-prs"
  | "read"
  | "edit"
  | "command"
  | "browser"
  | "device"
  | "code-search"
  | "search"
  | "other"
  | "update";

export type ToolGroupSummaryKind =
  | "pull-request"
  | ToolGroupAction
  | "dynamic-tool"
  | "agent-tool"
  | "tone-tool"
  | "mixed";

export function normalizeCompactToolLabel(value: string): string {
  return value.replace(/\s+(?:complete|completed)\s*$/i, "").trim();
}

const CP_MCP_TOOL_LABELS: Record<
  string,
  readonly [action: string, running: string, completed: string, detail: string]
> = {
  link_pull_request: ["Link", "Linking", "Linked", "a pull request"],
  unlink_pull_request: ["Unlink", "Unlinking", "Unlinked", "a pull request"],
  list_thread_pull_requests: ["Check", "Checking", "Checked", "linked pull requests"],
  memory_recall: ["Recall", "Recalling", "Recalled", "memories"],
  memory_record: ["Save", "Saving", "Saved", "a memory"],
  memory_supersede: ["Replace", "Replacing", "Replaced", "a memory"],
  memory_inbox: ["Check", "Checking", "Checked", "memory proposals"],
  memory_accept: ["Keep", "Keeping", "Kept", "a memory proposal"],
  memory_drop: ["Drop", "Dropping", "Dropped", "a memory proposal"],
  orchestrator_capabilities: ["Get", "Getting", "Got", "orchestration capabilities"],
  delegate_task: ["Delegate", "Delegating", "Delegated", "a child task"],
  task_status: ["Get", "Getting", "Got", "delegated task status"],
  task_cancel: ["Cancel", "Canceling", "Canceled", "delegated task"],
  schedule_task: ["Schedule", "Scheduling", "Scheduled", "a recurring task"],
  list_scheduled_tasks: ["List", "Listing", "Listed", "scheduled tasks"],
  update_scheduled_task: ["Update", "Updating", "Updated", "a scheduled task"],
  delete_scheduled_task: ["Delete", "Deleting", "Deleted", "a scheduled task"],
  create_threads: ["Create", "Creating", "Created", "Control Plane threads"],
  t3_thread_start: ["Start", "Starting", "Started", "a Control Plane thread"],
  t3_thread_list: ["List", "Listing", "Listed", "Control Plane threads"],
  t3_thread_read: ["Read", "Reading", "Read", "a Control Plane thread"],
  cp_thread_send: ["Message", "Messaging", "Messaged", "agent"],
  t3_thread_send: ["Message", "Messaging", "Messaged", "agent"],
  cp_agent_create: ["Start", "Starting", "Started", "an agent"],
  cp_agent_list: ["List", "Listing", "Listed", "agents"],
  cp_agent_read: ["Read", "Reading", "Read", "an agent"],
  cp_agent_stop: ["Stop", "Stopping", "Stopped", "an agent"],
  cp_agent_settle: ["Settle", "Settling", "Settled", "an agent"],
  cp_schedule_list: ["List", "Listing", "Listed", "schedules"],
  cp_schedule_create: ["Create", "Creating", "Created", "a schedule"],
  cp_schedule_update: ["Update", "Updating", "Updated", "a schedule"],
  cp_schedule_delete: ["Delete", "Deleting", "Deleted", "a schedule"],
  t3_thread_wait: ["Wait", "Waiting", "Waited", "for a Control Plane thread"],
  t3_thread_interrupt: ["Interrupt", "Interrupting", "Interrupted", "a Control Plane thread"],
  t3_worktree_handoff: ["Hand off", "Handing off", "Handed off", "thread to a git worktree"],
  t3_worktree_status: ["Get", "Getting", "Got", "thread worktree status"],
  preview_status: ["Get", "Getting", "Got", "preview browser status"],
  preview_open: ["Open", "Opening", "Opened", "a page in the preview browser"],
  preview_navigate: ["Navigate", "Navigating", "Navigated", "the preview browser"],
  preview_snapshot: [
    "Take a snapshot of",
    "Taking a snapshot of",
    "Took a snapshot of",
    "the preview page",
  ],
  preview_click: ["Click", "Clicking", "Clicked", "in the preview browser"],
  preview_press: ["Press", "Pressing", "Pressed", "a key in the preview browser"],
  preview_type: ["Type", "Typing", "Typed", "in the preview browser"],
  preview_scroll: ["Scroll", "Scrolling", "Scrolled", "the preview browser"],
  preview_resize: ["Resize", "Resizing", "Resized", "the preview browser"],
  preview_evaluate: ["Evaluate", "Evaluating", "Evaluated", "script in the preview browser"],
  preview_wait_for: ["Wait", "Waiting", "Waited", "for the preview page"],
  preview_set_appearance: ["Set", "Setting", "Set", "preview browser appearance"],
  preview_recording_start: ["Start", "Starting", "Started", "recording the preview browser"],
  preview_recording_stop: ["Stop", "Stopping", "Stopped", "recording the preview browser"],
  device_list: ["List", "Listing", "Listed", "simulators and emulators"],
  device_open: ["Open", "Opening", "Opened", "a device in the Device panel"],
  device_screenshot: [
    "Take a screenshot of",
    "Taking a screenshot of",
    "Took a screenshot of",
    "the device",
  ],
  device_close: ["Close", "Closing", "Closed", "a device"],
};

const PR_TOOL_ACTIONS: Readonly<Record<string, ToolGroupAction>> = {
  link_pull_request: "link-pr",
  unlink_pull_request: "unlink-pr",
  list_thread_pull_requests: "list-prs",
};

export interface WorkEntryToolPresentation {
  readonly displayName: string;
  /**
   * Semantic icon. `agent-messages` marks a message to another agent
   * (`cp_thread_send`); `message-circle` stays for questions.
   */
  readonly icon:
    | "agent-messages"
    | "message-circle"
    | "browser"
    | "device"
    | "pull-request"
    | "t3-code";
  readonly action?: ToolGroupAction | undefined;
  /**
   * The thread a `cp_thread_send`, `cp_agent_create` or `cp_agent_stop`
   * reached, so a client can link to it.
   */
  readonly linkThreadId?: ThreadId;
}

// `t3-code` and `t3_thread_send` predate the rename to `cplane` and
// `cp_thread_send`; they stay matched so stored transcripts keep their labels.
// A bare `_` separator is OpenCode's `<server>_<tool>` form.
const CONTROL_PLANE_SERVER = "(?:cplane|t3-code|t3_code|t3code)";
const CONTROL_PLANE_TOOL_PREFIX = new RegExp(
  `^(?:mcp__${CONTROL_PLANE_SERVER}__|${CONTROL_PLANE_SERVER}(?:[.:/_]|\\s*·\\s*))`,
  "i",
);
const CONTROL_PLANE_SERVER_NAME = new RegExp(`^${CONTROL_PLANE_SERVER}$`, "i");

// Failure ownership comes from the activity category, never from its summary.
// Coordinator conversations keep requests requiring a response and failures
// that can prevent a reply. Tool failures stay in the underlying activity log.
export function coordinatorActivityVisible(kind: string | undefined, tone: string) {
  if (tone === "approval" || /^(?:approval|user-input)\./.test(kind ?? "")) return true;
  if (kind?.startsWith("agent-instruction.") || isCoordinatorWork(kind, tone)) return false;
  return tone === "error" || /^(?:auth|sign-in|permission|question)\./.test(kind ?? "");
}

export function isCoordinatorWork(kind: string | undefined, tone: string) {
  if (tone === "approval" || !kind) return false;
  return (
    /^(?:tool|task|agent|agent-results|agent-send|subagent|reasoning|thinking)\./.test(kind) ||
    isCoordinationReceipt(kind, tone)
  );
}

export function isCoordinationReceipt(kind: string | undefined, tone: string) {
  return (
    tone === "info" &&
    (kind === "turn.started" ||
      kind === "turn.completed" ||
      kind === "provider.user-steer.accepted" ||
      kind === "agent.handoff.released" ||
      kind === "agent-request.joined" ||
      kind === "agent-results.queued" ||
      kind === "agent-results.reconciled" ||
      kind === "agent-results.capacity-deferred")
  );
}

/**
 * True for Control Plane's own coordination calls: messaging, starting and
 * reading agents, status, tasks, schedules and memory. A coordinator folds
 * these into its "Coordinated" summary. Browser, device and pull request
 * tools are hands-on work, a task proposal has its own card, and progress
 * updates or any unlisted tool are meant to be read, so they stay visible. Requires the Control Plane server
 * in the call, so another server's `memory_*` tool never matches.
 */
export function isControlPlaneCoordinationCall(
  entry: Pick<WorkLogPresentationEntry, "label" | "toolTitle" | "toolData"> & {
    readonly itemType?: string | undefined;
  },
) {
  if (entry.itemType !== undefined && entry.itemType !== "mcp_tool_call") return false;
  const data = asRecord(entry.toolData);
  const names = [data?.toolName, entry.toolTitle, entry.label].flatMap((value) => {
    if (typeof value !== "string") return [];
    const label = normalizeCompactToolLabel(value);
    const name = label.replace(CONTROL_PLANE_TOOL_PREFIX, "");
    return name === label ? [] : [name];
  });
  if (
    typeof data?.server === "string" &&
    typeof data.tool === "string" &&
    CONTROL_PLANE_SERVER_NAME.test(data.server)
  )
    names.push(data.tool);
  return names.some((name) => ROUTINE_COORDINATION_TOOLS.has(name));
}

// Listed by name, never by prefix: a new Control Plane tool, such as one that
// posts a progress update, stays visible until it is added here on purpose.
const ROUTINE_COORDINATION_TOOLS = new Set([
  "cp_thread_send",
  "t3_thread_send",
  "cp_agent_message",
  "cp_agent_create",
  "cp_agent_read",
  "cp_agent_list",
  "cp_agent_peers",
  "cp_agent_peer_read",
  "cp_agent_stop",
  "cp_agent_settle",
  "cp_agent_reassign",
  "cp_agent_submit_backlog",
  "cp_status_set",
  "cp_status_list",
  "cp_task_list",
  "cp_task_update",
  "cp_task_bulk",
  "cp_task_delete",
  "cp_task_restore",
  "cp_task_reorder",
  "cp_task_handoff",
  "cp_task_intent_set",
  "cp_task_proposal_respond",
  "cp_schedule_list",
  "cp_schedule_create",
  "cp_schedule_update",
  "cp_schedule_delete",
  "memory_recall",
  "memory_record",
  "memory_supersede",
  "memory_inbox",
  "memory_accept",
  "memory_drop",
  "t3_thread_start",
  "t3_thread_list",
  "t3_thread_read",
  "t3_thread_wait",
  "t3_thread_interrupt",
]);

function resolveControlPlaneMcpToolPresentation(
  value: string | undefined,
  status: string | undefined,
  data?: unknown,
): WorkEntryToolPresentation | null {
  if (!value) return null;
  const name = normalizeCompactToolLabel(value).replace(CONTROL_PLANE_TOOL_PREFIX, "");
  if (!Object.hasOwn(CP_MCP_TOOL_LABELS, name)) return null;

  const [action, running, completed, detail] = CP_MCP_TOOL_LABELS[name]!;
  const verb =
    status === "inProgress"
      ? running
      : status === "completed"
        ? completed
        : status === "failed"
          ? `Failed to ${action.toLowerCase()}`
          : status === "declined"
            ? `Declined to ${action.toLowerCase()}`
            : status === "stopped"
              ? `Stopped ${running.toLowerCase()}`
              : running;

  const actionKind = Object.hasOwn(PR_TOOL_ACTIONS, name) ? PR_TOOL_ACTIONS[name] : undefined;
  const payload = asRecord(data);
  const input =
    asRecord(payload?.arguments) ?? asRecord(payload?.input) ?? asRecord(payload?.rawInput);
  if (name === "cp_thread_send" || name === "t3_thread_send") {
    // A call by thread id carries no name in its arguments; the result names it.
    const threadTitle = agentThreadNameFromUnknown(data) ?? sentThreadTitleFromToolData(payload);
    const source = { kind: "agent" as const, ...(threadTitle ? { threadTitle } : {}) };
    const peer = threadTitle ?? "an agent";
    const displayName =
      status === "inProgress"
        ? agentMessageToolLabel(source, "inProgress")
        : status === "failed"
          ? `Failed to message ${peer}`
          : status === "declined"
            ? `Declined to message ${peer}`
            : status === "stopped"
              ? `Stopped messaging ${peer}`
              : agentMessageToolLabel(source);
    const linkThreadId = sentThreadIdFromToolData(payload, input);
    return {
      displayName,
      icon: "agent-messages" as const,
      action: undefined,
      ...(linkThreadId ? { linkThreadId } : {}),
    };
  }
  if (name === "cp_agent_create" || name === "cp_agent_stop" || name === "cp_agent_settle") {
    // "Started <title>", "Stopped <agent>" and "Settled <agent>"; an agent named by its id reads as "an agent".
    const agent = nonEmptyString(name === "cp_agent_create" ? input?.title : input?.agent)?.trim();
    const linkThreadId = sentThreadIdFromToolData(payload, input);
    return {
      displayName: `${verb} ${agent && !isOpaqueThreadId(agent) ? agent : detail}`,
      icon: "t3-code" as const,
      ...(linkThreadId ? { linkThreadId } : {}),
    };
  }
  const urlTarget = typeof input?.url === "string" ? parseChangeRequestUrl(input.url) : null;
  const number = urlTarget?.number ?? input?.number;
  const target =
    actionKind !== undefined &&
    actionKind !== "list-prs" &&
    typeof number === "number" &&
    Number.isSafeInteger(number) &&
    number > 0
      ? `PR #${number}`
      : detail;
  return {
    displayName: `${verb} ${target}`,
    icon:
      actionKind !== undefined
        ? ("pull-request" as const)
        : name.startsWith("preview_")
          ? ("browser" as const)
          : name.startsWith("device_")
            ? ("device" as const)
            : ("t3-code" as const),
    ...(actionKind === undefined ? {} : { action: actionKind }),
  };
}

/** Latest live activity stays present-tense unless the call itself failed, declined, or stopped. */
export function liveActivityToolStatus(status: string | undefined, presentTense: boolean) {
  if (status === "failed" || status === "declined" || status === "stopped") return status;
  if (presentTense || status === "inProgress") return "inProgress";
  return "completed";
}

/** Resolves tool identity before choosing labels or icons in either client. */
export function resolveWorkEntryToolPresentation(
  entry: Pick<WorkLogPresentationEntry, "label" | "toolTitle" | "toolData" | "toolLifecycleStatus">,
  fallbackStatus?: "inProgress" | "completed",
) {
  const status = entry.toolLifecycleStatus ?? fallbackStatus;
  const data = entry.toolData;
  if (data !== null && typeof data === "object") {
    if (
      "server" in data &&
      typeof data.server === "string" &&
      "tool" in data &&
      typeof data.tool === "string"
    ) {
      return resolveControlPlaneMcpToolPresentation(`${data.server}.${data.tool}`, status, data);
    }
    if ("toolName" in data && typeof data.toolName === "string") {
      return resolveControlPlaneMcpToolPresentation(data.toolName, status, data);
    }
  }

  return (
    resolveControlPlaneMcpToolPresentation(entry.toolTitle, status, data) ??
    resolveControlPlaneMcpToolPresentation(entry.label, status, data)
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

// The server slims MCP results to their first line, which can cut the JSON
// short, so the id is matched rather than parsed.
const SENT_THREAD_ID_PATTERN = /"threadId"\s*:\s*"([^"\\]+)"/;
// Only a complete string: a title the slimming cut short has no closing quote.
const SENT_THREAD_TITLE_PATTERN = /"threadTitle"\s*:\s*("(?:[^"\\]|\\.)*")/;

/** The title a `cp_thread_send` result reports for the thread it reached. */
function sentThreadTitleFromToolData(payload: Record<string, unknown> | null): string | undefined {
  const item = asRecord(payload?.item);
  const state = asRecord(payload?.state);
  for (const result of [item?.result, payload?.result, state?.output, payload?.rawOutput]) {
    const record = asRecord(result);
    let title =
      nonEmptyString(asRecord(record?.structuredContent)?.threadTitle) ??
      nonEmptyString(record?.threadTitle);
    if (title === null) {
      const quoted = SENT_THREAD_TITLE_PATTERN.exec(commandResultContent(result) ?? "")?.[1];
      if (quoted) {
        try {
          title = nonEmptyString(JSON.parse(quoted));
        } catch {
          title = null;
        }
      }
    }
    const trimmed = title?.trim();
    if (trimmed && !isOpaqueThreadId(trimmed)) return trimmed;
  }
  return undefined;
}

/**
 * The thread a `cp_thread_send`, `cp_agent_create` or `cp_agent_stop`
 * reached. Each result names it (`threadId`) even when the call addressed it
 * by title only; a call that never returned falls back to the `threadId`
 * argument.
 */
function sentThreadIdFromToolData(
  payload: Record<string, unknown> | null,
  input: Record<string, unknown> | null,
): ThreadId | undefined {
  const item = asRecord(payload?.item);
  const state = asRecord(payload?.state);
  for (const result of [item?.result, payload?.result, state?.output, payload?.rawOutput]) {
    const record = asRecord(result);
    const structured =
      nonEmptyString(asRecord(record?.structuredContent)?.threadId) ??
      nonEmptyString(record?.threadId);
    const text = structured === null ? commandResultContent(result) : null;
    const threadId = structured ?? (text ? SENT_THREAD_ID_PATTERN.exec(text)?.[1] : undefined);
    if (threadId?.trim()) return ThreadId.make(threadId.trim());
  }
  const argument = nonEmptyString(input?.threadId);
  return argument ? ThreadId.make(argument.trim()) : undefined;
}

function commandResultContent(value: unknown): string | null {
  const direct = nonEmptyString(value);
  if (direct) return direct;

  const directContent = Array.isArray(value) ? value : null;
  const record = asRecord(value);
  const content = record?.content;
  const contentText = nonEmptyString(content);
  if (contentText) return contentText;
  const blocks = directContent ?? (Array.isArray(content) ? content : null);
  if (!blocks) return null;

  const chunks = blocks.flatMap((entry) => {
    const text = nonEmptyString(entry) ?? nonEmptyString(asRecord(entry)?.text);
    return text ? [text] : [];
  });
  return chunks.length > 0 ? chunks.join("\n") : null;
}

/** Returns provider command output before it is formatted for a work-log row. */
export function extractCommandOutputText(dataValue: unknown): string | null {
  const data = asRecord(dataValue);
  const item = asRecord(data?.item);
  const itemResult = asRecord(item?.result);
  const rawOutput = asRecord(data?.rawOutput);
  const outputStreams = [
    nonEmptyString(rawOutput?.stdout),
    nonEmptyString(rawOutput?.stderr),
  ].filter((value): value is string => value !== null);
  const acpContent = Array.isArray(data?.content)
    ? data.content
        .flatMap((entryValue) => {
          const entry = asRecord(entryValue);
          const content = asRecord(entry?.content);
          const text = entry?.type === "content" ? nonEmptyString(content?.text) : null;
          return text ? [text] : [];
        })
        .join("\n")
    : null;

  const candidates = [
    item?.aggregatedOutput,
    itemResult?.content,
    data?.rawOutput,
    rawOutput?.content,
    outputStreams.length > 0 ? outputStreams.join("\n") : null,
    rawOutput?.output,
    acpContent,
    data?.result,
  ];
  for (const candidate of candidates) {
    const text = commandResultContent(candidate);
    if (text) return text;
  }
  return null;
}

/**
 * Ingestion caps tool details at 180 chars and appends "...", so a long command
 * echo no longer equals the command it repeats. Treat a truncated prefix of the
 * command as the same echo.
 */
function textRepeatsCommand(text: string, commands: ReadonlyArray<string | null>): boolean {
  const truncated = text.endsWith("...")
    ? text.slice(0, -3)
    : text.endsWith("\u2026")
      ? text.slice(0, -1)
      : null;
  return commands.some((candidate) => {
    const command = candidate?.trim();
    if (!command) return false;
    if (command === text) return true;
    return (
      truncated !== null &&
      truncated.length > 0 &&
      command.length > truncated.length &&
      command.startsWith(truncated)
    );
  });
}

/**
 * Decides whether a command row's `detail` is a synthetic echo of the command
 * rather than real output. OpenCode stores completed output in `detail` with no
 * other output channel, so plain equality is only treated as synthetic when the
 * payload shape shows the detail came from the command: Codex item metadata,
 * an ACP tool call (`data.toolCallId`, `kind: "execute"`), a Claude tool-name
 * prefix, or no structured command at all.
 */
export function commandDetailRepeatsCommand(input: {
  readonly detail: string;
  readonly command: string | null;
  readonly rawCommand: string | null;
  readonly toolName: unknown;
  readonly data: unknown;
}): boolean {
  const toolName = nonEmptyString(input.toolName)?.trim();
  const detail = input.detail.trim();
  const commands = [input.command, input.rawCommand];
  if (toolName) {
    const prefix = `${toolName}:`;
    if (detail.toLowerCase().startsWith(prefix.toLowerCase())) {
      const unprefixed = detail.slice(prefix.length).trim();
      if (textRepeatsCommand(unprefixed, commands)) return true;
    }
  }

  if (!textRepeatsCommand(detail, commands)) return false;

  const data = asRecord(input.data);
  const item = asRecord(data?.item);
  const itemInput = asRecord(item?.input);
  const itemResult = asRecord(item?.result);
  const hasStructuredCommand = [
    item?.command,
    itemInput?.command,
    itemResult?.command,
    data?.command,
  ].some((value) =>
    Array.isArray(value)
      ? value.some((part) => nonEmptyString(part) !== null)
      : nonEmptyString(value) !== null,
  );
  return (
    !hasStructuredCommand ||
    item !== null ||
    data?.toolCallId !== undefined ||
    nonEmptyString(data?.kind)?.toLowerCase() === "execute"
  );
}

export function workLogEntryIsToolLike(entry: WorkLogPresentationEntry): boolean {
  if (entry.tone === "tool" || entry.tone === "thinking" || entry.tone === "error") return true;
  if (entry.command !== undefined && entry.command.trim().length > 0) return true;
  if (entry.requestKind !== undefined) return true;
  return entry.itemType !== undefined && isToolLifecycleItemType(entry.itemType);
}

/** Maps item and task status to the status shown on a work-log row. */
export function extractWorkLogToolLifecycleStatus(
  payloadValue: unknown,
): WorkLogToolLifecycleStatus | undefined {
  const payload = asRecord(payloadValue);
  switch (payload?.status) {
    case "pending":
    case "running":
    case "waiting":
      return "inProgress";
    case "cancelled":
    case "interrupted":
      return "stopped";
    case "idle":
      // A batch becomes idle when its parent turn ends. Other idle tasks can resume.
      return payload.taskType === "subagent_batch" ? "stopped" : undefined;
    case "inProgress":
    case "completed":
    case "failed":
    case "declined":
    case "stopped":
      return payload.status;
    default:
      return undefined;
  }
}

// Some providers report completion even when the output describes a failure.
function toolDetailTextLooksLikeFailure(text: string): boolean {
  const normalized = text.toLowerCase();
  return (
    normalized.includes("file not found") ||
    normalized.includes("no files found") ||
    normalized.includes("enoent") ||
    normalized.includes("no such file or directory") ||
    normalized.includes("no such file") ||
    normalized.includes("commandnotfoundexception") ||
    normalized.includes("command not found") ||
    (normalized.includes("cannot find path") && normalized.includes("because it does not exist")) ||
    (normalized.includes("is not recognized") && normalized.includes("the term '")) ||
    normalized.includes("is not recognized as the name of a cmdlet") ||
    normalized.includes("a parameter cannot be found that matches parameter name") ||
    /<exited with exit code\s+[1-9]\d*\s*>/i.test(text) ||
    /exit(?:ed)? with exit code\s+[1-9]\d*/i.test(text) ||
    /exit code\s*[:\s]\s*[1-9]\d*\b/i.test(text)
  );
}

function workEntryIndicatesToolFailureFromOutput(
  entry: WorkLogPresentationEntry,
  includeCommand: boolean,
): boolean {
  if (
    entry.tone === "error" ||
    entry.toolLifecycleStatus === "failed" ||
    entry.toolLifecycleStatus === "declined"
  ) {
    return true;
  }
  if (!workLogEntryIsToolLike(entry)) return false;
  const output = includeCommand
    ? [entry.detail, entry.command].filter(Boolean).join("\n")
    : (entry.detail ?? "");
  return output.length > 0 && toolDetailTextLooksLikeFailure(output);
}

/** Includes legacy activities that stored error output in the command field. */
export function workEntryIndicatesToolFailure(entry: WorkLogPresentationEntry): boolean {
  return workEntryIndicatesToolFailureFromOutput(entry, true);
}

/** Checks rendered output without treating the user's command as an error. */
export function workEntryDisplayIndicatesToolFailure(entry: WorkLogPresentationEntry): boolean {
  return workEntryIndicatesToolFailureFromOutput(entry, false);
}

/** Decides whether the row can show a success marker. */
export function workEntryIndicatesToolSuccess(entry: WorkLogPresentationEntry): boolean {
  return (
    workLogEntryIsToolLike(entry) &&
    !workEntryIndicatesToolFailure(entry) &&
    entry.tone !== "thinking" &&
    entry.toolLifecycleStatus !== "inProgress" &&
    entry.toolLifecycleStatus !== "stopped"
  );
}

const CODE_SEARCH_TOOL_NAMES = new Set(["grep", "glob"]);
const CODE_SEARCH_PROGRAMS = new Set(["rg", "grep", "egrep", "fgrep", "ag", "ack", "git-grep"]);

function entryCommandText(entry: WorkLogPresentationEntry): string | null {
  return nonEmptyString(entry.command)?.trim() ?? null;
}

/**
 * A code search: a Grep or Glob tool call (Claude's carries a `path`, which
 * must not read as an edited file), an `rg` or `grep` command, or a provider
 * search item named grep.
 */
function workLogEntryIsLocalCodeSearch(entry: WorkLogPresentationEntry): boolean {
  const toolName = nonEmptyString(asRecord(entry.toolData)?.toolName)?.trim().toLowerCase();
  if (toolName && CODE_SEARCH_TOOL_NAMES.has(toolName)) return true;
  const detailTool = /^(grep|glob):/i.exec(entry.detail?.trim() ?? "")?.[1];
  if (detailTool && entry.itemType === "dynamic_tool_call") return true;
  const command = entryCommandText(entry);
  if (command) {
    const program = commandProgramName(command)?.toLowerCase();
    if (program && CODE_SEARCH_PROGRAMS.has(program)) return true;
    if (program === "git" && /\bgit\s+grep\b/.test(command)) return true;
  }
  return (
    entry.itemType === "web_search" &&
    /\bgrep\b/i.test(normalizeCompactToolLabel(entry.toolTitle ?? entry.label))
  );
}

/** `gh pr create`: the row the Icons board calls "Opened a pull request". */
function workLogEntryOpensPullRequest(entry: WorkLogPresentationEntry): boolean {
  const command = entryCommandText(entry);
  return (
    command !== null && commandProgramName(command) === "gh" && /\bgh\s+pr\s+create\b/.test(command)
  );
}

export function toolGroupAction(entry: WorkLogPresentationEntry): ToolGroupAction {
  if (
    entry.sourceActivityKind === "approval.requested" ||
    entry.sourceActivityKind === "approval.resolved" ||
    entry.sourceActivityKind === "provider.approval.respond.failed"
  ) {
    return "update";
  }
  const presentation = resolveWorkEntryToolPresentation(entry);
  if (presentation?.action !== undefined) return presentation.action;
  if (presentation?.icon === "browser") return "browser";
  if (presentation?.icon === "device") return "device";
  if (workLogEntryIsLocalCodeSearch(entry)) return "code-search";
  if (workLogEntryOpensPullRequest(entry)) return "open-pr";
  if (
    entry.requestKind === "file-read" ||
    entry.itemType === "image_view" ||
    entry.viewedImagePath !== undefined ||
    (entry.itemType === "dynamic_tool_call" &&
      entry.toolTitle?.trim().toLowerCase() === "read file")
  ) {
    return "read";
  }
  if (
    entry.requestKind === "file-change" ||
    entry.itemType === "file_change" ||
    (entry.changedFiles?.length ?? 0) > 0
  ) {
    return "edit";
  }
  if (entry.requestKind === "command" || entry.itemType === "command_execution" || entry.command) {
    return "command";
  }
  if (entry.itemType === "web_search") return "search";
  return workLogEntryIsToolLike(entry) ? "other" : "update";
}

export function workEntryViewedImagePath(entry: WorkLogPresentationEntry): string | null {
  const viewedImagePath = entry.viewedImagePath?.trim();
  if (
    viewedImagePath !== undefined &&
    !/[\r\n]/.test(viewedImagePath) &&
    isWorkspaceImagePreviewPath(viewedImagePath)
  ) {
    return viewedImagePath;
  }
  const detail = entry.detail?.trim();
  return toolGroupAction(entry) === "read" &&
    detail !== undefined &&
    !/[\r\n]/.test(detail) &&
    isWorkspaceImagePreviewPath(detail)
    ? detail
    : null;
}

export interface ViewedImageAsset {
  readonly resource: Extract<AssetResource, { readonly _tag: "media-file" }>;
  readonly alt: string;
  readonly srcFragment: string;
}

export function resolveViewedImageAsset(
  source: string,
  input: {
    readonly threadId: ThreadId;
    readonly workspaceRoot?: string | null | undefined;
  },
): ViewedImageAsset | null {
  // A relative path with no known workspace still names a media-file relative
  // to the thread's workspace, so classify against "." and drop the prefix.
  const imageSource = classifyMarkdownImageSource(source, input.workspaceRoot ?? ".");
  if (imageSource._tag !== "WorkspaceFile") return null;
  const resolvedFilePath =
    input.workspaceRoot == null && imageSource.path.startsWith("./")
      ? imageSource.path.slice(2)
      : imageSource.path;

  const media = resolveMediaSource(source, {
    threadId: input.threadId,
    workspaceRoot: input.workspaceRoot,
    resolvedFilePath,
  });
  if (media === null || media.access !== "environment") return null;
  return { resource: media.resource, alt: media.name, srcFragment: media.srcFragment };
}

function toolGroupActionCount(
  action: ToolGroupAction,
  entries: ReadonlyArray<WorkLogPresentationEntry>,
): number {
  if (action !== "edit") return entries.length;

  const changedFiles = new Set<string>();
  let editsWithoutFileDetails = 0;
  for (const entry of entries) {
    if (!entry.changedFiles || entry.changedFiles.length === 0) {
      editsWithoutFileDetails += 1;
      continue;
    }
    for (const file of entry.changedFiles) changedFiles.add(file);
  }
  return changedFiles.size + editsWithoutFileDetails;
}

function toolGroupActionLabel(action: ToolGroupAction, count: number): string {
  switch (action) {
    case "open-pr":
      return count === 1 ? "Opened a pull request" : `Opened ${count} pull requests`;
    case "link-pr":
      return `Linked ${count} ${count === 1 ? "pull request" : "pull requests"}`;
    case "unlink-pr":
      return `Unlinked ${count} ${count === 1 ? "pull request" : "pull requests"}`;
    case "list-prs":
      return count === 1
        ? "Checked linked pull requests"
        : `Checked linked pull requests ${count} times`;
    case "read":
      return `Read ${count} ${count === 1 ? "file" : "files"}`;
    case "edit":
      return `Edited ${count} ${count === 1 ? "file" : "files"}`;
    case "command":
      return `Ran ${count} ${count === 1 ? "command" : "commands"}`;
    case "device":
      return `Used device controls ${count} ${count === 1 ? "time" : "times"}`;
    case "browser":
      return "Used the browser";
    case "search":
      return "Searched the web";
    case "code-search":
      return "Searched code";
    case "other":
      return `Used ${count} ${count === 1 ? "tool" : "tools"}`;
    case "update":
      return `Received ${count} ${count === 1 ? "update" : "updates"}`;
  }
}

export function summarizeToolGroup(entries: ReadonlyArray<WorkLogPresentationEntry>): string {
  const summaryEntries = omitSupersededLifecycleMarkers(entries, (entry) => entry);
  const sources = new Map<string, ToolActivitySource>();
  const groupedEntries = new Map<ToolGroupAction, WorkLogPresentationEntry[]>();
  for (const entry of summaryEntries) {
    if (entry.toolSource && resolveWorkEntryToolPresentation(entry)?.icon !== "pull-request") {
      sources.set(entry.toolSource.key, entry.toolSource);
      continue;
    }
    const action = toolGroupAction(entry);
    const group = groupedEntries.get(action);
    if (group) group.push(entry);
    else groupedEntries.set(action, [entry]);
  }
  const labels = [...groupedEntries].map(([action, actionEntries]) =>
    toolGroupActionLabel(action, toolGroupActionCount(action, actionEntries)),
  );
  if (sources.size > 0) {
    const sourceValues = [...sources.values()];
    const sourceNames = sourceValues.map((source) => source.name);
    const formattedNames =
      sourceNames.length < 2
        ? sourceNames[0]!
        : sourceNames.length === 2
          ? sourceNames.join(" and ")
          : `${sourceNames.slice(0, -1).join(", ")}, and ${sourceNames.at(-1)}`;
    const allIntegrations = sourceValues.every((source) => source.kind === "integration");
    labels.unshift(
      `Used ${formattedNames}${allIntegrations ? ` ${sources.size === 1 ? "integration" : "integrations"}` : ""}`,
    );
  }
  const sentenceLabels = labels.map((label, index) =>
    index === 0 ? label : label.charAt(0).toLowerCase() + label.slice(1),
  );
  if (sentenceLabels.length < 2) return sentenceLabels[0] ?? "";
  if (sentenceLabels.length === 2) return sentenceLabels.join(" and ");
  return `${sentenceLabels.slice(0, -1).join(", ")}, and ${sentenceLabels.at(-1)}`;
}

export function omitSupersededLifecycleMarkers<T>(
  entries: readonly T[],
  workEntryFor: (entry: T) => WorkLogPresentationEntry,
): T[] {
  const laterTerminalIdentities = new Set<string>();
  const reversedEntries: T[] = [];

  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    const workEntry = workEntryFor(entry);
    const normalizedLabel = normalizeCompactToolLabel(workEntry.toolTitle ?? workEntry.label);
    const identity = [
      workEntry.turnId ?? "no-turn",
      workEntry.itemType ?? "",
      normalizedLabel,
    ].join("\u001f");
    const activityKind = workEntry.sourceActivityKind;
    const isStatuslessIdlessMarker =
      workEntry.toolCallId === undefined &&
      workEntry.toolLifecycleStatus === undefined &&
      (activityKind === "tool.started" || activityKind === "tool.updated");
    if (isStatuslessIdlessMarker && laterTerminalIdentities.has(identity)) continue;

    reversedEntries.push(entry);
    if (
      activityKind === "tool.completed" ||
      (workEntry.toolLifecycleStatus !== undefined &&
        workEntry.toolLifecycleStatus !== "inProgress")
    ) {
      laterTerminalIdentities.add(identity);
    }
  }

  // Hermes lacks toReversed; this array is local, so reversing it cannot mutate the input.
  // oxlint-disable-next-line unicorn/no-array-reverse
  return reversedEntries.reverse();
}

export function toolGroupSummaryKind(
  entries: ReadonlyArray<WorkLogPresentationEntry>,
): ToolGroupSummaryKind {
  if (
    entries.length > 0 &&
    entries.every((entry) => resolveWorkEntryToolPresentation(entry)?.icon === "pull-request")
  )
    return "pull-request";
  const actions = new Set(entries.map(toolGroupAction));
  if (actions.size !== 1) return "mixed";

  const action = actions.values().next().value!;
  if (action !== "other") return action;

  const fallbackKinds = new Set(
    entries.map((entry): ToolGroupSummaryKind => {
      if (entry.itemType === "mcp_tool_call") return "other";
      if (entry.itemType === "dynamic_tool_call") return "dynamic-tool";
      if (entry.itemType === "collab_agent_tool_call" || entry.taskId) return "agent-tool";
      if (entry.tone === "thinking") return "agent-tool";
      if (entry.tone === "tool") return "tone-tool";
      return "other";
    }),
  );
  return fallbackKinds.size === 1 ? fallbackKinds.values().next().value! : "mixed";
}

const SUMMARY_LABELED_ACTIONS: ReadonlySet<ToolGroupAction> = new Set([
  "edit",
  "code-search",
  "search",
  "open-pr",
]);

/**
 * A lone tool call that reads as its group summary on the Icons board
 * ("Edited 1 file", "Searched code", "Searched the web", "Opened a pull
 * request") rather than as its raw command or tool title.
 */
export function singleEntryUsesSummaryLabel(entry: WorkLogPresentationEntry): boolean {
  return SUMMARY_LABELED_ACTIONS.has(toolGroupAction(entry));
}

/**
 * Browser rows always draw the Browser glyph (Icons board, "Used the
 * browser"), never the open page's favicon or the browser app's logo.
 */
export function workEntryRowToolIcon(
  entry: WorkLogPresentationEntry & {
    readonly toolSurface?: string | undefined;
    readonly toolIcon?: ToolActivityIcon | undefined;
  },
): ToolActivityIcon | undefined {
  if (entry.toolSurface === "browser" || toolGroupAction(entry) === "browser") return undefined;
  return entry.toolIcon ?? entry.toolSource?.icon;
}
