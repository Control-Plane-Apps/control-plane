/**
 * Turns what this server already sees of working agents, the shell snapshots it
 * polls from linked machines and its own domain events, into the few changes a
 * Status line cares about, each routed to the lines it belongs to.
 *
 * `observe` only stores a reference and wakes a fiber, so it cannot slow or
 * fail a poll. Nothing runs until a sink is added with `addStatusProgressSink`.
 * The first sink starts one look at where things stand, so add every sink while
 * the server starts.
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
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { remotePhase } from "../agentMachines/remoteAgentState.ts";
import { RemoteAgentStore } from "../agentMachines/RemoteAgentStore.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { scrubSecrets } from "../memory/secrets.ts";
import { publicPhrase } from "../quietThreads/agentProgress.ts";
import { AGENT_NOTE_MAX, AgentNotes, publicNote } from "./agentNotes.ts";
import { creatorLookup, routeAgent, type AgentRoute } from "./agentRouting.ts";

export const AGENT_NOTE_INTERVAL_MS = 20_000;
/** Lets a burst of local events, and the plan step recorded beside them, settle into one read. */
const COALESCE = Duration.millis(250);
/** For everything one listener is handed at a time, not for each change. */
const SINK_TIMEOUT_MS = 10_000;
const MAX_AGENTS = 4_000;
const MAX_SENT_TEXTS = 30;
const MAX_CREATORS = 16;
/** What one linked machine can make this server look at and remember. */
const MAX_AGENTS_PER_MACHINE = 1_000;
const MAX_PULL_REQUESTS = 50;
const MAX_TITLE = 200;
/** How long a failed delivery or read waits for its next try, and how many a delivery gets. */
const RETRY_MS = 20_000;
const MAX_TRIES = 3;
const MAX_HELD = 500;
/** For a machine that is offline at the startup look. */
const MACHINE_RETRY = Duration.minutes(5);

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
  /** Already waiting or failed on the silent first look, so it may be known. */
  readonly baseline: boolean;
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
    if (agents.length >= MAX_AGENTS_PER_MACHINE) break;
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
      if (!creator || creators.has(current.id) || creators.size >= MAX_CREATORS) break;
      creators.set(current.id, creator);
      current = byId.get(creator);
    }
  }
  return agents;
}

interface AgentState {
  /** What the agent is stopped on now. */
  now: "waiting" | "failed" | null;
  /** The last stop, until it is seen working or done again. */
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

type AgentKey = Pick<AgentChange, "machineId" | "projectId" | "threadId">;
/** Two machines can name the same thread ID, so an agent is all three. */
const agentKey = ({ machineId, projectId, threadId }: AgentKey) =>
  `${machineId ?? ""}\n${projectId}\n${threadId}`;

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
    const id = agentKey({ ...agent, threadId: thread.id });
    let state = states.get(id);
    const settled = thread.settledAt !== null;
    if (!state && settled && !thread.pullRequests.length) return;
    const quiet = !state && silent;
    if (!state) {
      state = {
        now: null,
        halted: null,
        note: undefined,
        step: undefined,
        sent: new Set(),
        sentAt: Number.NEGATIVE_INFINITY,
        pending: undefined,
        pullRequests: new Map(),
      };
    } else states.delete(id);
    // Insertion order is recency, so the first key is the one to forget.
    states.set(id, state);
    if (states.size > MAX_AGENTS) {
      const oldest = states.keys().next().value!;
      states.delete(oldest);
      pending.delete(oldest);
    }
    const at = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    const base = {
      projectId: agent.projectId,
      threadId: thread.id,
      title: scrubSecrets(thread.title.slice(0, MAX_TITLE)).text.replace(/\s+/g, " "),
      machineId: agent.machineId,
      at,
    };
    const { creators } = agent;

