import * as DateTime from "effect/DateTime";
import type * as NodeSqlite from "node:sqlite";
import { latestQuietState, quietAssignmentState } from "@cp/contracts";
import type {
  QuietProgress,
  QuietActivity,
  QuietDecision,
  QuietRevision,
  QuietSummaryItem,
  QuietThreadState,
} from "@cp/contracts";
import {
  coordinatorPulse,
  PULSE_ID,
  reconcileWork,
  type PulseWork,
  type Watch,
} from "./coordinatorPulse.ts";
import { QuietStore } from "./store.ts";
import { AGENT_ITEM_PREFIX } from "./agentProgress.ts";

// Omitted collections are unchanged. The caller supplies authorized, complete
// Status snapshots in deck order, and monotone sequence numbers for replay.
export interface QuietSync {
  immediateQuestions?: boolean;
  work?: readonly PulseWork[];
  answerReceipts?: QuietThreadState["answerReceipts"];
  activity?: readonly QuietActivity[];
  activeCount?: number;
  items?: readonly QuietSummaryItem[];
  decisions?: readonly QuietDecision[];
  sequence?: number;
  blockingIds?: readonly string[];
  reconnect?: boolean;
  resume?: boolean;
  assistantRoutes?: ReadonlySet<string>;
  unavailableRoute?: (environmentId: string, projectId: string) => boolean;
  requested?: boolean;
  offline?: boolean;
  milestone?: boolean;
  // Set only for versions explicitly closed by authoritative Status. A
  // missing row alone may just mean the reader temporarily lost access.
  answered?: readonly QuietDecision[];
  handoffs?: readonly QuietHandoff[];
  // Complete progress rows for the coordinator's own agents. Replaced
  // wholesale: these come from live projection state, not versioned Status.
  agents?: readonly QuietSummaryItem[];
  // Replaced in place, never a new revision. Null removes it.
  progress?: Omit<QuietProgress, "updatedAt"> | null;
}

export interface QuietHandoff {
  projectId: string;
  statusId: string;
  version: string;
  sequence: number;
  stage: "received" | "queued" | "delivered" | "failed" | "verified" | "corrected";
  text: string;
  updatedAt: string;
}

interface Round {
  watches?: readonly Watch[];
  assistant?: boolean;
  suspended?: readonly QuietRevision[];
  handoffs: Record<string, QuietHandoff>;
  answered: Record<string, string>;
  state: QuietThreadState;
  sequence: number;
  items: readonly QuietSummaryItem[];
  decisions: readonly QuietDecision[];
  blocking: readonly string[];
  pending: Record<string, number>;
  offlineSince: number | null;
  offlineDelay: number;
  publishedBlocking: readonly string[];
  agents?: readonly QuietSummaryItem[];
}

export const AGENT_PROGRESS_INTERVAL_MS = 2 * 60_000;
export const AGENT_FINISH_WINDOW_MS = 20_000;

const iso = (now: number) => DateTime.formatIso(DateTime.makeUnsafe(now));
const key = (item: {
  projectId: string;
  statusId: string;
  environmentId?: string;
  coordinatorThreadId?: string;
}) =>
  JSON.stringify(
    item.environmentId
      ? [item.environmentId, item.projectId, item.coordinatorThreadId, item.statusId]
      : [item.projectId, item.statusId],
  );
const urgent = new Set(["risk", "hold", "failed", "blocking", "safety", "release-hold"]);
const explicitStop = (kind: string) =>
  kind === "hold" || kind === "risk" || kind === "release-hold";
const finished = new Set(["done", "resolved", "verified", "completed"]);
const itemValue = (item: QuietSummaryItem, includePresentation = true) =>
  JSON.stringify([
    key(item),
    item.kind,
    item.text,
    item.url,
    ...(includePresentation && item.since !== undefined ? [item.since, item.projectMark] : []),
    ...(includePresentation || item.waitingOn ? [item.title, item.waitingOn] : []),
    ...(item.answerMessageId ? [item.answerMessageId] : []),
  ]);
