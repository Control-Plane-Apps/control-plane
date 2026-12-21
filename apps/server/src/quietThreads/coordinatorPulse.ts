import {
  QUOTE_REPLY_EXCERPT_MAX_CHARS,
  type QuietActivity,
  type QuietSummaryItem,
  type RemoteAgentRecord,
} from "@t3tools/contracts";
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
      watch =
        old.reported && !old.unverified
          ? old
          : { ...row, evidence: old.evidence, at: old.at, due: old.due };
    } else if (old && old.reason === row.reason && Date.parse(old.at) > at) {
      watch = old;
    } else {
      watch = { ...row, due: row.reason === "is on hold" ? now : at + CHECK_MS };
    }
    watches.push(watch);
    if (watch.due > now) continue;
    watch.reported = true;
    // Holds and placement state stay private until the owner supplies
    // a concrete blocker and next action.
  }
  return { watches, delays };
}

// Presentation edits, source order and activity timestamps do not change the
// evidence. Reuse the frozen row, including its original publication time.
const normalized = (text: string) =>
  text
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[.!]+$/, "");

export function materialRows(
  rows: readonly QuietSummaryItem[],
  previous: readonly QuietSummaryItem[],
) {
  const prior = new Map(previous.map((item, index) => [item.id, { item, index }]));
  return rows
    .map((row) => {
      const old = prior.get(row.id)?.item;
      return old &&
        old.projectId === row.projectId &&
        old.statusId === row.statusId &&
        old.kind === row.kind &&
        old.url === row.url &&
        old.waitingOn === row.waitingOn &&
        old.answerMessageId === row.answerMessageId &&
        normalized(old.text) === normalized(row.text)
        ? old
        : row;
    })
    .sort((a, b) => (prior.get(a.id)?.index ?? Infinity) - (prior.get(b.id)?.index ?? Infinity));
}

export function coordinatorPulse(
  threadId: string,
  revision: number,
  at: string,
  changes: readonly QuietSummaryItem[],
  _work: readonly PulseWork[],
) {
  const rows = changes.filter(
    (i) =>
      !(i.id.startsWith("agent:") && i.kind === "done") &&
      !i.id.startsWith("handoff:") &&
      !i.id.startsWith("checkpoint:") &&
      i.kind !== "queued" &&
      i.kind !== "waiting",
  );
  // Each workstream owns its own next step. Prefer the explicit board
  // outcome over a manager and worker both describing that same objective.
  const groups = new Map<string, QuietSummaryItem[]>();
  const candidates: { source: QuietSummaryItem; sentence: string }[] = [];
  const lines: string[] = [];
  const pulseSources: { id: string; statusId: string }[] = [];
  let remaining = QUOTE_REPLY_EXCERPT_MAX_CHARS;
  for (const row of rows) {
    const key = JSON.stringify([row.projectId, row.statusId]);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    const source =
      group.find((r) => !r.id.startsWith("agent:")) ??
      group.find((r) => r.kind === "reported") ??
      group[0];
    if (!source) continue;
    const summary = source.text.trim().replace(/\s+/g, " ");
    if (!summary || /^(?:manager|worker|agent)\s*:/i.test(summary)) continue;
    const sentences = summary.split(/(?<=[.!?])\s+/);
    const concise = sentences.length <= 2 ? summary : [sentences[0], sentences.at(-1)].join(" ");
    if (concise.length > 280) continue;
    candidates.push({ source, sentence: /[.!?]$/.test(concise) ? concise : concise + "." });
  }
  const counts = new Map<string, number>();
  for (const { sentence } of candidates) counts.set(sentence, (counts.get(sentence) ?? 0) + 1);
  for (const [index, { source, sentence }] of candidates.entries()) {
    // A job title can contain internal directions. Prefer a short board key
    // for identical actions, with a publication-local number for opaque IDs.
    const name = /^[a-z][a-z-]{0,39}$/i.test(source.statusId)
      ? source.statusId.replaceAll("-", " ")
      : "Workstream " + (index + 1);
    const label = counts.get(sentence) === 1 ? "" : name + " · ";
    const line = "• " + label + sentence;
    const length = line.length + (lines.length ? 1 : 0);
    if (length > remaining) continue;
    lines.push(line);
    pulseSources.push({ id: source.id, statusId: source.statusId });
    remaining -= length;
  }
  const lead = rows[0];
  if (!lead || !lines.length) return;
  const text = lines.join("\n");
  const item: QuietSummaryItem = {
    id: PULSE_ID,
    pulseSources,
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
    result: text,
  };
  return { item, activity };
}
