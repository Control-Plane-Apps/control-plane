import type { QuietActivity, QuietSummaryItem, RemoteAgentRecord } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { linkedAgentRows, type AgentProgressRow } from "./agentProgress.ts";

export const PULSE_ID = "agent:pulse";
const CHECK_MS = 5 * 60_000;

// The absence of an observation is different from a successful empty read.
export function readPlacements<E>(read: Effect.Effect<readonly RemoteAgentRecord[], E>) {
  return read.pipe(
    Effect.timeout("2 seconds"),
    Effect.orElseSucceed(() => undefined),
  );
}

export interface PulseWork {
  id: string;
  projectId: string;
  title: string;
  evidence: string;
  at: string;
  reason?: string;
  unverified?: boolean;
}

export interface Watch extends PulseWork {
  due: number;
  reported?: boolean;
}

// Only the home registry and local projection are authoritative. A bridge poll
// or a token streaming in a session is not a new milestone.
export function projectAgents(
  coordinator: string,
  projectId: string,
  local: readonly (AgentProgressRow & { coordinator: string })[],
  records: readonly RemoteAgentRecord[],
  workers: ReadonlyMap<string, number>,
  verified = true,
) {
  const here = local.filter((r) => r.projectId === projectId);
  const peers = records.filter((r) => r.homeProjectId === projectId && !r.stoppingAt);
  const managers = new Set([
    ...here.filter((r) => r.coordinator === coordinator).map((r) => r.threadId),
    ...peers
      .filter((r) => r.creatorThreadId === coordinator && r.state === "open")
      .map((r) => r.threadId),
  ]);
  const owns = (id: string) => id === coordinator || managers.has(id);
  const rows = here.filter((r) => owns(r.coordinator));
  const localIds = new Set(rows.map((r) => r.threadId));
  const linked = peers.filter((r) => owns(r.creatorThreadId) && !localIds.has(r.threadId));
  const uncertainManagers = new Set<string>();
  const agents: AgentProgressRow[] = [...rows];
  const work: PulseWork[] = [];
  for (const r of linked) {
    if (r.state !== "open" && r.state !== "pending") continue;
    if (
      !verified ||
      r.waitId ||
      r.preservedMoveWaitId ||
      r.unreachableSince ||
      r.lastPhase === "stale"
    )
      uncertainManagers.add(r.creatorThreadId);
    if (
      r.waitId &&
      r.notifiedWaitId === r.waitId &&
      (r.notifiedCoordinatorId ?? r.creatorThreadId) === coordinator
    )
      continue;
    if (!verified) {
      // Only use prior ownership to explain a missing observation. Never
      // replay old finishes, requests for input or a prior running phase.
      if (r.state === "pending" || r.lastPhase === "running" || r.lastPhase === "starting")
        work.push({
          id: r.threadId,
          projectId,
          title: r.title,
          at: r.lastActivityAt ?? r.createdAt,
          evidence: "unverified",
          unverified: true,
          reason: "has no verified update because linked status is unavailable",
        });
      continue;
    }
    const reason =
      r.waitId || r.preservedMoveWaitId
        ? "is on hold"
        : r.unreachableSince || r.lastPhase === "stale"
          ? "has lost contact with its linked machine"
          : r.state === "pending"
            ? "is waiting for placement"
            : undefined;
    if (reason) {
      work.push({
        id: r.threadId,
        projectId,
        title: r.title,
        reason,
        evidence: reason,
        at: r.unreachableSince ?? r.lastActivityAt ?? r.createdAt,
      });
      continue;
    }
    agents.push(...linkedAgentRows([r], r.creatorThreadId, localIds));
    if (!r.lastActivityAt && (r.lastPhase === "starting" || r.lastPhase === "running"))
      work.push({
        id: r.threadId,
        projectId,
        title: r.title,
        evidence: r.lastPhase,
        at: r.createdAt,
      });
  }
  for (const row of agents) {
    if (row.pendingInput || (row.session !== "running" && row.session !== "starting")) continue;
    work.push({
      id: row.threadId,
      projectId,
      title: row.title,
      evidence: JSON.stringify([localIds.has(row.threadId) ? row.turnAt : null, row.plan]),
      at: row.planAt ?? row.turnAt ?? row.updatedAt,
    });
  }
  return {
    agents: agents
      .filter(
        (row) =>
          !uncertainManagers.has(row.threadId) ||
          row.turnState !== "completed" ||
          row.pendingInput > 0 ||
          row.session === "error" ||
          row.session === "running" ||
          row.session === "starting",
      )
      .map((row) => ({ ...row, workers: workers.get(row.threadId) ?? 0 })),
    work,
  };
}

