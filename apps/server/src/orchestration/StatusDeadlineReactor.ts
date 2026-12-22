import { FetchHttpClient } from "effect/unstable/http";
import packageJson from "../../package.json" with { type: "json" };
import { requirePeerIdentity } from "../agentMachines/AgentMachineClient.ts";
import { statusExpiry } from "./statusDecider.ts";
import { currentHandoffs, pendingInterruption, recoveryWake } from "./handoffRecovery.ts";

/**
 * Handles a Status decision's deadline once it passes without a reply.
 * Fork-owned. (A user's `Re:` reply is recorded by the decider with the
 * message itself, so it always lands before any deadline can act.)
 *
 * By default a passed deadline only reminds the coordinator: silence is not
 * approval, so the question stays open. Only when the user opted in for that
 * exact decision version is the recommendation sent as their answer. Each
 * version is handled at most once: the message id derives from the version
 * and the decider refuses a duplicate, and `project.status.deadline` is
 * refused once recorded, so a restart between the two steps sends nothing
 * new. The append is delivered like a schedule run: it starts a turn once the
 * coordinator is idle.
 *
 * @module StatusDeadlineReactor
 */
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { withProjectWriter } from "../reach/projectMoveFence.ts";
import {
  CommandId,
  isAutoAcceptArmed,
  MessageId,
  type OrchestrationEvent,
  type ProjectAssistant,
  type ProjectId,
  type ProjectStatus,
  type ProjectStatusDeadlineOutcome,
  type OrchestrationThreadShell,
  remoteStatusAgentShell,
  type StatusStall,
  statusReminderMessageId,
  isStatusBoardVisible,
  statusReplyText,
  statusStallMinutesOf,
  statusStallOf,
  type ThreadId,
  isStatusAgentLive,
} from "@cp/contracts";
import { makeDrainableWorker } from "@cp/shared/DrainableWorker";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { ProjectionProjectRepository } from "../persistence/Services/ProjectionProjects.ts";
import { makeStatusPlacements } from "../agentMachines/statusPlacements.ts";
import { remoteManagerChildIds } from "./statusManagerChildren.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";

import {
  isOrchestrationCommandRejection,
  OrchestrationCommandIdConflictError,
  OrchestrationCommandPreviouslyRejectedError,
} from "./Errors.ts";
import * as OrchestrationEngine from "./Services/OrchestrationEngine.ts";

const isPreviouslyRejected = Schema.is(OrchestrationCommandPreviouslyRejectedError);
const isIdConflict = Schema.is(OrchestrationCommandIdConflictError);
const isSettledReplay = (error: unknown) => isPreviouslyRejected(error) || isIdConflict(error);

export class StatusDeadlineReactor extends Context.Service<
  StatusDeadlineReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** Sweeps now and waits for it. Tests use this instead of the clock. */
    readonly sweep: Effect.Effect<void>;
    /** Waits for queued sweeps. */
    readonly drain: Effect.Effect<void>;
  }
>()("t3/orchestration/StatusDeadlineReactor") {}

export interface DueDeadline {
  readonly receiptProjectId: string;
  readonly projectId: ProjectId;
  readonly coordinatorThreadId: ProjectAssistant["coordinatorThreadId"];
  readonly status: ProjectStatus;
}

/** Decisions owed a reminder at `nowMs`, and the next deadline after it (or null). */
export function dueDeadlines(
  projects: ReadonlyArray<{
    readonly projectId: ProjectId;
    readonly assistant?: ProjectAssistant | null | undefined;
    readonly deletedAt: string | null;
  }>,
  nowMs: number,
  dueAt: (row: ProjectStatus) => number | null = (row) => {
    const decision = row.decision;
    if (!decision?.deadline || decision.deadlineHandled || decision.answeredAt) return null;
    return Date.parse(decision.deadline);
  },
): { readonly due: DueDeadline[]; readonly nextAtMs: number | null } {
  const due: DueDeadline[] = [];
  let nextAtMs: number | null = null;
  for (const project of projects) {
    const assistant = project.assistant;
    // An archived Project waits; unarchiving it brings the reminder back.
    if (project.deletedAt !== null || assistant == null || assistant.archivedAt != null) continue;
    for (const status of assistant.statuses ?? []) {
      if (!isStatusBoardVisible(status)) continue;
      const at = dueAt(status);
      if (at === null || !Number.isFinite(at)) continue;
      if (at <= nowMs) {
        due.push({
          projectId: project.projectId,
          receiptProjectId: assistant.scheduleProjectId ?? project.projectId,
          coordinatorThreadId: assistant.coordinatorThreadId,
          status,
        });
      } else if (nextAtMs === null || at < nextAtMs) {
        nextAtMs = at;
      }
    }
  }
  return { due, nextAtMs };
}