const choiceValue = (d: QuietDecision) =>
  JSON.stringify([
    key(d),
    d.id,
    d.projectTitle,
    d.projectMark,
    d.version,
    d.question,
    d.recommendation,
    d.answer,
    d.secondAnswer,
    d.blocking,
    d.why,
    d.deadline,
    d.openedAt,
  ]);

function revisionOf({ revision, updatedAt, items, decisions }: QuietRevision): QuietRevision {
  return { revision, updatedAt, items, decisions };
}

function initial(now: number): Round {
  return {
    state: {
      revision: 0,
      updatedAt: iso(now),
      items: [],
      decisions: [],
      activity: [],
      activeCount: 0,
      readRevision: 0,
      alertIds: [],
      history: [],
    },
    handoffs: {},
    answered: {},
    sequence: -1,
    items: [],
    decisions: [],
    blocking: [],
    pending: {},
    offlineSince: null,
    offlineDelay: 0,
    publishedBlocking: [],
  };
}

export class QuietThreadEngine {
  private readonly seeded = new Set<string>();
  private readonly store: QuietStore;
  private readonly now: () => number;

  constructor(db: NodeSqlite.DatabaseSync | QuietStore, now: () => number = Date.now) {
    this.store = db instanceof QuietStore ? db : new QuietStore(db);
    this.now = now;
  }

  read(threadId: string, revision?: number): QuietThreadState | undefined {
    const round = this.store.load<Round>(threadId);
    if (revision === undefined) return round?.state;
    if (
      round?.assistant &&
      round.state.revision !== revision &&
      !round.state.history.some((h) => h.revision === revision)
    )
      return;
    return this.store.load<QuietThreadState>(threadId, revision);
  }

  // A number has meaning only in the revision the reader saw. Status must
  // still compare-and-set this exact version when accepting the response.
  decisionAt(threadId: string, revision: number, number: number): QuietDecision | undefined {
    if (!Number.isSafeInteger(number) || number < 1) return undefined;
    const seen = this.read(threadId, revision)?.decisions[number - 1];
    if (!seen) return undefined;
    const current = this.store.load<Round>(threadId)?.decisions.find((d) => key(d) === key(seen));
    return current && choiceValue(current) === choiceValue(seen) ? seen : undefined;
  }

  handoff(threadId: string, projectId: string, statusId: string) {
    return this.store.load<Round>(threadId)?.handoffs[key({ projectId, statusId })];
  }

  activity(threadId: string, offset = 0, limit = 200) {
    return this.store.activity<QuietActivity>(threadId, offset, limit);
  }

  // Agent rows derived so far, published or still inside their window.
  agents(threadId: string) {
    return this.store.load<Round>(threadId)?.agents ?? [];
  }

  offlineDelay(threadId: string) {
    return this.store.load<Round>(threadId)?.offlineDelay ?? 0;
  }

  due() {
    return this.store.due(this.now());
  }
  nextDeadline() {
    return this.store.nextDeadline();
  }

  // Delivery changes need not advance the work revision. Seed both live
  // windows even when the work revisions match, before scanning older data.
  seedEvidence(threadId: string, projected: QuietThreadState | undefined) {
    if (this.seeded.has(threadId)) return;
    const stored = this.store.load<Round>(threadId)?.state;
    this.store.transaction(() => {
      // A restored main database may have retained more history than a
      // previously migrated sidecar, including receipt-only publications.
      if (
        projected &&
        (!stored ||
          projected.revision > stored.revision ||
          (projected.receiptRevision ?? 0) > (stored.receiptRevision ?? 0))
      )
        this.store.invalidateRecovery(threadId);
      const latest = latestQuietState(stored, projected);
      this.store.recordAnswers(threadId, latest?.answerReceipts ?? [], true);
      for (const state of [stored, projected]) {
        if (!state) continue;
        if (state.answerReceipts !== latest?.answerReceipts)
          this.store.recordAnswers(threadId, state.answerReceipts ?? [], true);
        for (const event of state.activity) this.store.record(threadId, event.id, event);
      }
    });
    this.seeded.add(threadId);
  }

