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
// of finished agents. An item already shown keeps updating while it lives.
const FRESH_MS = 15 * 60_000;

const clip = (text: string, max: number) =>
  text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text;

/**
 * Derive coordinator progress rows from child agent state. A row exists only
 * for something worth saying: input needed, a failure, a finish, or plan
 * progress while running. Identical state yields identical rows, so the quiet
 * engine's value comparison suppresses empty or replayed updates.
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
    if (!shown.has(id) && !(Number.isFinite(time) && now - time < FRESH_MS)) continue;
    items.push({
      id,
      projectId: row.projectId,
      statusId: id,
      kind,
      text,
      updatedAt: at,
    });
  }
  return items;
}