/** Decisions whose deadline was handled while they are still open, with how. */
function handledDeadlines(rows: Parameters<typeof dueDeadlines>[0]) {
  return rows.flatMap((project) => {
    const assistant = project.assistant;
    if (project.deletedAt !== null || assistant == null || assistant.archivedAt != null) return [];
    return (assistant.statuses ?? []).flatMap((status) => {
      if (!isStatusBoardVisible(status)) return [];
      const handled = status.decision?.deadlineHandled;
      return handled === undefined
        ? []
        : [
            {
              projectId: project.projectId,
              receiptProjectId: assistant.scheduleProjectId ?? project.projectId,
              coordinatorThreadId: assistant.coordinatorThreadId,
              status,
              outcome: handled.outcome,
              at: handled.at,
            },
          ];
    });
  });
}

/** What the coordinator receives when a deadline passes, by outcome. */
export function statusDeadlineText(
  status: ProjectStatus,
  outcome: ProjectStatusDeadlineOutcome,
): string {
  const decision = status.decision;
  if (decision === undefined) return "";
  if (outcome === "accepted") {
    return statusReplyText(
      status.title,
      [
        `Go with your recommendation: ${decision.recommendation}`,
        "",
        `(Sent at the deadline because the user opted in to this recommendation for "${decision.question}". It covers this recommendation only, within your normal permissions: anything that needs the user's approval still needs it. Act on it, then update the workstream with cp_status_set and its current kind.)`,
      ].join("\n"),
      { statusId: status.id, openedAt: decision.openedAt },
    );
  }
  return [
    `The deadline passed on your question for "${status.title}", and the user has not replied.`,
    "",
    `Question: ${decision.question}`,
    `Your recommendation: ${decision.recommendation}`,
    "",
    "This is a reminder, not an answer. Silence never authorizes acting for the user: do not take the action they were asked to decide. Keep waiting or ask again, and update the workstream with cp_status_set, with a new deadline if you still need an answer.",
  ].join("\n");
}

export interface StalledStatus {
  readonly receiptProjectId: string;
  readonly projectId: ProjectId;
  readonly coordinatorThreadId: ProjectAssistant["coordinatorThreadId"];
  readonly status: ProjectStatus;
  readonly stall: StatusStall;
}

/** Live Projects' rows that can stall, for the sweep to read their agents. */
function stallCandidates(rows: Parameters<typeof dueDeadlines>[0]) {
  return rows.flatMap((project) => {
    const assistant = project.assistant;
    if (project.deletedAt !== null || assistant == null || assistant.archivedAt != null) return [];
    return (assistant.statuses ?? [])
      .filter(
        (status) =>
          status.kind !== "waiting" &&
          isStatusBoardVisible(status) &&
          (status.state === "working" ||
            (status.state === "queued" && (status.agents?.length ?? 0) > 0)),
      )
      .map((status) => ({
        projectId: project.projectId,
        receiptProjectId: assistant.scheduleProjectId ?? project.projectId,
        coordinatorThreadId: assistant.coordinatorThreadId,
        status,
      }));
  });
}

/**
 * Rows stalled at `nowMs`, and when the next one could stall (or null). A row
 * with a live agent has no predictable time, so it asks for a recheck after
 * `stallMinutes`; agent events also mark the sweep dirty.
 */
