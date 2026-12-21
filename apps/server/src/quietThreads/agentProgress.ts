import type { QuietSummaryItem, RemoteAgentRecord } from "@t3tools/contracts";

export interface AgentPlanStep {
  readonly step: string;
  readonly status: string;
}

/** One agent a Project coordinator started, as the projection last recorded it. */
export interface AgentProgressRow {
  readonly threadId: string;
  readonly projectId: string;
  readonly title: string;
  readonly session: string | null;
  readonly lastError: string | null;
  readonly pendingInput: number;
  readonly turnState: string | null;
  readonly turnAt: string | null;
  readonly plan: readonly AgentPlanStep[] | null;
  readonly planAt: string | null;
  readonly updatedAt: string;
  /** Its own workers still active, local and linked. A manager's turn ending is not its finish. */
  readonly workers?: number;
  readonly coordinator?: string;
}

export const AGENT_ITEM_PREFIX = "agent:";

// Older events stay out so an upgrade or a reconnect never replays a backlog
// of finished agents. A live item already shown keeps updating while it lives;
// finishes and failures leave once stale, so settled agents never pile up.
const FRESH_MS = 15 * 60_000;
const LIVE_KINDS = new Set(["needs-input", "progress"]);
const TERMINAL_KINDS = new Set(["failed"]);
const ACTIVE_PHASES = new Set(["starting", "running", "waiting_for_approval", "waiting_for_input"]);

/**
 * Linked agents a coordinator started, read from the home's remote agent
 * store, as progress rows. A thread the local projection already lists keeps
 * its local row. Pending, lost, unreachable, stale, idle or undated records
 * say nothing: Status checkpoints already cover offline agents. Plans are
 * local only, so a running linked agent adds no row of its own.
 */
export function linkedAgentRows(
  records: readonly RemoteAgentRecord[],
  coordinator: string,
  local: ReadonlySet<string>,
): AgentProgressRow[] {
  const rows: AgentProgressRow[] = [];
  for (const r of records.toSorted(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.threadId.localeCompare(b.threadId),
  )) {
    const at = r.lastActivityAt;
    if (
      r.creatorThreadId !== coordinator ||
      local.has(r.threadId) ||
      r.state !== "open" ||
      r.unreachableSince ||
      !at ||
      r.lastPhase === "stale" ||
      r.lastPhase === "idle"
    )
      continue;
    const waiting = r.lastPhase === "waiting_for_approval" || r.lastPhase === "waiting_for_input";
    rows.push({
      threadId: r.threadId,
      coordinator: r.creatorThreadId,
      projectId: r.homeProjectId,
      title: r.title,
      session:
        r.lastPhase === "failed" ? "error" : r.lastPhase === "completed" ? "ready" : "running",
      lastError: null,
      pendingInput: waiting ? 1 : 0,
      turnState: r.lastPhase === "completed" ? "completed" : null,
      turnAt: at,
      plan: null,
      planAt: null,
      updatedAt: at,
    });
  }
  return rows;
}

/**
 * Active workers per creating thread, counting a thread known both locally and
 * through the linked store once. Local workers count while their session runs;
 * linked ones while pending or open in a non-terminal phase.
 */
export function activeWorkers(
  local: readonly { readonly threadId: string; readonly creator: string }[],
  records: readonly RemoteAgentRecord[],
): Map<string, number> {
  const byCreator = new Map<string, Set<string>>();
  const add = (creator: string, threadId: string) =>
    byCreator.set(creator, (byCreator.get(creator) ?? new Set()).add(threadId));
  for (const w of local) add(w.creator, w.threadId);
  for (const r of records)
    if ((r.state === "open" || r.state === "pending") && ACTIVE_PHASES.has(r.lastPhase))
      add(r.creatorThreadId, r.threadId);
  return new Map([...byCreator].map(([creator, ids]) => [creator, ids.size]));
}

const clip = (text: string, max: number) =>
  text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text;

