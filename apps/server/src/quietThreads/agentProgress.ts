import type { QuietSummaryItem } from "@t3tools/contracts";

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
}

export const AGENT_ITEM_PREFIX = "agent:";

// Older events stay out so an upgrade or a reconnect never replays a backlog
// of finished agents. A live item already shown keeps updating while it lives;
// finishes and failures leave once stale, so settled agents never pile up.
const FRESH_MS = 15 * 60_000;
const LIVE_KINDS = new Set(["needs-input", "progress"]);

const clip = (text: string, max: number) =>
  text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text;

/**
 * Derive coordinator progress rows from child agent state. A row exists only
 * for something worth saying: input needed, a failure, a finish, or plan
 * progress while running. Identical state yields identical rows, so the quiet
 * engine's value comparison suppresses empty or replayed updates. Live rows
 * (input needed, progress) come before finishes and failures.
 */
export function agentProgress(
  rows: readonly AgentProgressRow[],
  shown: ReadonlySet<string>,
  now: number,
): QuietSummaryItem[] {
  const items: QuietSummaryItem[] = [];
  for (const row of rows) {
    const id = AGENT_ITEM_PREFIX + row.threadId;
    const title = clip(row.title.trim() || "Agent", 80);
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
      const reason = row.lastError?.trim().split("\n", 1)[0];
      text = `${title} failed` + (reason ? `: ${clip(reason, 160)}` : "");
      at = row.turnAt ?? row.updatedAt;
    } else if (row.turnState === "completed" && !running) {
      kind = "done";
      text = `${title} finished`;
      at = row.turnAt ?? row.updatedAt;
    } else if (running && row.plan?.length && row.planAt) {
      const total = row.plan.length;
      const completed = row.plan.filter((s) => s.status === "completed").length;
      const next =
        row.plan.find((s) => s.status === "inProgress") ??
        row.plan.find((s) => s.status !== "completed");
      kind = "progress";
      text =
        `${title}: ${completed} of ${total} steps done, ${total - completed} left` +
        (next ? `. Next: ${clip(next.step.trim(), 120)}` : "");
      at = row.planAt;
    } else continue;
    const time = Date.parse(at);
    const fresh = Number.isFinite(time) && now - time < FRESH_MS;
    if (!fresh && !(LIVE_KINDS.has(kind) && shown.has(id))) continue;
    items.push({
      id,
      projectId: row.projectId,
      statusId: id,
      kind,
      text,
      updatedAt: at,
    });
  }
  // Stable sort keeps the input order within each group.
  return items.sort((a, b) => Number(!LIVE_KINDS.has(a.kind)) - Number(!LIVE_KINDS.has(b.kind)));
}
