/**
 * Turns what this server already sees of working agents, the shell snapshots it
 * polls from linked machines and its own domain events, into the few changes a
 * Status line cares about, each routed to the lines it belongs to.
 *
 * `observe` only stores a reference and wakes a fiber, so it cannot slow or
 * fail a poll. Nothing runs until a sink is added with `addStatusProgressSink`.
 *
 * @module linkedProgress
 */
import {
  ProjectId,
  ThreadId,
  type OrchestrationEvent,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
  type RemoteAgentRecord,
  type ThreadPullRequestLink,
} from "@cp/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { remotePhase } from "../agentMachines/remoteAgentState.ts";
import { RemoteAgentStore } from "../agentMachines/RemoteAgentStore.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { publicPhrase } from "../quietThreads/agentProgress.ts";
import { AgentNotes, publicNote } from "./agentNotes.ts";
import { creatorLookup, routeAgent, type AgentRoute } from "./agentRouting.ts";

export const AGENT_NOTE_INTERVAL_MS = 20_000;
/** Lets a burst of local events, and the plan step recorded beside them, settle into one read. */
const COALESCE = Duration.millis(250);
const SINK_TIMEOUT = Duration.seconds(10);
const MAX_AGENTS = 4_000;
const MAX_SENT_TEXTS = 30;
const MAX_CREATORS = 16;

// ── What changed, before routing ───────────────────────────────────

/** A verified agent of one of this home's Projects. */
export interface ObservedAgent {
  readonly thread: OrchestrationThreadShell;
  /** The home Project, which for a linked agent is its record's and never the peer's. */
  readonly projectId: string;
  /** Null for this server. */
  readonly machineId: string | null;
  /** When this home placed it, or the manager above it. */
  readonly placedAt: string;
  /** Creator links the snapshot proved below the placed agent. */
  readonly creators: ReadonlyMap<string, string>;
}

interface AgentChange {
  readonly projectId: string;
  readonly threadId: string;
  readonly title: string;
  readonly machineId: string | null;
  /** When this server noticed it, on this server's clock. */
  readonly at: string;
}

export interface AgentProgressChange extends AgentChange {
  readonly kind: "note" | "step" | "waiting" | "failed" | "resumed";
  /** Plain words, safe to show. */
  readonly text: string;
}

export interface AgentPullRequestChange extends AgentChange {
  readonly current: ThreadPullRequestLink;
  /** Null when newly linked, or first seen since this server started. */
  readonly previous: ThreadPullRequestLink | null;
  /** Already there on a silent first look. Something to remember, not news. */
  readonly baseline: boolean;
}

interface Observed<A> {
  readonly change: A;
  readonly creators: ReadonlyMap<string, string>;
}

/**
 * The agents in a linked machine's snapshot that belong to this home: those it
 * placed there, and the workers they started on that machine. The same project
 * and creation time checks as the bridge, so a reused thread ID says nothing.
 */
export function linkedAgents(
  machineId: string,
  threads: readonly OrchestrationThreadShell[],
  records: readonly RemoteAgentRecord[],
): ObservedAgent[] {
  const placed = new Map(records.map((record) => [record.threadId, record]));
  const byId = new Map<string, OrchestrationThreadShell>();
  for (const thread of threads)
    if (thread.archivedAt === null && (thread.createdByThreadId || placed.has(thread.id)))
      byId.set(thread.id, thread);
  const agents: ObservedAgent[] = [];
  for (const thread of byId.values()) {
    const creators = new Map<string, string>();
    let current: OrchestrationThreadShell | undefined = thread;
    while (current && current.projectId === thread.projectId) {
      const record = placed.get(current.id);
      if (record) {
        if (
          record.machineId === machineId &&
          record.state !== "lost" &&
          !record.handoff &&
          !record.stoppingAt &&
          current.projectId === record.peerProjectId &&
          current.createdAt === (record.peerCreatedAt ?? record.createdAt)
        )
          agents.push({
            thread,
            projectId: record.homeProjectId,
            machineId,
            placedAt: record.createdAt,
            creators,
          });
        break;
      }
      const creator: ThreadId | null | undefined = current.createdByThreadId;
      if (!creator || creators.has(current.id)) break;
      creators.set(current.id, creator);
      current = byId.get(creator);
    }
  }
  return agents;
}

interface AgentState {
  halted: "waiting" | "failed" | null;
  note: string | undefined;
  step: string | undefined;
  /** Texts already sent or skipped as old, newest last. */
  readonly sent: Set<string>;
  sentAt: number;
  pending: Observed<AgentProgressChange> | undefined;
  readonly pullRequests: Map<string, ThreadPullRequestLink>;
}

