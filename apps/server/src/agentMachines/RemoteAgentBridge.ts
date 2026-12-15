/**
 * Collects the results of agents running on linked machines. One poll per
 * machine reads its shell snapshot; a finished request is appended into the
 * home thread that asked for it, as a `cp-push:` message with the same id the
 * local reactor would use, and the reactor is nudged to start it. Command
 * receipts make each step idempotent across restarts. Fork-owned; see
 * docs/internals/multi-machine-agents.md.
 *
 * @module RemoteAgentBridge
 */
import {
  CommandId,
  EventId,
  MessageId,
  REMOTE_AGENT_OUTAGE_GRACE_MS,
  ProjectId,
  ThreadId,
  canManageAgent,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Struct from "effect/Struct";
import * as Random from "effect/Random";
import type * as Scope from "effect/Scope";

import { AgentCompletionReactor } from "../orchestration/AgentCompletionReactor.ts";
import { isOrchestrationCommandRejection } from "../orchestration/Errors.ts";
import { agentPushId } from "../orchestration/agentProtocol.ts";
import { formatAgentResult, type AgentResultOutcome } from "../orchestration/agentPushes.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { agentStatusReminder } from "../orchestration/statusFreshness.ts";
import { forkParked } from "../serverActivation.ts";
import { AgentMachines } from "./AgentMachines.ts";
import { PeerError } from "./AgentMachineClient.ts";
import { observedWorkspaceRoot, recoverOutageHold } from "./recoverOutageHold.ts";
import { withRemoteAgentLock } from "./remoteAgentLock.ts";
import { isRemotePeerRequestId, RemoteAgents } from "./RemoteAgents.ts";
import {
  judgeRequest,
  remotePhase,
  remoteResultText,
  remoteStartFailureDetail,
  type PeerThreadView,
} from "./remoteAgentState.ts";
import { RemoteAgentStore, type RemoteAgentRecord } from "./RemoteAgentStore.ts";

export const BRIDGE_ACTIVE_INTERVAL = Duration.seconds(3);
export const BRIDGE_IDLE_INTERVAL = Duration.seconds(15);
const BACKOFF_MAX_MS = 60_000;
/** A record whose start never landed is dropped after this. */
const PENDING_LIMIT_MS = 2 * 60 * 1000;

export class RemoteAgentBridge extends Context.Service<
  RemoteAgentBridge,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** One pass over every machine with open agents. Exposed for tests. */
    readonly pollOnce: Effect.Effect<void>;
  }
>()("t3/agentMachines/RemoteAgentBridge") {}

const isBusyRecord = (record: RemoteAgentRecord) =>
  record.state === "pending" || record.state === "open";