    const links = new Map(
      thread.pullRequests.slice(0, MAX_PULL_REQUESTS).map((link) => [pullRequestKey(link), link]),
    );
    for (const key of state.pullRequests.keys())
      if (!links.has(key)) state.pullRequests.delete(key);
    for (const [key, current] of links) {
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
      pending.delete(id);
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
    state.now = halted;
    // A session that is only starting has not resumed yet, so keep the mark.
    if (halted || phase === "running" || phase === "completed") state.halted = halted;
    if (changed) {
      // An older note arriving after this would read as the newer state.
      state.pending = undefined;
      pending.delete(id);
      out.progress.push({ change: { ...base, ...changed, baseline: quiet }, creators });
    }

    // A peer cleans its own note. Clean it here too rather than trust it.
    const rawNote = thread.agentNote?.text.slice(0, AGENT_NOTE_MAX);
    const rawStep = thread.planProgress?.step.slice(0, AGENT_NOTE_MAX);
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
    // Words from before a stop would read as if the agent had gone on.
    if (!next || halted || state.sent.has(next.text)) return;
    if (quiet) return remember(state, next.text);
    state.pending = { change: { ...base, ...next, baseline: false }, creators };
    pending.add(id);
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

  /** Whether an agent has not moved on from this change since it was noticed. */
  const current = (change: AgentProgressChange) =>
    (change.kind !== "waiting" && change.kind !== "failed") ||
    states.get(agentKey(change))?.now === change.kind;

  /** Forget the agents of a machine this home no longer has any agent on. */
  const forget = (machineId: string) => {
    for (const id of states.keys())
      if (id.startsWith(`${machineId}\n`)) {
        states.delete(id);
        pending.delete(id);
      }
  };

  return { observe, flush, nextDue, current, forget };
}

// ── Where it goes ──────────────────────────────────────────────────

export type AgentLineRoute = Exclude<AgentRoute, { readonly kind: "unowned" }>;
export type RoutedAgentProgress = AgentProgressChange & { readonly route: AgentLineRoute };
export type RoutedPullRequestChange = AgentPullRequestChange & { readonly route: AgentLineRoute };

/**
 * A call that fails or takes too long is made again, up to three times, unless
 * a newer change replaced it. So a sink can see the same change twice.
 */
export interface StatusProgressSink {
  readonly progress?: (progress: RoutedAgentProgress) => Effect.Effect<void>;
  readonly pullRequest?: (change: RoutedPullRequestChange) => Effect.Effect<void>;
  /**
   * Every agent on this machine was read once and this sink took what they had,
   * so an agent it heard no pull request from has none. Never called after a gap.
   */
  readonly looked?: (machineId: string) => void;
}

/** One set per server. The bridge is built before the reactors that listen. */
export const StatusProgressSinks = Context.Reference<
  Set<StatusProgressSink> & { onAdd?: () => void }
>("cp/statusBoard/StatusProgressSinks", { defaultValue: () => new Set() });

/** Receive routed agent progress until the scope closes. */
export const addStatusProgressSink = (
  sink: StatusProgressSink,
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    const sinks = yield* StatusProgressSinks;
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        sinks.add(sink);
        sinks.onAdd?.();
      }),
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

type Held = { tries: number; notBefore: number } & (
  | { readonly type: "progress"; readonly item: Observed<AgentProgressChange> }
  | { readonly type: "pullRequest"; readonly item: Observed<AgentPullRequestChange> }
);

/** What one sink has yet to take. The newest change to a thing replaces an older one. */
interface Outbox {
  readonly held: Map<string, Held>;
  /** Set when the sink did not answer. A failure delays only the change it was about. */
  notBefore: number;
  /** Machines read in full whose pull requests this sink may still be owed. */
  readonly looks: Set<string>;
}
const FRESH = { tries: 0, notBefore: Number.NEGATIVE_INFINITY };