export interface ObservedChanges {
  readonly progress: Observed<AgentProgressChange>[];
  readonly pullRequests: Observed<AgentPullRequestChange>[];
}

const pullRequestKey = (link: ThreadPullRequestLink) =>
  `${link.host}/${link.repository}#${link.number}`;

/** Only host facts. Sync times and diff sizes move without meaning anything here. */
const samePullRequest = (
  { snapshot: a }: ThreadPullRequestLink,
  { snapshot: b }: ThreadPullRequestLink,
) =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.state === b.state &&
    a.isDraft === b.isDraft &&
    (a.mergedAt ?? null) === (b.mergedAt ?? null) &&
    (a.reviewDecision ?? null) === (b.reviewDecision ?? null) &&
    (a.checksState ?? null) === (b.checksState ?? null));

/** Compares agents with the last look, in memory. Synchronous, so tests own the clock. */
export function makeProgressObserver() {
  const states = new Map<string, AgentState>();
  const pending = new Set<string>();

  const observe = (
    agent: ObservedAgent,
    nowMs: number,
    /** Remember an agent not seen before without reporting it as news. */
    silent: boolean,
    out: ObservedChanges,
  ) => {
    const { thread } = agent;
    let state = states.get(thread.id);
    const settled = thread.settledAt !== null;
    if (!state && settled && !thread.pullRequests.length) return;
    const quiet = !state && silent;
    if (!state) {
      state = {
        halted: null,
        note: undefined,
        step: undefined,
        sent: new Set(),
        sentAt: Number.NEGATIVE_INFINITY,
        pending: undefined,
        pullRequests: new Map(),
      };
    } else states.delete(thread.id);
    // Insertion order is recency, so the first key is the one to forget.
    states.set(thread.id, state);
    if (states.size > MAX_AGENTS) {
      const oldest = states.keys().next().value!;
      states.delete(oldest);
      pending.delete(oldest);
    }
    const at = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    const base = {
      projectId: agent.projectId,
      threadId: thread.id,
      title: thread.title,
      machineId: agent.machineId,
      at,
    };
    const { creators } = agent;

    for (const current of thread.pullRequests) {
      const key = pullRequestKey(current);
      const previous = state.pullRequests.get(key) ?? null;
      state.pullRequests.set(key, current);
      if (!(previous && samePullRequest(previous, current)))
        out.pullRequests.push({
          change: { ...base, current, previous, baseline: quiet },
          creators,
        });
    }
    if (settled) {
      state.pending = undefined;
      pending.delete(thread.id);
      return;
    }

    const phase = remotePhase({ thread, reachable: true, requestPending: false });
    const halted =
      phase === "waiting_for_approval" || phase === "waiting_for_input"
        ? "waiting"
        : phase === "failed"
          ? "failed"
          : null;
    const changed: Pick<AgentProgressChange, "kind" | "text"> | undefined =
      halted && halted !== state.halted
        ? {
            kind: halted,
            text:
              halted === "failed"
                ? "The agent hit an error and stopped."
                : phase === "waiting_for_approval"
                  ? "Waiting for approval."
                  : "Waiting for an answer.",
          }
        : state.halted && phase === "running"
          ? { kind: "resumed", text: "The agent is working again." }
          : undefined;
    // A session that is only starting has not resumed yet, so keep the mark.
    if (halted || phase === "running" || phase === "completed") state.halted = halted;
    if (changed && !quiet) {
      // An older note arriving after this would read as the newer state.
      state.pending = undefined;
      pending.delete(thread.id);
      out.progress.push({ change: { ...base, ...changed }, creators });
    }

    // A peer cleans its own note. Clean it here too rather than trust it.
    const rawNote = thread.agentNote?.text;
    const rawStep = thread.planProgress?.step;
    let next: Pick<AgentProgressChange, "kind" | "text"> | undefined;
    if (rawStep !== state.step) {
      state.step = rawStep;
      const text = rawStep && publicPhrase(rawStep);
      if (text) next = { kind: "step", text };
    }
    if (rawNote !== state.note) {
      state.note = rawNote;
      const text = rawNote && publicNote(rawNote);
      if (text && !state.sent.has(text)) {
        if (quiet && next) remember(state, next.text);
        next = { kind: "note", text };
      }
    }
    if (!next || state.sent.has(next.text)) return;
    if (quiet) return remember(state, next.text);
    state.pending = { change: { ...base, ...next }, creators };
    pending.add(thread.id);
  };

  const remember = (state: AgentState, text: string) => {
    state.sent.add(text);
    if (state.sent.size > MAX_SENT_TEXTS) state.sent.delete(state.sent.values().next().value!);
  };

  /** Send each waiting note whose agent has been quiet long enough. */
  const flush = (nowMs: number, out: ObservedChanges) => {
    for (const id of pending) {
      const state = states.get(id);
      if (state?.pending && nowMs - state.sentAt < AGENT_NOTE_INTERVAL_MS) continue;
      pending.delete(id);
      if (!state?.pending) continue;
      out.progress.push(state.pending);
      remember(state, state.pending.change.text);
      state.sentAt = nowMs;
      state.pending = undefined;
    }
  };

  /** When the next held note may go, or undefined when none is held. */
  const nextDue = () => {
    let due: number | undefined;
    for (const id of pending) {
      const at = (states.get(id)?.sentAt ?? 0) + AGENT_NOTE_INTERVAL_MS;
      if (due === undefined || at < due) due = at;
    }
    return due;
  };

  return { observe, flush, nextDue };
}