  // A restored main database can be ahead of its rebuildable sidecar.
  // Start from the revision clients already saw, before comparing live Status.
  reconcile(threadId: string, projected: QuietThreadState | undefined, assistant: boolean) {
    const stored = this.store.load<Round>(threadId);
    if (!assistant && !this.seeded.has(threadId)) {
      this.seedEvidence(threadId, projected);
      this.store.transaction(() => this.store.recoverRevisions(threadId));
    }
    if (projected && (!stored || stored.state.revision < projected.revision)) {
      this.store.transaction(() => {
        const round = initial(this.now());
        round.state = quietAssignmentState(projected);
        round.assistant = assistant;
        // Agent rows are re-derived wholesale. Keep them apart from Status
        // rows so a restore never lists the same agent twice.
        round.items = projected.items.filter((item) => !item.id.startsWith(AGENT_ITEM_PREFIX));
        round.agents = round.state.items.filter(
          (item) =>
            item.id.startsWith(AGENT_ITEM_PREFIX) &&
            item.id !== PULSE_ID &&
            item.kind !== "quiet-delay",
        );
        round.decisions = projected.decisions;
        round.publishedBlocking = projected.decisions.map((d) => d.id);
        for (const revision of [...projected.history, projected]) {
          this.store.restore(threadId, revision.revision, {
            ...projected,
            ...revisionOf(revision),
            history: [],
            activity: [],
            alertIds: [],
          });
        }
        if (!assistant) this.store.recordAnswers(threadId, projected.answerReceipts ?? []);
        for (const event of projected.activity) this.store.record(threadId, event.id, event);
        for (const id of projected.alertIds) this.store.claim(id, threadId, this.now());
        this.save(threadId, round);
      });
      return projected.items;
    }
    if (projected?.readRevision) this.markRead(threadId, projected.readRevision);
    // These include finishes waiting for the first publication deadline.
    return stored?.items ?? [];
  }

  defer(threadId: string) {
    this.store.defer(threadId, this.now() + 1000);
  }

  markRead(threadId: string, revision: number) {
    return this.store.transaction(() => {
      const round = this.store.load<Round>(threadId);
      if (
        !round ||
        !Number.isSafeInteger(revision) ||
        revision <= round.state.readRevision ||
        revision > round.state.revision
      )
        return round?.state;
      round.state = { ...round.state, readRevision: revision };
      this.save(threadId, round);
      return round.state;
    });
  }

  private save(threadId: string, round: Round) {
    const deadlines = Object.values(round.pending);
    this.store.save(
      threadId,
      round,
      round.offlineSince !== null || !deadlines.length ? null : Math.min(...deadlines),
    );
  }