export const makeLinkedProgress = Effect.fnUntraced(function* <E>(
  /** Reads one machine's threads. Used once per start, for machines the bridge has no reason to poll. */
  readMachine: (machineId: string) => Effect.Effect<readonly OrchestrationThreadShell[], E>,
) {
  const engine = yield* OrchestrationEngineService;
  const snapshots = yield* ProjectionSnapshotQuery;
  const store = yield* RemoteAgentStore;
  const sinks = yield* StatusProgressSinks;
  const notes = yield* AgentNotes;
  const wakes = yield* Queue.sliding<void>(1);
  const unpolled = yield* Queue.unbounded<string>();
  const startedAt = yield* Clock.currentTimeMillis;
  const observer = makeProgressObserver();
  const machinesSeen = new Set<string>();
  const machines = new Map<string, readonly OrchestrationThreadShell[]>();
  const locals = new Set<ThreadId>();
  /** Which machine, or null for this one, first showed an agent this home did not place. */
  const owners = new Map<string, string | null>();
  const outboxes = new Map<StatusProgressSink, Outbox>();
  let lookedBack = false;
  let retryAt: number | undefined;

  const wake = () => void Queue.offerUnsafe(wakes, undefined);
  const observe: LinkedProgressShape["observe"] = (machineId, threads) => {
    if (!sinks.size) return;
    machines.set(machineId, threads);
    wake();
  };
  const record: LinkedProgressShape["record"] = (event) => {
    notes.record(event);
    const threadId = sinks.size ? progressThread(event) : undefined;
    if (!threadId) return;
    locals.add(threadId);
    wake();
  };

  const readThread = (id: string) =>
    snapshots.getThreadShellById(ThreadId.make(id)).pipe(Effect.map(Option.getOrUndefined));

  /** Routes agents against one read of the board. Fails when that read does. */
  const makeRouter = (records: readonly RemoteAgentRecord[]) => {
    const projects = new Map<string, OrchestrationProjectShell | undefined>();
    const threads = new Map<string, OrchestrationThreadShell | undefined>();
    const placed = new Map(records.map((r) => [r.threadId, r]));
    return Effect.fnUntraced(function* (
      agent: { readonly projectId: string; readonly threadId: string },
      creators: ReadonlyMap<string, string>,
    ) {
      const { projectId, threadId } = agent;
      if (!projects.has(projectId))
        projects.set(
          projectId,
          Option.getOrUndefined(yield* snapshots.getProjectShellById(ProjectId.make(projectId))),
        );
      const assistant = projects.get(projectId)?.assistant;
      if (!assistant || assistant.scope || assistant.archivedAt || assistant.retiredAt) return;
      // Read only the creators nothing in memory already explains.
      let id: string | null | undefined = threadId;
      for (let i = 0; id && id !== assistant.coordinatorThreadId && i < MAX_CREATORS; i++) {
        const known: string | undefined = placed.get(id)?.creatorThreadId ?? creators.get(id);
        if (known) {
          id = known;
          continue;
        }
        if (!threads.has(id)) threads.set(id, yield* readThread(id));
        id = threads.get(id)?.createdByThreadId;
      }
      const local = new Map(
        [...threads].flatMap(([key, thread]) => (thread ? [[key, thread] as const] : [])),
      );
      const found = routeAgent(
        threadId,
        assistant.coordinatorThreadId,
        assistant.statuses ?? [],
        creatorLookup({ projectId, records, snapshot: creators, local }),
      );
      return found.kind === "unowned" ? undefined : found;
    });
  };
  const guarded = <E, R>(effect: Effect.Effect<void, E, R>, onFailure: () => void = () => {}) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Agent progress was not read", { cause: String(cause) }).pipe(
          Effect.andThen(Effect.sync(onFailure)),
        ),
      ),
    );

  type Router = ReturnType<typeof makeRouter>;

  const put = (outbox: Outbox, key: string, held: Held) => {
    outbox.held.delete(key);
    outbox.held.set(key, held);
    if (outbox.held.size > MAX_HELD) drop(outbox, outbox.held.keys().next().value!);
  };
  /** Gives up on a change. A lost pull request must not read as "there is none". */
  const drop = (outbox: Outbox, key: string) => {
    const lost = outbox.held.get(key);
    outbox.held.delete(key);
    if (lost?.type === "pullRequest" && lost.item.change.machineId !== null)
      outbox.looks.delete(lost.item.change.machineId);
  };
  const tellLooked = (sink: StatusProgressSink, { held, looks }: Outbox) => {
    if (!looks.size) return;
    const owed = new Set(
      [...held.values()].map((h) => (h.type === "pullRequest" ? h.item.change.machineId : null)),
    );
    for (const machineId of looks)
      if (!owed.has(machineId)) {
        looks.delete(machineId);
        sink.looked?.(machineId);
      }
  };

  const collect = (changes: ObservedChanges, looks: readonly string[]) => {
    for (const sink of outboxes.keys()) if (!sinks.has(sink)) outboxes.delete(sink);
    for (const sink of sinks) {
      let outbox = outboxes.get(sink);
      if (!outbox) {
        outbox = { held: new Map(), notBefore: Number.NEGATIVE_INFINITY, looks: new Set() };
        outboxes.set(sink, outbox);
      }
      if (sink.looked) for (const machineId of looks) outbox.looks.add(machineId);
      if (sink.progress)
        for (const item of changes.progress) {
          const agent = agentKey(item.change);
          const words = item.change.kind === "note" || item.change.kind === "step";
          // A note from before a stop or a restart is no longer the latest word.
          if (!words) outbox.held.delete("words\n" + agent);
          put(outbox, (words ? "words\n" : "state\n") + agent, {
            type: "progress",
            item,
            ...FRESH,
          });
        }
      if (sink.pullRequest)
        for (const { change, creators } of changes.pullRequests) {
          const key = `${pullRequestKey(change.current)}\n${agentKey(change)}`;
          const missed = outbox.held.get(key);
          // This sink never saw the held change, so compare with what it did see.
          const previous =
            missed?.type === "pullRequest" && !missed.item.change.baseline
              ? missed.item.change.previous
              : change.previous;
          put(outbox, key, {
            type: "pullRequest",
            item: { change: { ...change, previous }, creators },
            ...FRESH,
          });
        }
    }
  };

  /** Hands one sink what it is owed. A stuck one costs a single timeout, then waits its turn. */
  const deliver = Effect.fn("LinkedProgress.deliver")(function* (
    sink: StatusProgressSink,
    outbox: Outbox,
    route: Router,
  ) {
    const { held } = outbox;
    const now = yield* Clock.currentTimeMillis;
    if (!held.size || outbox.notBefore > now) return;
    // Waiting and failed matter most at once, so progress goes before pull requests.
    const entries = [...held].sort(
      ([, a], [, b]) => Number(a.type === "pullRequest") - Number(b.type === "pullRequest"),
    );
    for (const [key, entry] of entries) {
      if (entry.notBefore > now) continue;
      if (entry.type === "progress" && !observer.current(entry.item.change)) {
        held.delete(key);
        continue;
      }
      const started = yield* Clock.currentTimeMillis;
      const taken = yield* Effect.gen(function* () {
        const found = yield* route(entry.item.change, entry.item.creators);
        if (!found) return;
        if (entry.type === "progress")
          yield* sink.progress?.({ ...entry.item.change, route: found }) ?? Effect.void;
        else yield* sink.pullRequest?.({ ...entry.item.change, route: found }) ?? Effect.void;
      }).pipe(
        Effect.timeoutOption(Duration.millis(now + SINK_TIMEOUT_MS - started)),
        Effect.map((done) => (Option.isSome(done) ? "yes" : "stuck")),
        Effect.catchCause((cause) =>
          Effect.logWarning("Status progress was not delivered", { cause: String(cause) }).pipe(
            Effect.as("failed"),
          ),
        ),
      );
      if (taken === "yes") {
        held.delete(key);
        continue;
      }
      entry.tries++;
      const next = (yield* Clock.currentTimeMillis) + RETRY_MS;
      entry.notBefore = next;
      // The others go first next time, so one bad change can't use up all the time again.
      if (entry.tries >= MAX_TRIES) drop(outbox, key);
      else if (held.delete(key)) held.set(key, entry);
      if (taken === "stuck") {
        yield* Effect.logWarning("Status progress listener did not answer");
        outbox.notBefore = next;
        return;
      }
    }
  });

  /** Agents named on visible lines, and which unpolled machines hold some that are. */
  const lookBack = Effect.fnUntraced(function* (
    records: readonly RemoteAgentRecord[],
    route: Router,
    out: ObservedChanges,
    now: number,
  ) {
    const placed = new Set(records.map((r) => r.threadId));
    for (const { id: projectId, assistant } of yield* snapshots.getProjectShells()) {
      if (!assistant || assistant.scope || assistant.archivedAt || assistant.retiredAt) continue;
      const listed = new Set(
        (assistant.statuses ?? []).flatMap((row) =>
          row.dismissedAt || row.scheduleId ? [] : (row.agents ?? []),
        ),
      );
      for (const id of listed) {
        if (placed.has(id)) continue;
        const thread = yield* readThread(id);
        if (thread?.projectId === projectId) lookLocal(thread, now, true, out);
      }
    }
    const polled = new Set([
      ...machinesSeen,
      // The bridge polls these anyway.
      ...records.filter((r) => r.state === "open" || r.state === "pending").map((r) => r.machineId),
    ]);
    for (const r of records) {
      if (r.state === "lost" || polled.has(r.machineId)) continue;
      const found = yield* route({ projectId: r.homeProjectId, threadId: r.threadId }, new Map());
      if (found?.kind !== "routed") continue;
      polled.add(r.machineId);
      yield* Queue.offer(unpolled, r.machineId);
    }
  });

  const lookLocal = (
    thread: OrchestrationThreadShell,
    now: number,
    silent: boolean,
    out: ObservedChanges,
  ) => {
    if (!thread.createdByThreadId || thread.archivedAt !== null) return;
    // Notes are only from this start on, so they are never old news.
    const agentNote = silent ? undefined : notes.get(thread.id);
    observer.observe(
      {
        thread: agentNote ? { ...thread, agentNote } : thread,
        projectId: thread.projectId,
        machineId: null,
        placedAt: thread.createdAt,
        creators: new Map(),
      },
      now,
      silent,
      out,
    );
  };

  /** One machine can't speak for an agent that is on another one, or here. */
  const ownedBy = Effect.fnUntraced(function* (machineId: string, threadId: string) {
    let owner = owners.get(threadId);
    if (owner === undefined) {
      owner = (yield* readThread(threadId)) ? null : machineId;
      owners.set(threadId, owner);
      if (owners.size > MAX_AGENTS) owners.delete(owners.keys().next().value!);
    }
    return owner === machineId;
  });

  const lookLinked = Effect.fnUntraced(function* (
    machineId: string,
    threads: readonly OrchestrationThreadShell[],
    records: readonly RemoteAgentRecord[],
    placed: ReadonlySet<string>,
    out: ObservedChanges,
    now: number,
  ) {
    // The first look after a start is a baseline, except for an agent placed since.
    const first = !machinesSeen.has(machineId);
    const agents = linkedAgents(machineId, threads, records);
    let whole =
      agents.length < MAX_AGENTS_PER_MACHINE &&
      agents.every((agent) => agent.thread.pullRequests.length <= MAX_PULL_REQUESTS);
    for (const agent of agents) {
      const { id, settledAt } = agent.thread;
      if (!placed.has(id) && !(yield* ownedBy(machineId, id))) continue;
      const silent = settledAt !== null || (first && Date.parse(agent.placedAt) <= startedAt);
      yield* guarded(
        Effect.sync(() => observer.observe(agent, now, silent, out)),
        () => void (whole = false),
      );
    }
    machinesSeen.add(machineId);
    return first && whole;
  });

  const drain = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const retry = () => void (retryAt = now + RETRY_MS);
    if (retryAt !== undefined && retryAt <= now) retryAt = undefined;
    yield* guarded(
      Effect.gen(function* () {
        // Nothing observed is taken until this read works.
        const records = yield* store.list;
        const placed = new Set(records.map((r) => r.threadId));
        const polled = [...machines];
        machines.clear();
        const dirty = [...locals];
        locals.clear();
        const out: ObservedChanges = { progress: [], pullRequests: [] };
        const looks: string[] = [];
        const route = makeRouter(records);

        if (!lookedBack && sinks.size && retryAt === undefined) {
          lookedBack = true;
          yield* guarded(lookBack(records, route, out, now), () => {
            lookedBack = false;
            retry();
          });
        }
        const inUse = new Set(records.map((r) => r.machineId));
        for (const machineId of machinesSeen)
          if (!inUse.has(machineId)) {
            machinesSeen.delete(machineId);
            observer.forget(machineId);
            for (const [id, owner] of owners) if (owner === machineId) owners.delete(id);
          }
        for (const [machineId, threads] of polled)
          yield* guarded(
            lookLinked(machineId, threads, records, placed, out, now).pipe(
              Effect.map((whole) => void (whole && looks.push(machineId))),
            ),
          );
        const elsewhere = new Set(records.filter((r) => r.state !== "lost").map((r) => r.threadId));
        for (const id of dirty) {
          // A placed agent speaks through its own machine, never an old local copy.
          if (elsewhere.has(id)) continue;
          yield* guarded(
            readThread(id).pipe(
              Effect.map((thread) => void (thread && lookLocal(thread, now, false, out))),
            ),
            () => {
              locals.add(id);
              retry();
            },
          );
        }
        observer.flush(now, out);
        collect(out, looks);
        yield* Effect.forEach(
          outboxes,
          ([sink, outbox]) =>
            deliver(sink, outbox, route).pipe(
              Effect.andThen(guarded(Effect.sync(() => tellLooked(sink, outbox)))),
            ),
          { concurrency: "unbounded", discard: true },
        );
      }),
      retry,
    );
  });

  /** When there is something to do without another event. */
  const nextDue = () => {
    const due = [observer.nextDue(), retryAt];
    for (const { held, notBefore } of outboxes.values())
      for (const entry of held.values()) due.push(Math.max(notBefore, entry.notBefore));
    const known = due.filter((at) => at !== undefined);
    return known.length ? Math.min(...known) : undefined;
  };

  const work = Effect.gen(function* () {
    const due = nextDue();
    const woken = Queue.take(wakes);
    if (due === undefined) yield* woken;
    else {
      const wait = Math.max(0, due - (yield* Clock.currentTimeMillis));
      yield* woken.pipe(Effect.timeoutOption(Duration.millis(wait)));
    }
    yield* Effect.sleep(COALESCE);
    yield* drain;
  }).pipe(Effect.forever);

  /** A machine with settled agents only is never polled, so ask it once per start. */
  const readUnpolled = Effect.fnUntraced(function* (machineId: string) {
    const threads = yield* Effect.suspend(() =>
      machinesSeen.has(machineId) ? Effect.succeed(undefined) : readMachine(machineId),
    ).pipe(Effect.retry(Schedule.spaced(MACHINE_RETRY)));
    if (threads && !machinesSeen.has(machineId)) observe(machineId, threads);
  });

  const run = Effect.gen(function* () {
    const events = yield* engine.subscribeDomainEvents;
    yield* Effect.forkScoped(
      events.pipe(Stream.runForEach((event) => Effect.sync(() => record(event)))),
      { startImmediately: true },
    );
    yield* Effect.forkScoped(
      Queue.take(unpolled).pipe(
        Effect.flatMap((machineId) => Effect.forkScoped(guarded(readUnpolled(machineId)))),
        Effect.forever,
      ),
    );
    sinks.onAdd = wake;
    if (sinks.size) wake();
    return yield* work;
  });

  return { observe, record, run, drain } satisfies LinkedProgressShape;
});