// ── Where it goes ──────────────────────────────────────────────────

export type AgentLineRoute = Exclude<AgentRoute, { readonly kind: "unowned" }>;
export type RoutedAgentProgress = AgentProgressChange & { readonly route: AgentLineRoute };
export type RoutedPullRequestChange = AgentPullRequestChange & { readonly route: AgentLineRoute };

export interface StatusProgressSink {
  readonly progress?: (progress: RoutedAgentProgress) => Effect.Effect<void>;
  readonly pullRequest?: (change: RoutedPullRequestChange) => Effect.Effect<void>;
}

/** One set per server. The bridge is built before the reactors that listen. */
export const StatusProgressSinks = Context.Reference<Set<StatusProgressSink>>(
  "cp/statusBoard/StatusProgressSinks",
  { defaultValue: () => new Set() },
);

/** Receive routed agent progress until the scope closes. */
export const addStatusProgressSink = (
  sink: StatusProgressSink,
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    const sinks = yield* StatusProgressSinks;
    yield* Effect.acquireRelease(
      Effect.sync(() => void sinks.add(sink)),
      () => Effect.sync(() => void sinks.delete(sink)),
    );
  });

const LOCAL_ACTIVITY = new Set([
  "approval.requested",
  "approval.resolved",
  "user-input.requested",
  "user-input.resolved",
  "turn.plan.updated",
]);

/** The local thread whose progress may have changed, if any. */
export function progressThread(event: OrchestrationEvent): ThreadId | undefined {
  if (event.metadata.historyImport) return;
  switch (event.type) {
    case "thread.message-sent":
      return event.payload.role === "assistant" && !event.payload.streaming
        ? event.payload.threadId
        : undefined;
    case "thread.activity-appended":
      return LOCAL_ACTIVITY.has(event.payload.activity.kind) ? event.payload.threadId : undefined;
    case "thread.session-set":
    case "thread.pull-request-linked":
    case "thread.pull-request-synced":
      return event.payload.threadId;
  }
}

export interface LinkedProgressShape {
  /** Hand over a machine's fresh snapshot. Returns at once and never throws. */
  readonly observe: (machineId: string, threads: readonly OrchestrationThreadShell[]) => void;
  /** Collects notes and delivers progress until interrupted. */
  readonly run: Effect.Effect<never, never, Scope.Scope>;
  /** Feed one local event. `run` does this. Exposed for tests. */
  readonly record: (event: OrchestrationEvent) => void;
  /** Handle everything observed so far. `run` does this. Exposed for tests. */
  readonly drain: Effect.Effect<void>;
}