export function stalledStatuses(
  rows: Parameters<typeof dueDeadlines>[0],
  shells: ReadonlyMap<string, OrchestrationThreadShell | null>,
  nowMs: number,
  stallMinutes: number,
  // Live children of linked managers, by manager thread id. An idle manager
  // whose workers still run is not stalled.
  children: ReadonlyMap<ThreadId, readonly ThreadId[]> = new Map(),
): { readonly stalled: StalledStatus[]; readonly nextAtMs: number | null } {
  const stalled: StalledStatus[] = [];
  let nextAtMs: number | null = null;
  if (stallMinutes <= 0) return { stalled, nextAtMs };
  const stallMs = stallMinutes * 60_000;
  const later = (at: number) => {
    if (nextAtMs === null || at < nextAtMs) nextAtMs = at;
  };
  for (const entry of stallCandidates(rows)) {
    const linked = entry.status.agents ?? [];
    const shellOf = (id: string) => {
      const remote = entry.status.remoteAgents?.find((agent) => agent.threadId === id);
      if (remote) return remoteStatusAgentShell(remote, nowMs);
      const local = shells.get(id);
      return local?.projectId === entry.projectId ? local : null;
    };
    const agents = linked.map(shellOf);
    // Count verified children of linked managers in the same Project. Only
    // open ones count; settled or lost children never revive a row.
    const childIds = new Set(remoteManagerChildIds(linked, entry.status.remoteAgents));
    for (const managerId of linked) {
      for (const id of children.get(managerId) ?? []) childIds.add(id);
    }
    const childShells = [...childIds]
      .filter((id) => !linked.includes(id))
      .map(shellOf)
      .filter(isStatusAgentLive);
    const counted = childShells.length ? [...agents, ...childShells] : agents;
    // Bridge observations have no local thread event. Recheck even an already nudged stall.
    if (entry.status.remoteAgents?.length) later(nowMs + 60_000);
    const stall = statusStallOf(entry.status, counted, nowMs, stallMinutes);
    if (stall !== null) {
      stalled.push({ ...entry, stall });
      continue;
    }
    // Not yet: find when it would be, assuming nothing changes.
    const probe = statusStallOf(entry.status, counted, Number.MAX_SAFE_INTEGER, stallMinutes);
    later(probe === null ? nowMs + stallMs : probe.sinceMs + stallMs);
  }
  return { stalled, nextAtMs };
}

/** The one nudge a stalled row's coordinator receives. */
export function statusStallText(status: ProjectStatus, stall: StatusStall): string {
  const ref = `"${status.title}" [status:${status.id}]`;
  const what = status.remoteAgents?.some(
    (agent) => agent.state === "open" && (agent.unreachableSince || agent.phase === "stale"),
  )
    ? `still says ${status.state}. ${stall.reason}. A linked machine is unreachable.`
    : stall.kind === "agents-stopped"
      ? `still says ${status.state}, but none of its agents is running. ${stall.reason}.`
      : `still says ${status.state}, but no agent is linked to it. ${stall.reason}.`;
  return [
    `Status check: ${ref} ${what} The user sees it marked Stalled.`,
    "",
    "Update the row with cp_status_set now: set kind to done, queued or waiting (with waitingOn), or link the agent that is on it. Keep a row working only while an agent is actually working on it.",
    "",
    "This is the only reminder for this stall. Any update to the row clears it.",
  ].join("\n");
}

type Machines = Readonly<Record<string, { readonly baseUrl: string }>>;
export const fleetOnRelease = (
  version: string,
  local: string,
  machines: Machines,
  read: (url: string, id: string) => Effect.Effect<string, unknown>,
) =>
  version === local && /^\d+\.\d+\.\d+$/.test(version)
    ? Effect.forEach(
        Object.entries(machines),
        ([id, config]) =>
          read(config.baseUrl, id).pipe(
            Effect.map((value) => value === version),
            Effect.orElseSucceed(() => false),
          ),
        { concurrency: 4 },
      ).pipe(Effect.map((matches) => matches.every(Boolean)))
    : Effect.succeed(false);