export function reconcileWork(previous: readonly Watch[], work: readonly PulseWork[], now: number) {
  const prior = new Map(previous.map((w) => [w.id, w]));
  const watches: Watch[] = [];
  const delays: QuietSummaryItem[] = [];
  for (const row of work) {
    const old = prior.get(row.id);
    const at = Date.parse(row.at);
    if (!Number.isFinite(at) || at > now) continue;
    let watch: Watch;
    if (old && (row.unverified || old.evidence === row.evidence)) {
      // A read outage is not progress. Keep the original deadline and any
      // explanation already published for this same observation.
      watch = old.reported ? old : { ...row, evidence: old.evidence, at: old.at, due: old.due };
    } else if (old && old.reason === row.reason && Date.parse(old.at) > at) {
      watch = old;
    } else {
      watch = { ...row, due: row.reason === "is on hold" ? now : (old ? now : at) + CHECK_MS };
    }
    watches.push(watch);
    if (watch.due > now) continue;
    watch.reported = true;
    const id = "agent:quiet:" + watch.id + ":" + watch.at;
    const title = watch.title.slice(0, 80);
    delays.push({
      id,
      statusId: id,
      projectId: watch.projectId,
      kind: "quiet-delay",
      updatedAt: watch.at,
      text: watch.reason
        ? title + " " + watch.reason
        : title + " has no confirmed progress in five minutes. The reason is unknown",
    });
  }
  return { watches, delays };
}

const sentence = (s: string) => {
  const first = s.trim().split(/(?:[.!?]\s|\n)/, 1)[0] ?? "";
  return first.length > 155
    ? first.slice(0, 152).trimEnd() + "…"
    : first.replace(/[.!?]+$/, "") + ".";
};

export function coordinatorPulse(
  threadId: string,
  revision: number,
  at: string,
  changes: readonly QuietSummaryItem[],
  work: readonly PulseWork[],
) {
  const rows = changes.filter(
    (i) =>
      !i.id.startsWith("handoff:") &&
      !i.id.startsWith("checkpoint:") &&
      i.kind !== "queued" &&
      i.kind !== "waiting",
  );
  const lead =
    rows.find((i) =>
      ["failed", "hold", "risk", "needs-input", "quiet-delay", "your-move"].includes(i.kind),
    ) ??
    rows.find((i) => i.kind === "done") ??
    rows.find((i) => i.kind === "reported") ??
    rows[0];
  if (!lead) return;
  const describe = (i: QuietSummaryItem) => {
    if (!i.title) return i.text;
    if (i.kind === "done") return i.title + " finished" + (i.text ? ". " + i.text : "");
    return i.text || i.title;
  };
  const more = rows.filter((i) => i !== lead);
  const remaining = work.find(
    (w) =>
      !w.unverified &&
      (w.reason || Date.parse(at) - Date.parse(w.at) < CHECK_MS) &&
      "agent:" + w.id !== lead.id &&
      !lead.id.startsWith("agent:quiet:" + w.id + ":") &&
      w.id !== "status:" + lead.statusId,
  );
  const next =
    lead.kind === "quiet-delay"
      ? lead.text.split(". ")[1]
      : lead.kind === "progress"
        ? lead.text.split(". Next: ")[1]
        : remaining
          ? remaining.title + (remaining.reason ? " " + remaining.reason : " is still in progress")
          : undefined;
  const text =
    lead.kind === "reported"
      ? sentence(lead.text)
      : sentence(
          lead.kind === "progress"
            ? lead.text.replace(/: (\d+ of \d+) steps done,/, " completed $1 steps,")
            : describe(lead),
        ) +
        (next
          ? " " + sentence(lead.kind === "progress" ? "Next up is " + next : next)
          : more.length
            ? " " + sentence(describe(more[0]!))
            : "");
  const item: QuietSummaryItem = {
    id: PULSE_ID,
    statusId: PULSE_ID,
    projectId: lead.projectId,
    updatedAt: at,
    kind: "progress",
    text,
  };
  const activity: QuietActivity = {
    id: "pulse:" + threadId + ":" + revision,
    source: "Coordinator",
    action: "Progress update",
    at,
    result: [
      ...new Set(
        rows.map((i) =>
          i.kind === "reported" && i.workerCount
            ? i.text + " · " + i.workerCount + (i.workerCount === 1 ? " worker" : " workers")
            : i.title
              ? [i.title, i.text].join(" · ")
              : describe(i),
        ),
      ),
    ]
      .slice(0, 20)
      .join("\n")
      .slice(0, 2400),
  };
  return { item, activity };
}