// Only show single, human-readable plan steps. Logs, commands, identifiers
// and a manager's last prose response are not progress evidence.
function publicPhrase(value: string) {
  const line = value.trim().replace(/[.!?]+$/, "");
  if (
    !line ||
    line.length > 72 ||
    !/^[\p{L}\p{N}][\p{L}\p{N} ’',&()+-]*$/u.test(line.replace(/(\d)\.(?=\d)/g, "$1")) ||
    /\b(?:cp|mcp|threadId|turnId|requestId|pnpm|npm|git|node|bash|ssh|curl|[a-f0-9]{8,})\b/i.test(
      line,
    )
  )
    return;
  return line;
}

function reportLine(row: AgentProgressRow, children: readonly AgentProgressRow[], now: number) {
  const project = publicPhrase(row.title.replace(/^manager\s*:\s*/i, "")) ?? "Project";
  let latest = now - 5 * 60_000;
  let observedAt = row.updatedAt;
  let description: string | undefined;
  for (const source of [...children, row]) {
    if (source.pendingInput || source.session === "error" || source.turnState === "error") continue;
    if (source !== row && source.session !== "running") continue;
    if (!source.plan?.length || !source.planAt) {
      // Linked agents do not expose a plan. Only a recent, active assignment
      // can supply a task name, never a cached title alone.
      const assigned = Date.parse(source.turnAt ?? "");
      if (source.session !== "running" || !(assigned > latest && assigned <= now)) continue;
      const task = publicPhrase(source.title);
      if (!task || /^(worker|agent|manager|linked)\b/i.test(task)) continue;
      description = task;
      latest = assigned;
      observedAt = source.turnAt!;
      continue;
    }
    const at = Date.parse(source.planAt);
    if (!Number.isFinite(at) || at <= latest || at > now) continue;
    const active =
      source.session === "running"
        ? source.plan.find((step) => step.status === "inProgress")
        : undefined;
    // A recorded plan can name the next step. A turn boundary, settlement
    // or empty worker list cannot establish that the assignment is done.
    const step = active ?? source.plan.find((step) => step.status === "pending");
    const label = step && publicPhrase(step.step);
    if (!label) continue;
    latest = at;
    observedAt = source.planAt;
    description = active ? label : "Next: " + label;
  }
  return description
    ? { text: clip(project, 44) + " · " + description, at: observedAt }
    : undefined;
}

/**
 * Derive coordinator progress rows from child agent state. A row exists only
 * for something worth saying: input needed, a failure, a named next step, or plan
 * progress while running. Identical state yields identical rows, so the quiet
 * engine's value comparison suppresses empty or replayed updates. Live rows
 * (input needed, progress, a manager still waiting on workers) come before
 * failures.
 */
export function agentProgress(
  rows: readonly AgentProgressRow[],
  shown: ReadonlySet<string>,
  now: number,
): QuietSummaryItem[] {
  const items: QuietSummaryItem[] = [];
  const children = new Map<string, AgentProgressRow[]>();
  for (const row of rows) {
    if (!row.coordinator) continue;
    const owned = children.get(row.coordinator) ?? [];
    owned.push(row);
    children.set(row.coordinator, owned);
  }
  for (const row of rows) {
    const id = AGENT_ITEM_PREFIX + row.threadId;
    const manager = /^manager\s*:/i.test(row.title.trim());
    const title = manager
      ? (publicPhrase(row.title.trim().replace(/^manager\s*:\s*/i, "")) ?? "Project")
      : clip(row.title.trim() || "Agent", 80);
    const running = row.session === "running" || row.session === "starting";
    let kind: string;
    let text: string;
    let at: string;
    if (row.pendingInput > 0) {
      kind = "needs-input";
      text = `${title} needs input`;
      at = row.updatedAt;
    } else if (row.session === "error" || row.turnState === "error") {
      kind = "failed";
      const error = row.lastError?.trim().split("\n", 1)[0];
      const reason = error && publicPhrase(error);
      text = `${title} failed` + (reason ? `: ${clip(reason, 160)}` : "");
      at = row.turnAt ?? row.updatedAt;
    } else if (row.turnState === "completed" && !running) {
      const report = reportLine(row, children.get(row.threadId) ?? [], now);
      if (!report) continue;
      kind = "reported";
      text = report.text;
      at = report.at;
    } else if (running && row.plan?.length && row.planAt) {
      if (row.turnAt && Date.parse(row.planAt) < Date.parse(row.turnAt)) continue;
      const total = row.plan.length;
      const completed = row.plan.filter((s) => s.status === "completed").length;
      const next =
        row.plan.find((s) => s.status === "inProgress") ??
        row.plan.find((s) => s.status !== "completed");
      if (!next || !publicPhrase(next.step) || now - Date.parse(row.planAt) >= 5 * 60_000) continue;
      kind = "progress";
      text =
        `${title}: ${completed} of ${total} steps done, ${total - completed} left` +
        (next ? `. Next: ${clip(next.step.trim(), 120)}` : "");
      at = row.planAt;
    } else continue;
    const time = Date.parse(at);
    if (!Number.isFinite(time) || time > now) continue;
    const fresh = now - time < FRESH_MS;
    if (!fresh && !(LIVE_KINDS.has(kind) && shown.has(id))) continue;
    items.push({
      id,
      projectId: row.projectId,
      statusId: id,
      kind,
      ...(kind === "reported" && row.workers ? { workerCount: row.workers } : {}),
      text,
      updatedAt: at,
    });
  }
  // Stable sort keeps the input order within each group.
  return items.sort(
    (a, b) => Number(TERMINAL_KINDS.has(a.kind)) - Number(TERMINAL_KINDS.has(b.kind)),
  );
}
