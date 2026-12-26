import {
  isOpaqueThreadId,
  type OrchestrationLatestTurn,
  type OrchestrationThreadActivity,
} from "@cp/contracts";
import { commandProgramName } from "@cp/client-runtime/work-log/command-label";

import { coordinatorThinkingSince, type SessionActivityLabel } from "./sessionActivity.ts";

/** What a coordinator's single live line describes. */
export interface CoordinatorActivity {
  readonly id: string;
  readonly label: string;
  /** Null for a phase that owns the line without being a step, such as compaction. */
  readonly startedAt: string | null;
  readonly running: boolean;
}

const LABEL_LIMIT = 72;
const NAME_LIMIT = 48;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function truncate(value: string, limit: number) {
  const line = value.replace(/\s+/g, " ").trim();
  return line.length > limit ? `${line.slice(0, limit - 1).trimEnd()}…` : line;
}

// Only verbs listed here change form. Any other first word stays as written.
const VERBS: Readonly<Record<string, string>> = {
  commit: "Committing",
  get: "Getting",
  put: "Putting",
  run: "Running",
  set: "Setting",
  stop: "Stopping",
};
for (const verb of (
  "add apply build check clean clone collect compare compile confirm copy count create " +
  "delete download extract fetch find fix generate inspect install kill launch list load look " +
  "locate measure merge monitor move open poll prepare print publish pull push read rebase " +
  "remove rename restart review save search show start summarize sync test update upload " +
  "validate verify view wait watch write"
).split(" ")) {
  const stem = verb.endsWith("e") ? verb.slice(0, -1) : verb;
  (VERBS as Record<string, string>)[verb] = `${stem[0]!.toUpperCase()}${stem.slice(1)}ing`;
}

/**
 * A provider's own description of a command, in the present tense. Returns null
 * for anything that looks like a command, path, address, identifier or
 * credential: the line then falls back to a generic phrase. This is a best
 * effort. A secret that reads like an ordinary word still gets through.
 */