  sync(threadId: string, input: QuietSync = {}): QuietThreadState {
    return this.store.transaction(() => {
      const now = this.now();
      const round = this.store.load<Round>(threadId) ?? initial(now);
      const previous = quietAssignmentState(round.state);
      const routes = input.assistantRoutes;
      const permitted = (h: QuietRevision) =>
        !routes ||
        [...h.items, ...h.decisions].every((row) =>
          routes.has(JSON.stringify([row.environmentId, row.projectId, row.coordinatorThreadId])),
        );
      // Hide whole revisions while a peer cannot be checked. Re-numbering the
      // surviving questions would silently change what a numbered reply means.
      const recoverable = (h: QuietRevision) =>
        routes &&
        [...h.items, ...h.decisions].every(
          (row) =>
            routes.has(
              JSON.stringify([row.environmentId, row.projectId, row.coordinatorThreadId]),
            ) ||
            (row.environmentId && input.unavailableRoute?.(row.environmentId, row.projectId)),
        );
      const suspended = round.suspended ?? [];
      const restored = routes ? suspended.filter(permitted) : [];
      if (routes) {
        round.assistant = true;
        round.suspended = [...suspended, ...previous.history, revisionOf(previous)]
          .filter((h) => !permitted(h) && recoverable(h))
          .sort((a, b) => a.revision - b.revision)
          .slice(-10);
      }
      // Generic agent activity carries no trustworthy Project identity. Keep
      // timing and turn classification, never mirror an unscoped result.
      const scopedActivity = (event: QuietActivity): QuietActivity =>
        routes
          ? {
              id: event.id,
              at: event.at,
              action: event.action,
              source: "Agent",
              ...(event.turnId ? { turnId: event.turnId } : {}),
            }
          : event;
      const activity = previous.activity.map(scopedActivity);
      for (const event of (input.activity ?? []).map(scopedActivity)) {
        if (this.store.record(threadId, event.id, event)) activity.push(event);
      }
      const fresh = input.sequence === undefined || input.sequence > round.sequence;
      if (fresh) {
        round.sequence = input.sequence ?? round.sequence;
        if (input.items)
          round.items = mergeSnapshot(round.items, input.items, (item) => item.updatedAt);
        if (input.decisions)
          round.decisions = mergeSnapshot(round.decisions, input.decisions, (d) => d.openedAt);
        for (const d of input.answered ?? []) {
          round.answered[key(d)] = d.version;
        }
        round.decisions = round.decisions.filter((d) => round.answered[key(d)] !== d.version);
        for (const receipt of input.handoffs ?? []) {
          const id = key(receipt);
          const old = round.handoffs[id];
          if (
            old &&
            (old.sequence >= receipt.sequence ||
              (old.version === receipt.version &&
                (old.stage === "corrected" || old.stage === "verified") &&
                receipt.stage !== "corrected"))
          )
            continue;
          round.handoffs[id] = receipt;
        }
        round.blocking = input.blockingIds ?? round.blocking;
        if (input.agents) {
          const prior = new Map(round.agents?.map((item) => [item.id, item]));
          round.agents = input.agents.map((item) => {
            const old = prior.get(item.id);
            return old && Date.parse(old.updatedAt) > Date.parse(item.updatedAt) ? old : item;
          });
        }
      }
      const incoming = routes ? [] : fresh ? input.answerReceipts : undefined;
      // Persist before trimming the live window, including batches larger than a page.
      const receipts = incoming?.slice(-200);
      const deliveryChanged =
        receipts && JSON.stringify(receipts) !== JSON.stringify(previous.answerReceipts ?? []);
      if (incoming?.length && (deliveryChanged || incoming.length > 200))
        this.store.recordAnswers(threadId, incoming);
      round.state = {
        ...previous,
        ...(routes ? { alertIds: [] } : {}),
        ...(deliveryChanged
          ? { answerReceipts: receipts, receiptRevision: (previous.receiptRevision ?? 0) + 1 }
          : {}),
        activity: activity.slice(-200),
        activeCount: fresh ? (input.activeCount ?? previous.activeCount) : previous.activeCount,
      };
      if (fresh && input.progress !== undefined) {
        const { progress: _old, ...rest } = round.state;
        const prior = previous.progress;
        const value = (p?: Omit<QuietProgress, "updatedAt">) =>
          p && JSON.stringify([p.kind, p.target, p.items, p.release]);
        round.state = !input.progress
          ? rest
          : {
              ...round.state,
              progress:
                prior && value(prior) === value(input.progress)
                  ? prior
                  : { ...input.progress, updatedAt: iso(now) },
            };
      }
      if (input.offline) round.offlineSince ??= now;
      const resumed = (input.resume || input.reconnect) && round.offlineSince !== null;
      if (resumed && round.offlineSince !== null) {
        round.offlineDelay = Math.max(0, now - round.offlineSince);
        round.offlineSince = null;
      }
      const pending: Record<string, number> = {};
      const schedule = (id: string, at: number) => {
        pending[id] = Math.min(round.pending[id] ?? Infinity, at);
      };
      const alerts: string[] = [];
      const pulse = !routes && input.work !== undefined;
      const items = [
        ...round.items,
        ...(round.agents ?? []).filter((item) => item.kind !== "done"),
      ];
      if (pulse && fresh) {
        const { watches, delays } = reconcileWork(round.watches ?? [], input.work ?? [], now);
        round.watches = watches;
        for (const watch of watches) if (watch.due > now) pending["watch:" + watch.id] = watch.due;
        items.push(...delays);
      }
      const originals = previous.items.filter((item) => item.id !== PULSE_ID);
      const changes: QuietSummaryItem[] = [];
      for (const [id, handoff] of Object.entries(round.handoffs)) {
        const { projectId, statusId, stage, text, updatedAt } = handoff;
        const labels = {
          received: "Received",
          queued: "Queued",
          delivered: "Delivered, verification pending",
          failed: "Delivery failed",
          verified: "Verified",
          corrected: "Corrected",
        };
        items.push({
          id: "handoff:" + id,
          projectId,
          statusId,
          kind: stage,
          text: labels[stage] + ": " + text,
          updatedAt,
        });
      }
      const itemKey = (item: QuietSummaryItem) => JSON.stringify([key(item), item.id]);
      const oldItems = new Map(originals.map((item) => [itemKey(item), item]));
      for (const item of items) {
        const old = oldItems.get(itemKey(item));
        oldItems.delete(itemKey(item));
        if (old && itemValue(old) === itemValue(item)) continue;
        // A missing linked read can coincide with another publication. Once
        // the registry recovers, a row already shown after its evidence time
        // is history, not another milestone.
        if (
          pulse &&
          !old &&
          item.id.startsWith(AGENT_ITEM_PREFIX) &&
          previous.history.some((revision) =>
            revision.items.some(
              (prior) =>
                prior.id === item.id &&
                prior.projectId === item.projectId &&
                Date.parse(prior.updatedAt) >= Date.parse(item.updatedAt) &&
                itemValue(prior) === itemValue(item),
            ),
          )
        )
          continue;
        changes.push(item);
        if (item.id.startsWith(AGENT_ITEM_PREFIX)) {
          // The reactor drains a burst in one batch. Its coordinator publishes
          // milestones immediately, while plan edits share the first deadline.
          schedule(
            "item:" + itemKey(item),
            now +
              (item.kind === "progress"
                ? AGENT_PROGRESS_INTERVAL_MS
                : !pulse && (item.kind === "done" || item.kind === "reported")
                  ? AGENT_FINISH_WINDOW_MS
                  : 0),
          );
          continue;
        }
        const immediate =
          (pulse &&
            (finished.has(item.kind) || item.kind === "your-move" || item.kind === "review")) ||
          (old && explicitStop(old.kind)) ||
          urgent.has(item.kind) ||
          item.kind === "delayed" ||
          item.id.startsWith("handoff:");
        const action = item.kind === "your-move" || item.kind === "review";
        schedule(
          "item:" + itemKey(item),
          now +
            (immediate
              ? 0
              : action
                ? 30000
                : finished.has(item.kind) || (old && urgent.has(old.kind))
                  ? 60000
                  : pulse
                    ? AGENT_PROGRESS_INTERVAL_MS
                    : 300000),
        );
        if (urgent.has(item.kind) || action) alerts.push(itemValue(item, false));
      }
      for (const [id, old] of oldItems) {
        // A departed agent row is not news. It leaves with the next update.
        if (old.id.startsWith(AGENT_ITEM_PREFIX)) continue;
        schedule("item:" + id, explicitStop(old.kind) ? now : now + 60000);
      }
      const oldChoices = new Map(previous.decisions.map((d) => [key(d), d]));
      for (const d of round.decisions) {
        const old = oldChoices.get(key(d));
        oldChoices.delete(key(d));
        const blocking = round.blocking.includes(d.id);
        const deadline = d.deadline ? Date.parse(d.deadline) : Infinity;
        const imminent = deadline <= now + 30000;
        const changed = !old || choiceValue(old) !== choiceValue(d);
        const escalated = blocking && !round.publishedBlocking.includes(d.id);
        if (changed || escalated) {
          schedule(
            "decision:" + key(d),
            now + (pulse || input.immediateQuestions || blocking || imminent ? 0 : 30000),
          );
          alerts.push(JSON.stringify([key(d), d.version, d.deadline, blocking]));
        }
      }
      if (oldChoices.size) schedule("answer", now);
      round.pending = pending;
      const due = Object.values(pending).some((at) => at <= now);
      if (
        round.offlineSince === null &&
        (restored.length > 0 ||
          !permitted(previous) ||
          !previous.history.every(permitted) ||
          resumed ||
          due ||
          input.requested ||
          input.reconnect ||
          input.milestone)
      ) {
        const changed =
          restored.length > 0 ||
          (routes && !previous.history.every(permitted)) ||
          round.decisions.some(
            (d) => round.blocking.includes(d.id) && !round.publishedBlocking.includes(d.id),
          ) ||
          JSON.stringify(
            originals
              .filter(
                (item) => !item.id.startsWith(AGENT_ITEM_PREFIX) || !oldItems.has(itemKey(item)),
              )
              .map((item) => itemValue(item)),
          ) !== JSON.stringify(items.map((item) => itemValue(item))) ||
          JSON.stringify(previous.decisions.map(choiceValue)) !==
            JSON.stringify(round.decisions.map(choiceValue));
        if (changed) {
          round.publishedBlocking = round.blocking;
          const alertIds = input.assistantRoutes
            ? []
            : alerts.filter((id) => this.store.claim(id, threadId, now));
          const revision = previous.revision + 1;
          // Agent rows take the publication time, so one coalesced burst lands
          // as one update at its true place. Unchanged rows keep their time.
          const published = items.map((item) => {
            if (
              !item.id.startsWith(AGENT_ITEM_PREFIX) &&
              !(
                pulse &&
                ["in-progress", "done", "verified", "completed", "resolved"].includes(item.kind)
              )
            )
              return item;
            const old = previous.items.find((p) => itemKey(p) === itemKey(item));
            return {
              ...item,
              updatedAt: old && itemValue(old) === itemValue(item) ? old.updatedAt : iso(now),
            };
          });
          const update = pulse
            ? coordinatorPulse(threadId, revision, iso(now), changes, input.work ?? [])
            : undefined;
          if (update) {
            published.unshift(update.item);
            if (this.store.record(threadId, update.activity.id, update.activity))
              round.state = {
                ...round.state,
                activity: [...round.state.activity, update.activity].slice(-200),
              };
          }
          round.state = {
            ...round.state,
            revision,
            updatedAt: iso(now),
            items: published,
            decisions: round.decisions,
            alertIds,
            // Never renumber a frozen reply by filtering individual questions.
            history: previous.revision
              ? [...restored, ...previous.history, revisionOf(previous)]
                  .filter(permitted)
                  .sort((a, b) => a.revision - b.revision)
                  .slice(-10)
              : [],
          };
          this.store.snapshot(threadId, revision, { ...round.state, history: [], activity: [] });
        }
        round.pending = Object.fromEntries(
          Object.entries(pending).filter(
            ([id]) => id.startsWith("checkpoint:") || id.startsWith("watch:"),
          ),
        );
      }
      this.save(threadId, round);
      return round.state;
    });
  }
}

function mergeSnapshot<T extends QuietDecision | QuietSummaryItem>(
  old: readonly T[],
  rows: readonly T[],
  version: (row: T) => string,
) {
  const prior = new Map(old.map((row) => [key(row), row]));
  const next = new Map<string, T>();
  for (const row of rows) {
    const id = key(row);
    const current = next.get(id) ?? prior.get(id);
    next.set(
      id,
      current && Date.parse(version(current)) > Date.parse(version(row)) ? current : row,
    );
  }
  return [...next.values()];
}