export const makeRemoteAgentBridge = Effect.gen(function* () {
  const machines = yield* AgentMachines;
  const remote = yield* RemoteAgents;
  const store = yield* RemoteAgentStore;
  const engine = yield* OrchestrationEngineService;
  const snapshots = yield* ProjectionSnapshotQuery;
  const reactor = yield* AgentCompletionReactor;

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const nowMs = DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));
  const toMs = (iso: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(iso));

  // Per machine: when it may be polled again.
  const nextPollAt = new Map<string, number>();
  const backoffMs = new Map<string, number>();

  const update = (
    record: RemoteAgentRecord,
    change: (current: RemoteAgentRecord) => RemoteAgentRecord,
  ) =>
    store
      .update(record.threadId, (current) =>
        current.machineId === record.machineId && !current.handoff ? change(current) : current,
      )
      .pipe(Effect.ignore);

  const setPhase = (
    record: RemoteAgentRecord,
    phase: RemoteAgentRecord["lastPhase"],
    at: string | null,
  ) =>
    phase === record.lastPhase && (at === null || at === record.lastActivityAt)
      ? Effect.void
      : update(record, (current) => ({
          ...current,
          lastPhase: phase,
          lastActivityAt: at ?? current.lastActivityAt,
        }));

  /** The recipient the reactor would pick: the asker if live and allowed, else the coordinator. */
  const resolveRecipient = Effect.fn("RemoteAgentBridge.resolveRecipient")(function* (
    record: RemoteAgentRecord,
    replyTo: string,
    peer = false,
  ) {
    const project = Option.getOrUndefined(
      yield* snapshots.getProjectShellById(record.homeProjectId as OrchestrationProjectShell["id"]),
    );
    const assistant = project?.assistant;
    // Archive holds everything; Unarchive delivers.
    if (project === undefined || assistant == null || assistant.archivedAt != null) return null;
    const coordinatorId = assistant.coordinatorThreadId;
    const owner =
      !peer && assistant.scope !== "global" && record.creatorThreadId !== coordinatorId
        ? record.creatorThreadId
        : undefined;
    const requested = replyTo === coordinatorId && owner !== undefined ? owner : replyTo;
    const recipient = Option.getOrNull(
      yield* snapshots.getThreadShellById(ThreadId.make(requested)),
    );
    const usable =
      recipient !== null &&
      recipient.archivedAt === null &&
      recipient.projectId === project.id &&
      (recipient.id === coordinatorId ||
        // A peer's message is answered to that peer, which does not manage the agent.
        (peer && recipient.settledAt === null) ||
        canManageAgent(project, recipient, {
          id: ThreadId.make(record.threadId),
          projectId: project.id,
          pinnedAt: null,
          createdByThreadId: ThreadId.make(record.creatorThreadId),
        }));
    return {
      project,
      target: usable ? recipient.id : coordinatorId,
      blockedManagerId: usable ? undefined : owner,
    };
  });

  const notifyWait = Effect.fn("RemoteAgentBridge.notifyWait")(function* (
    record: RemoteAgentRecord,
    waitId: string,
  ) {
    const project = Option.getOrNull(
      yield* snapshots.getProjectShellById(ProjectId.make(record.homeProjectId)),
    );
    if (!project?.assistant || project.assistant.archivedAt != null) return;
    const coordinatorId = project.assistant.coordinatorThreadId;
    // Older records store only the wait ID. A coordinator-created agent already sent
    // this receipt to the right thread. Standing creators previously received it themselves.
    if (
      record.notifiedWaitId === waitId &&
      (record.notifiedCoordinatorId ?? record.creatorThreadId) === coordinatorId
    )
      return;
    const createdAt = yield* nowIso;
    const id =
      record.creatorThreadId === coordinatorId
        ? `cp-agent-wait:${waitId}`
        : `cp-agent-wait-coordinator:${encodeURIComponent(coordinatorId)}:${waitId}`;
    yield* engine.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make(id),
      threadId: coordinatorId,
      activity: {
        id: EventId.make(id),
        tone: "info",
        kind: "agent.machine.waiting",
        summary: `${record.title} is waiting for ${record.machineLabel}`,
        payload: {
          detail:
            "Wake or reconnect the machine. An outage hold clears when the original thread and workspace are verified. Otherwise open Settings > Connections > Agent machines > Waiting agents to inspect its workspace.",
          agentThreadId: record.threadId,
        },
        turnId: null,
        createdAt,
      },
      createdAt,
    });
    yield* update(record, (current) =>
      current.waitId === waitId
        ? { ...current, notifiedWaitId: waitId, notifiedCoordinatorId: coordinatorId }
        : current,
    );
  });

  const deliver = Effect.fn("RemoteAgentBridge.deliver")(function* (
    record: RemoteAgentRecord,
    request: NonNullable<RemoteAgentRecord["inFlight"]>,
    outcome: AgentResultOutcome,
    text: string | null,
    idSuffix = "",
  ) {
    const resolved = yield* resolveRecipient(
      record,
      request.replyTo,
      isRemotePeerRequestId(request.messageId),
    );
    // No live Project to deliver into: keep the request open and try again.
    if (resolved === null) return false;
    const createdAt = yield* nowIso;
    const pushId = `${agentPushId(record.threadId, request.messageId)}${idSuffix}`;
    const appended = yield* engine
      .dispatch({
        type: "thread.message.user.append",
        commandId: CommandId.make(pushId),
        threadId: resolved.target,
        message: {
          messageId: MessageId.make(pushId),
          text: formatAgentResult({
            agentTitle: `${record.title} (on ${record.machineLabel})`,
            agentThreadId: record.threadId,
            outcome,
            text,
            questions: [],
            blockedManagerId: resolved.blockedManagerId,
            statusNote:
              resolved.target === resolved.project.assistant?.coordinatorThreadId
                ? agentStatusReminder(
                    resolved.project.assistant.statuses,
                    record.threadId,
                    outcome.kind === "finished" || outcome.kind === "stopped"
                      ? outcome.kind
                      : "failed",
                  )
                : undefined,
          }),
          attachments: [],
          // No replyTo: a pushed turn never owes a result of its own.
          source: {
            kind: "agent",
            threadId: ThreadId.make(record.threadId),
            ...(request.replyPath && resolved.target === request.replyTo
              ? { replyPath: [...request.replyPath, ThreadId.make(record.threadId)] }
              : {}),
            threadTitle: `${record.title} (on ${record.machineLabel})`,
          },
        },
        createdAt,
      })
      .pipe(
        Effect.as(true),
        Effect.catchIf(isOrchestrationCommandRejection, (error) =>
          Effect.logWarning("remote agent result append rejected", {
            agentThreadId: record.threadId,
            targetThreadId: resolved.target,
            detail: error.message,
          }).pipe(Effect.as(true)),
        ),
      );
    if (appended) yield* reactor.enqueueProject(resolved.project.id);
    return appended;
  });

  const finishRequest = Effect.fn("RemoteAgentBridge.finishRequest")(function* (
    record: RemoteAgentRecord,
    view: PeerThreadView,
    verdict: Extract<ReturnType<typeof judgeRequest>, { kind: "done" }>,
  ) {
    const request = record.inFlight;
    if (request === null) return;
    if (!request.suppressed && !request.noResult) {
      let outcome = verdict.outcome;
      let text: string | null = null;
      const detail = yield* machines
        .thread(record.machineId, record.threadId, 2)
        .pipe(Effect.catch(() => Effect.succeed(Option.none())));
      if (Option.isSome(detail)) {
        text = remoteResultText({
          messages: detail.value.thread.messages,
          requestMessageId: request.messageId,
        });
        if (verdict.startFailure) {
          const failure = remoteStartFailureDetail({
            activities: detail.value.thread.activities,
            requestMessageId: request.messageId,
          });
          outcome = { kind: "failed-to-start", detail: failure ?? view.session?.lastError ?? null };
        }
      } else if (verdict.startFailure) {
        outcome = { kind: "failed-to-start", detail: view.session?.lastError ?? null };
      }
      const delivered = yield* deliver(record, request, outcome, text);
      if (!delivered) return;
    }
    // The agent stays open for follow-ups, as a local one does: only the
    // coordinator settles it, with cp_agent_settle.
    yield* update(record, (current) => ({
      ...current,
      inFlight: null,
      lastPhase:
        verdict.outcome.kind === "finished"
          ? remotePhase({ thread: view, reachable: true, requestPending: false })
          : "failed",
    }));
  });

  const markLost = Effect.fn("RemoteAgentBridge.markLost")(function* (
    record: RemoteAgentRecord,
    reason: string,
  ) {
    const createdAt = yield* nowIso;
    const request = record.inFlight;
    if (request !== null && !request.suppressed && !request.noResult) {
      // Its own id: a real result that arrives if the machine returns still lands.
      yield* deliver(record, request, { kind: "failed", lastError: reason }, null, ":lost");
    }
    yield* update(record, (current) => ({
      ...current,
      state: "lost",
      endedAt: createdAt,
      inFlight: null,
      queuedSends: [],
      lastPhase: "failed",
    }));
  });

  const pollMachine = Effect.fn("RemoteAgentBridge.pollMachine")(function* (
    machineId: string,
    records: ReadonlyArray<RemoteAgentRecord>,
  ) {
    const now = yield* nowMs;
    if ((nextPollAt.get(machineId) ?? 0) > now) return;
    const snapshot = yield* Effect.result(machines.shell(machineId, { fresh: true }));
    if (snapshot._tag === "Failure") {
      const error: PeerError = snapshot.failure;
      const unreachableSince = yield* nowIso;
      const unauthorized = error.kind === "unauthorized";
      const wait = unauthorized
        ? BACKOFF_MAX_MS
        : Math.min((backoffMs.get(machineId) ?? 3_000) * 2, BACKOFF_MAX_MS);
      backoffMs.set(machineId, wait);
      nextPollAt.set(machineId, now + wait);
      for (const record of records) {
        if (record.handoff || record.stoppingAt) continue;
        const outageConfirmed = (current: RemoteAgentRecord) =>
          !unauthorized &&
          current.unreachableSince != null &&
          now - toMs(current.unreachableSince) >= REMOTE_AGENT_OUTAGE_GRACE_MS;
        const holdDue = (current: RemoteAgentRecord) =>
          current.state === "open" && !current.waitId && outageConfirmed(current);
        let held = record;
        if (
          !record.unreachableSince ||
          (outageConfirmed(record) && record.lastPhase !== "stale") ||
          holdDue(record)
        ) {
          const saved = yield* store.update(record.threadId, (current) => {
            if (
              current.machineId !== machineId ||
              current.peerProjectId !== record.peerProjectId ||
              current.handoff ||
              current.stoppingAt ||
              !isBusyRecord(current)
            )
              return current;
            return {
              ...current,
              unreachableSince: current.unreachableSince ?? unreachableSince,
              ...(outageConfirmed(current) ? { lastPhase: "stale" as const } : {}),
              ...(holdDue(current) ? { waitId: `${current.threadId}:${now}` } : {}),
            };
          });
          if (Option.isNone(saved)) continue;
          held = saved.value;
        }
        if (
          !unauthorized &&
          held.machineId === machineId &&
          held.state === "open" &&
          !held.handoff &&
          !held.stoppingAt &&
          held.waitId
        )
          yield* notifyWait(held, held.waitId);
      }
      return;
    }
    backoffMs.delete(machineId);
    nextPollAt.delete(machineId);

    for (const observed of records) {
      let record = observed;
      if (record.unreachableSince) {
        yield* update(record, (current) => Struct.omit(current, ["unreachableSince"]));
      }
      const thread: OrchestrationThreadShell | undefined = snapshot.success.threads.find(
        (candidate) => candidate.id === record.threadId && candidate.archivedAt === null,
      );
      if (record.stoppingAt || record.handoff) continue;
      if (thread && thread.projectId !== record.peerProjectId) continue;
      if (record.waitId && thread && thread.settledAt === null) {
        const recovered = yield* withRemoteAgentLock(
          record.threadId,
          recoverOutageHold(machines, store, record),
        );
        if (
          !recovered ||
          recovered.handoff ||
          recovered.stoppingAt ||
          recovered.machineId !== machineId ||
          recovered.peerProjectId !== record.peerProjectId ||
          recovered.state !== "open"
        )
          continue;
        record = recovered;
        if (record.waitId) yield* notifyWait(record, record.waitId);
      }
      if (record.createAttempted !== false && record.state === "pending") continue;
      const age = now - toMs(record.createdAt);
      if (thread === undefined) {
        if (record.state === "pending" && age < PENDING_LIMIT_MS) continue;
        yield* markLost(record, `${record.title} is gone from ${record.machineLabel}.`);
        continue;
      }
      if (record.state === "pending" && record.inFlight === null) {
        // The start never landed and no retry finished it.
        if (age >= PENDING_LIMIT_MS) yield* markLost(record, "The agent never started.");
        continue;
      }
      if (
        record.state === "open" &&
        !record.waitId &&
        record.workspaceObservedFor !== thread.updatedAt
      ) {
        const checkpoint = yield* machines
          .workspace(record.machineId, record.peerProjectId, record.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (checkpoint) {
          yield* update(record, (current) =>
            current.waitId ||
            current.stoppingAt ||
            current.state !== "open" ||
            current.peerProjectId !== record.peerProjectId
              ? current
              : {
                  ...current,
                  workspaceRoot:
                    observedWorkspaceRoot(checkpoint) ??
                    current.workspaceRoot ??
                    current.workspacePosition?.root ??
                    current.workspaceCheckpoint?.root ??
                    null,
                  workspacePosition: checkpoint.position ?? checkpoint.workspace,
                  workspaceCheckpoint: checkpoint.workspace,
                  workspaceObservedFor: thread.updatedAt,
                },
          );
        }
      }
      const request = record.inFlight;
      const verdict =
        request === null
          ? null
          : judgeRequest({
              baselineTurnId: request.baselineTurnId,
              thread,
              sentAgeMs: now - toMs(request.sentAt),
            });
      yield* setPhase(
        record,
        remotePhase({
          thread,
          reachable: true,
          requestPending: verdict !== null && verdict.kind === "waiting",
        }),
        thread.updatedAt,
      );
      if (verdict?.kind === "done") {
        yield* withRemoteAgentLock(
          record.threadId,
          Effect.gen(function* () {
            const current = Option.getOrNull(yield* store.get(record.threadId));
            if (
              current &&
              !current.stoppingAt &&
              current.inFlight?.messageId === request?.messageId
            )
              yield* finishRequest(current, thread, verdict);
          }),
        );
        continue;
      }
      if (!record.waitId && request === null && record.queuedSends.length > 0) {
        yield* remote.startQueued(record, thread).pipe(
          Effect.catch((error) =>
            Effect.logWarning("queued send to a remote agent was not started", {
              agentThreadId: record.threadId,
              detail: error.detail,
            }),
          ),
        );
      }
    }
  });

  // A placement lives outside the orchestration log. Give existing shell subscribers
  // a new Project sequence when a linked agent changes, including stop/settle calls
  // made outside this bridge. Do not rewrite the row or reset its stall clock.
  const published = new Map<string, Map<string, string>>();
  const refreshProjectShells = Effect.fn("RemoteAgentBridge.refreshProjectShells")(function* (
    records: readonly RemoteAgentRecord[],
  ) {
    const groups = Map.groupBy(records, (record) => record.homeProjectId);
    for (const id of new Set([...published.keys(), ...groups.keys()])) {
      const before = published.get(id);
      const after = new Map(
        (groups.get(id) ?? []).map(
          (record) =>
            [
              record.threadId,
              JSON.stringify([
                record.machineId,
                record.machineLabel,
                record.title,
                record.state,
                record.lastPhase,
                record.unreachableSince,
                record.endedAt,
                record.lastPhase === "idle" ? record.lastActivityAt : null,
              ]),
            ] as const,
        ),
      );
      const changed = (agent: string) => before?.get(agent) !== after.get(agent);
      if (before?.size === after.size && ![...after.keys()].some(changed)) continue;
      const projectId = ProjectId.make(id);
      const refreshed = yield* Effect.gen(function* () {
        const project = Option.getOrUndefined(yield* snapshots.getProjectShellById(projectId));
        if (project?.assistant) {
          yield* engine.dispatch({
            type: "project.meta.update",
            projectId,
            commandId: CommandId.make(
              `remote-status:${projectId}:${yield* nowMs}:${yield* Random.nextInt}`,
            ),
          });
        }
      }).pipe(
        Effect.as(true),
        Effect.tapError((error) =>
          Effect.logWarning("Could not refresh linked Project agents", error),
        ),
        Effect.orElseSucceed(() => false),
      );
      if (refreshed) {
        if (after.size) published.set(id, after);
        else published.delete(id);
      }
    }
  });

  const pollOnce = Effect.gen(function* () {
    const records = yield* store.list;
    yield* refreshProjectShells(records);
    const open = records.filter(isBusyRecord);
    const byMachine = Map.groupBy(open, (record) => record.machineId);
    yield* Effect.forEach(
      [...byMachine],
      ([machineId, records]) =>
        pollMachine(machineId, records).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("remote agent poll failed", { machineId, cause: String(cause) }),
          ),
        ),
      { concurrency: 4, discard: true },
    );
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("remote agent bridge pass failed", { cause: String(cause) }),
    ),
  );

  const loop = Effect.gen(function* () {
    while (true) {
      yield* pollOnce;
      const any = (yield* store.list.pipe(Effect.orElseSucceed(() => []))).some(isBusyRecord);
      const base = any ? BRIDGE_ACTIVE_INTERVAL : BRIDGE_IDLE_INTERVAL;
      // Jitter, so several homes do not poll a machine in step.
      const jitter = yield* Random.next;
      yield* Effect.sleep(Duration.millis(Duration.toMillis(base) * (0.8 + jitter * 0.4)));
    }
  });

  return {
    start: () => forkParked(loop),
    pollOnce,
  } satisfies Context.Service.Shape<typeof RemoteAgentBridge>;
});

/** Starts polling when built, parked behind server activation like the reactors. */
export const RemoteAgentBridgeLive = Layer.effect(
  RemoteAgentBridge,
  Effect.gen(function* () {
    const bridge = yield* makeRemoteAgentBridge;
    yield* bridge.start();
    return bridge;
  }),
);