export const makeLinkedProgress = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  const snapshots = yield* ProjectionSnapshotQuery;
  const store = yield* RemoteAgentStore;
  const sinks = yield* StatusProgressSinks;
  const notes = yield* AgentNotes;
  const wakes = yield* Queue.sliding<void>(1);
  const startedAt = yield* Clock.currentTimeMillis;
  const observer = makeProgressObserver();
  const machinesSeen = new Set<string>();
  const machines = new Map<string, readonly OrchestrationThreadShell[]>();
  const locals = new Set<ThreadId>();

  const observe: LinkedProgressShape["observe"] = (machineId, threads) => {
    if (!sinks.size) return;
    machines.set(machineId, threads);
    Queue.offerUnsafe(wakes, undefined);
  };
  const record: LinkedProgressShape["record"] = (event) => {
    notes.record(event);
    const threadId = sinks.size ? progressThread(event) : undefined;
    if (!threadId) return;
    locals.add(threadId);
    Queue.offerUnsafe(wakes, undefined);
  };

  const readThread = (id: ThreadId) =>
    snapshots.getThreadShellById(id).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );

  const deliver = Effect.fn("LinkedProgress.deliver")(function* (
    changes: ObservedChanges,
    records: readonly RemoteAgentRecord[],
  ) {
    const projects = new Map<string, OrchestrationProjectShell | undefined>();
    const threads = new Map<string, OrchestrationThreadShell | undefined>();
    const placed = new Map(records.map((r) => [r.threadId, r]));
    const route = Effect.fnUntraced(function* ({ change, creators }: Observed<AgentChange>) {
      if (!projects.has(change.projectId))
        projects.set(
          change.projectId,
          yield* snapshots.getProjectShellById(ProjectId.make(change.projectId)).pipe(
            Effect.map(Option.getOrUndefined),
            Effect.orElseSucceed(() => undefined),
          ),
        );
      const assistant = projects.get(change.projectId)?.assistant;
      if (!assistant || assistant.scope || assistant.archivedAt || assistant.retiredAt) return;
      // Read only the creators nothing in memory already explains.
      let id: string | null | undefined = change.threadId;
      for (let i = 0; id && id !== assistant.coordinatorThreadId && i < MAX_CREATORS; i++) {
        const known: string | undefined = placed.get(id)?.creatorThreadId ?? creators.get(id);
        if (known) {
          id = known;
          continue;
        }
        if (!threads.has(id)) threads.set(id, yield* readThread(ThreadId.make(id)));
        id = threads.get(id)?.createdByThreadId;
      }
      const local = new Map(
        [...threads].flatMap(([key, thread]) => (thread ? [[key, thread] as const] : [])),
      );
      const found = routeAgent(
        change.threadId,
        assistant.coordinatorThreadId,
        assistant.statuses ?? [],
        creatorLookup({ projectId: change.projectId, records, snapshot: creators, local }),
      );
      return found.kind === "unowned" ? undefined : found;
    });
    const send = (effect: Effect.Effect<void> | undefined) =>
      (effect ?? Effect.void).pipe(
        // One stuck listener must not hold back everyone's later progress.
        Effect.timeout(SINK_TIMEOUT),
        Effect.catchCause((cause) =>
          Effect.logWarning("Status progress was not delivered", { cause: String(cause) }),
        ),
      );
    for (const item of changes.pullRequests) {
      const found = yield* route(item);
      if (found)
        for (const sink of sinks) yield* send(sink.pullRequest?.({ ...item.change, route: found }));
    }
    for (const item of changes.progress) {
      const found = yield* route(item);
      if (found)
        for (const sink of sinks) yield* send(sink.progress?.({ ...item.change, route: found }));
    }
  });

  const drain = Effect.gen(function* () {
    const polled = [...machines];
    machines.clear();
    const dirty = [...locals];
    locals.clear();
    const records = yield* store.list;
    const now = yield* Clock.currentTimeMillis;
    const out: ObservedChanges = { progress: [], pullRequests: [] };
    for (const [machineId, threads] of polled) {
      // The first look after a start is a baseline, except for an agent placed since.
      const first = !machinesSeen.has(machineId);
      machinesSeen.add(machineId);
      for (const agent of linkedAgents(machineId, threads, records))
        observer.observe(
          agent,
          now,
          agent.thread.settledAt !== null || (first && Date.parse(agent.placedAt) <= startedAt),
          out,
        );
    }
    if (dirty.length) {
      const elsewhere = new Set(records.filter((r) => r.state !== "lost").map((r) => r.threadId));
      for (const id of dirty) {
        // A placed agent speaks through its own machine, never an old local copy.
        if (elsewhere.has(id)) continue;
        const thread = yield* readThread(id);
        if (!thread?.createdByThreadId || thread.archivedAt !== null) continue;
        const agentNote = notes.get(id);
        observer.observe(
          {
            thread: agentNote ? { ...thread, agentNote } : thread,
            projectId: thread.projectId,
            machineId: null,
            placedAt: thread.createdAt,
            creators: new Map(),
          },
          now,
          false,
          out,
        );
      }
    }
    observer.flush(now, out);
    if (out.progress.length || out.pullRequests.length) yield* deliver(out, records);
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Agent progress was not read", { cause: String(cause) }),
    ),
  );

  const work = Effect.gen(function* () {
    const due = observer.nextDue();
    const wake = Queue.take(wakes);
    if (due === undefined) yield* wake;
    else {
      const wait = Math.max(0, due - (yield* Clock.currentTimeMillis));
      yield* wake.pipe(Effect.timeoutOption(Duration.millis(wait)));
    }
    yield* Effect.sleep(COALESCE);
    yield* drain;
  }).pipe(Effect.forever);

  const run = Effect.gen(function* () {
    const events = yield* engine.subscribeDomainEvents;
    yield* Effect.forkScoped(
      events.pipe(Stream.runForEach((event) => Effect.sync(() => record(event)))),
      { startImmediately: true },
    );
    return yield* work;
  });

  return { observe, record, run, drain } satisfies LinkedProgressShape;
});