export const make = Effect.gen(function* () {
  const linkedOwners = yield* makeStatusPlacements;
  const engine = yield* OrchestrationEngine.OrchestrationEngineService;
  const sql = yield* SqlClient.SqlClient;
  const projects = yield* ProjectionProjectRepository;

  const settings = yield* ServerSettings.ServerSettingsService;
  // Nudges sent (or settled) this run, so a stall is dispatched once; the
  // message id dedupes across restarts.
  const nudged = new Set<string>();
  // Earliest pending deadline from the last sweep. The minute tick reads the
  // projects table only once it has passed or a status write invalidated it.
  let nextAtMs: number | null = null;
  let dirty = true;
  let nextRecovery = 0;
  let nextDeployCheck = 0;

  const changedOwners = new Set<ThreadId>();
  let lastPaused = new Set<string>();

  const logRejected =
    (step: string, entry: { readonly projectId: ProjectId; readonly statusId: string }) =>
    (error: { readonly message: string }) =>
      Effect.logDebug(`status ${step} skipped`, { ...entry, detail: error.message });

  /** Idempotent: the message id is the command id, so a repeat is deduplicated by its receipt. */
  const sendDeadlineMessage = (
    entry: DueDeadline,
    outcome: ProjectStatusDeadlineOutcome,
    createdAt: string,
  ) => {
    const decision = entry.status.decision;
    if (decision === undefined) return Effect.void;
    const messageId = statusReminderMessageId(
      entry.receiptProjectId,
      entry.status.id,
      decision.openedAt,
    );
    return engine
      .dispatch({
        type: "thread.message.user.append",
        commandId: CommandId.make(messageId),
        threadId: entry.coordinatorThreadId,
        message: {
          messageId: MessageId.make(messageId),
          text: statusDeadlineText(entry.status, outcome),
          attachments: [],
          source: { kind: "agent", threadTitle: "Status" },
        },
        createdAt,
      })
      .pipe(
        Effect.asVoid,
        Effect.catchIf(
          isOrchestrationCommandRejection,
          logRejected("deadline message", {
            projectId: entry.projectId,
            statusId: entry.status.id,
          }),
        ),
      );
  };

  const handleDeadline = Effect.fn("StatusDeadlineReactor.handleDeadline")(function* (
    entry: DueDeadline,
  ) {
    const decision = entry.status.decision;
    if (decision === undefined) return;
    const outcome: ProjectStatusDeadlineOutcome = isAutoAcceptArmed(decision)
      ? "accepted"
      : "reminded";
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    const ids = { projectId: entry.projectId, statusId: entry.status.id };
    const messageId = statusReminderMessageId(
      entry.receiptProjectId,
      entry.status.id,
      decision.openedAt,
    );
    // Record first: the decider re-checks the opt-in against the stored
    // version and turns a withdrawn one into a reminder, so the message goes
    // out for the outcome it stored, never the one this sweep guessed.
    const recorded = yield* engine
      .dispatch({
        type: "project.status.deadline",
        commandId: CommandId.make(`${messageId}:handled:${outcome}`),
        projectId: entry.projectId,
        statusId: entry.status.id,
        openedAt: decision.openedAt,
        outcome,
        createdAt,
      })
      .pipe(
        Effect.as(true),
        Effect.catchIf(isOrchestrationCommandRejection, (error) =>
          logRejected("deadline", ids)(error).pipe(Effect.as(false)),
        ),
      );
    if (!recorded) return;
    const stored = Option.getOrUndefined(
      yield* projects.getById({ projectId: entry.projectId }),
    )?.assistant?.statuses?.find((status) => status.id === entry.status.id);
    const handled = stored?.decision?.deadlineHandled;
    if (stored === undefined || handled === undefined) return;
    yield* sendDeadlineMessage({ ...entry, status: stored }, handled.outcome, handled.at);
  });

  /** One decision's failure never holds up another's. */
  const isolated = <E, R>(
    entry: { projectId: ProjectId; status: { id: string } },
    effect: Effect.Effect<void, E, R>,
  ) =>
    effect.pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
        const ids = { projectId: entry.projectId, statusId: entry.status.id };
        const error = Option.getOrUndefined(Cause.findErrorOption(cause));
        // A replayed id is settled for good (sent before, or its coordinator
        // was replaced); anything else is retried on the next tick.
        return isSettledReplay(error)
          ? Effect.logDebug("status deadline step already settled", ids)
          : Effect.sync(() => {
              dirty = true;
            }).pipe(
              Effect.andThen(
                Effect.logWarning("status deadline step failed", {
                  ...ids,
                  cause: Cause.pretty(cause),
                }),
              ),
            );
      }),
    );

  const sendNudge = (
    entry: Pick<DueDeadline, "projectId" | "coordinatorThreadId"> & { status: { id: string } },
    messageId: string,
    text: string,
    createdAt: string,
  ) => {
    if (nudged.has(messageId)) return Effect.void;
    return engine
      .dispatch({
        type: "thread.message.user.append",
        commandId: CommandId.make(messageId),
        threadId: entry.coordinatorThreadId,
        message: {
          messageId: MessageId.make(messageId),
          text,
          attachments: [],
          source: { kind: "agent", threadTitle: "Status" },
        },
        createdAt,
      })
      .pipe(
        Effect.tap(() => Effect.sync(() => nudged.add(messageId))),
        Effect.asVoid,
        Effect.catchIf(isOrchestrationCommandRejection, (error) =>
          Effect.sync(() => nudged.add(messageId)).pipe(
            Effect.andThen(
              logRejected("nudge", {
                projectId: entry.projectId,
                statusId: entry.status.id,
              })(error),
            ),
          ),
        ),
      );
  };

  const sweepOnce = Effect.fn("StatusDeadlineReactor.sweep")(function* (force: boolean) {
    const nowMs = yield* Clock.currentTimeMillis;
    // Releasing a fence need not emit a Project event. New owners must still
    // discover reminders that became due while the Project was staged.
    const fences = yield* sql<{ project_id: string }>`SELECT project_id FROM project_move_fences`;
    const paused = new Set(fences.map((row) => row.project_id));
    const ownersChanged =
      paused.size !== lastPaused.size || fences.some((row) => !lastPaused.has(row.project_id));
    lastPaused = paused;
    // Receipt writes and linked settlement need not emit a local domain event.
    const config = yield* settings.getSettings;
    const stallMinutes = statusStallMinutesOf(config.statusStallMinutes);
    // Status edits and routine progress receipts must not scan every assignment.
    const all = force || ownersChanged || nowMs >= nextRecovery;
    const changed = [...changedOwners];
    changedOwners.clear();
    const affected =
      !all && changed.length
        ? yield* sql<{
            project: ProjectId;
          }>`SELECT DISTINCT project_id AS project FROM projection_threads WHERE thread_id IN ${sql.in(changed)}`
        : [];
    const linked =
      all || affected.length ? yield* linkedOwners.pipe(Effect.orElseSucceed(() => null)) : null;
    const handoffs = all
      ? yield* currentHandoffs(sql, linked)
      : (yield* Effect.forEach(affected, ({ project }) =>
          currentHandoffs(sql, linked, project),
        )).flat();
    if (all) {
      nextRecovery = nowMs + 60_000;
    }
    for (const row of handoffs) {
      const wake = recoveryWake(row, nowMs, stallMinutes);
      if (!wake || nudged.has(wake.id) || (yield* pendingInterruption(sql, row))) continue;
      const entry = {
        projectId: row.project,
        coordinatorThreadId: row.coordinator,
        status: { id: row.assignment },
      };
      yield* isolated(
        entry,
        withProjectWriter(
          sql,
          row.project,
          sendNudge(entry, wake.id, wake.text, DateTime.formatIso(yield* DateTime.now)),
          "status",
        ),
      );
    }
    if (!force && !dirty && !ownersChanged && (nextAtMs === null || nextAtMs > nowMs)) return;
    dirty = false;
    const rows = (yield* projects.listAll()).filter((row) => !paused.has(row.projectId));
    // Resend messages for deadlines recorded before a failed send or a crash;
    // their receipts make the ones already sent a no-op.
    yield* Effect.forEach(
      handledDeadlines(rows),
      (entry) => isolated(entry, sendDeadlineMessage(entry, entry.outcome, entry.at)),
      { discard: true },
    );
    const result = dueDeadlines(rows, nowMs);
    yield* Effect.forEach(
      result.due,
      (entry) =>
        isolated(entry, withProjectWriter(sql, entry.projectId, handleDeadline(entry), "status")),
      {
        discard: true,
      },
    );

    nextAtMs = result.nextAtMs;
    const schedule = (at: number) => {
      nextAtMs = Math.min(nextAtMs ?? at, at);
    };
    const deploy: { projectId: ProjectId; status: ProjectStatus; version: string }[] = [];
    const expire = (projectId: ProjectId, status: ProjectStatus, deployVersion: string | null) =>
      isolated(
        { projectId, status },
        withProjectWriter(
          sql,
          projectId,
          engine
            .dispatch({
              type: "project.status.expire",
              commandId: CommandId.make(
                `status-expire:${projectId}:${status.id}:${status.updatedAt}`,
              ),
              projectId,
              statusId: status.id,
              updatedAt: status.updatedAt,
              deployVersion,
              createdAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
            })
            .pipe(Effect.asVoid),
          "status",
        ),
      );
    for (const { projectId, assistant, deletedAt } of rows) {
      if (deletedAt || !assistant || assistant.archivedAt || assistant.retiredAt || assistant.scope)
        continue;
      for (const status of assistant.statuses ?? []) {
        if (status.state !== "done" || status.dismissedAt || status.scheduleId) continue;
        const target = statusExpiry(status, nowMs);
        if (target === null) yield* expire(projectId, status, null);
        else if (target === packageJson.version)
          deploy.push({ projectId, status, version: target });
        else if (!status.nextDeploy)
          schedule(Date.parse(status.doneAt ?? status.updatedAt) + 86_400_000);
      }
    }
    // Other release targets are reconsidered at startup after a local update.
    const release = deploy[0]?.version;
    if (!release) return;
    if (!force && nowMs < nextDeployCheck) {
      schedule(nextDeployCheck);
      return;
    }
    nextDeployCheck = nowMs + 60_000;
    schedule(nextDeployCheck);
    const machines = config.agentPlacement.machines;
    const ready = yield* fleetOnRelease(release, packageJson.version, machines, (url, id) =>
      requirePeerIdentity(url, id).pipe(
        Effect.map((d) => d.serverVersion),
        Effect.provide(FetchHttpClient.layer),
      ),
    );
    if (!ready) return;
    const current = (yield* settings.getSettings).agentPlacement.machines;
    if (Object.entries(current).some(([id, m]) => machines[id]?.baseUrl !== m.baseUrl)) return;
    for (const { projectId, status } of deploy) yield* expire(projectId, status, release);
  });

  const runSweep = (force: boolean) =>
    sweepOnce(force).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : Effect.logWarning("status deadline sweep failed", { cause: Cause.pretty(cause) }).pipe(
              // Retry on the next tick rather than waiting for the next write.
              Effect.andThen(Effect.sync(() => (dirty = true))),
            ),
      ),
    );

  const worker = yield* makeDrainableWorker((force: boolean) => runSweep(force));

  const processEvent = (event: OrchestrationEvent) => {
    switch (event.type) {
      case "project.status-updated":
      case "project.meta-updated":
      case "project.deleted":
        dirty = true;
        return worker.enqueue(false);
      // An agent starting or stopping moves a stall clock; the minute tick
      // picks it up, so frequent turn events never sweep on their own.
      case "thread.activity-appended":
        if (
          event.payload.activity.kind !== "provider.turn.start.failed" &&
          event.payload.activity.kind !== "agent.assignment.receipt"
        )
          return Effect.void;
        if (
          event.payload.activity.kind === "agent.assignment.receipt" &&
          !(
            typeof event.payload.activity.payload === "object" &&
            event.payload.activity.payload &&
            "state" in event.payload.activity.payload &&
            event.payload.activity.payload.state === "blocked"
          )
        )
          return Effect.void;
        changedOwners.add(event.payload.threadId);
        return worker.enqueue(false);
      case "thread.settled":
        changedOwners.add(event.payload.threadId);
        dirty = true;
        return worker.enqueue(false);
      case "thread.session-set":
      case "thread.archived":
      case "thread.deleted":
        dirty = true;
        return Effect.void;
      default:
        return Effect.void;
    }
  };

  const start: StatusDeadlineReactor["Service"]["start"] = Effect.fn("StatusDeadlineReactor.start")(
    function* () {
      const events = yield* engine.subscribeDomainEvents;
      yield* forkParked(
        worker.enqueue(false).pipe(Effect.repeat(Schedule.spaced("1 minute")), Effect.asVoid),
      );
      yield* forkParked(Stream.runForEach(events, processEvent));
    },
  );

  return {
    start,
    sweep: Effect.andThen(worker.enqueue(true), worker.drain),
    drain: worker.drain,
  } satisfies StatusDeadlineReactor["Service"];
});

export const layer = Layer.effect(StatusDeadlineReactor, make);