function plainDescription(value: unknown, command: string | null): string | null {
  const description = text(value)?.split(/\r?\n/)[0]?.trim().replace(/\.$/, "");
  if (!description || command?.includes(description)) return null;
  // Before versions are dropped below, since an IPv4 address looks like one.
  if (
    /\b\d{1,3}(?:\.\d{1,3}){3}\b/.test(description) ||
    /(?:[0-9a-f]{0,4}:){2,}/i.test(description)
  )
    return null;
  const words = description.replace(/\bv?\d+(?:\.\d+)+\b/g, "");
  if (
    /[`$|<>{}=;\\~@/]|&&/.test(words) ||
    /(?:^|\s)-{1,2}\w/.test(words) ||
    /\w[._]\w/.test(words) ||
    /\b(?=[a-f]*\d)[0-9a-f]{7,}\b/i.test(words) ||
    /\b(?=\w*\d)(?=\w*[a-z])\w{12,}\b/i.test(words) ||
    /\b(?=(?:\w*\d){3})(?=\w*[a-z])\w{8,}\b/i.test(words) ||
    /\b(?:sk|pk|rk|xox[a-z])-\w/i.test(words) ||
    /\b(?:AKIA|ASIA|AIza|eyJ)\w/.test(words) ||
    /\S{25,}/.test(words) ||
    /\b(?:password|passwd|passphrase|passcode|secret|token|credential|bearer|pin|(?:api)?key)s?\b/i.test(
      words,
    )
  )
    return null;
  const [first = "", ...rest] = description.split(" ");
  const verb = Object.hasOwn(VERBS, first.toLowerCase()) ? VERBS[first.toLowerCase()] : undefined;
  const lead = verb ?? `${first.charAt(0).toUpperCase()}${first.slice(1)}`;
  return [lead, ...rest].join(" ");
}

function commandText(data: Record<string, unknown> | null): string | null {
  const item = record(data?.item);
  const value = data?.command ?? item?.command ?? record(data?.input)?.command;
  return Array.isArray(value) ? text(value.join(" ")) : text(value);
}

function commandLabel(data: Record<string, unknown> | null) {
  const command = commandText(data);
  const description = plainDescription(record(data?.activityHint)?.description, command);
  if (description) return description;
  if (!command) return "Running a command";
  switch (commandProgramName(command)?.toLowerCase()) {
    case "rg":
    case "grep":
    case "find":
    case "fd":
      return "Searching files";
    case "cat":
    case "head":
    case "tail":
    case "sed":
    case "less":
      return "Reading files";
    case "sleep":
      return "Waiting";
  }
  if (
    /\b(?:vitest|jest|pytest|(?:vp|cargo|go) test|(?:pnpm|npm|yarn|bun) (?:run )?test)\b/.test(
      command,
    )
  )
    return "Running tests";
  return "Running a command";
}

const CONTROL_PLANE = /^(?:mcp__)?(?:cplane|t3-code|t3_code|t3code)(?:__|\s*·\s*|[.:/_])/i;

/** The Control Plane tool behind a call, whichever provider reported it. */
function controlPlaneTool(payload: Record<string, unknown>, data: Record<string, unknown> | null) {
  const item = record(data?.item);
  const names = [
    text(item?.server) && text(item?.tool) ? `${item!.server}.${item!.tool}` : null,
    text(data?.toolName),
    text(payload.title),
  ];
  for (const name of names) {
    if (name && CONTROL_PLANE.test(name)) return name.replace(CONTROL_PLANE, "");
  }
  return null;
}

function callInput(data: Record<string, unknown> | null) {
  return record(data?.input) ?? record(record(data?.item)?.arguments) ?? record(data?.arguments);
}

function newAgentName(data: Record<string, unknown> | null) {
  const input = callInput(data);
  const title =
    text(input?.title) ?? text(input?.threadTitle) ?? text(record(data?.activityHint)?.agent);
  return title && !isOpaqueThreadId(title) ? truncate(title, NAME_LIMIT) : "an agent";
}

/** Callers address agents with anything from a title to a path, so show only known titles. */
function agentName(
  data: Record<string, unknown> | null,
  agentTitle: (idOrTitle: string) => string | undefined,
) {
  const input = callInput(data);
  const targets = [
    record(data?.activityHint)?.agent,
    input?.title,
    input?.threadTitle,
    input?.to,
    input?.agent,
    input?.threadId,
  ];
  for (const value of targets) {
    const target = text(value);
    const name = target && text(agentTitle(target));
    if (name && !isOpaqueThreadId(name)) return truncate(name, NAME_LIMIT);
  }
  return "an agent";
}

function controlPlaneLabel(tool: string, name: () => string, newName: () => string) {
  switch (tool) {
    case "cp_thread_send":
    case "t3_thread_send":
    case "cp_agent_message":
      return `Messaging ${name()}`;
    case "cp_agent_create":
    case "t3_thread_start":
      return `Starting ${newName()}`;
    case "cp_agent_read":
    case "cp_agent_peer_read":
    case "t3_thread_read":
      return `Checking on ${name()}`;
    case "cp_agent_stop":
    case "t3_thread_interrupt":
      return `Stopping ${name()}`;
    case "cp_agent_settle":
      return `Settling ${name()}`;
    case "cp_agent_reassign":
      return "Moving work to another agent";
    case "cp_agent_list":
    case "cp_agent_peers":
    case "t3_thread_list":
      return "Checking agents";
    case "t3_thread_wait":
      return "Waiting for an agent";
    case "cp_agent_receipt":
      return "Recording progress";
    case "cp_agent_submit_backlog":
      return "Lining up work";
    case "cp_status_list":
      return "Checking the Status board";
    case "cp_status_set":
      return "Updating the Status board";
    case "cp_task_list":
      return "Checking tasks";
    case "cp_schedule_list":
      return "Checking schedules";
    case "memory_recall":
    case "memory_inbox":
      return "Checking memory";
    case "list_thread_pull_requests":
      return "Checking pull requests";
    case "link_pull_request":
      return "Linking a pull request";
    case "unlink_pull_request":
      return "Unlinking a pull request";
  }
  if (tool.startsWith("cp_task_")) return "Updating tasks";
  if (tool.startsWith("cp_schedule_")) return "Updating schedules";
  if (tool.startsWith("cp_assistant_")) return "Checking on Projects";
  if (tool.startsWith("memory_")) return "Updating memory";
  if (tool.startsWith("preview_")) return "Using the browser";
  if (tool.startsWith("device_")) return "Using a test device";
  return "Working in Control Plane";
}

/**
 * Plain words for one tool call. Provider item types are only a fallback:
 * Claude files every tool with "agent" in its name under subagents. Raw
 * commands, tool names, paths and arguments never reach the result.
 */
function toolActivityLabel(
  payload: Record<string, unknown>,
  agentTitle: (idOrTitle: string) => string | undefined,
): string {
  const data = record(payload.data);
  const own = controlPlaneTool(payload, data);
  if (own)
    return controlPlaneLabel(
      own,
      () => agentName(data, agentTitle),
      () => newAgentName(data),
    );
  if (payload.itemType === "command_execution") return commandLabel(data);
  switch (text(data?.toolName)?.toLowerCase()) {
    case "read":
      return payload.itemType === "image_view" ? "Looking at an image" : "Reading a file";
    case "grep":
    case "glob":
      return "Searching files";
    case "webfetch":
      return "Reading a web page";
    case "toolsearch":
      return "Finding the right tool";
    case "skill":
      return "Reading instructions";
    case "todowrite":
    case "taskcreate":
    case "taskupdate":
    case "tasklist":
      return "Updating the plan";
    case "sendmessage":
      return "Messaging an agent";
    case "taskstop":
      return "Stopping a background step";
  }
  switch (payload.itemType) {
    case "file_change":
      return "Editing files";
    case "web_search":
      return "Searching the web";
    case "image_view":
      return "Looking at an image";
    case "collab_agent_tool_call":
      return "Working with an agent";
    case "mcp_tool_call": {
      const source = record(payload.toolSource);
      const name = source?.kind === "integration" ? text(source.name) : null;
      return name ? `Using ${truncate(name, NAME_LIMIT)}` : "Using a connected app";
    }
    default:
      return "Using a tool";
  }
}

let latest: CoordinatorActivity | null = null;

/** Keeps one identity while nothing visible changed, so events do not re-render the line. */
function stable(next: CoordinatorActivity): CoordinatorActivity {
  if (
    latest?.id !== next.id ||
    latest.label !== next.label ||
    latest.startedAt !== next.startedAt ||
    latest.running !== next.running
  )
    latest = next;
  return latest;
}

/**
 * The newest running call of the live turn, else its newest finished one.
 * Null when no turn is live, so the line never outlives its turn. Session
 * phases such as compaction take the line first.
 */
export function coordinatorActivity(input: {
  readonly activities: readonly Pick<
    OrchestrationThreadActivity,
    "id" | "kind" | "turnId" | "createdAt" | "payload"
  >[];
  readonly turn:
    | Pick<
        OrchestrationLatestTurn,
        "turnId" | "state" | "requestedAt" | "startedAt" | "completedAt"
      >
    | null
    | undefined;
  readonly sessionActivity: SessionActivityLabel;
  /** The title of a known agent addressed by thread id or title. */
  readonly agentTitle: (idOrTitle: string) => string | undefined;
}): CoordinatorActivity | null {
  const { turn } = input;
  if (!turn || coordinatorThinkingSince(turn) === null) return null;
  if (input.sessionActivity)
    return stable({ id: "session", label: input.sessionActivity, startedAt: null, running: true });

  const calls = new Map<
    string,
    { payload: Record<string, unknown>; startedAt: string; running: boolean }
  >();
  for (const activity of input.activities) {
    if (
      activity.turnId !== turn.turnId ||
      !/^tool\.(?:started|updated|completed)$/.test(activity.kind)
    )
      continue;
    const payload = record(activity.payload);
    // A subagent's own steps are not the coordinator's.
    if (!payload || payload.agentId || payload.parentToolUseId) continue;
    const id =
      text(payload.toolCallId) ?? `${String(payload.itemType)}:${String(payload.title ?? "")}`;
    const previous = calls.get(id);
    const ended =
      activity.kind === "tool.completed" ||
      (payload.status !== undefined && payload.status !== "inProgress");
    // Without a call id, a new start is a new call that reuses the identity.
    const restarted = !payload.toolCallId && activity.kind === "tool.started";
    if (restarted) calls.delete(id);
    calls.set(id, {
      payload,
      startedAt: restarted ? activity.createdAt : (previous?.startedAt ?? activity.createdAt),
      running: !ended && (restarted || previous?.running !== false),
    });
  }
  const entries = [...calls];
  const entry = entries.findLast(([, call]) => call.running) ?? entries.at(-1);
  if (!entry) return null;
  const [id, call] = entry;
  return stable({
    id,
    label: truncate(toolActivityLabel(call.payload, input.agentTitle), LABEL_LIMIT),
    startedAt: call.startedAt,
    running: call.running,
  });
}

/** The current title of an agent here or on a linked machine, by thread id or by that title. */
export function findAgentTitle(
  idOrTitle: string,
  threads: readonly { readonly id: string; readonly title: string }[],
  projects: readonly {
    readonly remoteAgents?: readonly { readonly threadId: string; readonly title: string }[];
  }[],
): string | undefined {
  const remote = projects.flatMap(({ remoteAgents }) => remoteAgents ?? []);
  return (
    threads.find(({ id }) => id === idOrTitle) ??
    remote.find(({ threadId }) => threadId === idOrTitle) ??
    [...threads, ...remote].find(({ title }) => title.trim() === idOrTitle.trim())
  )?.title;
}

const MIN_LABEL_MS = 700;
const LINGER_MS = 2_500;

export interface HeldCoordinatorActivity {
  readonly shown: CoordinatorActivity | null;
  readonly shownAt: number;
  /** Start of the newest call seen, so an old finished call never comes back. */
  readonly seen: string;
  /** When to call `holdCoordinatorActivity` again, or null when nothing is pending. */
  readonly wakeAt: number | null;
}

/**
 * Steadies the line across quick calls. A label stays up long enough to read,
 * and a finished call keeps its label briefly before the line returns to
 * Thinking. Uses local receipt times, so a server clock cannot stretch either.
 */
export function holdCoordinatorActivity(
  held: HeldCoordinatorActivity | null,
  next: CoordinatorActivity | null,
  now: number,
): HeldCoordinatorActivity {
  const startedAt = next?.startedAt ?? "";
  const seen = held && held.seen > startedAt ? held.seen : startedAt;
  const settle = (shown: CoordinatorActivity | null, wakeAt: number | null, shownAt = now) =>
    held?.shown === shown &&
    held.shownAt === shownAt &&
    held.seen === seen &&
    held.wakeAt === wakeAt
      ? held
      : { shown, shownAt, seen, wakeAt };
  if (!next) return settle(null, null, 0);

  const shown = held?.shown ?? null;
  // Behind a phase line such as Reconnecting, a finished call may have ended long ago.
  const afterPhase = shown !== null && shown.startedAt === null;
  const fresh = next.running || (held !== null && !afterPhase && startedAt > held.seen);
  if (fresh && shown?.label !== next.label) {
    const readableAt = held && shown ? held.shownAt + MIN_LABEL_MS : now;
    if (held && now < readableAt && shown?.startedAt !== null)
      // Leave `seen` alone so a call that finishes meanwhile still counts as new.
      return { ...held, wakeAt: readableAt };
    return settle(next, next.running ? null : now + LINGER_MS);
  }
  if (next.running) return settle(next, null, held?.shownAt);
  if (!held || !shown || shown.startedAt === null) return settle(null, null, 0);
  // Finished: count the linger from when this client saw it end.
  const until = shown.running || fresh ? now + LINGER_MS : (held.wakeAt ?? now + LINGER_MS);
  return now >= until
    ? settle(null, null, 0)
    : settle({ ...shown, running: false }, until, held.shownAt);
}

const ELAPSED_AFTER_MS = 10_000;

/** Whole milliseconds a running step has taken, once it is long enough to mention. */
export function coordinatorActivityElapsed(activity: CoordinatorActivity | null, now: number) {
  if (!activity?.running || activity.startedAt === null) return null;
  const elapsed = now - Date.parse(activity.startedAt);
  return elapsed >= ELAPSED_AFTER_MS ? elapsed : null;
}
