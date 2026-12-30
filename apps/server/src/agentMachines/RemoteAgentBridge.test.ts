// @effect-diagnostics nodeBuiltinImport:off - compares the real registry file at the moment of a save, without an async step in between.
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeFS from "node:fs";
import * as FileSystem from "effect/FileSystem";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";
import * as ServerConfig from "../config.ts";
import { SqlitePersistenceMemory, layerConfig } from "../persistence/Layers/Sqlite.ts";
import {
  CommandId,
  EnvironmentId,
  EventId,
  ProjectId,
  MessageId,
  TurnId,
  type OrchestrationThreadDetailPage,
  ThreadId,
  type OrchestrationCommand,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
} from "@cp/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  AgentCompletionReactor,
  queueManagerResult,
} from "../orchestration/AgentCompletionReactor.ts";
import {
  OrchestrationCommandIdConflictError,
  OrchestrationCommandInvariantError,
  OrchestrationCommandPreviouslyRejectedError,
  type OrchestrationDispatchError,
} from "../orchestration/Errors.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { PlacedManagerAuthority } from "../mcp/toolkits/agents/placedManagerAuthority.ts";
import { AgentsUnavailableError } from "../mcp/toolkits/agents/tools.ts";
import { PeerError, type PeerCommand } from "./AgentMachineClient.ts";
import { AgentMachines, type AgentMachinesShape } from "./AgentMachines.ts";
import { withRemoteAgentLock } from "./remoteAgentLock.ts";
import { recoverOutageHold } from "./recoverOutageHold.ts";
import { projectRemoteAgent } from "./statusPlacements.ts";
import { statusRemoteAgentOfflineAt, statusRemoteAgentLabel } from "@cp/contracts";
import { RemoteAgentBridge, makeRemoteAgentBridge } from "./RemoteAgentBridge.ts";
import { UNRECORDED_START_FAILURE_MS } from "./remoteAgentState.ts";
import {
  agentCreateIds,
  agentDeliveryStartId,
  assignmentAnswer,
  CUT_OFF_BY_RESTART,
} from "../orchestration/agentProtocol.ts";
import {
  RemoteAgentError,
  RemoteAgents,
  RemoteAgentsLive,
  remoteSettlementBlockedByWork,
  type CreateRemoteInput,
} from "./RemoteAgents.ts";
import {
  RemoteAgentStore,
  RemoteAgentRecord,
  RemoteAgentStoreError,
  RemoteAgentStoreLive,
  type RemoteAgentStoreShape,
} from "./RemoteAgentStore.ts";
import {
  MemoryRemoteAgentStore,
  TEST_NOW,
  makeFakePeer,
  makeMemoryRemoteAgentStore,
  makePeerThread,
  makeRecord,
} from "./testFixtures.ts";

const HOME_PROJECT = ProjectId.make("project-1");
const COORDINATOR = ThreadId.make("coordinator");
const STANDING = ThreadId.make("standing");

const homeThread = (id: ThreadId, overrides: Partial<OrchestrationThreadShell> = {}) =>
  makePeerThread(id, { projectId: HOME_PROJECT, ...overrides });

const homeProject = (
  assistant: OrchestrationProjectShell["assistant"] = { coordinatorThreadId: COORDINATOR },
): OrchestrationProjectShell => ({
  id: HOME_PROJECT,
  title: "Acme",
  workspaceRoot: "/work/acme",
  defaultModelSelection: null,
  assistant,
  scripts: [],
  createdAt: TEST_NOW,
  updatedAt: TEST_NOW,
});

const request = (overrides: Partial<NonNullable<RemoteAgentRecord["inFlight"]>> = {}) => ({
  messageId: "cp-agent-message:coordinator:r1",
  replyTo: "coordinator",
  sentAt: TEST_NOW,
  baselineTurnId: null,
  suppressed: false,
  ...overrides,
});

const completedTurn = (turnId = "turn-1") => ({
  turnId: turnId as never,
  state: "completed" as const,
  requestedAt: TEST_NOW,
  startedAt: TEST_NOW,
  completedAt: TEST_NOW,
  assistantMessageId: null,
});

interface HarnessOptions {
  readonly projectRequiredModel?: boolean;
  readonly startError?: () => PeerError | undefined;
  /** Runs before the machine takes a command. A failure means it never answered. */
  readonly beforeDispatch?: (command: PeerCommand) => Effect.Effect<void, PeerError>;
  readonly storeLayer?: Layer.Layer<RemoteAgentStore>;
  readonly queuedReply?: Effect.Effect<void>;
  readonly registry?: { readonly store: RemoteAgentStoreShape; readonly sql: SqlClient.SqlClient };
  readonly replayPush?: boolean;
  /** Runs before the machine reports a workspace. A failure means it never answered. */
  readonly beforeWorkspace?: (threadId: string) => Effect.Effect<void, PeerError>;
  /** Runs before the machine answers with its threads. */
  readonly beforeShell?: Effect.Effect<void>;
  /** Answers a command before it is saved, as the engine's receipts and checks would. */
  readonly beforeAppend?: (
    command: OrchestrationCommand,
    appended: ReadonlyArray<OrchestrationCommand>,
  ) => Effect.Effect<void, OrchestrationDispatchError>;
  /** While it returns true, reading an event fails as a transient store error would. */
  readonly failEventReads?: () => boolean;
  readonly refuseStep?: "thread.session.stop" | "thread.archive";
  readonly loseFirstStopReply?: boolean;
  readonly settleReply?: Effect.Effect<void, PeerError>;
  readonly project?: OrchestrationProjectShell;
  readonly threads?: ReadonlyArray<OrchestrationThreadShell>;
}

const harness = (options: HarnessOptions = {}) => {
  const peer = makeFakePeer({ projectRequiredModel: options.projectRequiredModel ?? false });
  const detail = {
    failing: false,
    missing: false,
    reads: 0,
    afterRead: Effect.void as Effect.Effect<void>,
    truncated: false,
    paged: false,
    cursors: [] as Array<string | undefined>,
    agentTurns: undefined as OrchestrationThreadDetailPage["agentTurns"],
  };
  const thread: AgentMachinesShape["thread"] = (...args) => {
    detail.reads++;
    if (detail.paged) {
      const [, , limit, cursor] = args;
      detail.cursors.push(cursor);
      return peer.service.thread(...args).pipe(
        Effect.map(
          Option.map((snapshot) => {
            const messages = snapshot.thread.messages;
            const end = cursor ? Number(cursor) : messages.length;
            const start = Math.max(0, end - 2 * limit);
            return {
              ...snapshot,
              page: {
                hasMore: start > 0,
                beforeCursor: start > 0 ? String(start) : null,
                snapshotSequence: snapshot.snapshotSequence,
                ...(detail.agentTurns ? { agentTurns: start === 0 ? detail.agentTurns : [] } : {}),
              },
              thread: { ...snapshot.thread, messages: messages.slice(start, end) },
            };
          }),
        ),
      );
    }
    if (detail.missing) return Effect.succeed(Option.none());
    if (detail.truncated && args[2] === 2) {
      return peer.service.thread(...args).pipe(
        Effect.map(
          Option.map((snapshot) => ({
            ...snapshot,
            page: {
              hasMore: true,
              beforeCursor: "older",
              snapshotSequence: snapshot.snapshotSequence,
            },
            thread: { ...snapshot.thread, messages: snapshot.thread.messages.slice(-4) },
          })),
        ),
      );
    }
    if (detail.failing)
      return Effect.fail(new PeerError({ kind: "timeout", detail: "Thread read timed out." }));
    return peer.service.thread(...args).pipe(
      Effect.map(
        Option.map((snapshot) =>
          detail.agentTurns
            ? {
                ...snapshot,
                page: {
                  beforeCursor: null,
                  hasMore: false,
                  snapshotSequence: snapshot.snapshotSequence,
                  agentTurns: detail.agentTurns,
                },
              }
            : snapshot,
        ),
      ),
    );
  };
  let loseStopReply = options.loseFirstStopReply;
  const machines = Layer.succeed(AgentMachines, {
    ...peer.service,
    thread: (...args) => thread(...args).pipe(Effect.tap(() => detail.afterRead)),
    shell: (...args) =>
      (options.beforeShell ?? Effect.void).pipe(Effect.andThen(peer.service.shell(...args))),
    workspace: (...args) =>
      (options.beforeWorkspace?.(args[2]) ?? Effect.void).pipe(
        Effect.andThen(Effect.suspend(() => peer.service.workspace(...args))),
      ),
    dispatch: (...args) => {
      const error = args[1].type === "thread.turn.start" && options.startError?.();
      if (error) return Effect.fail(error);
      return args[1].type === options.refuseStep
        ? Effect.fail(new PeerError({ kind: "turn-refused", detail: "Step refused" }))
        : (options.beforeDispatch?.(args[1]) ?? Effect.void).pipe(
            Effect.andThen(peer.service.dispatch(...args)),
            Effect.tap(() => {
              if (args[1].type === "thread.settle" && options.settleReply)
                return options.settleReply;
              if (!loseStopReply || args[1].type !== "thread.session.stop") return Effect.void;
              loseStopReply = false;
              return Effect.fail(new PeerError({ kind: "timeout", detail: "Lost Stop reply" }));
            }),
          );
    },
  });
  const appended: Array<OrchestrationCommand> = [];
  const enqueued: Array<string> = [];
  const threads = new Map(
    (
      options.threads ?? [homeThread(COORDINATOR), homeThread(STANDING, { pinnedAt: TEST_NOW })]
    ).map((thread) => [thread.id, thread] as const),
  );
  const project = options.project ?? homeProject();
  const bridgeDependencies = Layer.mergeAll(
    Layer.mock(OrchestrationEngineService)({
      latestSequence: Effect.sync(() => appended.length),
      dispatch: (command) =>
        Effect.sync(() => {
          if (options.replayPush && command.type === "thread.message.user.append") {
            const index = appended.findIndex((prior) => prior.commandId === command.commandId);
            if (index >= 0) return { sequence: index + 1 };
          }
          appended.push(command);
          return { sequence: appended.length };
        }).pipe(
          (append) =>
            Effect.suspend(() => options.beforeAppend?.(command, appended) ?? Effect.void).pipe(
              Effect.andThen(append),
            ),
          Effect.tap(() =>
            command.type === "thread.activity.append" &&
            command.activity.kind === "agent-results.queued"
              ? (options.queuedReply ?? Effect.void)
              : Effect.void,
          ),
        ),
      readEvents: (after) => {
        if (options.failEventReads?.()) return Stream.fail(new Error("event store busy") as never);
        const command = appended[after];
        if (command?.type !== "thread.message.user.append") return Stream.empty;
        return Stream.succeed({
          sequence: after + 1,
          type: "thread.message-sent" as const,
          commandId: command.commandId,
          aggregateId: command.threadId,
          aggregateKind: "thread" as const,
          eventId: EventId.make("push-event"),
          occurredAt: command.createdAt,
          correlationId: null,
          causationEventId: null,
          metadata: { deferredTurn: true },
          payload: {
            ...command.message,
            threadId: command.threadId,
            role: "user" as const,
            createdAt: command.createdAt,
            updatedAt: command.createdAt,
            streaming: false,
            turnId: null,
          },
        });
      },
    }),
    Layer.mock(ProjectionSnapshotQuery)({
      getProjectShellById: (projectId) =>
        Effect.succeed(projectId === project.id ? Option.some(project) : Option.none()),
      getThreadShellById: (threadId) => Effect.succeed(Option.fromNullishOr(threads.get(threadId))),
    }),
    Layer.mock(AgentCompletionReactor)({
      enqueueProject: (projectId) => Effect.sync(() => void enqueued.push(projectId)),
    }),
  );
  const services = RemoteAgentsLive.pipe(
    Layer.provide(
      options.registry
        ? Layer.succeed(SqlClient.SqlClient, options.registry.sql)
        : SqlitePersistenceMemory,
    ),
    Layer.provideMerge(machines),
    Layer.provideMerge(
      options.registry
        ? Layer.succeed(RemoteAgentStore, options.registry.store)
        : (options.storeLayer ?? MemoryRemoteAgentStore),
    ),
    Layer.provideMerge(bridgeDependencies),
  );
  const layer = Layer.effect(RemoteAgentBridge, makeRemoteAgentBridge).pipe(
    Layer.provideMerge(services),
  );
  const run = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      | RemoteAgentBridge
      | RemoteAgentStore
      | RemoteAgents
      | AgentMachines
      | OrchestrationEngineService
      | ProjectionSnapshotQuery
      | AgentCompletionReactor
      | Scope.Scope
    >,
  ) => effect.pipe(Effect.scoped, Effect.provide(layer));
  const pushes = () => appended.filter((command) => command.type === "thread.message.user.append");
  return { peer, detail, run, appended, enqueued, pushes, threads };
};

/** Seeds one open agent with a request in flight and the peer thread it reads. */
const seed = (
  h: ReturnType<typeof harness>,
  record: Partial<RemoteAgentRecord>,
  peerThread: Partial<OrchestrationThreadShell> = {},
  messages: ReadonlyArray<{
    id: string;
    role: string;
    text: string;
    streaming?: boolean;
    turnId?: string | null;
  }> = [],
) =>
  Effect.gen(function* () {
    const store = yield* RemoteAgentStore;
    yield* store.put(makeRecord({ inFlight: request(), ...record }));
    h.peer.threads.set("remote-1", makePeerThread("remote-1", peerThread));
    h.peer.details.set("remote-1", {
      messages: messages.map((message) => ({ streaming: false, ...message })) as never,
    });
  });

const finishedMessages = [
  { id: "cp-agent-message:coordinator:r1", role: "user", text: "Compare plans." },
  { id: "a1", role: "assistant", text: "Plan B wins." },
];

describe("RemoteAgentBridge delivery", () => {
  for (const scenario of ["resume", "Stop", "unknown"] as const) {
    it.effect(`handles pressure after durable enqueue to an idle peer: ${scenario}`, () =>
      Effect.gen(function* () {
        let pressure = true;
        const h = harness({
          startError: () =>
            pressure
              ? new PeerError({
                  kind: "deferred",
                  detail:
                    scenario === "unknown" ? "unknown refusal" : "capacity controller: unsafe",
                })
              : undefined,
        });
        yield* h.run(
          Effect.gen(function* () {
            const bridge = yield* RemoteAgentBridge;
            const remote = yield* RemoteAgents;
            const store = yield* RemoteAgentStore;
            const record = makeRecord();
            yield* seed(h, record);
            const send = remote.send(record, {
              peer: true,
              sender: { id: COORDINATOR, title: "Acme" },
              replyTo: COORDINATOR,
              runtimeMode: record.runtimeMode,
              text: "Review plans.",
            });
            if (scenario === "unknown") {
              expect((yield* Effect.flip(send)).detail).toBe("unknown refusal");
              expect(h.peer.commands).toEqual([]);
              return;
            }
            const accepted = yield* send;
            expect(accepted.queued).toBe(true);
            expect(accepted.duplicate).toBeUndefined();
            yield* TestClock.adjust(Duration.seconds(10));
            yield* bridge.pollOnce;
            expect(yield* send).toEqual({ ...accepted, duplicate: true });
            const parked = Option.getOrThrow(yield* store.get(record.threadId));
            expect(parked.queuedSends).toHaveLength(1);
            expect(parked.peerReceipts).toHaveLength(1);
            expect(parked.inFlight).toBeNull();
            if (scenario === "Stop") yield* remote.stop(parked, { archive: false });
            pressure = false;
            yield* bridge.pollOnce;
            yield* bridge.pollOnce;
            const starts = h.peer.commands.filter(
              (command) => command.type === "thread.turn.start",
            );
            expect(starts.map((command) => command.commandId)).toEqual(
              scenario === "Stop" ? [] : [accepted.messageId],
            );
            expect(Option.getOrThrow(yield* store.get(record.threadId)).queuedSends).toEqual([]);
          }),
        );
      }),
    );
  }

  for (const scenario of ["accepted", "wrong message", "wrong sender", "Stop", "replacement"]) {
    it.effect(`reconciles a pending first turn after a lost reply: ${scenario}`, () =>
      Effect.gen(function* () {
        const h = harness();
        yield* h.run(
          Effect.gen(function* () {
            const bridge = yield* RemoteAgentBridge;
            const store = yield* RemoteAgentStore;
            const pending = makeRecord({
              state: "pending",
              createAttempted: true,
              firstMessageId: request().messageId,
            });
            const first = {
              ...finishedMessages[0]!,
              id: scenario === "wrong message" ? "different" : request().messageId,
              source: {
                kind: "agent",
                threadId: scenario === "wrong sender" ? "other" : COORDINATOR,
              },
              createdAt: TEST_NOW,
            };
            yield* seed(h, pending, { latestTurn: completedTurn() }, [first, finishedMessages[1]!]);
            if (scenario === "Stop")
              h.detail.afterRead = store
                .put({ ...pending, stoppingAt: TEST_NOW })
                .pipe(Effect.orDie);
            if (scenario === "replacement")
              h.detail.afterRead = store.put({ ...pending, createdAt: "other" }).pipe(Effect.orDie);
            yield* bridge.pollOnce;
            yield* bridge.pollOnce;
            const saved = Option.getOrThrow(yield* store.get("remote-1"));
            expect(saved.inFlight).toBeNull();
            expect(saved.state).toBe(scenario === "accepted" ? "open" : "pending");
            expect(h.pushes()).toHaveLength(scenario === "accepted" ? 1 : 0);
            expect(h.peer.commands).toEqual([]);
          }),
        );
      }),
    );
  }

  for (const revokeBefore of ["thread.session.stop", "thread.archive"] as const) {
    it.effect(`holds the queue after partial Stop revocation before ${revokeBefore}`, () =>
      Effect.gen(function* () {
        const h = harness();
        const pending = yield* h.run(
          Effect.gen(function* () {
            const store = yield* RemoteAgentStore;
            const remote = yield* RemoteAgents;
            const bridge = yield* RemoteAgentBridge;
            const queued = {
              messageId: "cp-remote-send:remote-1:held",
              text: "Follow up",
              replyTo: COORDINATOR,
              queuedAt: TEST_NOW,
            };
            yield* seed(h, { queuedSends: [queued] }, {}, finishedMessages.slice(0, 1));
            const record = Option.getOrThrow(yield* store.get("remote-1"));
            const acknowledged =
              revokeBefore === "thread.session.stop"
                ? ["thread.turn.interrupt"]
                : ["thread.turn.interrupt", "thread.session.stop"];
            const authorize = Effect.suspend(() =>
              h.peer.commands.length < acknowledged.length
                ? Effect.void
                : Effect.fail(new RemoteAgentError({ detail: "Caller revoked" })),
            );
            const refusal = yield* Effect.flip(remote.stop(record, { archive: true, authorize }));
            expect(refusal.detail).toBe("Caller revoked");
            expect(h.peer.commands.map((command) => command.type)).toEqual(acknowledged);
            const afterStop = Option.getOrThrow(yield* store.get(record.threadId));
            expect(afterStop.queuedSends).toEqual([queued]);
            expect(afterStop.inFlight).toEqual(record.inFlight);
            h.peer.threads.set(
              record.threadId,
              makePeerThread(record.threadId, {
                latestTurn: { ...completedTurn(), state: "interrupted" },
                session: {
                  threadId: ThreadId.make(record.threadId),
                  status: revokeBefore === "thread.archive" ? "stopped" : "ready",
                  providerName: "codex",
                  runtimeMode: "approval-required",
                  activeTurnId: null,
                  lastError: null,
                  updatedAt: TEST_NOW,
                },
              }),
            );
            yield* bridge.pollOnce;
            yield* bridge.pollOnce;
            const afterPolls = Option.getOrThrow(yield* store.get(record.threadId));
            expect({
              marker: afterStop.stoppingAt,
              commands: h.peer.commands.map((command) => command.type),
              active: afterPolls.inFlight?.messageId,
              queued: afterPolls.queuedSends.map((send) => send.messageId),
              pushes: h.pushes().length,
            }).toEqual({
              marker: expect.any(String),
              commands: acknowledged,
              active: record.inFlight?.messageId,
              queued: [queued.messageId],
              pushes: 0,
            });
            expect(afterPolls.stoppingAt).toBe(afterStop.stoppingAt);
            return afterPolls;
          }),
        );

        // Replay the saved record in fresh services after the original clock tick.
        yield* TestClock.adjust(Duration.minutes(1));
        const key = `${pending.threadId}:${pending.stoppingAt}`;
        const ids = [
          `cp-remote-stop:${key}`,
          `cp-remote-session-stop:${key}`,
          `cp-remote-archive:${key}`,
        ];
        expect(h.peer.commands.map((c) => c.commandId)).toEqual(
          ids.slice(0, h.peer.commands.length),
        );
        for (const refuseStep of [revokeBefore, undefined]) {
          const restarted = harness(refuseStep ? { refuseStep } : {});
          yield* restarted.run(
            Effect.gen(function* () {
              const store = yield* RemoteAgentStore;
              const remote = yield* RemoteAgents;
              const bridge = yield* RemoteAgentBridge;
              yield* seed(
                restarted,
                pending,
                h.peer.threads.get(pending.threadId),
                finishedMessages,
              );
              yield* bridge.pollOnce;
              const retry = remote.stop(pending, { archive: true, authorize: Effect.void });
              if (refuseStep) {
                expect((yield* Effect.flip(retry)).turnRefused).toBe(true);
              } else {
                expect(yield* retry).toEqual({ stopped: true, archived: true });
              }
              yield* bridge.pollOnce;
              yield* bridge.pollOnce;
              const saved = Option.getOrThrow(yield* store.get(pending.threadId));
              expect(saved).toMatchObject(
                refuseStep
                  ? {
                      stoppingAt: pending.stoppingAt,
                      inFlight: pending.inFlight,
                      queuedSends: pending.queuedSends,
                    }
                  : { state: "settled", stoppingAt: null, inFlight: null, queuedSends: [] },
              );
              expect(restarted.peer.commands.map((c) => c.commandId)).toEqual(
                refuseStep ? ids.slice(0, h.peer.commands.length) : ids,
              );
              expect(restarted.pushes()).toHaveLength(refuseStep ? 0 : 1);
              if (!refuseStep)
                expect(restarted.pushes()[0]!.message.text).toMatch(
                  /did not run[^]*was stopped[^]*Follow up/,
                );
            }),
          );
        }
      }),
    );
  }

  it.effect("refreshes a Project with no Status rows when its placements change or disappear", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const bridge = yield* RemoteAgentBridge;
          const settled = makeRecord({ state: "settled", endedAt: TEST_NOW });
          yield* store.put(settled);
          yield* bridge.pollOnce;
          yield* bridge.pollOnce;
          yield* store.remove(settled.threadId);
          yield* bridge.pollOnce;
          expect(
            h.appended.filter((command) => command.type === "project.meta.update"),
          ).toHaveLength(2);
        }),
      );
    }),
  );

  it.effect(
    "pushes a finished request into the coordinator, wakes the reactor, and leaves the agent open for follow-ups",
    () =>
      Effect.gen(function* () {
        const h = harness({
          project: homeProject({
            coordinatorThreadId: COORDINATOR,
            statuses: [
              {
                id: "pricing",
                state: "working",
                title: "Pricing",
                summary: "Investigate pricing",
                agents: [ThreadId.make("remote-1")],
                updatedAt: TEST_NOW,
              },
            ],
          }),
        });
        const record = yield* h.run(
          Effect.gen(function* () {
            const bridge = yield* RemoteAgentBridge;
            const store = yield* RemoteAgentStore;
            yield* seed(h, {}, { latestTurn: completedTurn() }, finishedMessages);
            yield* bridge.pollOnce;
            const open = Option.getOrThrow(yield* store.get("remote-1"));
            yield* bridge.pollOnce;
            const refreshCount = () =>
              h.appended.filter((command) => command.type === "project.meta.update").length;
            expect(refreshCount()).toBe(2);
            yield* bridge.pollOnce;
            expect(refreshCount()).toBe(2);
            yield* store.put({ ...open, state: "settled", endedAt: TEST_NOW });
            yield* bridge.pollOnce;
            expect(refreshCount()).toBe(3);
            return open;
          }),
        );
        const [push] = h.pushes();
        expect(push).toMatchObject({
          type: "thread.message.user.append",
          commandId: "cp-push:remote-1:cp-agent-message:coordinator:r1",
          threadId: "coordinator",
        });
        if (push?.type === "thread.message.user.append") {
          expect(push.message.messageId).toBe("cp-push:remote-1:cp-agent-message:coordinator:r1");
          expect(push.message.text).toContain('Result from agent "Pricing (on Mac Mini)"');
          expect(push.message.text).toContain("Plan B wins.");
          expect(push.message.text).not.toContain("[status:pricing]");
          expect(push.message.source).toMatchObject({ kind: "agent", threadId: "remote-1" });
          // A pushed turn never owes a result of its own.
          expect(push.message.source).not.toHaveProperty("replyTo");
        }
        expect(h.enqueued).toEqual([HOME_PROJECT]);
        // Only the coordinator settles it: the bridge sends the peer no settle.
        expect(h.peer.commands).toEqual([]);
        expect(record.state).toBe("open");
        expect(record.inFlight).toBeNull();
      }),
  );

  it.effect("returns the causal reply path on the linked result without creating a request", () =>
    Effect.gen(function* () {
      const h = harness();
      const replyPath = [ThreadId.make("prior"), COORDINATOR];
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          yield* seed(
            h,
            { inFlight: request({ replyPath }) },
            { latestTurn: completedTurn() },
            finishedMessages,
          );
          yield* bridge.pollOnce;
        }),
      );
      const [push] = h.pushes();
      expect(push?.message.source).toMatchObject({ replyPath: [...replyPath, "remote-1"] });
      expect(push?.message.source).not.toHaveProperty("replyTo");
    }),
  );

  it.effect("collects a completed result on manual hold without restarting the queue", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          const waitId = "01234567-89ab-cdef-0123-456789abcdef";
          const queuedSends = [
            {
              messageId: "cp-remote-send:remote-1:q1",
              text: "Later",
              replyTo: COORDINATOR,
              queuedAt: TEST_NOW,
            },
          ];
          yield* seed(
            h,
            { waitId, queuedSends },
            { latestTurn: completedTurn() },
            finishedMessages,
          );
          yield* bridge.pollOnce;
          yield* bridge.pollOnce;
          expect(h.pushes()).toHaveLength(1);
          expect(Option.getOrThrow(yield* store.get("remote-1"))).toMatchObject({
            waitId,
            queuedSends,
            inFlight: null,
          });
          expect(h.peer.commands).toEqual([]);
        }),
      );
    }),
  );

  it.effect(
    "retains a replacement request when the earlier local receipt has no placement proof",
    () =>
      Effect.gen(function* () {
        const h = harness({ replayPush: true });
        yield* h.run(
          Effect.gen(function* () {
            const bridge = yield* RemoteAgentBridge;
            const store = yield* RemoteAgentStore;
            yield* seed(h, {}, { latestTurn: completedTurn() }, finishedMessages);
            yield* bridge.pollOnce;
            expect(Option.getOrThrow(yield* store.get("remote-1")).inFlight).toBeNull();
            const peerCreatedAt = "1970-01-01T00:00:01.000Z";
            yield* seed(
              h,
              { peerCreatedAt },
              { createdAt: peerCreatedAt, latestTurn: completedTurn() },
              finishedMessages,
            );
            yield* bridge.pollOnce;
            expect(Option.getOrThrow(yield* store.get("remote-1")).inFlight).toEqual(request());
            expect(h.pushes()).toHaveLength(1);
            expect(h.enqueued).toEqual([HOME_PROJECT]);
          }),
        );
      }),
  );

  it.effect("only clears a replayed push for the same linked result placement", () =>
    Effect.gen(function* () {
      const h = harness({ replayPush: true });
      h.detail.agentTurns = [
        {
          requestId: MessageId.make(request().messageId),
          turnId: TurnId.make("turn-1"),
          state: "completed",
        },
      ];
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          const current = store.get("remote-1").pipe(Effect.map(Option.getOrThrow));
          const poll = (peerCreatedAt: string) =>
            Effect.gen(function* () {
              yield* seed(
                h,
                { peerCreatedAt },
                { createdAt: peerCreatedAt, latestTurn: completedTurn() },
                finishedMessages,
              );
              yield* bridge.pollOnce;
            });
          yield* poll(TEST_NOW);
          expect((yield* current).inFlight).toBeNull();
          yield* poll(TEST_NOW);
          expect((yield* current).inFlight).toBeNull();
          const wakes = h.enqueued.length;
          yield* poll("1970-01-01T00:00:01.000Z");
          expect((yield* current).inFlight).toEqual(request());
          expect(h.pushes()).toHaveLength(1);
          expect(h.enqueued).toHaveLength(wakes);
          expect(h.peer.commands).toEqual([]);
        }),
      );
    }),
  );

  for (const changed of ["shell", "detail"] as const) {
    it.effect(`rejects a replacement child with the same request and turn in the ${changed}`, () =>
      Effect.gen(function* () {
        const h = harness();
        const peerCreatedAt = "1970-01-01T00:00:01.000Z";
        const queued = {
          messageId: "cp-remote-send:remote-1:q1",
          text: "Then annual.",
          replyTo: COORDINATOR,
          queuedAt: TEST_NOW,
        };
        h.detail.agentTurns = [
          {
            requestId: MessageId.make(request().messageId),
            turnId: TurnId.make("turn-1"),
            state: "completed",
            verifiedEdit: true,
          },
        ];
        yield* h.run(
          Effect.gen(function* () {
            const bridge = yield* RemoteAgentBridge;
            const store = yield* RemoteAgentStore;
            const current = store.get("remote-1").pipe(Effect.map(Option.getOrThrow));
            const shell = { latestTurn: completedTurn(), createdAt: peerCreatedAt };
            yield* seed(h, { peerCreatedAt, queuedSends: [queued] }, shell, finishedMessages);
            const detail = h.peer.details.get("remote-1")!;
            if (changed === "shell")
              h.peer.threads.set(
                "remote-1",
                makePeerThread("remote-1", { ...shell, createdAt: TEST_NOW }),
              );
            else h.peer.details.set("remote-1", { ...detail, createdAt: TEST_NOW });
            yield* bridge.pollOnce;
            yield* bridge.pollOnce;
            expect(h.pushes()).toHaveLength(0);
            expect(h.enqueued).toEqual([]);
            expect(h.peer.commands).toEqual([]);
            expect(yield* current).toMatchObject({ inFlight: request(), queuedSends: [queued] });
            h.peer.threads.set("remote-1", makePeerThread("remote-1", shell));
            h.peer.details.set("remote-1", detail);
            yield* bridge.pollOnce;
            expect(h.pushes()).toHaveLength(1);
            expect(h.pushes()[0]?.message.source).toMatchObject({
              linkedResult: { peerCreatedAt },
            });
            expect(yield* current).toMatchObject({ inFlight: null, queuedSends: [queued] });
            yield* bridge.pollOnce;
            expect((yield* current).inFlight?.messageId).toBe(queued.messageId);
          }),
        );
      }),
    );
  }

  it.effect("does not consume a replacement registry request during a peer detail read", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          yield* seed(h, {}, { latestTurn: completedTurn() }, finishedMessages);
          const replacement = makeRecord({
            peerCreatedAt: "1970-01-01T00:00:01.000Z",
            inFlight: request(),
          });
          h.detail.afterRead = store.put(replacement).pipe(Effect.orDie);
          yield* bridge.pollOnce;
          expect(h.pushes()).toEqual([]);
          expect(h.enqueued).toEqual([]);
          expect(Option.getOrThrow(yield* store.get("remote-1"))).toEqual(replacement);
        }),
      );
    }),
  );

  it.effect(
    "rechecks a late linked checkpoint after delivery, binding the original request, turn and placement",
    () =>
      Effect.gen(function* () {
        const h = harness();
        const turnId = TurnId.make("turn-1");
        const requestId = MessageId.make(request().messageId);
        const mapped = { requestId, turnId, state: "completed" as const };
        h.detail.agentTurns = [mapped];
        yield* h.run(
          Effect.gen(function* () {
            const bridge = yield* RemoteAgentBridge;
            const remote = yield* RemoteAgents;
            const store = yield* RemoteAgentStore;
            yield* seed(h, {}, { latestTurn: completedTurn() }, finishedMessages);
            const prior = h.peer.details.get("remote-1")!;
            h.peer.details.set("remote-1", {
              ...prior,
              messages: prior.messages!.map((m) =>
                m.id === requestId
                  ? { ...m, source: { kind: "agent" as const, threadId: COORDINATOR } }
                  : m,
              ),
            });
            yield* bridge.pollOnce;
            const record = Option.getOrThrow(yield* store.get("remote-1"));
            expect(record.inFlight).toBeNull();
            const source = h.pushes()[0]?.message.source;
            const binding = source?.kind === "agent" ? source.linkedResult : undefined;
            expect(binding).toEqual({
              peerCreatedAt: TEST_NOW,
              turnId,
              requestId,
              machineId: "mini",
              projectId: "peer-project",
              recipient: COORDINATOR,
            });
            if (!binding) return;
            expect(yield* remote.verifyRevision(record, binding)).toBe(false);
            h.detail.agentTurns = [{ ...mapped, verifiedEdit: true }];
            expect(yield* remote.verifyRevision(record, binding)).toBe(true);
            for (const wrong of [
              { machineId: "other" },
              { projectId: ProjectId.make("elsewhere") },
              { turnId: TurnId.make("wrong") },
              { requestId: MessageId.make("other") },
              { recipient: STANDING },
            ]) {
              expect(yield* remote.verifyRevision(record, { ...binding, ...wrong })).toBe(false);
            }
            h.detail.agentTurns = undefined;
            expect(yield* remote.verifyRevision(record, binding)).toBe(false);
            expect(h.pushes()).toHaveLength(1);
          }),
        );
      }),
  );

  it.effect("keeps a completed request until its detail can be read", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          yield* seed(h, {}, { latestTurn: completedTurn() }, finishedMessages);
          h.detail.failing = true;
          yield* bridge.pollOnce;
          expect(Option.getOrThrow(yield* store.get("remote-1")).inFlight).toEqual(request());
          expect(h.pushes()).toEqual([]);
          expect(h.enqueued).toEqual([]);
          h.detail.failing = false;
          yield* bridge.pollOnce;
          yield* bridge.pollOnce;
          expect(Option.getOrThrow(yield* store.get("remote-1")).inFlight).toBeNull();
        }),
      );
      expect(h.detail.reads).toBe(2);
      expect(h.pushes()).toMatchObject([
        {
          threadId: COORDINATOR,
          message: {
            text: 'Result from agent "Pricing (on Mac Mini)" (threadId remote-1): finished\n\nPlan B wins.',
          },
        },
      ]);
      expect(h.enqueued).toEqual([HOME_PROJECT]);
    }),
  );

  it.effect("tells each queued sender once when a dismissed agent drops its queue", () =>
    Effect.gen(function* () {
      const h = harness();
      const queued = ["q1", "q2"].map((id) => ({
        messageId: `cp-remote-send:remote-1:${id}`,
        text: "Later.",
        replyTo: "coordinator",
        queuedAt: TEST_NOW,
      }));
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          yield* seed(h, { state: "lost", inFlight: null, queuedSends: queued });
          yield* bridge.pollOnce;
          yield* bridge.pollOnce;
          expect(Option.getOrThrow(yield* store.get("remote-1")).queuedSends).toEqual([]);
        }),
      );
      const notices = h.appended.filter((c) => c.type === "thread.activity.append");
      expect(notices).toMatchObject(
        queued.map((send) => ({
          type: "thread.activity.append",
          threadId: COORDINATOR,
          activity: {
            kind: "agent-send.dropped",
            payload: { agentThreadId: "remote-1", messageId: send.messageId },
          },
        })),
      );
      expect(notices).toHaveLength(2);
      expect(h.peer.commands).toEqual([]);
    }),
  );

  it.effect("warns once for persistent missing detail and preserves the queue until recovery", () =>
    Effect.gen(function* () {
      const h = harness();
      const queued = {
        messageId: "cp-remote-send:remote-1:q1",
        text: "Then annual.",
        replyTo: "coordinator",
        queuedAt: TEST_NOW,
      };
      const notices = () => h.appended.filter((c) => c.type === "thread.activity.append");
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          const current = store.get("remote-1").pipe(Effect.map(Option.getOrThrow));
          yield* seed(
            h,
            { queuedSends: [queued] },
            { latestTurn: completedTurn() },
            finishedMessages,
          );
          h.detail.missing = true;
          yield* bridge.pollOnce;
          yield* TestClock.adjust(Duration.seconds(59));
          yield* bridge.pollOnce;
          expect(notices()).toEqual([]);
          yield* TestClock.adjust(Duration.seconds(1));
          yield* bridge.pollOnce;
          expect(notices()).toHaveLength(1);
          yield* TestClock.adjust(Duration.hours(1));
          yield* bridge.pollOnce;
          expect(notices()).toMatchObject([
            {
              threadId: COORDINATOR,
              activity: {
                kind: "agent.result.unavailable",
                payload: { agentThreadId: "remote-1" },
              },
            },
          ]);
          expect(yield* current).toMatchObject({
            lastPhase: "completed",
            inFlight: request(),
            queuedSends: [queued],
          });
          expect(h.pushes()).toEqual([]);
          expect(h.enqueued).toEqual([]);
          expect(h.peer.commands).toEqual([]);
          h.detail.missing = false;
          yield* bridge.pollOnce;
          expect(yield* current).toMatchObject({
            lastPhase: "completed",
            inFlight: null,
            queuedSends: [queued],
          });
          yield* bridge.pollOnce;
          yield* bridge.pollOnce;
          expect((yield* current).inFlight?.messageId).toBe(queued.messageId);
        }),
      );
      expect(notices()).toHaveLength(1);
      expect(h.peer.commands.map((command) => command.type)).toEqual(["thread.turn.start"]);
      expect(h.pushes()).toMatchObject([
        { threadId: COORDINATOR, message: { text: expect.stringContaining("Plan B wins.") } },
      ]);
      expect(h.enqueued).toEqual([HOME_PROJECT]);
    }),
  );

  it.effect(
    "rejects stale successful detail and delivers the requested reply once after recovery",
    () =>
      Effect.gen(function* () {
        const h = harness();
        const queued = {
          messageId: "cp-remote-send:remote-1:later",
          text: "Next task.",
          replyTo: "coordinator",
          queuedAt: TEST_NOW,
        };
        yield* h.run(
          Effect.gen(function* () {
            const bridge = yield* RemoteAgentBridge;
            const store = yield* RemoteAgentStore;
            const current = store.get("remote-1").pipe(Effect.map(Option.getOrThrow));
            yield* seed(h, { queuedSends: [queued] }, { latestTurn: completedTurn() }, [
              { id: "previous", role: "user", text: "Earlier request." },
              { id: "old", role: "assistant", text: "Earlier reply." },
            ]);
            yield* bridge.pollOnce;
            expect(h.pushes()).toEqual([]);
            yield* TestClock.adjust(Duration.minutes(2));
            yield* bridge.pollOnce;
            yield* bridge.pollOnce;
            expect(h.appended.filter((c) => c.type === "thread.activity.append")).toHaveLength(1);
            expect(yield* current).toMatchObject({
              inFlight: request(),
              queuedSends: [queued],
              lastPhase: "completed",
            });
            expect(h.pushes()).toEqual([]);
            expect(h.enqueued).toEqual([]);
            expect(h.peer.commands).toEqual([]);
            h.peer.details.set("remote-1", {
              messages: finishedMessages.map((m) => ({ ...m, streaming: false })) as never,
            });
            yield* bridge.pollOnce;
            expect((yield* current).inFlight).toBeNull();
            yield* bridge.pollOnce;
            expect((yield* current).inFlight?.messageId).toBe(queued.messageId);
          }),
        );
        expect(h.peer.commands.map((c) => c.type)).toEqual(["thread.turn.start"]);
        expect(h.pushes()).toMatchObject([
          {
            threadId: COORDINATOR,
            message: {
              text: 'Result from agent "Pricing (on Mac Mini)" (threadId remote-1): finished\n\nPlan B wins.',
            },
          },
        ]);
        expect(h.enqueued).toEqual([HOME_PROJECT]);
      }),
  );

  it.effect("delivers a manager's reply at once when the peer names a guessed reply id", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          // Office-1, December 19: the peer's turn named `assistant:<turnId>`, a reply
          // id that never existed, so the result waited, then read as Offline.
          yield* seed(
            h,
            { manager: true, lastPhase: "running", lastActivityAt: TEST_NOW },
            {
              latestTurn: {
                ...completedTurn(),
                assistantMessageId: "assistant:turn-1" as never,
              },
            },
            [
              { id: "cp-agent-message:coordinator:r1", role: "user", text: "Compare plans." },
              { id: "a0", role: "assistant", text: "Checking.", turnId: "turn-1" },
              { id: "a1", role: "assistant", text: "Plan B wins.", turnId: "turn-1" },
            ],
          );
          yield* bridge.pollOnce;
          const record = Option.getOrThrow(yield* store.get("remote-1"));
          expect(record).toMatchObject({ inFlight: null, lastPhase: "completed" });
          expect(statusRemoteAgentOfflineAt(projectRemoteAgent(record))).toBeNull();
        }),
      );
      expect(h.appended.filter((c) => c.type === "thread.activity.append")).toEqual([]);
      expect(h.pushes()).toMatchObject([
        {
          threadId: COORDINATOR,
          message: {
            text: 'Result from agent "Pricing (on Mac Mini)" (threadId remote-1): finished\n\nPlan B wins.',
          },
        },
      ]);
    }),
  );

  it.effect("never shows a reachable manager Offline while its reply waits for verification", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          const current = store.get("remote-1").pipe(Effect.map(Option.getOrThrow));
          const offline = Effect.map(current, (record) => {
            const at = statusRemoteAgentOfflineAt(projectRemoteAgent(record));
            return at !== null && Date.parse(TEST_NOW) + Duration.toMillis(Duration.hours(2)) >= at;
          });
          // A standing manager answered the coordinator, but the reply detail is not
          // readable yet while the machine's shell keeps answering.
          yield* seed(
            h,
            { manager: true, lastPhase: "running", lastActivityAt: TEST_NOW },
            { latestTurn: completedTurn() },
            finishedMessages,
          );
          h.detail.missing = true;
          yield* bridge.pollOnce;
          yield* TestClock.adjust(Duration.seconds(61));
          yield* bridge.pollOnce;
          expect((yield* current).lastPhase).toBe("completed");
          expect(yield* offline).toBe(false);
          // Nick messages the manager directly and it starts a new turn.
          h.peer.threads.set(
            "remote-1",
            makePeerThread("remote-1", {
              latestTurn: { ...completedTurn("turn-2"), state: "running" },
              session: {
                threadId: "remote-1" as never,
                status: "running",
                providerName: "codex",
                runtimeMode: "approval-required",
                activeTurnId: null,
                lastError: null,
                updatedAt: "1970-01-01T00:02:00.000Z",
              },
              updatedAt: "1970-01-01T00:02:00.000Z",
            }),
          );
          yield* bridge.pollOnce;
          expect(yield* current).toMatchObject({
            lastPhase: "running",
            lastActivityAt: "1970-01-01T00:02:00.000Z",
          });
          expect(yield* offline).toBe(false);
          h.peer.threads.set(
            "remote-1",
            makePeerThread("remote-1", {
              latestTurn: completedTurn("turn-2"),
              updatedAt: "1970-01-01T00:03:00.000Z",
            }),
          );
          yield* TestClock.adjust(Duration.minutes(1));
          yield* bridge.pollOnce;
          expect((yield* current).lastPhase).toBe("completed");
          expect(yield* offline).toBe(false);
        }),
      );
    }),
  );

  it.effect("reports a reply that stays unverifiable once and moves on to the queue", () =>
    Effect.gen(function* () {
      const h = harness();
      const queued = {
        messageId: "cp-remote-send:remote-1:later",
        text: "Next task.",
        replyTo: "coordinator",
        queuedAt: TEST_NOW,
      };
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          const current = store.get("remote-1").pipe(Effect.map(Option.getOrThrow));
          // The peer answers, but its detail never shows the requested reply.
          yield* seed(h, { queuedSends: [queued] }, { latestTurn: completedTurn() }, [
            { id: "previous", role: "user", text: "Earlier request." },
            { id: "old", role: "assistant", text: "Earlier reply." },
          ]);
          yield* bridge.pollOnce;
          yield* TestClock.adjust(Duration.minutes(2));
          yield* bridge.pollOnce;
          expect((yield* current).inFlight).toEqual(request());
          yield* TestClock.adjust(Duration.minutes(3));
          yield* bridge.pollOnce;
          expect((yield* current).inFlight).toBeNull();
          yield* bridge.pollOnce;
          yield* bridge.pollOnce;
          expect((yield* current).inFlight?.messageId).toBe(queued.messageId);
        }),
      );
      expect(h.pushes()).toMatchObject([
        {
          threadId: COORDINATOR,
          message: { text: expect.stringContaining("could not be verified on Mac Mini") },
        },
      ]);
      expect(h.peer.commands.map((c) => c.type)).toEqual(["thread.turn.start"]);
    }),
  );

  const unverifiedMessages = [
    { id: "previous", role: "user", text: "Earlier request." },
    { id: "old", role: "assistant", text: "Earlier reply." },
  ];
  const unverifiedPushId = `cp-push:remote-1:${request().messageId}:mini@${TEST_NOW}:unverified`;
  const waitOutUnverified = (bridge: { readonly pollOnce: Effect.Effect<void> }) =>
    Effect.gen(function* () {
      yield* bridge.pollOnce;
      yield* TestClock.adjust(Duration.minutes(2));
      yield* bridge.pollOnce;
      yield* TestClock.adjust(Duration.minutes(3));
      yield* bridge.pollOnce;
    });

  it.effect("labels an unverifiable reply as unverified and keeps the reported completion", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          yield* seed(
            h,
            { assignment: { requestId: request().messageId, action: "work", since: TEST_NOW } },
            { latestTurn: completedTurn() },
            unverifiedMessages,
          );
          yield* waitOutUnverified(bridge);
          const record = Option.getOrThrow(yield* store.get("remote-1"));
          expect(record.assignment?.requestId).toBe(request().messageId);
          expect(record.assignment?.outcome).toBeUndefined();
          expect(record).toMatchObject({
            inFlight: null,
            lastPhase: "completed",
          });
        }),
      );
      const [push] = h.pushes();
      expect(h.pushes()).toHaveLength(1);
      expect(push?.commandId).toBe(unverifiedPushId);
      expect(push?.message.text).toContain("result unverified (its turn reported finished)");
      expect(push?.message.text).not.toContain(": failed");
    }),
  );

  it.effect(
    "acknowledges a replayed unverified notice after a restart lost the record update",
    () =>
      Effect.gen(function* () {
        const h = harness({ replayPush: true });
        yield* h.run(
          Effect.gen(function* () {
            const bridge = yield* RemoteAgentBridge;
            const store = yield* RemoteAgentStore;
            const queued = {
              messageId: "cp-remote-send:remote-1:later",
              text: "Next task.",
              replyTo: "coordinator",
              queuedAt: TEST_NOW,
            };
            yield* seed(h, {}, { latestTurn: completedTurn() }, unverifiedMessages);
            yield* waitOutUnverified(bridge);
            yield* bridge.pollOnce;
            // The notice landed but the store write did not: the request is back in flight.
            yield* seed(
              h,
              { queuedSends: [queued] },
              { latestTurn: completedTurn() },
              unverifiedMessages,
            );
            yield* waitOutUnverified(bridge);
            expect(Option.getOrThrow(yield* store.get("remote-1")).inFlight).toBeNull();
            yield* bridge.pollOnce;
            yield* bridge.pollOnce;
            expect(Option.getOrThrow(yield* store.get("remote-1")).inFlight?.messageId).toBe(
              queued.messageId,
            );
          }),
        );
        expect(h.pushes().map((push) => push.commandId)).toEqual([unverifiedPushId]);
        expect(h.peer.commands.map((c) => c.type)).toEqual(["thread.turn.start"]);
      }),
  );

  // Local server times relative to this record's local creation (TEST_NOW).
  const legacyLandedAt = {
    later: "1970-01-01T00:01:00.000Z",
    equal: TEST_NOW,
    earlier: "1969-12-31T23:59:00.000Z",
  } as const;
  for (const placement of ["later", "equal", "earlier"] as const) {
    it.effect(
      `uses a pre-upgrade unverified notice's receipt only when it lands after this placement: ${placement}`,
      () =>
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const sql = yield* SqlClient.SqlClient;
          const h = harness({ replayPush: true, registry: { store, sql } });
          const legacyId = `cp-push:remote-1:${request().messageId}:unverified`;
          const landedAt = legacyLandedAt[placement];
          // 0.0.135 appended the notice under its old id, then crashed before the record update.
          h.appended.push({
            type: "thread.message.user.append",
            commandId: CommandId.make(legacyId),
            threadId: ThreadId.make(request().replyTo),
            message: {
              messageId: MessageId.make(legacyId),
              text: "Pricing (on Mac Mini): failed: The reply could not be verified.",
              attachments: [],
              source: { kind: "agent", threadId: ThreadId.make("remote-1") },
            },
            createdAt: landedAt,
          } as OrchestrationCommand);
          yield* sql`
            INSERT INTO orchestration_command_receipts
              (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, error)
            VALUES (${legacyId}, 'thread', ${request().replyTo}, ${landedAt}, 1, 'accepted', NULL)
          `;
          yield* h.run(
            Effect.gen(function* () {
              const bridge = yield* RemoteAgentBridge;
              yield* seed(h, {}, { latestTurn: completedTurn() }, unverifiedMessages);
              yield* waitOutUnverified(bridge);
              expect(Option.getOrThrow(yield* store.get("remote-1")).inFlight).toBeNull();
            }),
          );
          // A proven notice is acknowledged without a second delivery. An earlier
          // or same-instant notice proves nothing here, so this result is appended.
          expect(h.pushes().map((push) => push.commandId)).toEqual(
            placement === "later" ? [legacyId] : [legacyId, unverifiedPushId],
          );
        }).pipe(
          Effect.provide(
            Layer.mergeAll(MemoryRemoteAgentStore, SqlitePersistenceMemory).pipe(
              Layer.provide(NodeServices.layer),
            ),
          ),
        ),
    );
  }

  const legacyLayers = Layer.mergeAll(MemoryRemoteAgentStore, SqlitePersistenceMemory).pipe(
    Layer.provide(NodeServices.layer),
  );
  // 0.0.135 appended a notice under its placement-free id, then crashed before the record update.
  const seedLegacyNotice = (
    h: ReturnType<typeof harness>,
    sql: SqlClient.SqlClient,
    legacyId: string,
    landedAt: string,
  ) =>
    Effect.gen(function* () {
      h.appended.push({
        type: "thread.message.user.append",
        commandId: CommandId.make(legacyId),
        threadId: ThreadId.make(request().replyTo),
        message: {
          messageId: MessageId.make(legacyId),
          text: "Pricing (on Mac Mini): failed.",
          attachments: [],
          source: { kind: "agent", threadId: ThreadId.make("remote-1") },
        },
        createdAt: landedAt,
      } as OrchestrationCommand);
      yield* sql`
        INSERT INTO orchestration_command_receipts
          (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, error)
        VALUES (${legacyId}, 'thread', ${request().replyTo}, ${landedAt}, ${h.appended.length}, 'accepted', NULL)
      `;
    });

  it.effect("defers an unverified notice while the legacy receipt query fails", () =>
    Effect.gen(function* () {
      const store = yield* RemoteAgentStore;
      const sql = yield* SqlClient.SqlClient;
      const h = harness({ replayPush: true, registry: { store, sql } });
      const legacyId = `cp-push:remote-1:${request().messageId}:unverified`;
      yield* seedLegacyNotice(h, sql, legacyId, legacyLandedAt.later);
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          yield* seed(h, {}, { latestTurn: completedTurn() }, unverifiedMessages);
          // A temporary failure is not absence: nothing is sent and the request stays.
          yield* sql`ALTER TABLE orchestration_command_receipts RENAME TO receipts_offline`;
          yield* waitOutUnverified(bridge);
          expect(Option.getOrThrow(yield* store.get("remote-1")).inFlight).toEqual(
            request({ quarantined: true }),
          );
          expect(h.pushes().map((push) => push.commandId)).toEqual([legacyId]);
        }),
      );
      expect(h.pushes().map((push) => push.commandId)).toEqual([legacyId]);
    }).pipe(Effect.provide(legacyLayers)),
  );

  for (const lookup of ["healthy", "failing"] as const) {
    it.effect(
      `acknowledges a pre-upgrade lost notice once its receipt is readable: ${lookup}`,
      () =>
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const sql = yield* SqlClient.SqlClient;
          let failing = lookup === "failing";
          const h = harness({
            replayPush: true,
            registry: { store, sql },
            failEventReads: () => failing,
          });
          const legacyId = `cp-push:remote-1:${request().messageId}:lost`;
          yield* seedLegacyNotice(h, sql, legacyId, legacyLandedAt.later);
          yield* h.run(
            Effect.gen(function* () {
              const bridge = yield* RemoteAgentBridge;
              yield* seed(h, {});
              h.peer.threads.delete("remote-1");
              if (failing) {
                yield* bridge.pollOnce;
                // Not marked lost and nothing sent while the receipt cannot be read.
                expect(Option.getOrThrow(yield* store.get("remote-1"))).toMatchObject({
                  state: "open",
                  inFlight: request(),
                });
                expect(h.pushes().map((push) => push.commandId)).toEqual([legacyId]);
                failing = false;
              }
              yield* bridge.pollOnce;
              expect(Option.getOrThrow(yield* store.get("remote-1"))).toMatchObject({
                state: "lost",
                inFlight: null,
              });
            }),
          );
          expect(h.pushes().map((push) => push.commandId)).toEqual([legacyId]);
        }).pipe(Effect.provide(legacyLayers)),
    );
  }

  it.effect("does not tie a pre-upgrade thread receipt to a moved placement", () =>
    Effect.gen(function* () {
      const store = yield* RemoteAgentStore;
      const sql = yield* SqlClient.SqlClient;
      const h = harness({ replayPush: true, registry: { store, sql } });
      const legacyId = `cp-push:remote-1:${request().messageId}:lost`;
      // The destination's clock is far behind; its time cannot place a local receipt.
      const moved = "1969-12-31T00:00:00.000Z";
      yield* seedLegacyNotice(h, sql, legacyId, legacyLandedAt.later);
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          yield* seed(h, {});
          yield* store.put(makeRecord({ inFlight: request(), peerCreatedAt: moved }));
          h.peer.threads.delete("remote-1");
          yield* bridge.pollOnce;
          expect(Option.getOrThrow(yield* store.get("remote-1")).state).toBe("lost");
        }),
      );
      expect(h.pushes().map((push) => push.commandId)).toEqual([
        legacyId,
        `cp-push:remote-1:${request().messageId}:mini@${moved}:lost`,
      ]);
    }).pipe(Effect.provide(legacyLayers)),
  );

  for (const placement of ["this", "earlier"] as const) {
    it.effect(
      `uses a pre-upgrade manager receipt only for this child placement: ${placement}`,
      () =>
        Effect.gen(function* () {
          const h = harness();
          const manager = "linked-manager";
          const assignment = request({ replyTo: manager });
          const legacyId = `cp-push:remote-1:${assignment.messageId}:unverified`;
          const child = makeRecord({ creatorThreadId: manager, inFlight: assignment });
          const legacyQueued = {
            messageId: `cp-remote-send:${manager}:result:${encodeURIComponent(legacyId)}`,
            sender: { id: child.threadId, title: child.title },
            replyPath: [ThreadId.make(child.threadId)],
            text: "Pricing (on Mac Mini): failed.",
            replyTo: "coordinator",
            queuedAt: TEST_NOW,
          };
          const owner = yield* h.run(
            Effect.gen(function* () {
              const store = yield* RemoteAgentStore;
              const bridge = yield* RemoteAgentBridge;
              yield* seed(
                h,
                { creatorThreadId: manager, inFlight: assignment },
                { latestTurn: completedTurn() },
                unverifiedMessages,
              );
              // 0.0.135 queued the notice under its old id, then crashed before clearing the child.
              yield* store.put(
                makeRecord({
                  threadId: manager,
                  manager: true,
                  resultReceipts: [legacyId],
                  resultPlacements: {
                    [legacyId]: {
                      threadId: child.threadId,
                      machineId: child.machineId,
                      peerProjectId: child.peerProjectId,
                      createdAt: child.createdAt,
                      peerCreatedAt: placement === "this" ? TEST_NOW : "1969-12-31T23:59:00.000Z",
                    },
                  },
                  queuedSends: [legacyQueued],
                }),
              );
              h.peer.threads.set(
                manager,
                makePeerThread(manager, { pinnedAt: TEST_NOW, hasPendingApprovals: true }),
              );
              yield* waitOutUnverified(bridge);
              expect(Option.getOrThrow(yield* store.get("remote-1")).inFlight).toBeNull();
              return Option.getOrThrow(yield* store.get(manager));
            }),
          );
          expect(owner.resultReceipts).toEqual(
            placement === "this"
              ? [legacyId]
              : [legacyId, `cp-push:remote-1:${assignment.messageId}:mini@${TEST_NOW}:unverified`],
          );
          expect(owner.queuedSends).toHaveLength(placement === "this" ? 1 : 2);
          expect(h.pushes()).toEqual([]);
        }),
    );
  }

  it.effect("holds an unverified notice while a Stop is in progress", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          yield* seed(h, {}, { latestTurn: completedTurn() }, unverifiedMessages);
          yield* bridge.pollOnce;
          yield* TestClock.adjust(Duration.minutes(2));
          yield* bridge.pollOnce;
          const record = Option.getOrThrow(yield* store.get("remote-1"));
          yield* store.put({ ...record, stoppingAt: TEST_NOW });
          yield* TestClock.adjust(Duration.minutes(3));
          yield* bridge.pollOnce;
          expect(Option.getOrThrow(yield* store.get("remote-1")).inFlight).toEqual(request());
        }),
      );
      expect(h.pushes()).toEqual([]);
    }),
  );

  it.effect("reports a vanished peer thread as unverified once, across a replayed restart", () =>
    Effect.gen(function* () {
      const h = harness({ replayPush: true });
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          yield* seed(h, {});
          h.peer.threads.delete("remote-1");
          yield* bridge.pollOnce;
          expect(Option.getOrThrow(yield* store.get("remote-1")).state).toBe("lost");
          // Replay the poll as if the lost marker had not been saved.
          yield* store.put(makeRecord({ inFlight: request() }));
          yield* bridge.pollOnce;
          expect(Option.getOrThrow(yield* store.get("remote-1"))).toMatchObject({
            state: "lost",
            inFlight: null,
          });
        }),
      );
      const pushes = h.pushes();
      expect(pushes.map((push) => push.commandId)).toEqual([
        `cp-push:remote-1:${request().messageId}:mini@${TEST_NOW}:lost`,
      ]);
      expect(pushes[0]?.message.text).toContain(
        "result unverified: Pricing is gone from Mac Mini.",
      );
    }),
  );

  it.effect(
    "recovers a linked reply behind 35 turns without using a later answer on a legacy peer",
    () =>
      Effect.gen(function* () {
        const h = harness();
        h.detail.paged = true;
        const queued = {
          messageId: "cp-remote-send:remote-1:q",
          text: "Next",
          replyTo: "coordinator",
          queuedAt: TEST_NOW,
        };
        yield* h.run(
          Effect.gen(function* () {
            const bridge = yield* RemoteAgentBridge;
            const store = yield* RemoteAgentStore;
            const current = store.get("remote-1").pipe(Effect.map(Option.getOrThrow));
            yield* seed(
              h,
              { queuedSends: [queued] },
              { latestTurn: { ...completedTurn("later"), state: "interrupted" } },
              [
                ...finishedMessages,
                ...Array.from({ length: 35 }, (_, i) => [
                  { id: "u" + i, role: "user", text: "Newer question" },
                  { id: "a" + i, role: "assistant", text: "Unrelated answer" },
                ]).flat(),
              ],
            );
            for (let i = 0; i < 3; i++) yield* bridge.pollOnce;
            expect(h.detail.cursors).toEqual([undefined, undefined, "40", "8"]);
            expect(h.pushes()).toEqual([]);
            expect(yield* current).toMatchObject({ inFlight: request(), queuedSends: [queued] });
            yield* TestClock.adjust(Duration.minutes(2));
            h.detail.agentTurns = [
              {
                requestId: MessageId.make(request().messageId),
                turnId: TurnId.make("earlier"),
                state: "completed",
              },
            ];
            yield* bridge.pollOnce;
            expect(h.appended.filter((c) => c.type === "thread.activity.append")).toMatchObject([
              { activity: { payload: { detail: expect.stringContaining("older version") } } },
            ]);
            yield* bridge.pollOnce;
            expect(h.peer.commands).toEqual([]);
            yield* bridge.pollOnce;
            expect(yield* current).toMatchObject({ inFlight: null, queuedSends: [queued] });
            // The interrupt holds the queue until a person resumes the agent.
            yield* bridge.pollOnce;
            expect((yield* current).inFlight).toBeNull();
            h.peer.threads.set("remote-1", {
              ...h.peer.threads.get("remote-1")!,
              latestTurn: completedTurn("resumed"),
            });
            yield* bridge.pollOnce;
            expect((yield* current).inFlight?.messageId).toBe(queued.messageId);
          }),
        );
        expect(h.peer.commands.map((c) => c.type)).toEqual(["thread.turn.start"]);
        expect(h.pushes()).toMatchObject([
          { message: { text: expect.stringMatching(/finished\n\nPlan B wins\.$/) } },
        ]);
      }),
  );

  it.effect("preserves sender ancestry on a linked recipient change", () =>
    Effect.gen(function* () {
      const h = harness();
      const replyPath = [COORDINATOR, ThreadId.make("remote-1"), STANDING];
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          yield* seed(
            h,
            {
              creatorThreadId: "someone-else",
              inFlight: request({ replyTo: "standing", replyPath }),
            },
            { latestTurn: completedTurn() },
            finishedMessages,
          );
          yield* bridge.pollOnce;
        }),
      );
      expect(h.pushes()).toMatchObject([
        { threadId: COORDINATOR, message: { source: { replyPath: [...replyPath, "remote-1"] } } },
      ]);
    }),
  );

  it.effect("widens a truncated read and stops at the next unrelated request", () =>
    Effect.gen(function* () {
      const h = harness();
      h.detail.truncated = true;
      h.detail.agentTurns = [
        {
          requestId: MessageId.make(request().messageId),
          turnId: TurnId.make("earlier"),
          state: "completed",
        },
      ];
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          yield* seed(h, {}, { latestTurn: completedTurn("later") }, [
            ...finishedMessages,
            { id: "next", role: "user", text: "Something else." },
            { id: "next-answer", role: "assistant", text: "Unrelated reply." },
            { id: "latest", role: "user", text: "And again." },
            { id: "latest-answer", role: "assistant", text: "Another reply." },
          ]);
          yield* bridge.pollOnce;
          yield* bridge.pollOnce;
        }),
      );
      expect(h.detail.reads).toBe(2);
      expect(h.pushes()).toMatchObject([
        { message: { text: expect.stringMatching(/finished\n\nPlan B wins\.$/) } },
      ]);
      expect(h.enqueued).toEqual([HOME_PROJECT]);
    }),
  );

  for (const [earlier, later, label] of [
    ["completed", "interrupted", "finished"],
    ["completed", "error", "finished"],
    ["error", "completed", "failed"],
    ["interrupted", "completed", "stopped before finishing"],
  ] as const) {
    it.effect(`anchors a linked ${earlier} result before a later ${later} turn`, () =>
      Effect.gen(function* () {
        const h = harness();
        const queued = {
          messageId: "cp-remote-send:remote-1:later",
          text: "Waiting",
          replyTo: "coordinator",
          queuedAt: TEST_NOW,
        };
        yield* h.run(
          Effect.gen(function* () {
            const bridge = yield* RemoteAgentBridge;
            const store = yield* RemoteAgentStore;
            yield* seed(
              h,
              { queuedSends: [queued] },
              { latestTurn: { ...completedTurn("later"), state: later } },
              [
                ...finishedMessages,
                { id: "different", role: "user", text: "Other request." },
                { id: "different-reply", role: "assistant", text: "Unrelated." },
              ],
            );
            // Old peer: the newer turn cannot supply the result's state.
            yield* bridge.pollOnce;
            yield* TestClock.adjust(Duration.minutes(2));
            yield* bridge.pollOnce;
            expect(h.pushes()).toEqual([]);
            expect(h.appended.filter((c) => c.type === "thread.activity.append")).toHaveLength(1);
            expect(Option.getOrThrow(yield* store.get("remote-1"))).toMatchObject({
              inFlight: request(),
              queuedSends: [queued],
            });
            expect(h.peer.commands).toEqual([]);
            h.detail.agentTurns = [];
            yield* bridge.pollOnce;
            expect(h.pushes()).toEqual([]);
            h.detail.agentTurns = [
              {
                requestId: MessageId.make(request().messageId),
                turnId: TurnId.make("earlier"),
                state: earlier,
              },
            ];
            yield* bridge.pollOnce;
            expect(Option.getOrThrow(yield* store.get("remote-1")).inFlight).toBeNull();
          }),
        );
        expect(h.pushes()).toHaveLength(1);
        expect(h.pushes()[0]?.message.text).toBe(
          `Result from agent "Pricing (on Mac Mini)" (threadId remote-1): ${label}\n\nPlan B wins.`,
        );
      }),
    );
  }

  it.effect("waits for the detail turn and advertised assistant message to catch up", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const latestTurn = { ...completedTurn(), assistantMessageId: "a1" as never };
          yield* seed(h, {}, { latestTurn }, finishedMessages);
          const full = h.peer.details.get("remote-1");
          h.peer.details.set("remote-1", { ...full, latestTurn: completedTurn("previous") });
          yield* bridge.pollOnce;
          h.peer.details.set("remote-1", { messages: full?.messages?.slice(0, 1) ?? [] });
          yield* bridge.pollOnce;
          expect(h.pushes()).toEqual([]);
          expect(h.enqueued).toEqual([]);
          h.peer.details.set("remote-1", { ...full });
          yield* bridge.pollOnce;
        }),
      );
      expect(h.pushes()).toMatchObject([
        { message: { text: expect.stringContaining("Plan B wins.") } },
      ]);
      expect(h.enqueued).toEqual([HOME_PROJECT]);
    }),
  );

  it.effect("delivers a genuine empty reply when the detail read succeeds", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          yield* seed(h, {}, { latestTurn: completedTurn() }, finishedMessages.slice(0, 1));
          yield* bridge.pollOnce;
          expect(Option.getOrThrow(yield* store.get("remote-1")).inFlight).toBeNull();
        }),
      );
      expect(h.pushes()).toMatchObject([
        { message: { text: expect.stringContaining("(no final message)") } },
      ]);
      expect(h.enqueued).toEqual([HOME_PROJECT]);
    }),
  );

  it.effect("clears noResult requests without reading detail or waking a recipient", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          yield* seed(
            h,
            { inFlight: request({ noResult: true }) },
            { latestTurn: completedTurn() },
          );
          yield* bridge.pollOnce;
          expect(Option.getOrThrow(yield* store.get("remote-1")).inFlight).toBeNull();
        }),
      );
      expect(h.detail.reads).toBe(0);
      expect(h.pushes()).toEqual([]);
      expect(h.enqueued).toEqual([]);
    }),
  );

  it.effect("does not deliver the same request twice", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          yield* seed(h, {}, { latestTurn: completedTurn() }, finishedMessages);
          yield* bridge.pollOnce;
          yield* bridge.pollOnce;
          yield* bridge.pollOnce;
        }),
      );
      expect(h.pushes()).toHaveLength(1);
    }),
  );

  it.effect(
    "repeats the same push id after a restart lost the record update, so the engine dedupes it",
    () =>
      Effect.gen(function* () {
        const h = harness();
        yield* h.run(
          Effect.gen(function* () {
            const bridge = yield* RemoteAgentBridge;
            const store = yield* RemoteAgentStore;
            yield* seed(h, {}, { latestTurn: completedTurn() }, finishedMessages);
            yield* bridge.pollOnce;
            // The crash: the append landed but the record still shows the request.
            yield* store.put(makeRecord({ inFlight: request() }));
            yield* bridge.pollOnce;
          }),
        );
        const ids = h.pushes().map((command) => command.commandId);
        expect(ids).toHaveLength(2);
        expect(new Set(ids).size).toBe(1);
      }),
  );

  it.effect("waits while the agent is still running, and reads its phase", () =>
    Effect.gen(function* () {
      const h = harness();
      const record = yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          yield* seed(
            h,
            {},
            {
              session: {
                threadId: "remote-1" as never,
                status: "running",
                providerName: "codex",
                runtimeMode: "approval-required",
                activeTurnId: null,
                lastError: null,
                updatedAt: TEST_NOW,
              },
            },
          );
          yield* bridge.pollOnce;
          return Option.getOrThrow(yield* store.get("remote-1"));
        }),
      );
      expect(h.pushes()).toEqual([]);
      expect(record.lastPhase).toBe("running");
      expect(record.inFlight).not.toBeNull();
    }),
  );

  it.effect("does not treat the turn from before the request as its result", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          yield* seed(
            h,
            { inFlight: request({ baselineTurnId: "turn-1" }) },
            { latestTurn: completedTurn("turn-1") },
            finishedMessages,
          );
          yield* bridge.pollOnce;
        }),
      );
      expect(h.pushes()).toEqual([]);
    }),
  );

  it.effect("drops a stopped request's result without pushing it", () =>
    Effect.gen(function* () {
      const h = harness();
      const record = yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          yield* seed(
            h,
            { inFlight: request({ suppressed: true }) },
            { latestTurn: { ...completedTurn(), state: "interrupted" } },
            finishedMessages,
          );
          yield* bridge.pollOnce;
          return Option.getOrThrow(yield* store.get("remote-1"));
        }),
      );
      expect(h.detail.reads).toBe(0);
      expect(h.enqueued).toEqual([]);
      expect(h.pushes()).toEqual([]);
      expect(record.inFlight).toBeNull();
    }),
  );

  for (const scenario of [
    "Office-1",
    "Office-2",
    "Office-Neon",
    "0.0.139",
    "stale",
    "sender",
    "duplicate",
    "ambiguous",
    "uncertain",
    "error",
    "turn",
    "model",
    "missing",
    "replacement",
  ] as const) {
    it.effect(`checks assigned refusal before resolving a starting peer: ${scenario}`, () =>
      Effect.gen(function* () {
        const h = harness();
        const neon = scenario === "Office-Neon" || scenario === "0.0.139";
        const requiredModel = neon ? "gemini-4-neon-high" : "claude-opus-5-6";
        const id = request().messageId;
        const accepted = scenario.startsWith("Office");
        const queuedSends =
          scenario === "Office-2"
            ? [
                {
                  messageId: "cp-remote-send:remote-1:later",
                  text: "Later",
                  replyTo: COORDINATOR,
                  queuedAt: TEST_NOW,
                },
              ]
            : [];
        yield* h.run(
          Effect.gen(function* () {
            const bridge = yield* RemoteAgentBridge;
            const store = yield* RemoteAgentStore;
            yield* seed(
              h,
              {
                requiredModel,
                queuedSends,
                ...(queuedSends.length ? { waitId: "01234567-89ab-cdef-0123-456789abcdef" } : {}),
                machineId: scenario === "Office-1" ? "office-1" : "office-2",
                machineLabel: scenario === "Office-1" ? "Office-1" : "Office-2",
              },
              {
                session: {
                  threadId: ThreadId.make("remote-1"),
                  status: scenario === "error" ? "error" : "starting",
                  providerName: neon ? "antigravity" : "claudeAgent",
                  runtimeMode: "approval-required",
                  activeTurnId: null,
                  lastError: null,
                  updatedAt: TEST_NOW,
                },
              },
            );
            const failure = {
              kind: "provider.turn.start.failed",
              turnId: null,
              payload: {
                requestId: scenario === "stale" ? "older" : id,
                ...(scenario === "uncertain" ? { resultDelivery: "uncertain" } : {}),
                ...(scenario === "0.0.139"
                  ? {}
                  : { refusedBeforeSend: scenario !== "ambiguous" && scenario !== "error" }),
                detail: "No model proof",
              },
            };
            h.detail.missing = scenario === "missing";
            h.peer.details.set("remote-1", {
              ...(scenario === "replacement" ? { createdAt: "2026-01-01T10:00:00.000Z" } : {}),
              messages: [
                {
                  id,
                  role: "user",
                  text: "work",
                  turnId: scenario === "turn" ? "started" : null,
                  source: {
                    kind: "agent",
                    threadId: scenario === "sender" ? "other" : "coordinator",
                    requiredModel: scenario === "model" ? "wrong" : requiredModel,
                  },
                },
              ] as never,
              activities: (scenario === "duplicate" ? [failure, failure] : [failure]) as never,
            });
            yield* bridge.pollOnce;
            yield* bridge.pollOnce;
            const saved = Option.getOrThrow(yield* store.get("remote-1"));
            expect(saved.inFlight?.messageId).toBe(accepted ? undefined : id);
            expect(saved.failedStartRequestId).toBe(accepted ? id : undefined);
            if (accepted) expect(saved.lastPhase).toBe("failed");
            expect(saved.queuedSends).toEqual(queuedSends);
          }),
        );
        expect(h.pushes()).toHaveLength(accepted ? 1 : 0);
        expect(h.peer.commands).toHaveLength(0);
      }),
    );
  }

  // Each failed poll starts the wait for a start again, but not without end.
  for (const requiredModel of [undefined, "claude-opus-5-6"])
    for (const status of ["error", "stopped"] as const)
      for (const [link, end, from, to] of [
        ["fails every 3 minutes", "leaves nothing", 2, 3],
        ["fails every minute", "leaves nothing", 10, 11],
        ["fails every minute", "runs after 5 minutes", 7, 8],
        // The machine may have restarted, so it gets its full time again.
        ["fails every minute and is down from minute 8 to 11", "leaves nothing", 13, 14],
      ] as const)
        it.effect(
          `ends a request to an agent whose session is ${status}${requiredModel ? " and has a model" : ""}, on a link that ${link}: ${end}`,
          () => {
            const h = harness();
            return h.run(
              Effect.gen(function* () {
                const { pollOnce } = yield* RemoteAgentBridge;
                const store = yield* RemoteAgentStore;
                const id = request().messageId;
                const asked = {
                  id,
                  role: "user",
                  text: "Compare plans.",
                  turnId: null,
                  source: { kind: "agent", threadId: "coordinator", requiredModel },
                };
                const session = {
                  threadId: ThreadId.make("remote-1"),
                  status,
                  providerName: "claudeAgent",
                  runtimeMode: "approval-required" as const,
                  activeTurnId: null,
                  lastError: null,
                  updatedAt: TEST_NOW,
                };
                yield* seed(
                  h,
                  {
                    ...(requiredModel ? { requiredModel } : {}),
                    inFlight: request({ baselineTurnId: "earlier" }),
                  },
                  { latestTurn: completedTurn("earlier"), session, sessionStop: "idle" },
                );
                h.peer.details.set("remote-1", { messages: [asked] as never });
                const every = link === "fails every 3 minutes" ? 60 : 20;
                let reportedAt: number | null = null;
                for (let poll = 1; poll <= 20 * 20; poll++) {
                  yield* TestClock.adjust("3 seconds");
                  const minute = poll / 20;
                  h.peer.state.reachable =
                    link.includes("is down") && minute >= 8 ? minute >= 11 : poll % every !== 0;
                  if (end === "runs after 5 minutes" && minute === 5.5)
                    h.peer.threads.set(
                      "remote-1",
                      makePeerThread("remote-1", {
                        latestTurn: {
                          ...completedTurn("turn-2"),
                          state: "running",
                          completedAt: null,
                        },
                        session: {
                          ...session,
                          status: "running",
                          activeTurnId: TurnId.make("turn-2"),
                        },
                      }),
                    );
                  if (end === "runs after 5 minutes" && minute === 7.5) {
                    h.peer.threads.set(
                      "remote-1",
                      makePeerThread("remote-1", {
                        latestTurn: completedTurn("turn-2"),
                        session: { ...session, status: "ready" },
                      }),
                    );
                    h.peer.details.set("remote-1", {
                      messages: [
                        asked,
                        { id: "a2", role: "assistant", text: "Plan B wins.", turnId: "turn-2" },
                      ] as never,
                    });
                  }
                  yield* pollOnce;
                  if (reportedAt === null && h.pushes().length > 0) reportedAt = minute;
                }
                const texts = h.pushes().map((push) => push.message.text);
                expect(texts).toHaveLength(1);
                expect(texts[0]).toContain(
                  end === "leaves nothing" ? "failed to start" : "finished\n\nPlan B wins.",
                );
                expect(reportedAt).toBeGreaterThanOrEqual(from);
                expect(reportedAt).toBeLessThan(to);
                expect(Option.getOrThrow(yield* store.get("remote-1")).inFlight).toBeNull();
              }),
            );
          },
        );

  // An agent whose last session failed or went to sleep looks the same as one
  // that could not start, until its machine starts the new turn.
  for (const requiredModel of [undefined, "claude-opus-5-6"])
    for (const status of ["error", "stopped"] as const)
      for (const end of [
        "runs",
        "runs after a restart",
        "leaves a failure",
        "leaves nothing",
        "is stopped",
      ] as const)
        it.effect(
          `waits for a request to an agent whose session is ${status}${requiredModel ? " and has a model" : ""}: ${end}`,
          () => {
            const h = harness();
            return h.run(
              Effect.gen(function* () {
                const { pollOnce } = yield* RemoteAgentBridge;
                const store = yield* RemoteAgentStore;
                const id = request().messageId;
                const session = {
                  threadId: ThreadId.make("remote-1"),
                  status,
                  providerName: "claudeAgent",
                  runtimeMode: "approval-required" as const,
                  activeTurnId: null,
                  lastError: null,
                  updatedAt: TEST_NOW,
                };
                const asked = {
                  id,
                  role: "user",
                  text: "Compare plans.",
                  turnId: null,
                  source: { kind: "agent", threadId: "coordinator", requiredModel },
                };
                const old = completedTurn("earlier");
                yield* seed(
                  h,
                  {
                    ...(requiredModel ? { requiredModel } : {}),
                    inFlight: request({ baselineTurnId: "earlier" }),
                  },
                  { latestTurn: old, session, sessionStop: "idle" },
                );
                h.peer.details.set("remote-1", { messages: [asked] as never });
                yield* TestClock.adjust("20 seconds");
                yield* pollOnce;
                yield* TestClock.adjust("90 seconds");
                yield* pollOnce;
                expect(h.pushes()).toEqual([]);

                if (end === "runs after a restart") {
                  h.peer.state.reachable = false;
                  yield* pollOnce;
                  h.peer.state.reachable = true;
                  // It is back, and has not started the request yet.
                  yield* TestClock.adjust("40 seconds");
                  yield* pollOnce;
                  expect(h.pushes()).toEqual([]);
                }
                if (end.startsWith("runs")) {
                  h.peer.threads.set(
                    "remote-1",
                    makePeerThread("remote-1", {
                      latestTurn: completedTurn("new"),
                      session: { ...session, status: "ready" },
                    }),
                  );
                  h.peer.details.set("remote-1", {
                    messages: [
                      asked,
                      { id: "a1", role: "assistant", text: "Plan B wins.", turnId: "new" },
                    ] as never,
                    latestTurn: completedTurn("new"),
                  });
                }
                if (end === "leaves a failure")
                  h.peer.details.set("remote-1", {
                    messages: [asked] as never,
                    activities: [
                      {
                        kind: "provider.turn.start.failed",
                        turnId: null,
                        payload: {
                          requestId: id,
                          detail: "No such model.",
                          refusedBeforeSend: true,
                        },
                      },
                    ] as never,
                  });
                if (end === "is stopped")
                  h.peer.threads.set(
                    "remote-1",
                    makePeerThread("remote-1", {
                      latestTurn: old,
                      session,
                      sessionStop: "requested",
                    }),
                  );
                if (end === "leaves nothing") yield* TestClock.adjust("31 seconds");
                yield* pollOnce;
                const told = h
                  .pushes()
                  .map((push) => push.type === "thread.message.user.append" && push.message.text);
                expect(told).toHaveLength(1);
                expect(told[0]).toContain(
                  end.startsWith("runs")
                    ? "Plan B wins."
                    : end === "leaves a failure"
                      ? "No such model."
                      : "failed to start",
                );
                expect(Option.getOrThrow(yield* store.get("remote-1")).inFlight).toBeNull();
                yield* TestClock.adjust("5 minutes");
                yield* pollOnce;
                expect(h.pushes()).toHaveLength(1);
              }),
            );
          },
        );

  for (const failing of [false, true]) {
    it.effect(`reports a failed start using ${failing ? "the shell error" : "peer detail"}`, () =>
      Effect.gen(function* () {
        const h = harness();
        h.detail.failing = failing;
        yield* h.run(
          Effect.gen(function* () {
            const bridge = yield* RemoteAgentBridge;
            yield* seed(
              h,
              {},
              {
                session: {
                  threadId: "remote-1" as never,
                  status: "error",
                  providerName: "codex",
                  runtimeMode: "approval-required",
                  activeTurnId: null,
                  lastError: "provider missing" as never,
                  updatedAt: TEST_NOW,
                },
              },
              finishedMessages.slice(0, 1),
            );
            h.peer.details.set("remote-1", {
              messages: [] as never,
              activities: [
                {
                  kind: "provider.turn.start.failed",
                  payload: {
                    requestId: "cp-agent-message:coordinator:r1",
                    detail: "Model gpt-9 is not installed on this machine.",
                  },
                },
              ] as never,
            });
            yield* bridge.pollOnce;
            if (failing) {
              // Without the detail nothing tells a failure from a start that is still due.
              expect(h.enqueued).toEqual([]);
              yield* TestClock.adjust(UNRECORDED_START_FAILURE_MS);
              yield* bridge.pollOnce;
            }
            const store = yield* RemoteAgentStore;
            const saved = Option.getOrThrow(yield* store.get("remote-1"));
            expect(saved.inFlight).toBeNull();
            expect(saved.failedStartRequestId).toBe("cp-agent-message:coordinator:r1");
          }),
        );
        expect(h.enqueued).toEqual([HOME_PROJECT]);
        const [push] = h.pushes();
        expect(push?.type === "thread.message.user.append" && push.message.text).toContain(
          failing
            ? "failed to start: provider missing"
            : "Model gpt-9 is not installed on this machine.",
        );
      }),
    );
  }

  const cutOffSession = (status: "ready" | "error") => ({
    session: {
      threadId: "remote-1" as never,
      status,
      providerName: "codex",
      runtimeMode: "approval-required" as const,
      activeTurnId: null,
      lastError: CUT_OFF_BY_RESTART as never,
      updatedAt: TEST_NOW,
    },
  });
  for (const requiredModel of [undefined, "gpt-6"] as const) {
    it.effect(
      `routes a result after the warning and two restarts (${requiredModel ?? "default"})`,
      () =>
        Effect.gen(function* () {
          const h = harness({ projectRequiredModel: true });
          const messageId = "cp-remote-send:remote-1:peer:case176";
          const id = `cp-start-unconfirmed:${messageId}`;
          const prior = completedTurn();
          const original = { id: messageId, role: "user", text: "Do this.", turnId: null };
          const queued = {
            messageId: "cp-remote-send:remote-1:q1",
            text: "Then annual.",
            replyTo: "coordinator",
            queuedAt: TEST_NOW,
          };
          const ready = {
            latestTurn: prior,
            session: { ...cutOffSession("ready").session, lastError: null },
            latestUserMessageAt: "1970-01-01T00:00:01.000Z",
          };
          const codec = Schema.fromJsonString(RemoteAgentRecord);
          let record = makeRecord({
            manager: true,
            ...(requiredModel ? { requiredModel } : {}),
            inFlight: request({ messageId, baselineTurnId: prior.turnId }),
            queuedSends: [queued],
          });
          // Each run builds a fresh bridge and store from the persisted registry.
          for (const boot of [0, 1, 2]) {
            record = yield* h.run(
              Effect.gen(function* () {
                const bridge = yield* RemoteAgentBridge;
                const store = yield* RemoteAgentStore;
                yield* seed(h, record, ready, [original]);
                yield* bridge.pollOnce;
                if (boot === 0)
                  expect(h.appended.filter((c) => c.commandId === CommandId.make(id))).toHaveLength(
                    0,
                  );
                yield* TestClock.adjust(UNRECORDED_START_FAILURE_MS);
                yield* bridge.pollOnce;
                yield* bridge.pollOnce;
                const warnings = h.appended.filter(
                  (c) => c.type === "thread.activity.append" && c.activity.tone === "error",
                );
                expect(warnings).toHaveLength(1);
                expect(warnings[0]).toMatchObject({
                  type: "thread.activity.append",
                  commandId: id,
                  threadId: COORDINATOR,
                  activity: { id, kind: "agent-send.unconfirmed", payload: { messageId } },
                });
                expect(h.peer.commands).toHaveLength(0);
                expect(h.pushes()).toHaveLength(0);
                const saved = Option.getOrThrow(yield* store.get("remote-1"));
                expect(saved.inFlight).toMatchObject({
                  startWarningSent: true,
                  messageId,
                  replyTo: COORDINATOR,
                  baselineTurnId: prior.turnId,
                });
                expect(saved.queuedSends).toEqual([queued]);
                expect(saved.failedStartRequestId).toBeUndefined();
                if (boot === 2) {
                  const turn = completedTurn("fresh");
                  h.peer.threads.set(
                    "remote-1",
                    makePeerThread("remote-1", { ...ready, latestTurn: turn }),
                  );
                  h.peer.details.set("remote-1", {
                    messages: [original, { ...finishedMessages[1], turnId: turn.turnId }] as never,
                  });
                  yield* bridge.pollOnce;
                  expect(h.pushes()).toHaveLength(1);
                  expect(h.pushes()[0]?.threadId).toBe(COORDINATOR);
                  expect(h.pushes()[0]?.message.text).toContain("Plan B wins.");
                  expect(h.peer.commands).toHaveLength(0);
                  yield* bridge.pollOnce;
                  yield* bridge.pollOnce;
                  expect(h.pushes()).toHaveLength(1);
                  expect(h.peer.commands).toMatchObject([
                    { type: "thread.turn.start", message: { messageId: queued.messageId } },
                  ]);
                }
                return yield* Schema.decodeEffect(codec)(yield* Schema.encodeEffect(codec)(saved));
              }),
            );
          }
        }),
    );
    for (const start of ["late", "healthy", "receipt"] as const) {
      it.effect(
        `checks a stored manager message after restart (${requiredModel ?? "default"}, ${start} start)`,
        () =>
          Effect.gen(function* () {
            const h = harness();
            yield* h.run(
              Effect.gen(function* () {
                const bridge = yield* RemoteAgentBridge;
                const prior = completedTurn();
                const messageId = "cp-remote-send:remote-1:peer:case176";
                const original = { id: messageId, role: "user", text: "Do this.", turnId: null };
                const ready = {
                  latestTurn: prior,
                  session: { ...cutOffSession("ready").session, lastError: null },
                  latestUserMessageAt: "1970-01-01T00:00:01.000Z",
                };
                yield* seed(
                  h,
                  {
                    manager: true,
                    ...(requiredModel ? { requiredModel } : {}),
                    inFlight: request({ messageId, baselineTurnId: prior.turnId }),
                  },
                  ready,
                  [original],
                );
                const notices = () =>
                  h.appended.filter(
                    (c) => c.type === "thread.activity.append" && c.activity.tone === "error",
                  );
                if (start !== "healthy") {
                  yield* bridge.pollOnce;
                  expect(notices()).toHaveLength(0);
                  yield* TestClock.adjust(UNRECORDED_START_FAILURE_MS);
                }
                if (start === "receipt") {
                  h.detail.agentTurns = [
                    {
                      requestId: MessageId.make(messageId),
                      turnId: TurnId.make("joined"),
                      state: "completed",
                    },
                  ];
                } else {
                  const turn = completedTurn("fresh");
                  h.peer.threads.set(
                    "remote-1",
                    makePeerThread("remote-1", { ...ready, latestTurn: turn }),
                  );
                  h.peer.details.set("remote-1", {
                    messages: [original, { ...finishedMessages[1], turnId: turn.turnId }] as never,
                  });
                }
                yield* bridge.pollOnce;
                yield* bridge.pollOnce;
                expect(h.peer.commands).toHaveLength(0);
                expect(notices()).toHaveLength(0);
                if (start !== "receipt") {
                  expect(h.pushes()).toHaveLength(1);
                  expect(h.pushes()[0]?.message.text).toContain("Plan B wins.");
                }
              }),
            );
          }),
      );
    }
  }

  const cutOffTurn = { ...completedTurn(), state: "error" as const };

  it.effect(
    "reports a turn that a restart cut off on its machine once, with what it had written",
    () =>
      Effect.gen(function* () {
        const h = harness();
        h.detail.agentTurns = [
          {
            requestId: MessageId.make(request().messageId),
            turnId: cutOffTurn.turnId,
            state: "error",
          },
        ];
        yield* h.run(
          Effect.gen(function* () {
            const bridge = yield* RemoteAgentBridge;
            yield* seed(
              h,
              {},
              { latestTurn: cutOffTurn, ...cutOffSession("ready") },
              finishedMessages,
            );
            yield* bridge.pollOnce;
            yield* bridge.pollOnce;
          }),
        );
        expect(h.pushes().map((push) => push.message.text)).toEqual([
          `Result from agent "Pricing (on Mac Mini)" (threadId remote-1): failed: ${CUT_OFF_BY_RESTART}\n\nPlan B wins.`,
        ]);
      }),
  );

  it.effect("does not give a request that never started the reason of the turn before it", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          yield* seed(
            h,
            { inFlight: { ...request(), baselineTurnId: cutOffTurn.turnId } },
            { latestTurn: cutOffTurn, ...cutOffSession("error") },
            finishedMessages.slice(0, 1),
          );
          yield* bridge.pollOnce;
          yield* TestClock.adjust(UNRECORDED_START_FAILURE_MS);
          yield* bridge.pollOnce;
        }),
      );
      expect(h.pushes()).toHaveLength(1);
      expect(h.pushes()[0]?.message.text).toContain("failed to start");
      expect(h.pushes()[0]?.message.text).not.toContain(CUT_OFF_BY_RESTART);
    }),
  );

  it.effect("keeps a queued send going: the agent is not settled and the next request starts", () =>
    Effect.gen(function* () {
      const h = harness();
      const record = yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          yield* seed(
            h,
            {
              queuedSends: [
                {
                  messageId: "cp-remote-send:remote-1:q1",
                  text: "Then annual.",
                  replyTo: "coordinator",
                  queuedAt: TEST_NOW,
                },
              ],
            },
            { latestTurn: completedTurn() },
            finishedMessages,
          );
          yield* bridge.pollOnce;
          // The next poll sees the request off the record and the peer idle.
          yield* bridge.pollOnce;
          return Option.getOrThrow(yield* store.get("remote-1"));
        }),
      );
      expect(h.pushes()).toHaveLength(1);
      expect(h.peer.commands.map((command) => command.type)).toEqual(["thread.turn.start"]);
      expect(record.state).toBe("open");
      expect(record.inFlight?.messageId).toBe("cp-remote-send:remote-1:q1");
    }),
  );
});

describe("RemoteAgentBridge routing", () => {
  it.effect("waits for an in-flight settlement before admitting a child result", () =>
    Effect.gen(function* () {
      const settling = yield* Deferred.make<void>();
      const reply = yield* Deferred.make<void>();
      const h = harness({
        settleReply: Deferred.succeed(settling, undefined).pipe(
          Effect.andThen(Deferred.await(reply)),
        ),
      });
      yield* h.run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const remote = yield* RemoteAgents;
          const engine = yield* OrchestrationEngineService;
          const manager = makeRecord({ threadId: "linked-manager", manager: true });
          yield* store.put(manager);
          const settlement = yield* Effect.forkChild(remote.settle(manager, { archive: false }));
          yield* Deferred.await(settling);
          // Settlement has already passed its idle check, but its peer reply
          // has not arrived. Start admission synchronously up to its first wait.
          const delivery = yield* Effect.forkChild(
            queueManagerResult(store, engine, manager, {
              pushId: "cp-push:child:request",
              replyPath: [ThreadId.make("child")],
              sender: { id: "child", title: "Helper" },
              text: "Ready for review.",
              createdAt: TEST_NOW,
            }),
            { startImmediately: true },
          );
          yield* Deferred.succeed(reply, undefined);
          yield* Fiber.join(settlement);
          expect(yield* Fiber.join(delivery)).toBe(false);
          const saved = Option.getOrThrow(yield* store.get(manager.threadId));
          expect(saved.state).toBe("settled");
          expect(saved.queuedSends).toEqual([]);
          expect(saved.resultReceipts).toBeUndefined();
          expect(h.appended).toEqual([]);
        }),
      );
    }),
  );

  it.effect("discards a linked child result stopped while waiting for the manager lock", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const remote = yield* RemoteAgents;
          const engine = yield* OrchestrationEngineService;
          const manager = makeRecord({ threadId: "linked-manager", manager: true });
          const child = makeRecord({
            creatorThreadId: manager.threadId,
            inFlight: request({ replyTo: manager.threadId }),
          });
          yield* store.put(manager);
          yield* store.put(child);
          const waiting = yield* withRemoteAgentLock(
            manager.threadId,
            Effect.gen(function* () {
              const delivery = yield* Effect.forkChild(
                queueManagerResult(store, engine, manager, {
                  pushId: "cp-push:remote-1:cp-agent-message:coordinator:r1",
                  linkedChild: child,
                  replyPath: [ThreadId.make(manager.threadId), ThreadId.make(child.threadId)],
                  sender: { id: child.threadId, title: child.title },
                  text: "Ready for review.",
                  createdAt: TEST_NOW,
                }),
                { startImmediately: true },
              );
              yield* remote.stop(child, { archive: false });
              return delivery;
            }),
          );
          expect(yield* Fiber.join(waiting)).toBe(false);
          expect(Option.getOrThrow(yield* store.get(child.threadId)).inFlight).toBeNull();
          expect(Option.getOrThrow(yield* store.get(manager.threadId))).toEqual(manager);
          expect(h.appended).toEqual([]);
        }),
      );
    }),
  );

  it.effect("rejects a replacement manager even when it has the same result receipt", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const engine = yield* OrchestrationEngineService;
          const manager = makeRecord({ threadId: "linked-manager", manager: true });
          const pushId = "cp-push:child:request";
          const later = "1970-01-01T00:00:01.000Z";
          for (const replacement of [
            { ...manager, peerCreatedAt: later },
            { ...manager, peerCreatedAt: later, resultReceipts: [pushId] },
            { ...manager, createdAt: later, peerCreatedAt: TEST_NOW, resultReceipts: [pushId] },
          ]) {
            yield* store.put(replacement);
            const accepted = yield* queueManagerResult(store, engine, manager, {
              pushId,
              replyPath: [ThreadId.make("child")],
              sender: { id: "child", title: "Helper" },
              text: "Ready for review.",
              createdAt: TEST_NOW,
            });
            expect(accepted).toBe(false);
            expect(Option.getOrThrow(yield* store.get(manager.threadId))).toEqual(replacement);
          }
          expect(h.appended).toEqual([]);
        }),
      );
    }),
  );

  const assignmentMessages = (manager: string) => [
    { ...finishedMessages[0]!, source: { kind: "agent", threadId: manager } },
    finishedMessages[1]!,
  ];

  it.effect(
    "retains the linked request until the exact assignment and its manager are verified",
    () =>
      Effect.gen(function* () {
        const h = harness();
        yield* h.run(
          Effect.gen(function* () {
            const bridge = yield* RemoteAgentBridge;
            const store = yield* RemoteAgentStore;
            const manager = ThreadId.make("linked-manager");
            const replyPath = [COORDINATOR, ThreadId.make("prior"), manager];
            const inFlight = request({ replyTo: manager, replyPath });
            const later = "1970-01-01T00:00:01.000Z";
            const child = { creatorThreadId: manager, inFlight, peerCreatedAt: later };
            const shell = { latestTurn: completedTurn(), createdAt: later };
            const messages = assignmentMessages(manager);
            const owner = makeRecord({ threadId: manager, manager: true });
            yield* store.put({ ...owner, state: "pending" });
            h.peer.threads.set(
              manager,
              makePeerThread(manager, { pinnedAt: TEST_NOW, hasPendingUserInput: true }),
            );
            yield* seed(h, child, shell, messages);
            const stillPending = Effect.gen(function* () {
              yield* bridge.pollOnce;
              expect(Option.getOrThrow(yield* store.get("remote-1")).inFlight).toEqual(inFlight);
              expect(Option.getOrThrow(yield* store.get(manager)).queuedSends).toEqual([]);
              expect(h.pushes()).toEqual([]);
              expect(h.enqueued).toEqual([]);
            });
            yield* stillPending;
            yield* store.put(owner);
            const detail = h.peer.details.get("remote-1")!;
            for (const changed of [
              { createdAt: TEST_NOW },
              { projectId: ProjectId.make("wrong") },
              { id: ThreadId.make("wrong") },
            ]) {
              h.peer.details.set("remote-1", { ...detail, ...changed });
              yield* stillPending;
            }
            for (const changed of [
              { id: "other-request" },
              { source: undefined },
              { source: { kind: "agent", threadId: "other-manager" } },
              { source: { kind: "agent", threadId: manager, replyTo: "other-manager" } },
            ]) {
              yield* seed(h, child, shell, [{ ...messages[0]!, ...changed }, messages[1]!]);
              yield* stillPending;
            }
            // A matching sender does not make a later legacy answer attributable.
            yield* seed(h, child, shell, [
              ...messages,
              { id: "newer", role: "user", text: "Different assignment" },
              { id: "newer-answer", role: "assistant", text: "Unrelated." },
            ]);
            yield* stillPending;
            h.peer.details.set("remote-1", detail);
            yield* bridge.pollOnce;
            expect(Option.getOrThrow(yield* store.get("remote-1")).inFlight).toBeNull();
            const saved = Option.getOrThrow(yield* store.get(manager));
            expect(saved.queuedSends).toHaveLength(1);
            expect(saved.queuedSends[0]?.replyPath).toEqual([...replyPath, "remote-1"]);
            expect(h.pushes()).toEqual([]);
            expect(h.peer.commands).toEqual([]);
          }),
        );
      }),
  );

  for (const closing of ["settle", "settle and archive", "stop and archive"] as const)
    it.effect(`hands a held result over once after ${closing}, also across a restart`, () =>
      Effect.gen(function* () {
        const h = harness({ replayPush: true });
        yield* h.run(
          Effect.gen(function* () {
            const store = yield* RemoteAgentStore;
            const bridge = yield* RemoteAgentBridge;
            const remote = yield* RemoteAgents;
            const engine = yield* OrchestrationEngineService;
            const manager = makeRecord({ threadId: "linked-manager", manager: true });
            yield* store.put(manager);
            yield* queueManagerResult(store, engine, manager, {
              pushId: "cp-push:child:request",
              replyPath: [ThreadId.make(manager.threadId), ThreadId.make("child")],
              sender: { id: "child", title: "Helper" },
              text: "Ready for review.",
              createdAt: TEST_NOW,
            });
            const saved = store.get(manager.threadId).pipe(Effect.map(Option.getOrThrow));
            // Its machine runs 0.0.141 and cannot say why it is down, so the result is held.
            h.peer.threads.set(
              manager.threadId,
              makePeerThread(manager.threadId, {
                pinnedAt: TEST_NOW,
                latestTurn: completedTurn(),
                session: {
                  threadId: ThreadId.make(manager.threadId),
                  status: "stopped",
                  providerName: "codex",
                  runtimeMode: "approval-required",
                  activeTurnId: null,
                  lastError: null,
                  updatedAt: TEST_NOW,
                },
              }),
            );
            yield* bridge.pollOnce;
            expect(h.pushes()).toEqual([]);
            const held = yield* saved;
            expect(held.queuedSends).toHaveLength(1);
            expect(remoteSettlementBlockedByWork(held)).toBe(false);
            const archive = closing.endsWith("archive");
            yield* closing === "stop and archive"
              ? remote.stop(held, { archive })
              : remote.settle(held, { archive });
            const closed = yield* saved;
            // The machine may be gone by now. The home has all it needs.
            h.peer.threads.delete(manager.threadId);
            yield* bridge.pollOnce;
            expect((yield* saved).queuedSends).toEqual([]);
            // The append landed, but the server went down before the queue was saved.
            yield* store.put(closed);
            const restarted = yield* makeRemoteAgentBridge;
            yield* restarted.pollOnce;
            yield* restarted.pollOnce;
            expect(yield* saved).toMatchObject({ state: "settled", queuedSends: [] });
            expect(h.pushes()).toMatchObject([
              {
                threadId: COORDINATOR,
                message: {
                  text: expect.stringMatching(/^Ready for review\.[^]*linked-manager/),
                  source: { threadId: "child" },
                },
              },
            ]);
          }),
        );
      }),
    );

  for (const working of [false, true])
    it.effect(`hands over a result whose manager was archived on its machine (${working})`, () =>
      Effect.gen(function* () {
        const h = harness({ replayPush: true });
        h.peer.threads.set(
          "linked-manager",
          makePeerThread("linked-manager", { archivedAt: TEST_NOW }),
        );
        yield* h.run(
          Effect.gen(function* () {
            const store = yield* RemoteAgentStore;
            const bridge = yield* RemoteAgentBridge;
            const engine = yield* OrchestrationEngineService;
            const manager = makeRecord({
              threadId: "linked-manager",
              manager: true,
              ...(working ? { inFlight: request({ noResult: true }) } : {}),
            });
            yield* store.put(manager);
            yield* queueManagerResult(store, engine, manager, {
              pushId: "cp-push:child:request",
              replyPath: [ThreadId.make(manager.threadId), ThreadId.make("child")],
              sender: { id: "child", title: "Helper" },
              text: "Ready for review.",
              createdAt: TEST_NOW,
            });
            for (let poll = 0; poll < 3; poll++) yield* bridge.pollOnce;
            const saved = Option.getOrThrow(yield* store.get(manager.threadId));
            expect(saved).toMatchObject({ state: "lost", queuedSends: [] });
            expect(h.pushes()).toMatchObject([
              {
                threadId: COORDINATOR,
                message: {
                  text: expect.stringMatching(/^Ready for review\.[^]*linked-manager/),
                  source: { threadId: "child" },
                },
              },
            ]);
          }),
        );
      }),
    );

  it.effect("drops a queued answer from a manager the worker no longer has", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const bridge = yield* RemoteAgentBridge;
          const send = {
            messageId: "cp-remote-send:remote-1:peer:answer",
            replyTo: "previous-manager",
            sender: { id: "previous-manager", title: "Previous" },
            queuedAt: TEST_NOW,
            text: assignmentAnswer("Use the first option"),
          };
          yield* seed(h, { inFlight: null, queuedSends: [send] });
          yield* bridge.pollOnce;
          yield* bridge.pollOnce;
          expect(h.peer.commands).toEqual([]);
          expect(Option.getOrThrow(yield* store.get("remote-1")).queuedSends).toEqual([]);
          expect(h.pushes()).toMatchObject([
            {
              threadId: COORDINATOR,
              message: { text: expect.stringContaining("Use the first option") },
            },
          ]);
        }),
      );
    }),
  );

  for (const [state, taken] of [
    ["stopped", false],
    ["settled", false],
    ["stopped", true],
  ] as const)
    it.effect(
      `closes a request whose result ${taken ? "was started by" : "reached"} a now ${state} manager before a restart`,
      () =>
        Effect.gen(function* () {
          const h = harness({
            replayPush: true,
            threads: [homeThread(COORDINATOR), homeThread(STANDING, { pinnedAt: TEST_NOW })],
          });
          yield* h.run(
            Effect.gen(function* () {
              const store = yield* RemoteAgentStore;
              const bridge = yield* RemoteAgentBridge;
              const child = {
                creatorThreadId: STANDING,
                inFlight: request({ replyTo: STANDING }),
              };
              h.detail.agentTurns = [
                {
                  requestId: MessageId.make("cp-agent-message:coordinator:r1"),
                  turnId: completedTurn()!.turnId,
                  state: "completed",
                },
              ];
              yield* seed(h, child, { latestTurn: completedTurn() }, assignmentMessages(STANDING));
              yield* bridge.pollOnce;
              expect(h.pushes()).toMatchObject([{ threadId: STANDING }]);
              // The append landed, but the server went down before the record changed.
              yield* store.put(makeRecord(child));
              h.threads.set(
                STANDING,
                homeThread(STANDING, {
                  pinnedAt: TEST_NOW,
                  ...(state === "settled" ? { settledAt: TEST_NOW } : { sessionStop: "requested" }),
                }),
              );
              const sql = yield* SqlClient.SqlClient;
              if (taken)
                yield* sql`INSERT INTO orchestration_command_receipts
                (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status)
                VALUES (${agentDeliveryStartId(h.pushes()[0]!.message.messageId)}, 'thread',
                  ${STANDING}, ${TEST_NOW}, 1, 'accepted')`;
              const restarted = yield* makeRemoteAgentBridge;
              yield* restarted.pollOnce;
              yield* restarted.pollOnce;
              expect(Option.getOrThrow(yield* store.get("remote-1")).inFlight).toBeNull();
              if (taken) return expect(h.pushes()).toHaveLength(1);
              // That copy moves to the coordinator. No other one is added.
              expect(h.pushes()).toMatchObject([
                { threadId: STANDING },
                {
                  threadId: COORDINATOR,
                  message: {
                    text: expect.stringMatching(
                      new RegExp(
                        `Plan B wins\\.[^]*${state === "stopped" ? "was stopped" : "settled"}`,
                      ),
                    ),
                  },
                },
              ]);
            }).pipe(Effect.provide(SqlitePersistenceMemory)),
          );
        }),
    );

  it.effect("recovers the queued child result once after a lost manager settlement reply", () =>
    Effect.gen(function* () {
      const successor = ThreadId.make("new-coordinator");
      const h = harness({
        settleReply: Effect.fail(new PeerError({ kind: "timeout", detail: "Lost settle reply" })),
        project: homeProject({ coordinatorThreadId: successor }),
      });
      yield* h.run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const remote = yield* RemoteAgents;
          const bridge = yield* RemoteAgentBridge;
          const engine = yield* OrchestrationEngineService;
          const manager = makeRecord({ threadId: "linked-manager", manager: true });
          yield* store.put(manager);
          yield* Effect.flip(remote.settle(manager, { archive: false }));
          const pushId = "cp-push:child:request";
          expect(
            yield* queueManagerResult(store, engine, manager, {
              pushId,
              replyPath: [ThreadId.make(manager.threadId), ThreadId.make("child")],
              sender: { id: "child", title: "Helper" },
              text: "Ready for review.",
              createdAt: TEST_NOW,
            }),
          ).toBe(true);
          const queued = Option.getOrThrow(yield* store.get(manager.threadId));
          const peer = makePeerThread(manager.threadId, { settledAt: TEST_NOW });
          for (const snapshot of [
            undefined,
            { ...peer, createdAt: "2025-01-01T00:00:00.000Z" },
            peer,
          ]) {
            if (snapshot) h.peer.threads.set(manager.threadId, snapshot);
            yield* bridge.pollOnce;
            expect(h.pushes()).toEqual([]);
            expect(Option.getOrThrow(yield* store.get(manager.threadId)).queuedSends).toEqual(
              queued.queuedSends,
            );
          }
          h.threads.set(successor, homeThread(successor));
          h.peer.threads.set(manager.threadId, { ...peer, hasPendingApprovals: true });
          yield* bridge.pollOnce;
          expect(h.pushes()).toEqual([]);
          expect(Option.getOrThrow(yield* store.get(manager.threadId)).queuedSends).toEqual(
            queued.queuedSends,
          );
          h.peer.threads.set(manager.threadId, peer);
          yield* bridge.pollOnce;
          yield* bridge.pollOnce;
          expect(h.pushes()).toHaveLength(1);
          expect(h.pushes()[0]).toMatchObject({
            threadId: successor,
            message: {
              text: expect.stringContaining("Ready for review."),
              source: { threadId: "child", replyPath: [manager.threadId, "child"] },
            },
          });
          expect(h.pushes()[0]!.commandId).not.toBe(pushId);
          expect(h.enqueued).toEqual([HOME_PROJECT]);
          expect(Option.getOrThrow(yield* store.get(manager.threadId))).toMatchObject({
            state: "settled",
            queuedSends: [],
            resultReceipts: [pushId],
          });
          expect(h.peer.commands.map((c) => c.type)).toEqual(["thread.settle"]);
        }),
      );
    }),
  );

  for (const scenario of [
    "result only",
    "ordinary follow-up",
    "newer message",
    "retired coordinator",
    "pending Stop",
  ] as const) {
    it.effect(`reconciles a settled manager with a stopped provider: ${scenario}`, () =>
      Effect.gen(function* () {
        const h = harness({
          project: homeProject({
            coordinatorThreadId: COORDINATOR,
            ...(scenario === "retired coordinator" ? { retiredAt: TEST_NOW } : {}),
          }),
        });
        yield* h.run(
          Effect.gen(function* () {
            const store = yield* RemoteAgentStore;
            const bridge = yield* RemoteAgentBridge;
            const engine = yield* OrchestrationEngineService;
            const manager = makeRecord({ threadId: "linked-manager", manager: true });
            yield* store.put(manager);
            const pushId = "cp-push:child:request";
            yield* queueManagerResult(store, engine, manager, {
              pushId,
              replyPath: [ThreadId.make(manager.threadId), ThreadId.make("child")],
              sender: { id: "child", title: "Helper" },
              text: "Ready for review.",
              createdAt: TEST_NOW,
            });
            const followUp = {
              messageId: "cp-remote-send:linked-manager:follow-up",
              replyTo: COORDINATOR,
              queuedAt: TEST_NOW,
              text: "Review the next assignment.",
            };
            if (scenario === "ordinary follow-up") {
              yield* store.update(manager.threadId, (current) => ({
                ...current,
                queuedSends: [...current.queuedSends, followUp],
              }));
            }
            if (scenario === "newer message") {
              yield* store.update(manager.threadId, (current) => ({
                ...current,
                queuedSends: [{ ...followUp, wakes: TEST_NOW }, ...current.queuedSends],
              }));
            }
            if (scenario === "pending Stop") {
              yield* store.update(manager.threadId, (current) => ({
                ...current,
                stoppingAt: TEST_NOW,
              }));
            }
            h.peer.threads.set(
              manager.threadId,
              makePeerThread(manager.threadId, {
                settledAt: TEST_NOW,
                sessionStop: "idle",
                session: {
                  threadId: ThreadId.make(manager.threadId),
                  status: "stopped",
                  providerName: "codex",
                  runtimeMode: "approval-required",
                  activeTurnId: null,
                  lastError: null,
                  updatedAt: TEST_NOW,
                },
              }),
            );
            yield* bridge.pollOnce;
            const saved = Option.getOrThrow(yield* store.get(manager.threadId));
            expect(saved.resultReceipts).toEqual([pushId]);
            if (scenario === "newer message") {
              // The manager reopens, so its result stays its own instead of going to both.
              expect(h.peer.commands).toMatchObject([
                { type: "thread.turn.start", message: { text: followUp.text } },
              ]);
              expect(h.pushes()).toEqual([]);
              expect(saved.queuedSends).toHaveLength(1);
              return;
            }
            expect(h.peer.commands).toEqual([]);
            if (scenario === "retired coordinator" || scenario === "pending Stop") {
              expect(h.pushes()).toEqual([]);
              expect(h.enqueued).toEqual([]);
              expect(saved.queuedSends).toHaveLength(1);
              return;
            }
            expect(h.pushes()).toMatchObject([
              {
                threadId: COORDINATOR,
                message: { text: expect.stringContaining("Ready for review.") },
              },
            ]);
            expect(saved.state).toBe("settled");
            expect(saved.queuedSends).toEqual([]);
            yield* bridge.pollOnce;
            expect(h.pushes()).toHaveLength(1);
            // The old follow-up was dropped. Only a new message reopens the manager.
            expect(h.peer.commands).toEqual([]);
          }),
        );
      }),
    );
  }

  for (const { scenario, blocked } of [
    {
      scenario: "busy",
      blocked: {
        session: {
          threadId: ThreadId.make("linked-manager"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: TurnId.make("busy"),
          lastError: null,
          updatedAt: TEST_NOW,
        },
      },
    },
    { scenario: "awaiting approval", blocked: { hasPendingApprovals: true } },
  ] as const) {
    it.effect(`keeps a worker result for a linked manager that is ${scenario}`, () =>
      Effect.gen(function* () {
        const h = harness();
        yield* h.run(
          Effect.gen(function* () {
            const store = yield* RemoteAgentStore;
            const bridge = yield* RemoteAgentBridge;
            const engine = yield* OrchestrationEngineService;
            const manager = makeRecord({ threadId: "linked-manager", manager: true });
            yield* store.put(manager);
            yield* queueManagerResult(store, engine, manager, {
              pushId: "cp-push:child:request",
              replyPath: [ThreadId.make(manager.threadId), ThreadId.make("child")],
              sender: { id: "child", title: "Helper" },
              text: "Ready for review.",
              createdAt: TEST_NOW,
            });
            const live = makePeerThread(manager.threadId, {
              pinnedAt: TEST_NOW,
              latestTurn: completedTurn(),
            });
            const starts = () => h.peer.commands.filter((c) => c.type === "thread.turn.start");
            h.peer.threads.set(manager.threadId, { ...live, ...blocked });
            yield* bridge.pollOnce;
            yield* bridge.pollOnce;
            expect(starts()).toEqual([]);
            const saved = Option.getOrThrow(yield* store.get(manager.threadId));
            expect(saved.queuedSends).toHaveLength(1);
            h.peer.threads.set(manager.threadId, live);
            yield* bridge.pollOnce;
            yield* bridge.pollOnce;
            expect(starts()).toHaveLength(1);
          }),
        );
      }),
    );
  }

  for (const evidence of [{ sessionStop: "requested" }, {}] as const) {
    it.effect(
      `hands a queued worker result to the coordinator once after cp_agent_stop (${evidence.sessionStop ?? "0.0.141 peer"})`,
      () =>
        Effect.gen(function* () {
          const h = harness();
          yield* h.run(
            Effect.gen(function* () {
              const store = yield* RemoteAgentStore;
              const bridge = yield* RemoteAgentBridge;
              const remote = yield* RemoteAgents;
              const engine = yield* OrchestrationEngineService;
              const manager = makeRecord({ threadId: "linked-manager", manager: true });
              yield* store.put(manager);
              yield* queueManagerResult(store, engine, manager, {
                pushId: "cp-push:child:request",
                replyPath: [ThreadId.make(manager.threadId), ThreadId.make("child")],
                sender: { id: "child", title: "Helper" },
                text: "Ready for review.",
                createdAt: TEST_NOW,
              });
              yield* store.update(manager.threadId, (current) => ({
                ...current,
                queuedSends: [
                  { messageId: "later", replyTo: COORDINATOR, queuedAt: TEST_NOW, text: "Next." },
                  ...current.queuedSends,
                ],
              }));
              const session = (status: "ready" | "stopped") => ({
                threadId: ThreadId.make(manager.threadId),
                status,
                providerName: "codex",
                runtimeMode: "approval-required" as const,
                activeTurnId: null,
                lastError: null,
                updatedAt: TEST_NOW,
              });
              const live = makePeerThread(manager.threadId, {
                pinnedAt: TEST_NOW,
                latestTurn: completedTurn(),
                session: session("ready"),
              });
              h.peer.threads.set(manager.threadId, live);
              const current = Option.getOrThrow(yield* store.get(manager.threadId));
              yield* remote.stop(current, { archive: false });
              const starts = () => h.peer.commands.filter((c) => c.type === "thread.turn.start");
              const queue = store
                .get(manager.threadId)
                .pipe(Effect.map((saved) => Option.getOrThrow(saved).queuedSends));
              // Only 0.0.142 reports a Stop before the session shows it.
              for (const status of evidence.sessionStop
                ? (["ready", "stopped"] as const)
                : (["stopped"] as const)) {
                h.peer.threads.set(manager.threadId, {
                  ...live,
                  session: session(status),
                  ...evidence,
                });
                yield* bridge.pollOnce;
                yield* bridge.pollOnce;
                expect(starts()).toEqual([]);
                expect(yield* queue).toEqual([]);
              }
              h.peer.threads.set(manager.threadId, live);
              yield* bridge.pollOnce;
              yield* bridge.pollOnce;
              expect(starts()).toEqual([]);
              expect(h.pushes()).toMatchObject([
                {
                  threadId: COORDINATOR,
                  message: {
                    text: expect.stringMatching(
                      /^Ready for review\.[^]*linked-manager was stopped/,
                    ),
                    source: { threadId: "child", threadTitle: "Helper" },
                  },
                },
                {
                  threadId: COORDINATOR,
                  message: { text: expect.stringMatching(/did not run[^]*was stopped[^]*Next\./) },
                },
              ]);
            }),
          );
        }),
    );
  }

  for (const { scenario, sessionStop } of [
    { scenario: "asleep", sessionStop: "idle" },
    { scenario: "stopped by a user", sessionStop: "requested" },
    { scenario: "stopped on 0.0.141", sessionStop: undefined },
  ] as const) {
    it.effect(`never loses a worker result for a linked manager that is ${scenario}`, () =>
      Effect.gen(function* () {
        const h = harness();
        yield* h.run(
          Effect.gen(function* () {
            const store = yield* RemoteAgentStore;
            const bridge = yield* RemoteAgentBridge;
            const engine = yield* OrchestrationEngineService;
            const manager = makeRecord({ threadId: "linked-manager", manager: true });
            yield* store.put(manager);
            yield* queueManagerResult(store, engine, manager, {
              pushId: "cp-push:child:request",
              replyPath: [ThreadId.make(manager.threadId), ThreadId.make("child")],
              sender: { id: "child", title: "Helper" },
              text: "Ready for review.",
              createdAt: TEST_NOW,
            });
            const session = {
              threadId: ThreadId.make(manager.threadId),
              status: "stopped" as const,
              providerName: "codex",
              runtimeMode: "approval-required" as const,
              activeTurnId: null,
              lastError: null,
              updatedAt: TEST_NOW,
            };
            const live = makePeerThread(manager.threadId, {
              pinnedAt: TEST_NOW,
              latestTurn: completedTurn(),
              session,
              ...(sessionStop ? { sessionStop } : {}),
            });
            h.peer.threads.set(manager.threadId, live);
            yield* bridge.pollOnce;
            yield* bridge.pollOnce;
            const saved = Option.getOrThrow(yield* store.get(manager.threadId));
            const starts = h.peer.commands.filter((c) => c.type === "thread.turn.start");
            if (scenario === "asleep") {
              expect(starts).toHaveLength(1);
              expect(starts[0]).toMatchObject({ message: { text: "Ready for review." } });
              expect(saved.inFlight).not.toBeNull();
              expect(saved.queuedSends).toEqual([]);
              return;
            }
            expect(starts).toEqual([]);
            expect(saved.inFlight).toBeNull();
            const resume = {
              ...live,
              sessionStop: undefined,
              session: { ...session, status: "ready" as const },
            };
            if (sessionStop === "requested") {
              expect(saved).toMatchObject({ state: "open", queuedSends: [] });
              h.peer.threads.set(manager.threadId, resume);
              yield* bridge.pollOnce;
              yield* bridge.pollOnce;
              expect(h.peer.commands).toEqual([]);
              expect(h.pushes()).toMatchObject([
                {
                  threadId: COORDINATOR,
                  message: { text: expect.stringContaining("Ready for review.") },
                },
              ]);
              return;
            }
            expect(saved.queuedSends).toMatchObject([{ text: "Ready for review." }]);
            const notices = h.appended.flatMap((c) =>
              c.type === "thread.activity.append" && c.activity.kind.startsWith("agent-send.")
                ? [c.activity.kind]
                : [],
            );
            expect(new Set(notices)).toEqual(new Set(["agent-send.waiting"]));
            // The coordinator can find the text without the manager.
            expect(h.appended).toContainEqual(
              expect.objectContaining({
                activity: expect.objectContaining({
                  payload: expect.objectContaining({
                    detail: expect.stringMatching(/"Helper" \(child\).*cp_agent_read/),
                  }),
                }),
              }),
            );
            // Its owner resumes it, and the result follows once.
            h.peer.threads.set(manager.threadId, resume);
            yield* bridge.pollOnce;
            yield* bridge.pollOnce;
            expect(h.peer.commands.filter((c) => c.type === "thread.turn.start")).toMatchObject([
              { message: { text: "Ready for review." } },
            ]);
          }),
        );
      }),
    );
  }

  it.effect("leaves a child pending when a legacy linked receipt has no placement", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const manager = "linked-manager";
          const inFlight = request({ replyTo: manager });
          const pushId = "cp-push:remote-1:cp-agent-message:coordinator:r1";
          yield* store.put(
            makeRecord({ threadId: manager, manager: true, resultReceipts: [pushId] }),
          );
          h.peer.threads.set(manager, makePeerThread(manager, { pinnedAt: TEST_NOW }));
          yield* seed(
            h,
            { creatorThreadId: manager, inFlight },
            { latestTurn: completedTurn() },
            assignmentMessages(manager),
          );
          yield* (yield* RemoteAgentBridge).pollOnce;
          expect(Option.getOrThrow(yield* store.get("remote-1")).inFlight).toEqual(inFlight);
          expect(Option.getOrThrow(yield* store.get(manager)).queuedSends).toEqual([]);
          expect(h.appended).not.toContainEqual(expect.objectContaining({ commandId: pushId }));
          expect(h.peer.commands).toEqual([]);
        }),
      );
    }),
  );

  it.effect("keeps a replacement child pending when a linked manager holds the prior receipt", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          const manager = "linked-manager";
          const inFlight = request({ replyTo: manager });
          const pushId = "cp-push:remote-1:cp-agent-message:coordinator:r1";
          yield* store.put(makeRecord({ threadId: manager, manager: true }));
          h.peer.threads.set(
            manager,
            makePeerThread(manager, { pinnedAt: TEST_NOW, hasPendingApprovals: true }),
          );
          const complete = (peerCreatedAt: string, text: string) =>
            Effect.gen(function* () {
              yield* seed(
                h,
                { creatorThreadId: manager, inFlight, peerCreatedAt },
                { createdAt: peerCreatedAt, latestTurn: completedTurn() },
                [assignmentMessages(manager)[0]!, { ...finishedMessages[1]!, text }],
              );
              yield* bridge.pollOnce;
            });
          yield* complete(TEST_NOW, "Placement A result");
          const first = Option.getOrThrow(yield* store.get(manager));
          expect(first.resultReceipts).toEqual([pushId]);
          expect(first.queuedSends).toHaveLength(1);
          expect(first.queuedSends[0]!.text).toContain("Placement A result");
          expect(Option.getOrThrow(yield* store.get("remote-1")).inFlight).toBeNull();

          const later = "1970-01-01T00:00:01.000Z";
          yield* complete(later, "Placement B result");
          const second = Option.getOrThrow(yield* store.get(manager));
          expect(second.resultReceipts).toEqual([pushId]);
          expect(second.queuedSends).toEqual(first.queuedSends);
          expect(second.queuedSends[0]!.text).not.toContain("Placement B result");
          expect(h.peer.commands).toEqual([]);
          expect(h.pushes()).toEqual([]);
          const child = Option.getOrThrow(yield* store.get("remote-1"));
          expect(child.peerCreatedAt).toBe(later);
          expect(child.inFlight).toEqual(inFlight);
        }),
      );
    }),
  );

  it.effect(
    "reconciles a genuine queued manager result after losing the child acknowledgement",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "linked-manager-replay-" });
        const open = () =>
          RemoteAgentStoreLive.pipe(
            Layer.provide(layerConfig),
            Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
            Layer.provide(NodeServices.layer),
            Layer.orDie,
          );
        const queued = yield* Deferred.make<void>();
        const first = harness({
          storeLayer: open(),
          queuedReply: Deferred.succeed(queued, undefined).pipe(Effect.andThen(Effect.never)),
        });
        const manager = "linked-manager";
        const child = { creatorThreadId: manager, inFlight: request({ replyTo: manager }) };
        const pushId = "cp-push:remote-1:cp-agent-message:coordinator:r1";
        const saved = yield* first.run(
          Effect.gen(function* () {
            const store = yield* RemoteAgentStore;
            yield* seed(first, child, { latestTurn: completedTurn() }, assignmentMessages(manager));
            yield* store.put(makeRecord({ threadId: manager, manager: true }));
            first.peer.threads.set(
              manager,
              makePeerThread(manager, { pinnedAt: TEST_NOW, hasPendingApprovals: true }),
            );
            // Lose the reply after the durable manager write, before clearing the child.
            const poll = yield* Effect.forkChild((yield* RemoteAgentBridge).pollOnce);
            yield* Deferred.await(queued);
            yield* Fiber.interrupt(poll);
            const owner = Option.getOrThrow(yield* store.get(manager));
            expect(owner.resultReceipts).toEqual([pushId]);
            expect(owner.queuedSends).toMatchObject([
              {
                messageId: `cp-remote-send:${manager}:result:${encodeURIComponent(pushId)}`,
                sender: { id: "remote-1" },
                text: expect.stringContaining("Plan B wins."),
              },
            ]);
            return owner.queuedSends;
          }),
        );
        const restarted = harness({ storeLayer: open() });
        for (const [id, thread] of first.peer.threads) restarted.peer.threads.set(id, thread);
        for (const [id, detail] of first.peer.details) restarted.peer.details.set(id, detail);
        yield* restarted.run(
          Effect.gen(function* () {
            const store = yield* RemoteAgentStore;
            const bridge = yield* RemoteAgentBridge;
            expect(Option.getOrThrow(yield* store.get("remote-1")).inFlight).toEqual(
              child.inFlight,
            );
            expect(Option.getOrThrow(yield* store.get(manager)).queuedSends).toEqual(saved);
            yield* bridge.pollOnce;
            yield* bridge.pollOnce;
            expect(Option.getOrThrow(yield* store.get("remote-1")).inFlight).toBeNull();
            const owner = Option.getOrThrow(yield* store.get(manager));
            expect(owner.resultReceipts).toEqual([pushId]);
            expect(owner.queuedSends).toEqual(saved);
            expect(restarted.appended).toContainEqual(
              expect.objectContaining({ type: "thread.activity.append", commandId: pushId }),
            );
          }),
        );
        for (const h of [first, restarted]) {
          expect(h.peer.commands).toEqual([]);
          expect(h.pushes()).toEqual([]);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  for (const action of ["consumption", "Stop"] as const) {
    it.effect(`does not replay a linked child's completion after ${action} and restart`, () =>
      Effect.gen(function* () {
        const h = harness();
        yield* h.run(
          Effect.gen(function* () {
            const bridge = yield* RemoteAgentBridge;
            const store = yield* RemoteAgentStore;
            const manager = "linked-manager";
            const child = { creatorThreadId: manager, inFlight: request({ replyTo: manager }) };
            yield* seed(h, child, { latestTurn: completedTurn() }, assignmentMessages(manager));
            yield* store.put(makeRecord({ threadId: manager, manager: true }));
            h.peer.threads.set(
              manager,
              makePeerThread(manager, { pinnedAt: TEST_NOW, hasPendingApprovals: true }),
            );
            yield* bridge.pollOnce;
            yield* bridge.pollOnce;
            expect(h.peer.commands).toEqual([]);
            const queued = Option.getOrThrow(yield* store.get(manager));
            expect(queued.queuedSends).toHaveLength(1);
            const pushId = "cp-push:remote-1:cp-agent-message:coordinator:r1";
            expect(queued.resultReceipts).toEqual([pushId]);
            expect(h.appended).toContainEqual(
              expect.objectContaining({
                type: "thread.activity.append",
                threadId: COORDINATOR,
                commandId: pushId,
              }),
            );
            if (action === "Stop") {
              const remote = yield* RemoteAgents;
              yield* remote.stop(queued, { archive: false });
            }
            h.peer.threads.set(
              manager,
              makePeerThread(manager, {
                pinnedAt: TEST_NOW,
                ...(action === "Stop" ? { sessionStop: "requested" as const } : {}),
              }),
            );
            yield* bridge.pollOnce;
            if (action === "consumption") {
              expect(h.peer.commands).toHaveLength(1);
              expect(h.peer.commands[0]).toMatchObject({
                type: "thread.turn.start",
                threadId: manager,
                commandId: `cp-remote-send:${manager}:result:${encodeURIComponent(pushId)}`,
                message: {
                  text: expect.stringContaining("Plan B wins."),
                  source: { threadId: "remote-1" },
                },
              });
            }
            const persisted = Option.getOrThrow(yield* store.get(manager));
            const codec = Schema.fromJsonString(RemoteAgentRecord);
            const restored = yield* Schema.decodeEffect(codec)(
              yield* Schema.encodeEffect(codec)(persisted),
            );
            expect(restored.resultReceipts).toEqual([pushId]);
            expect(restored.queuedSends).toEqual([]);
            // A stopped manager's result went to the coordinator instead.
            const reports = () =>
              h.pushes().filter((push) => push.message.text.includes("Plan B wins."));
            expect(reports()).toHaveLength(action === "Stop" ? 1 : 0);
            yield* store.put(restored);
            // Recreate the crash window where the manager has drained the queue
            // but the child still points to the completed assignment.
            yield* store.put(makeRecord(child));
            const restarted = yield* makeRemoteAgentBridge;
            yield* restarted.pollOnce;
            yield* restarted.pollOnce;
            expect(
              h.peer.commands.filter((command) => command.type === "thread.turn.start"),
            ).toHaveLength(action === "Stop" ? 0 : 1);
            expect(Option.getOrThrow(yield* store.get(manager)).queuedSends).toEqual([]);
            expect(Option.getOrThrow(yield* store.get("remote-1")).inFlight).toBeNull();
            expect(h.pushes()).toEqual(reports());
            expect(reports()).toHaveLength(action === "Stop" ? 1 : 0);
          }),
        );
      }),
    );
  }

  it.effect(
    "holds a linked child after a lost Stop reply without restarting the stopped manager",
    () =>
      Effect.gen(function* () {
        const h = harness({ loseFirstStopReply: true });
        yield* h.run(
          Effect.gen(function* () {
            const bridge = yield* RemoteAgentBridge;
            const store = yield* RemoteAgentStore;
            const remote = yield* RemoteAgents;
            const manager = ThreadId.make("linked-manager");
            const owner = makeRecord({
              threadId: manager,
              manager: true,
              resultReceipts: ["earlier"],
            });
            const child = { creatorThreadId: manager, inFlight: request({ replyTo: manager }) };
            yield* seed(h, child, { latestTurn: completedTurn() }, assignmentMessages(manager));
            yield* store.put(owner);
            h.peer.threads.set(
              manager,
              makePeerThread(manager, {
                pinnedAt: TEST_NOW,
                sessionStop: "requested",
                session: {
                  threadId: manager,
                  status: "stopped",
                  providerName: "codex",
                  runtimeMode: "approval-required",
                  activeTurnId: null,
                  lastError: null,
                  updatedAt: TEST_NOW,
                },
              }),
            );
            yield* Effect.flip(remote.stop(owner, { archive: false }));
            const pending = Option.getOrThrow(yield* store.get(manager));
            expect(pending.stoppingAt).toBeTruthy();
            yield* bridge.pollOnce;
            yield* bridge.pollOnce;
            expect(Option.getOrThrow(yield* store.get("remote-1")).inFlight).toEqual(
              child.inFlight,
            );
            expect(Option.getOrThrow(yield* store.get(manager)).resultReceipts).toEqual([
              "earlier",
            ]);
            expect(h.pushes()).toEqual([]);
            expect(h.enqueued).toEqual([]);
            expect(h.appended.filter((c) => c.type === "thread.activity.append")).toEqual([]);
            yield* remote.stop(pending, { archive: false });
            yield* bridge.pollOnce;
            yield* bridge.pollOnce;
            yield* bridge.pollOnce;
            const reconciled = Option.getOrThrow(yield* store.get(manager));
            expect(reconciled.stoppingAt).toBeNull();
            expect(reconciled.resultReceipts).toEqual([
              "earlier",
              "cp-push:remote-1:cp-agent-message:coordinator:r1",
            ]);
            expect(reconciled.queuedSends).toEqual([]);
            expect(Option.getOrThrow(yield* store.get("remote-1")).inFlight).toBeNull();
            expect(h.pushes()).toMatchObject([
              {
                threadId: COORDINATOR,
                message: {
                  text: expect.stringContaining("finished"),
                  source: { threadId: "remote-1" },
                },
              },
            ]);
            expect(h.peer.commands.map((c) => c.type)).toEqual([
              "thread.session.stop",
              "thread.session.stop",
            ]);
            expect(h.peer.commands[1]?.commandId).toEqual(h.peer.commands[0]?.commandId);
          }),
        );
      }),
  );

  for (const invalid of [
    { manager: false },
    { manager: true, homeProjectId: "other-project" },
    { manager: true, creatorThreadId: "other-coordinator" },
    { manager: true, state: "settled" as const, endedAt: TEST_NOW },
  ]) {
    it.effect(
      `blocks a linked handoff and alerts the coordinator for ${JSON.stringify(invalid)}`,
      () =>
        Effect.gen(function* () {
          const h = harness();
          yield* h.run(
            Effect.gen(function* () {
              const bridge = yield* RemoteAgentBridge;
              const store = yield* RemoteAgentStore;
              const manager = "blocked-manager";
              yield* seed(
                h,
                { creatorThreadId: manager, inFlight: request({ replyTo: manager }) },
                { latestTurn: completedTurn() },
                assignmentMessages(manager),
              );
              yield* store.put(makeRecord({ threadId: manager, ...invalid }));
              h.peer.threads.set(manager, makePeerThread(manager, { pinnedAt: TEST_NOW }));
              yield* bridge.pollOnce;
              expect(Option.getOrThrow(yield* store.get(manager)).queuedSends).toEqual([]);
              expect(h.pushes()).toHaveLength(1);
              expect(h.pushes()[0]).toMatchObject({ threadId: COORDINATOR });
              expect(h.pushes()[0]?.message.text).toContain("Handoff blocked");
            }),
          );
        }),
    );
  }

  it.effect(
    "keeps held work behind a linked creator and refuses a direct coordinator assignment",
    () =>
      Effect.gen(function* () {
        const h = harness();
        yield* h.run(
          Effect.gen(function* () {
            const bridge = yield* RemoteAgentBridge;
            const store = yield* RemoteAgentStore;
            const manager = "linked-manager";
            yield* seed(h, {
              creatorThreadId: manager,
              inFlight: null,
              queuedSends: [COORDINATOR, manager].map((replyTo) => ({
                messageId: `cp-remote-send:remote-1:${replyTo}`,
                text: "Revise",
                replyTo,
                queuedAt: TEST_NOW,
              })),
            });
            yield* store.put(makeRecord({ threadId: manager, manager: true }));
            h.peer.threads.set(manager, makePeerThread(manager, { pinnedAt: TEST_NOW }));
            yield* bridge.pollOnce;
            expect(h.peer.commands).toEqual([]);
            yield* bridge.pollOnce;
            expect(h.peer.commands).toHaveLength(1);
            expect(h.peer.commands[0]).toMatchObject({
              type: "thread.turn.start",
              threadId: "remote-1",
              commandId: "cp-remote-send:remote-1:linked-manager",
            });
          }),
        );
      }),
  );

  it.effect("blocks legacy direct queued assignments to a linked manager's worker", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          yield* seed(
            h,
            {
              creatorThreadId: STANDING,
              inFlight: null,
              queuedSends: [
                {
                  messageId: "cp-remote-send:remote-1:legacy",
                  text: "Revise",
                  replyTo: COORDINATOR,
                  queuedAt: TEST_NOW,
                },
              ],
            },
            { latestTurn: completedTurn() },
            finishedMessages,
          );
          yield* bridge.pollOnce;
          yield* bridge.pollOnce;
          expect(Option.getOrThrow(yield* store.get("remote-1")).queuedSends).toEqual([]);
        }),
      );
      expect(h.peer.commands).toEqual([]);
      expect(h.pushes()).toMatchObject([
        { threadId: COORDINATOR, message: { text: expect.stringContaining("another manager") } },
      ]);
    }),
  );

  it.effect("delivers to the standing agent that asked, when it may manage the agent", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          yield* seed(
            h,
            { creatorThreadId: "standing", inFlight: request({ replyTo: "standing" }) },
            { latestTurn: completedTurn() },
            finishedMessages,
          );
          yield* bridge.pollOnce;
        }),
      );
      expect(h.pushes()[0]).toMatchObject({
        threadId: "standing",
        message: { source: { replyPath: ["standing", "remote-1"] } },
      });
    }),
  );

  it.effect("routes a legacy coordinator request to the linked worker's creator once", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          yield* seed(
            h,
            { creatorThreadId: STANDING, inFlight: request() },
            { latestTurn: completedTurn() },
            finishedMessages,
          );
          yield* bridge.pollOnce;
          yield* bridge.pollOnce;
        }),
      );
      expect(h.pushes()).toHaveLength(1);
      expect(h.pushes()[0]).toMatchObject({ threadId: STANDING });
    }),
  );

  it.effect("falls back to the coordinator when the asker no longer manages the agent", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          // Another standing agent created it, so `standing` may not receive it.
          yield* seed(
            h,
            { creatorThreadId: "someone-else", inFlight: request({ replyTo: "standing" }) },
            { latestTurn: completedTurn() },
            finishedMessages,
          );
          yield* bridge.pollOnce;
        }),
      );
      expect(h.pushes()[0]).toMatchObject({
        threadId: "coordinator",
        message: { source: { threadId: "remote-1", replyPath: ["remote-1"] } },
      });
      expect(h.pushes()[0]?.message.source).not.toHaveProperty("replyTo");
    }),
  );

  it.effect("returns a peer's request to that peer, which does not manage the agent", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const messageId = "cp-remote-send:remote-1:peer:2026-01-01T00:00:00.000Z:0";
          yield* seed(
            h,
            {
              creatorThreadId: "someone-else",
              inFlight: request({
                messageId,
                replyTo: "standing",
              }),
            },
            { latestTurn: completedTurn() },
            [{ id: messageId, role: "user", text: "Compare plans." }, ...finishedMessages.slice(1)],
          );
          yield* bridge.pollOnce;
        }),
      );
      expect(h.pushes()[0]).toMatchObject({ threadId: "standing" });
    }),
  );

  it.effect("falls back to the coordinator when the asker is archived", () =>
    Effect.gen(function* () {
      const h = harness({
        threads: [
          homeThread(COORDINATOR),
          homeThread(STANDING, { pinnedAt: TEST_NOW, archivedAt: TEST_NOW }),
        ],
      });
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          yield* seed(
            h,
            { creatorThreadId: "standing", inFlight: request({ replyTo: "standing" }) },
            { latestTurn: completedTurn() },
            finishedMessages,
          );
          yield* bridge.pollOnce;
        }),
      );
      expect(h.pushes()[0]).toMatchObject({ threadId: "coordinator" });
    }),
  );

  it.effect("holds while the Project is archived and delivers after it is unarchived", () =>
    Effect.gen(function* () {
      const h = harness({
        project: homeProject({ coordinatorThreadId: COORDINATOR, archivedAt: TEST_NOW }),
      });
      const record = yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          yield* seed(h, {}, { latestTurn: completedTurn() }, finishedMessages);
          yield* bridge.pollOnce;
          return Option.getOrThrow(yield* store.get("remote-1"));
        }),
      );
      expect(h.pushes()).toEqual([]);
      expect(record.inFlight).not.toBeNull();
      expect(record.state).toBe("open");
    }),
  );
});

describe("RemoteAgentBridge machine health", () => {
  it.effect("other work runs between two agents when their machine drops and returns", () =>
    Effect.gen(function* () {
      const order: Array<string> = [];
      const h = harness({
        storeLayer: Layer.effect(
          RemoteAgentStore,
          Effect.map(makeMemoryRemoteAgentStore, (store) => ({
            ...store,
            // Each save leaves other work waiting for the main thread.
            update: (threadId, change) =>
              Effect.sync(() => void order.push(threadId)).pipe(
                Effect.andThen(Effect.forkDetach(Effect.sync(() => void order.push("other")))),
                Effect.andThen(store.update(threadId, change)),
              ),
          })),
        ),
      });
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          const agents = ["remote-1", "remote-2", "remote-3"];
          const seen = { lastActivityAt: TEST_NOW, workspaceObservedFor: TEST_NOW };
          for (const threadId of agents) {
            yield* store.put(makeRecord({ threadId, ...seen }));
            h.peer.threads.set(threadId, makePeerThread(threadId, { updatedAt: TEST_NOW }));
          }
          const between = agents.flatMap((agent) => [agent, "other"]).slice(0, -1);
          h.peer.state.reachable = false;
          yield* bridge.pollOnce;
          expect(order.slice(0, 5)).toEqual(between);
          expect((yield* store.list).every((record) => record.unreachableSince)).toBe(true);
          yield* Effect.yieldNow;
          order.length = 0;
          h.peer.state.reachable = true;
          yield* TestClock.adjust(Duration.minutes(2));
          yield* bridge.pollOnce;
          expect(order.slice(0, 5)).toEqual(between);
          expect((yield* store.list).some((record) => record.unreachableSince)).toBe(false);
        }),
      );
    }),
  );

  it.effect("preserves the observed phase after one failed poll and delivers on reconnect", () =>
    Effect.gen(function* () {
      const h = harness();
      const results = yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          yield* seed(
            h,
            { lastPhase: "running" },
            { latestTurn: completedTurn() },
            finishedMessages,
          );
          h.peer.state.reachable = false;
          yield* bridge.pollOnce;
          const down = Option.getOrThrow(yield* store.get("remote-1"));
          h.peer.state.reachable = true;
          // Back off, then the machine answers on the next allowed poll.
          yield* TestClock.adjust(Duration.minutes(2));
          yield* bridge.pollOnce;
          return { down, up: Option.getOrThrow(yield* store.get("remote-1")) };
        }),
      );
      expect(results.down.unreachableSince).toBeDefined();
      expect(results.up.unreachableSince).toBeUndefined();
      expect(results.down.lastPhase).toBe("running");
      expect(results.down.inFlight).not.toBeNull();
      expect(results.down.waitId).toBeFalsy();
      expect(results.up.waitId).toBe(results.down.waitId);
      expect(h.pushes()).toHaveLength(1);
      expect(results.up.state).toBe("open");
      expect(results.up.inFlight).toBeNull();
    }),
  );

  it.effect("starts no outage while failed polls have not judged the link down", () =>
    Effect.gen(function* () {
      const h = harness();
      const results = yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          const remote = yield* RemoteAgents;
          yield* seed(
            h,
            { lastPhase: "running" },
            { latestTurn: completedTurn() },
            finishedMessages,
          );
          // Slow home or slow peer: polls fail, but the link is not judged down.
          h.peer.state.reachable = false;
          h.peer.state.linkUp = true;
          const phases: Array<string> = [];
          for (let pass = 0; pass < 40; pass++) {
            yield* bridge.pollOnce;
            yield* TestClock.adjust(Duration.seconds(3));
            phases.push((yield* remote.list(HOME_PROJECT))[0]!.phase);
          }
          const during = Option.getOrThrow(yield* store.get("remote-1"));
          h.peer.state.reachable = true;
          h.peer.state.linkUp = undefined;
          yield* bridge.pollOnce;
          yield* bridge.pollOnce;
          yield* TestClock.adjust(Duration.minutes(2));
          yield* bridge.pollOnce;
          return { phases, during, after: Option.getOrThrow(yield* store.get("remote-1")) };
        }),
      );
      expect(results.phases.filter((phase) => phase === "stale")).toHaveLength(0);
      expect(results.during.unreachableSince).toBeUndefined();
      expect(results.during.waitId).toBeFalsy();
      expect(results.during.lastPhase).toBe("running");
      expect(results.during.inFlight).not.toBeNull();
      expect(h.appended.filter((c) => c.type === "thread.activity.append")).toHaveLength(0);
      // Recovery delivers the result once, however many passes follow.
      expect(h.pushes()).toHaveLength(1);
      expect(results.after.inFlight).toBeNull();
      expect(results.after.state).toBe("open");
    }),
  );

  it.effect(
    "holds after a minute of failed polls and releases a waiting turn in its original root",
    () =>
      Effect.gen(function* () {
        const h = harness();
        yield* h.run(
          Effect.gen(function* () {
            const bridge = yield* RemoteAgentBridge;
            const store = yield* RemoteAgentStore;
            const record = store.get("remote-1").pipe(Effect.map(Option.getOrThrow));
            yield* seed(h, {}, { hasPendingUserInput: true });
            yield* bridge.pollOnce;
            h.peer.state.reachable = false;
            yield* bridge.pollOnce;
            yield* TestClock.adjust(Duration.seconds(54));
            yield* bridge.pollOnce;
            expect((yield* record).waitId).toBeFalsy();
            expect(h.appended.filter((c) => c.type === "thread.activity.append")).toHaveLength(0);
            yield* TestClock.adjust(Duration.seconds(12));
            yield* bridge.pollOnce;
            const held = yield* record;
            expect(held.waitId).toBeTruthy();
            h.peer.state.reachable = true;
            yield* TestClock.adjust(Duration.minutes(2));
            yield* bridge.pollOnce;
            const resumed = yield* record;
            expect(resumed.waitId).toBeNull();
            expect(resumed.inFlight).toEqual(held.inFlight);
            expect(resumed.lastPhase).toBe("waiting_for_input");
          }),
        );
      }),
  );

  it.effect("separates a reachable machine from a held thread with conflicting identity", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          const waitId = "remote-1:1796240311000";
          yield* seed(
            h,
            { waitId, lastPhase: "stale", unreachableSince: TEST_NOW },
            { createdAt: "1970-01-01T00:05:00.000Z" },
          );
          const before = Option.getOrThrow(yield* store.get("remote-1"));
          expect(statusRemoteAgentOfflineAt(projectRemoteAgent(before))).not.toBeNull();
          yield* bridge.pollOnce;
          const after = Option.getOrThrow(yield* store.get("remote-1"));
          expect(after.waitId).toBe(waitId);
          expect(after.inFlight).toEqual(before.inFlight);
          expect(after.lastPhase).toBe("stale");
          expect(statusRemoteAgentOfflineAt(projectRemoteAgent(after))).toBeNull();
          expect(statusRemoteAgentLabel(projectRemoteAgent(after))).toContain("needs verification");
          expect(h.peer.commands).toEqual([]);
          expect(h.pushes()).toHaveLength(0);
        }),
      );
    }),
  );

  it.effect("recovers a legacy numeric outage hold while approval is pending", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          yield* seed(
            h,
            {
              waitId: "remote-1:1796240311000",
              workspacePosition: { root: "/work/acme", branch: "main", commit: "a".repeat(40) },
            },
            { hasPendingApprovals: true },
          );
          yield* bridge.pollOnce;
          const agent = Option.getOrThrow(yield* store.get("remote-1"));
          expect(agent.waitId).toBeNull();
          expect(agent.lastPhase).toBe("waiting_for_approval");
          expect(agent.inFlight).not.toBeNull();
        }),
      );
    }),
  );

  it.effect("keeps manual holds and holds without proof of the same active workspace", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          const cases: ReadonlyArray<{
            record?: Partial<RemoteAgentRecord>;
            thread?: Partial<OrchestrationThreadShell>;
          }> = [
            { record: { workspaceRoot: "/moved" } },
            { record: { waitId: "remote-1:2026-12-02T19:38:31Z" } },
            { record: { waitId: "01234567-89ab-cdef-0123-456789abcdef" } },
            { record: { stoppingAt: TEST_NOW } },
            {
              record: {
                handoff: {
                  waitId: "remote-1:1796240311000",
                  phase: "fenced",
                  destinationId: "other-machine",
                  projectId: "other-project",
                  sourceRoot: "/work/acme",
                  targetRoot: "/dest/acme",
                  branch: "main",
                  commit: "a".repeat(40),
                  digest: "digest",
                  createdAt: TEST_NOW,
                },
              },
            },
            { thread: { projectId: ProjectId.make("other-project") } },
            { thread: { archivedAt: TEST_NOW } },
          ];
          for (const testCase of cases) {
            const waitId = testCase.record?.waitId ?? "remote-1:1796240311000";
            yield* seed(
              h,
              { workspaceRoot: "/work/acme", waitId, ...testCase.record },
              testCase.thread,
            );
            yield* bridge.pollOnce;
            expect(Option.getOrThrow(yield* store.get("remote-1")).waitId).toBe(waitId);
          }
        }),
      );
    }),
  );

  it.effect("recovers an outage hold with no recorded root only once the thread is idle", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          const waitId = "remote-1:1796240311000";
          // The root is recorded at create; a probe that failed then leaves none.
          yield* seed(h, { workspaceRoot: null, waitId });
          h.peer.state.workspaceIdle = false;
          yield* bridge.pollOnce;
          expect(Option.getOrThrow(yield* store.get("remote-1")).waitId).toBe(waitId);
          h.peer.state.workspaceIdle = true;
          yield* bridge.pollOnce;
          expect(Option.getOrThrow(yield* store.get("remote-1"))).toMatchObject({
            waitId: null,
            lastResumedWaitId: waitId,
            workspaceRoot: "/work/acme",
          });
        }),
      );
    }),
  );

  it.effect("clears a hold on a settled idle thread and reports its old queue once", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          const waitId = "remote-1:1796240311000";
          yield* seed(
            h,
            {
              inFlight: null,
              waitId,
              workspaceRoot: "/work/acme",
              queuedSends: [
                { messageId: "queued", text: "Next.", replyTo: "coordinator", queuedAt: TEST_NOW },
              ],
            },
            { settledAt: TEST_NOW, settledOverride: "settled" },
          );
          yield* bridge.pollOnce;
          yield* bridge.pollOnce;
          yield* bridge.pollOnce;
          expect(Option.getOrThrow(yield* store.get("remote-1"))).toMatchObject({
            waitId: null,
            lastResumedWaitId: waitId,
            queuedSends: [],
          });
          const notices = h.appended.filter(
            (command) =>
              command.type === "thread.activity.append" &&
              command.activity.kind === "agent-send.dropped",
          );
          expect(notices).toMatchObject([
            {
              threadId: COORDINATOR,
              activity: { payload: { detail: expect.stringContaining("Send it again") } },
            },
          ]);
        }),
      );
      expect(h.peer.commands).toEqual([]);
    }),
  );

  it.effect(
    "keeps a decision and an uncertain attempt through a settle and says once they wait",
    () =>
      Effect.gen(function* () {
        const h = harness();
        yield* h.run(
          Effect.gen(function* () {
            const bridge = yield* RemoteAgentBridge;
            const store = yield* RemoteAgentStore;
            const common = { replyTo: "coordinator", queuedAt: TEST_NOW };
            const queuedSends = [
              { ...common, messageId: "attempted", text: "Next.", baselineTurnId: null },
              {
                ...common,
                messageId: "decided",
                text: "Approved",
                decision: {
                  answer: "answer",
                  status: "ship",
                  opened: TEST_NOW,
                  assignment: "assignment",
                  version: 1,
                  machine: "machine",
                  project: "project",
                  created: TEST_NOW,
                  peerCreated: TEST_NOW,
                },
              },
            ];
            yield* seed(
              h,
              { inFlight: null, queuedSends },
              { settledAt: TEST_NOW, settledOverride: "settled" },
            );
            yield* bridge.pollOnce;
            yield* bridge.pollOnce;
            expect(Option.getOrThrow(yield* store.get("remote-1")).queuedSends).toEqual(
              queuedSends,
            );
          }),
        );
        expect(h.peer.commands).toEqual([]);
        const ids = h.appended.flatMap((command) =>
          command.type === "thread.activity.append" &&
          /^(agent-send|user-message)\.waiting$/.test(command.activity.kind)
            ? [`${command.activity.kind} ${command.commandId}`]
            : [],
        );
        expect(new Set(ids)).toEqual(
          new Set([
            "agent-send.waiting cp-queued-waiting:attempted",
            // The user wrote this one, so their chat shows it.
            "user-message.waiting cp-queued-waiting:decided",
          ]),
        );
      }),
  );

  it.effect("clears a verified checkpoint hold and delivers its queue once", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          const checkpoint = { root: "/work/acme", branch: "main", commit: "a".repeat(40) };
          // A send that could not verify its resume checkpoint held with an ISO time.
          const waitId = "remote-1:2026-12-18T20:07:00.000Z";
          yield* seed(h, {
            inFlight: null,
            waitId,
            workspaceRoot: "/work/acme",
            workspaceCheckpoint: checkpoint,
            queuedSends: [
              { messageId: "queued", text: "Finish.", replyTo: "coordinator", queuedAt: TEST_NOW },
            ],
          });
          // A slow answer keeps the hold and sends nothing.
          h.peer.state.workspaceTimeouts = 1;
          yield* bridge.pollOnce;
          expect(Option.getOrThrow(yield* store.get("remote-1")).waitId).toBe(waitId);
          expect(h.peer.commands).toEqual([]);
          yield* bridge.pollOnce;
          yield* bridge.pollOnce;
          expect(Option.getOrThrow(yield* store.get("remote-1"))).toMatchObject({
            waitId: null,
            lastResumedWaitId: waitId,
            queuedSends: [],
          });
          const starts = h.peer.commands.filter((c) => c.type === "thread.turn.start");
          expect(starts).toHaveLength(1);
        }),
      );
    }),
  );

  it.effect("keeps a checkpoint hold during Stop, a pending result or a moved branch", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          const waitId = "remote-1:2026-12-18T20:07:00.000Z";
          const checkpoint = { root: "/work/acme", branch: "main", commit: "a".repeat(40) };
          for (const record of [
            { stoppingAt: TEST_NOW },
            { inFlight: request() },
            { workspaceCheckpoint: { ...checkpoint, branch: "feature" } },
          ]) {
            yield* seed(h, {
              inFlight: null,
              waitId,
              workspaceRoot: "/work/acme",
              workspaceCheckpoint: checkpoint,
              ...record,
            });
            yield* bridge.pollOnce;
            expect(Option.getOrThrow(yield* store.get("remote-1")).waitId).toBe(waitId);
          }
          expect(h.peer.commands.filter((c) => c.type === "thread.turn.start")).toEqual([]);
        }),
      );
    }),
  );

  it.effect("keeps an outage hold if a stop begins during workspace verification", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const held = makeRecord({
            waitId: "remote-1:1796240311000",
            workspaceRoot: "/work/acme",
          });
          yield* store.put(held);
          const machines = {
            ...h.peer.service,
            workspace: () =>
              store
                .update(held.threadId, (current) => ({ ...current, stoppingAt: TEST_NOW }))
                .pipe(
                  Effect.orDie,
                  Effect.as({ root: "/work/acme", workspace: null, idle: false }),
                ),
          };
          const result = yield* recoverOutageHold(machines, store, held);
          expect(result).toMatchObject({ waitId: held.waitId, stoppingAt: TEST_NOW });
        }),
      );
    }),
  );

  it.effect("holds without failing agents when the machine refuses the token", () =>
    Effect.gen(function* () {
      const h = harness();
      const record = yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          yield* seed(h, {}, { latestTurn: completedTurn() }, finishedMessages);
          h.peer.state.unauthorized = true;
          yield* bridge.pollOnce;
          const firstFailure = Option.getOrThrow(yield* store.get("remote-1")).unreachableSince;
          expect(firstFailure).toBeDefined();
          yield* TestClock.adjust(Duration.hours(30));
          yield* bridge.pollOnce;
          const current = Option.getOrThrow(yield* store.get("remote-1"));
          expect(current.unreachableSince).toBe(firstFailure);
          return current;
        }),
      );
      expect(h.pushes()).toEqual([]);
      expect(record.state).toBe("open");
      expect(record.inFlight).not.toBeNull();
    }),
  );

  it.effect(
    "holds the original request and notifies the home coordinator once when a standing agent created the sleeper",
    () =>
      Effect.gen(function* () {
        const h = harness();
        const record = yield* h.run(
          Effect.gen(function* () {
            const bridge = yield* RemoteAgentBridge;
            const store = yield* RemoteAgentStore;
            yield* seed(h, { creatorThreadId: STANDING }, {}, finishedMessages);
            h.peer.state.reachable = false;
            yield* bridge.pollOnce;
            yield* TestClock.adjust(Duration.days(3));
            yield* bridge.pollOnce;
            return Option.getOrThrow(yield* store.get("remote-1"));
          }),
        );
        expect(record.state).toBe("open");
        expect(record.inFlight).not.toBeNull();
        const notices = h.appended.filter((command) => command.type === "thread.activity.append");
        expect(notices).toHaveLength(1);
        expect(notices[0]).toMatchObject({
          threadId: COORDINATOR,
          commandId: `cp-agent-wait-coordinator:${COORDINATOR}:${record.waitId}`,
          activity: {
            id: `cp-agent-wait-coordinator:${COORDINATOR}:${record.waitId}`,
            kind: "agent.machine.waiting",
            payload: {
              agentThreadId: record.threadId,
              detail: expect.stringContaining(
                "Settings > Connections > Agent machines > Waiting agents",
              ),
            },
          },
        });
        expect(record.notifiedWaitId).toBe(record.waitId);
        expect(record.lastPhase).toBe("stale");
        expect(h.pushes()).toEqual([]);
      }),
  );

  it.effect(
    "reuses the coordinator activity receipt if the registry lost its notification acknowledgement",
    () =>
      Effect.gen(function* () {
        const h = harness();
        yield* h.run(
          Effect.gen(function* () {
            const bridge = yield* RemoteAgentBridge;
            const store = yield* RemoteAgentStore;
            yield* seed(h, { creatorThreadId: STANDING });
            h.peer.state.reachable = false;
            yield* bridge.pollOnce;
            yield* TestClock.adjust(Duration.minutes(2));
            yield* bridge.pollOnce;
            const { notifiedWaitId, ...beforeAck } = Option.getOrThrow(
              yield* store.get("remote-1"),
            );
            expect(notifiedWaitId).toBe(beforeAck.waitId);
            yield* store.put(beforeAck);
            yield* TestClock.adjust(Duration.minutes(2));
            yield* bridge.pollOnce;
            const attempts = h.appended.filter(
              (command) => command.type === "thread.activity.append",
            );
            expect(attempts.map((command) => [command.threadId, command.commandId])).toEqual([
              [COORDINATOR, `cp-agent-wait-coordinator:${COORDINATOR}:${beforeAck.waitId}`],
              [COORDINATOR, `cp-agent-wait-coordinator:${COORDINATOR}:${beforeAck.waitId}`],
            ]);
          }),
        );
      }),
  );

  it.effect(
    "repairs a legacy notice sent to a standing creator and preserves a coordinator's existing receipt",
    () =>
      Effect.gen(function* () {
        for (const creator of [STANDING, COORDINATOR]) {
          const h = harness();
          yield* h.run(
            Effect.gen(function* () {
              const bridge = yield* RemoteAgentBridge;
              const store = yield* RemoteAgentStore;
              yield* seed(h, {
                creatorThreadId: creator,
                waitId: "historic",
                notifiedWaitId: "historic",
              });
              h.peer.state.reachable = false;
              yield* bridge.pollOnce;
              yield* TestClock.adjust(Duration.minutes(2));
              yield* bridge.pollOnce;
              const attempts = h.appended.filter(
                (command) => command.type === "thread.activity.append",
              );
              expect(attempts.map((command) => [command.threadId, command.commandId])).toEqual(
                creator === STANDING
                  ? [[COORDINATOR, `cp-agent-wait-coordinator:${COORDINATOR}:historic`]]
                  : [],
              );
              if (creator === STANDING)
                expect(Option.getOrThrow(yield* store.get("remote-1")).notifiedCoordinatorId).toBe(
                  COORDINATOR,
                );
            }),
          );
        }
      }),
  );

  it.effect("loses an agent whose thread is gone from the machine", () =>
    Effect.gen(function* () {
      const h = harness();
      const record = yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          yield* store.put(makeRecord({ inFlight: request() }));
          yield* TestClock.adjust(Duration.minutes(10));
          yield* bridge.pollOnce;
          return Option.getOrThrow(yield* store.get("remote-1"));
        }),
      );
      expect(record.state).toBe("lost");
      expect(h.pushes()).toHaveLength(1);
    }),
  );

  it.effect(
    "retains a pre-marker pending placement through expiry when the thread cannot be found",
    () =>
      Effect.gen(function* () {
        const h = harness();
        yield* h.run(
          Effect.gen(function* () {
            const bridge = yield* RemoteAgentBridge;
            const store = yield* RemoteAgentStore;
            yield* store.put(makeRecord({ state: "pending", inFlight: null }));
            yield* TestClock.adjust(Duration.minutes(5));
            yield* bridge.pollOnce;
            expect(Option.getOrThrow(yield* store.get("remote-1")).state).toBe("pending");
          }),
        );
        expect(h.pushes()).toEqual([]);
      }),
  );

  it.effect("drops a pending record whose start never landed", () =>
    Effect.gen(function* () {
      const h = harness();
      const record = yield* h.run(
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          const store = yield* RemoteAgentStore;
          yield* store.put(
            makeRecord({ state: "pending", createAttempted: false, inFlight: null }),
          );
          h.peer.threads.set("remote-1", makePeerThread("remote-1"));
          yield* TestClock.adjust(Duration.minutes(5));
          yield* bridge.pollOnce;
          return Option.getOrThrow(yield* store.get("remote-1"));
        }),
      );
      expect(record.state).toBe("lost");
      expect(h.pushes()).toEqual([]);
    }),
  );
});

const launchInput = (overrides: Partial<CreateRemoteInput> = {}): CreateRemoteInput => ({
  machineId: "mini",
  machineLabel: "Mac Mini",
  peerProjectId: "peer-project",
  home: {
    project: { id: HOME_PROJECT, title: "Acme", workspaceRoot: "/work/acme" },
    label: "This Mac",
  },
  creator: { id: COORDINATOR, title: "Acme" },
  ids: agentCreateIds(COORDINATOR, "launch"),
  threadId: "remote-1",
  title: "Pricing",
  message: "Compare plans.",
  runtimeMode: "approval-required",
  baseModel: { instanceId: "codex" as never, model: "gpt-5.4" },
  requestedModel: undefined,
  createdAt: TEST_NOW,
  ...overrides,
});
const noAnswer = Effect.fail(new PeerError({ kind: "timeout", detail: "No answer." }));

const UNCONFIRMED =
  'Launch of agent "Pricing (on Mac Mini)" (threadId remote-1) is not confirmed. Control Plane does not know whether it started. Check Mac Mini before launching it again, or the same work may run twice. If it did start, you can still use it and its result will still arrive.';

describe("launches nobody confirmed", () => {
  const launch = Effect.gen(function* () {
    const remote = yield* RemoteAgents;
    const { record } = yield* remote.reserve(launchInput());
    return yield* remote.start(launchInput(), record);
  });
  const saved = Effect.gen(function* () {
    return Option.getOrThrow(yield* (yield* RemoteAgentStore).get("remote-1"));
  });
  const poll = Effect.gen(function* () {
    yield* (yield* RemoteAgentBridge).pollOnce;
  });
  const texts = (h: ReturnType<typeof harness>) => h.pushes().map((push) => push.message.text);
  /** The other machine finished the first message, however late it arrived there. */
  const arrive = (h: ReturnType<typeof harness>) => {
    const id = launchInput().ids.messageId;
    h.peer.threads.set("remote-1", makePeerThread("remote-1", { latestTurn: completedTurn() }));
    h.peer.details.set("remote-1", {
      messages: [
        {
          id,
          role: "user",
          text: "Compare plans.",
          createdAt: TEST_NOW,
          streaming: false,
          source: { kind: "agent", threadId: COORDINATOR },
        },
        { id: "a1", role: "assistant", text: "Plan B wins.", streaming: false },
      ] as never,
    });
  };

  for (const lost of ["thread.create", "thread.turn.start"] as const) {
    it.effect(
      `reports a launch once when ${lost} got no answer, then takes its late result`,
      () => {
        let answering = false;
        const h = harness({
          beforeDispatch: (command) =>
            command.type === lost && !answering ? noAnswer : Effect.void,
        });
        return h.run(
          Effect.gen(function* () {
            yield* Effect.flip(launch);
            if (lost === "thread.turn.start")
              h.peer.threads.set(
                "remote-1",
                makePeerThread("remote-1", { latestUserMessageAt: null }),
              );
            yield* TestClock.adjust(Duration.seconds(119));
            yield* poll;
            expect(h.pushes()).toEqual([]);
            yield* TestClock.adjust(Duration.seconds(2));
            yield* poll;
            yield* poll;
            expect(h.pushes()).toMatchObject([
              { threadId: COORDINATOR, message: { text: UNCONFIRMED } },
            ]);
            expect(h.enqueued).toContain(HOME_PROJECT);
            expect((yield* saved).state).toBe("pending");
            yield* TestClock.adjust(Duration.hours(1));
            answering = true;
            arrive(h);
            yield* poll;
            yield* poll;
            expect(texts(h)).toEqual([UNCONFIRMED, expect.stringContaining("Plan B wins.")]);
            expect(yield* saved).toMatchObject({ state: "open", inFlight: null });
            const remote = yield* RemoteAgents;
            yield* remote.send(yield* saved, {
              text: "Now draft it.",
              sender: { id: COORDINATOR, title: "Acme" },
              replyTo: COORDINATOR,
              runtimeMode: "approval-required",
            });
          }),
        );
      },
    );
  }

  it.effect("sends only the result when the first message did arrive", () => {
    const h = harness({
      beforeDispatch: (command) => (command.type === "thread.turn.start" ? noAnswer : Effect.void),
    });
    return h.run(
      Effect.gen(function* () {
        yield* Effect.flip(launch);
        arrive(h);
        yield* TestClock.adjust(Duration.minutes(3));
        yield* poll;
        yield* poll;
        expect(texts(h)).toEqual([expect.stringContaining("Plan B wins.")]);
        expect(yield* saved).not.toHaveProperty("startUnconfirmedAt");
      }),
    );
  });

  for (const slow of ["thread.create", "thread.turn.start"] as const) {
    for (const ending of ["accepted", "no answer"] as const) {
      it.effect(`says nothing while ${slow} is under way, then: ${ending}`, () =>
        Effect.gen(function* () {
          const reached = yield* Deferred.make<void>();
          const answer = yield* Deferred.make<void, PeerError>();
          const h = harness({
            beforeDispatch: (command) =>
              command.type === slow
                ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(answer)))
                : Effect.void,
          });
          yield* h.run(
            Effect.gen(function* () {
              const start = yield* Effect.exit(launch).pipe(Effect.forkChild);
              yield* Deferred.await(reached);
              if (slow === "thread.turn.start")
                h.peer.threads.set(
                  "remote-1",
                  makePeerThread("remote-1", { latestUserMessageAt: null }),
                );
              yield* TestClock.adjust(Duration.minutes(10));
              // The report needs the agent's lock, which the start holds.
              const polling = yield* poll.pipe(Effect.forkChild);
              for (let i = 0; i < 50; i++) yield* Effect.yieldNow;
              expect(h.pushes()).toEqual([]);
              expect((yield* saved).state).toBe("pending");
              yield* ending === "accepted"
                ? Deferred.succeed(answer, undefined)
                : Deferred.failSync(
                    answer,
                    () => new PeerError({ kind: "timeout", detail: "No answer." }),
                  );
              const exit = yield* Fiber.join(start);
              expect(Exit.isSuccess(exit)).toBe(ending === "accepted");
              yield* Fiber.join(polling);
              yield* poll;
              yield* poll;
              expect(texts(h)).toEqual(ending === "accepted" ? [] : [UNCONFIRMED]);
            }),
          );
        }),
      );
    }
  }

  it.effect("does not report an earlier attempt while its retry is under way", () =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<void>();
      let creates = 0;
      const h = harness({
        beforeDispatch: (command) =>
          command.type !== "thread.create"
            ? Effect.void
            : ++creates === 1
              ? noAnswer
              : Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(answer))),
      });
      yield* h.run(
        Effect.gen(function* () {
          yield* Effect.flip(launch);
          yield* TestClock.adjust(Duration.minutes(3));
          const retry = yield* launch.pipe(Effect.forkChild);
          yield* Deferred.await(reached);
          yield* TestClock.adjust(Duration.minutes(3));
          const polling = yield* poll.pipe(Effect.forkChild);
          for (let i = 0; i < 50; i++) yield* Effect.yieldNow;
          yield* Deferred.succeed(answer, undefined);
          expect((yield* Fiber.join(retry)).state).toBe("open");
          yield* Fiber.join(polling);
          yield* poll;
          expect(h.pushes()).toEqual([]);
        }),
      );
    }),
  );

  for (const change of ["accepted", "stopping", "retried"] as const) {
    it.effect(`looks again under the agent's lock and stays quiet when it was ${change}`, () => {
      const h = harness({ beforeDispatch: () => noAnswer });
      return h.run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          yield* Effect.flip(launch);
          yield* TestClock.adjust(Duration.minutes(3));
          const locked = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const holder = yield* withRemoteAgentLock(
            "remote-1",
            Effect.gen(function* () {
              yield* Deferred.succeed(locked, undefined);
              yield* Deferred.await(release);
              yield* store.update("remote-1", (current) => ({
                ...current,
                ...(change === "accepted"
                  ? { state: "open" as const }
                  : change === "stopping"
                    ? { stoppingAt: TEST_NOW }
                    : { startUnconfirmedAt: "1970-01-01T00:03:00.000Z" }),
              }));
            }),
          ).pipe(Effect.forkChild);
          yield* Deferred.await(locked);
          const polling = yield* poll.pipe(Effect.forkChild);
          for (let i = 0; i < 50; i++) yield* Effect.yieldNow;
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(holder);
          yield* Fiber.join(polling);
          expect(h.pushes()).toEqual([]);
        }),
      );
    });
  }

  it.effect("reports once from two pollers, and once more is a replay after a crash", () => {
    const h = harness({ beforeDispatch: () => noAnswer, replayPush: true });
    return h.run(
      Effect.gen(function* () {
        const store = yield* RemoteAgentStore;
        yield* Effect.flip(launch);
        const before = yield* saved;
        yield* TestClock.adjust(Duration.minutes(3));
        const other = yield* makeRemoteAgentBridge;
        yield* Effect.all([poll, other.pollOnce], { concurrency: "unbounded" });
        expect(texts(h)).toEqual([UNCONFIRMED]);
        // The server stopped after the report and before it cleared the mark.
        yield* store.put(before);
        yield* poll;
        expect(texts(h)).toEqual([UNCONFIRMED]);
        expect(yield* saved).not.toHaveProperty("startUnconfirmedAt");
      }),
    );
  });

  for (const refusal of ["before sending", "capacity on create", "capacity on first message"]) {
    it.effect(`adds nothing to a refusal its launcher already got: ${refusal}`, () => {
      const type = refusal === "capacity on create" ? "thread.create" : "thread.turn.start";
      const h = harness({
        beforeDispatch: (command) =>
          command.type === type && refusal.startsWith("capacity")
            ? Effect.fail(
                new PeerError({ kind: "deferred", detail: "capacity controller: unsafe" }),
              )
            : Effect.void,
      });
      return h.run(
        Effect.gen(function* () {
          const remote = yield* RemoteAgents;
          const { record } = yield* remote.reserve(launchInput());
          const recheck = Effect.gen(function* () {
            if (refusal === "before sending" && (yield* saved.pipe(Effect.orDie)).createAttempted)
              return yield* new RemoteAgentError({ detail: "Nothing was sent." });
          }).pipe(Effect.provideService(RemoteAgentStore, yield* RemoteAgentStore));
          yield* Effect.flip(remote.start(launchInput(), record, recheck));
          const left = yield* remote.get("remote-1");
          if (refusal === "before sending") expect(left).toEqual(Option.none());
          else expect(Option.getOrThrow(left)).not.toHaveProperty("startUnconfirmedAt");
          if (type === "thread.turn.start" && refusal !== "before sending")
            h.peer.threads.set(
              "remote-1",
              makePeerThread("remote-1", { latestUserMessageAt: null }),
            );
          yield* TestClock.adjust(Duration.minutes(10));
          yield* poll;
          yield* poll;
          expect(h.pushes()).toEqual([]);
        }),
      );
    });
  }

  it.effect("keeps and reports a bundled first message that got no answer", () => {
    const h = harness({ beforeDispatch: () => noAnswer });
    return h.run(
      Effect.gen(function* () {
        const remote = yield* RemoteAgents;
        const input = launchInput({ automatic: true });
        const { record } = yield* remote.reserve(input);
        yield* Effect.flip(remote.start(input, record));
        expect(yield* saved).toMatchObject({
          state: "pending",
          createAttempted: true,
          startUnconfirmedAt: TEST_NOW,
        });
        yield* TestClock.adjust(Duration.minutes(3));
        yield* poll;
        expect(texts(h)).toEqual([UNCONFIRMED]);
      }),
    );
  });

  /** The engine's receipts: an accepted or refused id is never used again for another thread. */
  const receipts = (refuse: (command: OrchestrationCommand) => boolean = () => false) => {
    const refused = new Map<string, string>();
    return (command: OrchestrationCommand, appended: ReadonlyArray<OrchestrationCommand>) => {
      if (
        command.type !== "thread.message.user.append" &&
        command.type !== "thread.activity.append"
      )
        return Effect.void;
      const prior = appended.find((item) => item.commandId === command.commandId);
      const target = prior && "threadId" in prior ? prior.threadId : refused.get(command.commandId);
      if (target !== undefined && target !== command.threadId)
        return Effect.fail(
          new OrchestrationCommandIdConflictError({
            commandId: command.commandId,
            receiptAggregateKind: "thread",
            receiptAggregateId: target,
            commandAggregateKind: "thread",
            commandAggregateId: command.threadId,
          }),
        );
      if (refused.has(command.commandId))
        return Effect.fail(
          new OrchestrationCommandPreviouslyRejectedError({
            commandId: command.commandId,
            detail: "Refused.",
          }),
        );
      if (!refuse(command)) return Effect.void;
      refused.set(command.commandId, command.threadId);
      return Effect.fail(
        new OrchestrationCommandInvariantError({ commandType: command.type, detail: "Refused." }),
      );
    };
  };
  const standingInput = launchInput({ creator: { id: STANDING, title: "Lead" } });
  const startStanding = Effect.gen(function* () {
    const remote = yield* RemoteAgents;
    const { record } = yield* remote.reserve(standingInput);
    yield* Effect.flip(remote.start(standingInput, record));
  });
  const closeStanding = (h: ReturnType<typeof harness>) =>
    h.threads.set(STANDING, homeThread(STANDING, { pinnedAt: TEST_NOW, settledAt: TEST_NOW }));
  /** Another agent on the same machine that has finished, polled after "remote-1". */
  const finishOther = (h: ReturnType<typeof harness>) =>
    Effect.gen(function* () {
      const store = yield* RemoteAgentStore;
      yield* store.put(makeRecord({ threadId: "remote-2", title: "Other", inFlight: request() }));
      h.peer.threads.set("remote-2", makePeerThread("remote-2", { latestTurn: completedTurn() }));
      h.peer.details.set("remote-2", {
        messages: finishedMessages.map((message) => ({ streaming: false, ...message })) as never,
      });
    });
  const reports = (h: ReturnType<typeof harness>) =>
    h
      .pushes()
      .filter((push) => push.message.text === UNCONFIRMED)
      .map((push) => push.threadId);

  it.effect("reports a retry to its new receiver and still delivers other results", () => {
    const h = harness({
      beforeDispatch: () => noAnswer,
      replayPush: true,
      beforeAppend: receipts(),
    });
    return h.run(
      Effect.gen(function* () {
        yield* startStanding;
        yield* TestClock.adjust(Duration.minutes(3));
        yield* poll;
        expect(reports(h)).toEqual([STANDING]);
        yield* startStanding;
        closeStanding(h);
        yield* finishOther(h);
        yield* TestClock.adjust(Duration.minutes(3));
        yield* poll;
        yield* poll;
        expect(reports(h)).toEqual([STANDING, COORDINATOR]);
        expect(texts(h)).toContainEqual(expect.stringContaining("Plan B wins."));
        expect(yield* saved).not.toHaveProperty("startUnconfirmedAt");
      }),
    );
  });

  it.effect("reports each unanswered retry to the same receiver, once per attempt", () => {
    const h = harness({
      beforeDispatch: () => noAnswer,
      replayPush: true,
      beforeAppend: receipts(),
    });
    return h.run(
      Effect.gen(function* () {
        for (const told of [[STANDING], [STANDING, STANDING]]) {
          yield* startStanding;
          yield* TestClock.adjust(Duration.minutes(3));
          yield* poll;
          yield* poll;
          expect(reports(h)).toEqual(told);
        }
      }),
    );
  });

  for (const [age, createdAt] of [
    ["the same time", TEST_NOW],
    ["an earlier time", "1969-12-31T00:00:00.000Z"],
  ] as const)
    it.effect(`never calls a thread it found there unsent: created at ${age}`, () => {
      const asked: Array<string> = [];
      const h = harness({
        beforeDispatch: (command) => {
          asked.push(command.type);
          // The other machine refuses to stop a thread with another creation time.
          return "agentLifecycle" in command && command.agentLifecycle?.createdAt !== createdAt
            ? Effect.fail(new PeerError({ kind: "turn-refused", detail: "Not that thread." }))
            : Effect.void;
        },
      });
      return h.run(
        Effect.gen(function* () {
          const remote = yield* RemoteAgents;
          // This home lost its record of the start that made this running thread.
          const thread = makePeerThread("remote-1", {
            createdAt,
            session: { status: "running", activeTurnId: "turn-1" } as never,
          });
          h.peer.threads.set("remote-1", thread);
          expect((yield* Effect.flip(launch)).detail).toContain("already on Mac Mini");
          yield* TestClock.adjust(Duration.minutes(3));
          yield* poll;
          yield* poll;
          expect(yield* saved).toMatchObject({ state: "pending", createAttempted: true });
          expect(h.pushes()).toEqual([]);
          h.peer.threads.delete("remote-1");
          expect((yield* Effect.flip(remote.read(yield* saved, 1))).detail).toContain(
            "Control Plane does not know whether Pricing started.",
          );
          h.peer.threads.set("remote-1", thread);
          const stop = yield* Effect.exit(remote.stop(yield* saved, { archive: false }));
          expect(asked).toEqual(["thread.session.stop"]);
          // A refused Stop is an error, never a claim that it stopped.
          expect(Exit.isSuccess(stop)).toBe(createdAt === TEST_NOW);
          expect((yield* saved).state).toBe(createdAt === TEST_NOW ? "settled" : "pending");
        }),
      );
    });

  for (const refuses of ["its receiver", "everyone"] as const)
    it.effect(`does not repeat a report refused by ${refuses}`, () => {
      const tried: Array<string> = [];
      const answer = receipts(
        (command) =>
          command.type === "thread.message.user.append" &&
          command.message.text === UNCONFIRMED &&
          (refuses === "everyone" || command.threadId === STANDING),
      );
      const h = harness({
        beforeDispatch: () => noAnswer,
        replayPush: true,
        beforeAppend: (command, appended) => {
          if (command.type === "thread.message.user.append" && command.message.text === UNCONFIRMED)
            tried.push(command.threadId);
          return answer(command, appended);
        },
      });
      return h.run(
        Effect.gen(function* () {
          yield* startStanding;
          yield* finishOther(h);
          yield* TestClock.adjust(Duration.minutes(3));
          yield* poll;
          yield* poll;
          yield* poll;
          expect(tried).toEqual([STANDING, COORDINATOR]);
          expect(reports(h)).toEqual(refuses === "everyone" ? [] : [COORDINATOR]);
          expect(texts(h)).toContainEqual(expect.stringContaining("Plan B wins."));
          expect(yield* saved).toMatchObject({ state: "pending", createAttempted: true });
          expect(yield* saved).not.toHaveProperty("startUnconfirmedAt");
        }),
      );
    });

  it.effect("queues a report for a linked manager once when its notice is refused", () => {
    const h = harness({
      beforeAppend: receipts(
        (command) =>
          command.type === "thread.activity.append" &&
          command.activity.kind === "agent-results.queued",
      ),
    });
    return h.run(
      Effect.gen(function* () {
        const store = yield* RemoteAgentStore;
        const manager = makeRecord({ threadId: "linked-manager", manager: true });
        yield* store.put(manager);
        yield* store.put(
          makeRecord({
            state: "pending",
            creatorThreadId: manager.threadId,
            createAttempted: true,
            firstMessageId: "first",
            startUnconfirmedAt: TEST_NOW,
          }),
        );
        // Busy, so the report waits in its queue.
        h.peer.threads.set(
          manager.threadId,
          makePeerThread(manager.threadId, {
            pinnedAt: TEST_NOW,
            session: { status: "running", activeTurnId: "turn-1" } as never,
          }),
        );
        yield* finishOther(h);
        yield* TestClock.adjust(Duration.minutes(3));
        yield* poll;
        expect(yield* saved).not.toHaveProperty("startUnconfirmedAt");
        expect(texts(h)).toEqual([expect.stringContaining("Plan B wins.")]);
        const queued = Option.getOrThrow(yield* store.get(manager.threadId)).queuedSends;
        expect(queued.map((send) => send.text)).toEqual([UNCONFIRMED]);
      }),
    );
  });

  it.effect("tells the coordinator when the receiver closed between a report and a crash", () => {
    const h = harness({
      beforeDispatch: () => noAnswer,
      replayPush: true,
      beforeAppend: receipts(),
    });
    return h.run(
      Effect.gen(function* () {
        const store = yield* RemoteAgentStore;
        yield* startStanding;
        const before = yield* saved;
        yield* TestClock.adjust(Duration.minutes(3));
        yield* poll;
        for (let crash = 0; crash < 2; crash++) {
          // The server stopped after the report and before it cleared the mark.
          yield* store.put(before);
          closeStanding(h);
          yield* poll;
          expect(reports(h)).toEqual([STANDING, COORDINATOR]);
          expect(yield* saved).not.toHaveProperty("startUnconfirmedAt");
        }
      }),
    );
  });

  it.effect("tries a report again after a temporary failure, without holding up others", () => {
    let failures = 1;
    const h = harness({
      beforeDispatch: () => noAnswer,
      beforeAppend: (command) =>
        command.type === "thread.message.user.append" &&
        command.message.text === UNCONFIRMED &&
        failures-- > 0
          ? Effect.die("database is locked")
          : Effect.void,
    });
    return h.run(
      Effect.gen(function* () {
        yield* startStanding;
        yield* finishOther(h);
        yield* TestClock.adjust(Duration.minutes(3));
        yield* poll;
        expect(texts(h)).toEqual([expect.stringContaining("Plan B wins.")]);
        expect(yield* saved).toHaveProperty("startUnconfirmedAt");
        yield* poll;
        expect(reports(h)).toEqual([STANDING]);
      }),
    );
  });

  it.effect("stops at once when the poll is interrupted during a report", () =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>();
      const h = harness({
        beforeDispatch: () => noAnswer,
        beforeAppend: (command) =>
          command.type === "thread.message.user.append" && command.message.text === UNCONFIRMED
            ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.interrupt))
            : Effect.void,
      });
      yield* h.run(
        Effect.gen(function* () {
          yield* startStanding;
          yield* finishOther(h);
          yield* TestClock.adjust(Duration.minutes(3));
          yield* poll;
          expect(yield* Deferred.isDone(reached)).toBe(true);
          // The pass ended there: nothing after it ran.
          expect(h.pushes()).toEqual([]);
          expect(yield* saved).toHaveProperty("startUnconfirmedAt");
        }),
      );
    }),
  );

  it.effect("covers a machine that stops answering, and its result once it is back", () => {
    const h = harness({ beforeDispatch: () => noAnswer });
    return h.run(
      Effect.gen(function* () {
        yield* Effect.flip(launch);
        yield* TestClock.adjust(Duration.minutes(3));
        h.peer.state.reachable = false;
        yield* poll;
        // The first missed answer proves nothing.
        expect(h.pushes()).toEqual([]);
        yield* TestClock.adjust(Duration.seconds(61));
        yield* poll;
        yield* TestClock.adjust(Duration.minutes(5));
        yield* poll;
        expect(texts(h)).toEqual([UNCONFIRMED]);
        expect((yield* saved).state).toBe("pending");
        h.peer.state.reachable = true;
        arrive(h);
        yield* TestClock.adjust(Duration.minutes(2));
        yield* poll;
        yield* poll;
        expect(texts(h)).toEqual([UNCONFIRMED, expect.stringContaining("Plan B wins.")]);
      }),
    );
  });

  it.effect("gives an unreadable first message five minutes before reporting", () => {
    const h = harness({
      beforeDispatch: (command) => (command.type === "thread.turn.start" ? noAnswer : Effect.void),
    });
    return h.run(
      Effect.gen(function* () {
        yield* Effect.flip(launch);
        arrive(h);
        h.detail.failing = true;
        yield* TestClock.adjust(Duration.minutes(4));
        yield* poll;
        expect(h.pushes()).toEqual([]);
        yield* TestClock.adjust(Duration.minutes(2));
        yield* poll;
        yield* poll;
        expect(texts(h)).toEqual([UNCONFIRMED]);
      }),
    );
  });

  it.effect("leaves entries that were stuck before the update alone", () => {
    const h = harness();
    return h.run(
      Effect.gen(function* () {
        const store = yield* RemoteAgentStore;
        const stuck = { state: "pending", createAttempted: true, firstMessageId: "first" } as const;
        const records = [
          makeRecord({ ...stuck }),
          makeRecord({ ...stuck, threadId: "elsewhere", homeProjectId: "other-project" }),
        ];
        for (const record of records) yield* store.put(record);
        yield* TestClock.adjust(Duration.days(9));
        yield* poll;
        yield* poll;
        expect(h.pushes()).toEqual([]);
        expect(yield* store.list).toEqual(records);
      }),
    );
  });

  for (const accepted of [false, true]) {
    it.effect(`tells a linked manager once, unless the start landed (landed: ${accepted})`, () => {
      const h = harness();
      return h.run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const manager = makeRecord({ threadId: "linked-manager", manager: true });
          yield* store.put(manager);
          yield* store.put(
            makeRecord({
              state: "pending",
              creatorThreadId: manager.threadId,
              createAttempted: true,
              firstMessageId: "first",
              startUnconfirmedAt: TEST_NOW,
            }),
          );
          // Its machine answers, but it is busy, so the report waits in its queue.
          h.peer.threads.set(
            manager.threadId,
            makePeerThread(manager.threadId, {
              pinnedAt: TEST_NOW,
              session: { status: "running", activeTurnId: "turn-1" } as never,
            }),
          );
          yield* TestClock.adjust(Duration.minutes(3));
          const locked = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const holder = yield* withRemoteAgentLock(
            "remote-1",
            Effect.gen(function* () {
              yield* Deferred.succeed(locked, undefined);
              yield* Deferred.await(release);
              if (accepted)
                yield* store.update("remote-1", (current) => ({ ...current, state: "open" }));
            }),
          ).pipe(Effect.forkChild);
          yield* Deferred.await(locked);
          const polling = yield* poll.pipe(Effect.forkChild);
          for (let i = 0; i < 50; i++) yield* Effect.yieldNow;
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(holder);
          yield* Fiber.join(polling);
          if (!accepted) yield* poll;
          expect(h.pushes()).toEqual([]);
          const queued = Option.getOrThrow(yield* store.get(manager.threadId)).queuedSends;
          expect(queued.map((send) => send.text)).toEqual(accepted ? [] : [UNCONFIRMED]);
          if (!accepted) expect(yield* saved).not.toHaveProperty("startUnconfirmedAt");
        }),
      );
    });
  }

  describe("a placed manager whose check times out", () => {
    const manager = makeRecord({ threadId: "linked-manager", manager: true });
    const detail =
      "Could not verify the linked manager on Mac Mini. No answer. Nothing was sent. Try again once that machine answers.";
    const MAY_HAVE_REACHED =
      "Could not verify the linked manager on Mac Mini. No answer. Try again once that machine answers. This launch may already have reached Mac Mini. Check there before launching it again, or the same work may run twice.";
    const input = (automatic: boolean) =>
      launchInput({
        creator: { id: manager.threadId, title: "Manager" },
        ids: agentCreateIds(ThreadId.make(manager.threadId), "launch"),
        automatic,
      });
    const actor = makePeerThread(manager.threadId, {
      pinnedAt: TEST_NOW,
      // Busy, so a report waits in its queue.
      session: { status: "running", activeTurnId: "turn-1" } as never,
    });
    /** Starts as that manager. Check number `failAt` of this start times out. */
    const startAs = (
      request: CreateRemoteInput,
      failAt?: number,
      meanwhile: Effect.Effect<unknown> = Effect.void,
    ) =>
      Effect.gen(function* () {
        const remote = yield* RemoteAgents;
        let checks = 0;
        let counting = false;
        const authority = {
          validate: Effect.gen(function* () {
            if (counting && ++checks === failAt) {
              yield* meanwhile;
              return yield* new AgentsUnavailableError({ detail });
            }
            return {
              machineId: manager.machineId,
              peerProjectId: manager.peerProjectId,
              project: homeProject(),
              environmentId: EnvironmentId.make("home"),
              invocation: null,
              role: "standing" as const,
              caller: { ...actor, projectId: HOME_PROJECT },
              revalidate: Effect.void,
            };
          }),
        };
        return yield* Effect.gen(function* () {
          const reserved = yield* remote.reserve(request);
          counting = true;
          return yield* remote.start(request, reserved.record);
        }).pipe(Effect.provideService(PlacedManagerAuthority, authority));
      });
    const seedManager = (h: ReturnType<typeof harness>) =>
      Effect.gen(function* () {
        yield* (yield* RemoteAgentStore).put(manager);
        h.peer.threads.set(manager.threadId, actor);
      });
    const told = Effect.gen(function* () {
      const store = yield* RemoteAgentStore;
      return Option.getOrThrow(yield* store.get(manager.threadId)).queuedSends.map((s) => s.text);
    });

    for (const [name, automatic, failAt] of [
      ["before the mark", false, 2],
      ["after the mark", false, 3],
      ["after the mark of a bundled create", true, 3],
      ["just before a bundled create is sent", true, 5],
    ] as const) {
      it.effect(`frees a first try: ${name}`, () => {
        const h = harness();
        return h.run(
          Effect.gen(function* () {
            yield* seedManager(h);
            const error = yield* Effect.flip(startAs(input(automatic), failAt));
            expect(error).toMatchObject({ detail });
            expect(h.peer.commands).toEqual([]);
            expect(yield* (yield* RemoteAgents).get("remote-1")).toEqual(Option.none());
            yield* TestClock.adjust(Duration.minutes(10));
            yield* poll;
            expect(yield* told).toEqual([]);
            // The same request, even much later.
            expect((yield* startAs(input(automatic))).state).toBe("open");
            expect(h.peer.commands.map((command) => command.type)).toEqual([
              "thread.create",
              "thread.turn.start",
            ]);
          }),
        );
      });

      for (const [change, fields] of [
        ["Stop", { stoppingAt: TEST_NOW }],
        ["hold", { waitId: "wait-1" }],
        ["handoff", { handoff: { id: "handoff-1" } as never }],
      ] as const)
        it.effect(`keeps a ${change} that lands meanwhile: ${name}`, () => {
          const h = harness();
          return h.run(
            Effect.gen(function* () {
              yield* seedManager(h);
              const store = yield* RemoteAgentStore;
              const land = store.update("remote-1", (current) => ({ ...current, ...fields }));
              yield* Effect.flip(startAs(input(automatic), failAt, land.pipe(Effect.orDie)));
              expect(h.peer.commands).toEqual([]);
              const left = yield* saved;
              expect(left).toMatchObject({ state: "pending", createAttempted: false, ...fields });
              expect(left).not.toHaveProperty("startUnconfirmedAt");
            }),
          );
        });
    }

    for (const [name, landed, failAt] of [
      ["after the mark", false, 3],
      ["just before the first message", true, 4],
    ] as const)
      it.effect(`keeps an earlier attempt when its retry fails ${name}`, () => {
        let answering = false;
        const h = harness({ beforeDispatch: () => (answering ? Effect.void : noAnswer) });
        return h.run(
          Effect.gen(function* () {
            yield* seedManager(h);
            yield* Effect.flip(startAs(input(false)));
            if (landed)
              h.peer.threads.set(
                "remote-1",
                makePeerThread("remote-1", { latestUserMessageAt: null }),
              );
            answering = true;
            const first = yield* saved;
            expect(first.createAttempted).toBe(true);
            yield* TestClock.adjust(Duration.seconds(30));
            const error = yield* Effect.flip(startAs(input(false), failAt));
            expect(error.detail).toBe(MAY_HAVE_REACHED);
            expect(h.peer.commands).toEqual([]);
            expect(yield* saved).toMatchObject(first);
            // Two minutes after the attempt that may have arrived.
            yield* TestClock.adjust(Duration.seconds(91));
            yield* poll;
            yield* poll;
            expect(yield* told).toEqual([UNCONFIRMED]);
          }),
        );
      });

    it.effect("still reports a start whose create was sent before the check failed", () => {
      const h = harness();
      return h.run(
        Effect.gen(function* () {
          yield* seedManager(h);
          const error = yield* Effect.flip(startAs(input(false), 4));
          expect(error.detail).toBe(MAY_HAVE_REACHED);
          expect(h.peer.commands.map((command) => command.type)).toEqual(["thread.create"]);
          h.peer.threads.set("remote-1", makePeerThread("remote-1", { latestUserMessageAt: null }));
          expect((yield* saved).createAttempted).toBe(true);
          yield* TestClock.adjust(Duration.seconds(121));
          yield* poll;
          yield* poll;
          expect(yield* told).toEqual([UNCONFIRMED]);
          expect((yield* startAs(input(false))).state).toBe("open");
          expect(h.peer.commands.map((command) => command.type)).toEqual([
            "thread.create",
            "thread.turn.start",
          ]);
        }),
      );
    });
  });

  for (const ending of ["accepted", "no answer"] as const)
    it.effect(`keeps a retry that starts while an unsent launch expires: ${ending}`, () =>
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>();
        const answer = yield* Deferred.make<void, PeerError>();
        const h = harness({
          beforeDispatch: (command) =>
            command.type === "thread.create"
              ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(answer)))
              : Effect.void,
        });
        yield* h.run(
          Effect.gen(function* () {
            const store = yield* RemoteAgentStore;
            const remote = yield* RemoteAgents;
            const { record } = yield* remote.reserve(launchInput());
            yield* TestClock.adjust(Duration.minutes(3));
            const retry = yield* remote.start(launchInput(), record).pipe(Effect.forkChild);
            yield* Deferred.await(reached);
            const marked = yield* saved;
            // The poll read the registry just before the retry marked it.
            yield* store.put(record);
            const polling = yield* poll.pipe(Effect.forkChild);
            for (let i = 0; i < 50; i++) yield* Effect.yieldNow;
            yield* store.put(marked);
            if (ending === "accepted") yield* Deferred.succeed(answer, undefined);
            else
              yield* Deferred.failSync(
                answer,
                () => new PeerError({ kind: "timeout", detail: "No answer." }),
              );
            expect(Exit.isSuccess(yield* Fiber.await(retry))).toBe(ending === "accepted");
            yield* Fiber.join(polling);
            expect((yield* saved).state).toBe(ending === "accepted" ? "open" : "pending");
            yield* TestClock.adjust(Duration.minutes(3));
            yield* poll;
            expect(texts(h)).toEqual(ending === "accepted" ? [] : [UNCONFIRMED]);
          }),
        );
      }),
    );
});

it.layer(NodeServices.layer)("consumed manager receipts", (it) => {
  for (const mode of ["legacy", "same", "replacement"] as const) {
    it.effect(`reopens an interrupted delivery after queue consumption: ${mode}`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "manager-receipt-" });
        const registry = RemoteAgentStoreLive.pipe(
          Layer.provideMerge(layerConfig),
          Layer.provide(ServerConfig.layerTest(process.cwd(), dir)),
          Layer.fresh,
        );
        let previous: SqlClient.SqlClient | undefined;
        const reopen = <A, E>(
          body: (
            store: RemoteAgentStoreShape,
            h: ReturnType<typeof harness>,
          ) => Effect.Effect<A, E>,
        ) =>
          Effect.gen(function* () {
            const store = yield* RemoteAgentStore;
            const sql = yield* SqlClient.SqlClient;
            expect(sql).not.toBe(previous);
            previous = sql;
            yield* sql`SELECT operation_id FROM project_move_writers LIMIT 0`;
            return yield* body(store, harness({ registry: { store, sql } }));
          }).pipe(Effect.provide(registry));
        const manager = makeRecord({ threadId: "linked-manager", manager: true });
        const assignment = request({ replyTo: manager.threadId });
        const child = makeRecord({ creatorThreadId: manager.threadId, inFlight: assignment });
        const pushId = `cp-push:${child.threadId}:${assignment.messageId}`;
        const delivery = {
          pushId,
          linkedChild: child,
          replyPath: [ThreadId.make(child.threadId)],
          sender: { id: child.threadId, title: child.title },
          text: "Completed assignment.",
          createdAt: TEST_NOW,
        };
        const pending =
          mode === "replacement" ? { ...child, peerCreatedAt: "1970-01-01T00:00:01.000Z" } : child;
        const consumed = yield* reopen((store, h) => {
          const view = makePeerThread(manager.threadId, { pinnedAt: TEST_NOW });
          h.peer.threads.set(view.id, view);
          return h.run(
            Effect.gen(function* () {
              yield* store.put(manager);
              yield* store.put(child);
              const engine = yield* OrchestrationEngineService;
              // Lose the acknowledgement after admission but before the child is cleared.
              const attempt = yield* Effect.forkChild(
                queueManagerResult(
                  store,
                  { ...engine, dispatch: () => Effect.interrupt },
                  manager,
                  delivery,
                ),
              );
              const exit = yield* Fiber.await(attempt);
              expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
              const queued = Option.getOrThrow(yield* store.get(manager.threadId));
              expect(queued.queuedSends).toHaveLength(1);
              const remote = yield* RemoteAgents;
              yield* remote.startQueued(queued, view);
              expect(h.peer.commands.map((command) => command.type)).toEqual(["thread.turn.start"]);
              const drained = Option.getOrThrow(yield* store.get(manager.threadId));
              expect(drained.queuedSends).toEqual([]);
              expect(drained.inFlight?.messageId).toBe(queued.queuedSends[0]?.messageId);
              expect(drained.resultReceipts).toEqual([pushId]);
              if (mode === "legacy") {
                const { resultPlacements: _, ...legacy } = drained;
                yield* store.put(legacy);
                return legacy;
              }
              if (mode === "replacement") yield* store.put(pending);
              return drained;
            }),
          );
        });
        yield* reopen((store, h) => {
          return h.run(
            Effect.gen(function* () {
              const engine = yield* OrchestrationEngineService;
              const saved = Option.getOrThrow(yield* store.get(manager.threadId));
              expect(saved).toEqual(consumed);
              const current = Option.getOrThrow(yield* store.get(child.threadId));
              expect(current).toEqual(pending);
              if (mode === "replacement") {
                expect(yield* queueManagerResult(store, engine, saved, delivery)).toBe(false);
              }
              const accepted = yield* queueManagerResult(store, engine, saved, {
                ...delivery,
                linkedChild: current,
              });
              expect(accepted).toBe(mode === "same");
              expect(h.appended.map((command) => command.commandId)).toEqual(
                mode === "same" ? [pushId] : [],
              );
              expect(h.peer.commands).toEqual([]);
              expect(Option.getOrThrow(yield* store.get(manager.threadId))).toEqual(consumed);
              expect(Option.getOrThrow(yield* store.get(child.threadId))).toEqual(pending);
            }),
          );
        });
      }),
    );
  }
});

const restoreRemoteRecord = Schema.decodeUnknownEffect(RemoteAgentRecord);

describe("restart-split linked results", () => {
  for (const scenario of [
    "exact",
    "missing",
    "wrong turn",
    "forged reply",
    "wrong sender",
    "wrong assignment",
    "hold",
    "stop",
  ] as const) {
    it.effect(scenario, () => {
      const h = harness();
      return h.run(
        Effect.gen(function* () {
          const first = TurnId.make("T1");
          const second = TurnId.make("T2");
          const answers = ["peer:reply:q", "reply:q"].map((suffix, i) => ({
            messageId: "cp-remote-send:remote-1:" + suffix,
            turnId: first,
            sender: "coordinator",
            question: "question" + i,
          }));
          const flight = request({ answeredPeerMessageId: "question1", answers });
          const latestTurn = {
            ...completedTurn(second),
            assistantMessageId: MessageId.make("final"),
          };
          const queuedSends = ["first", "second"].map((text) => ({
            messageId: "cp-remote-send:remote-1:peer:" + text,
            text,
            queuedAt: TEST_NOW,
            replyTo: "coordinator",
          }));
          const rows = [
            {
              id: flight.messageId,
              role: "user",
              text: "assignment",
              source: {
                kind: "agent",
                threadId: scenario === "wrong sender" ? "other" : "coordinator",
              },
            },
            { id: "partial", role: "assistant", text: "working", turnId: first },
            ...answers.map((a) => ({
              id: scenario === "forged reply" ? a.messageId + "fake" : a.messageId,
              role: "user",
              text: "answer",
              source: { kind: "agent", threadId: a.sender, answerTurnId: first },
            })),
            { id: "final", role: "assistant", text: "terminal answer", turnId: second },
          ];
          h.detail.agentTurns = [
            {
              requestId: MessageId.make(
                scenario === "wrong assignment" ? "other" : flight.messageId,
              ),
              turnId: first,
              state: "interrupted",
              ...(scenario === "missing"
                ? {}
                : { resumedTurnId: scenario === "wrong turn" ? TurnId.make("other") : second }),
            },
          ];
          yield* seed(
            h,
            {
              inFlight: flight,
              queuedSends,
              assignment: { requestId: flight.messageId, action: "work", since: TEST_NOW },
              ...(scenario === "hold" ? { waitId: "manual" } : {}),
              ...(scenario === "stop" ? { stoppingAt: TEST_NOW } : {}),
            },
            { latestTurn },
            rows,
          );
          const store = yield* RemoteAgentStore;
          const get = store.get("remote-1").pipe(Effect.map(Option.getOrThrow));
          yield* store.put(yield* restoreRemoteRecord(yield* get));
          const poll = (yield* RemoteAgentBridge).pollOnce;
          yield* poll;
          if (scenario === "stop") {
            expect(h.pushes()).toHaveLength(0);
            expect(h.peer.commands).toHaveLength(0);
            return;
          }
          expect(h.pushes()).toHaveLength(1);
          expect(h.peer.commands).toHaveLength(scenario === "hold" ? 0 : 1);
          const exact = scenario === "exact" || scenario === "hold";
          expect(h.pushes()[0]?.message.text).toContain(
            exact ? "terminal answer" : "result unverified",
          );
          expect((yield* get).assignment?.outcome).toBe(exact ? "completed" : undefined);
          yield* poll;
          yield* poll;
          expect(h.peer.commands).toHaveLength(scenario === "hold" ? 0 : 1);
          if (scenario !== "hold")
            expect((yield* get).inFlight?.messageId).toBe(queuedSends[0]!.messageId);
          expect(h.pushes()).toHaveLength(1);
        }),
      );
    });
  }
});

it.layer(NodeServices.layer)("RemoteAgentBridge saves per check", (it) => {
  const AGENTS = ["remote-1", "remote-2", "remote-3"];
  const at = (minutes: number) => DateTime.formatIso(DateTime.makeUnsafe(minutes * 60_000 + 1_000));

  /** A home with the real registry file. Each `open` is a new server on the same data. */
  const makeHome = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "bridge-saves-" });
    const file = `${dir}/userdata/remote-agents.json`;
    const contents = () => (NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8") : "");
    const registry = RemoteAgentStoreLive.pipe(
      Layer.provideMerge(layerConfig),
      Layer.provide(ServerConfig.layerTest(process.cwd(), dir)),
      Layer.fresh,
    );
    const open = <A, E>(
      body: (home: {
        readonly h: ReturnType<typeof harness>;
        readonly store: RemoteAgentStoreShape;
        readonly get: (id: string) => Effect.Effect<RemoteAgentRecord>;
        readonly poll: Effect.Effect<void>;
        /** One pass, with the agents it wrote to the file and how often it read the list. */
        readonly check: Effect.Effect<{ writes: string[]; lists: number }>;
        /** List reads since the server started or the last check began. */
        readonly lists: () => number;
        /** The next list read fails, as a busy database would. */
        readonly failNextList: () => void;
      }) => Effect.Effect<A, E, RemoteAgentBridge | RemoteAgents>,
      options: HarnessOptions = {},
    ) =>
      Effect.gen(function* () {
        const real = yield* RemoteAgentStore;
        const sql = yield* SqlClient.SqlClient;
        let writes: string[] = [];
        let lists = 0;
        let failList = false;
        const counted = <A, E>(id: string, save: Effect.Effect<A, E>) =>
          Effect.suspend(() => {
            const before = contents();
            return save.pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (contents() !== before) writes.push(id);
                }),
              ),
            );
          });
        const store: RemoteAgentStoreShape = {
          ...real,
          list: Effect.suspend(() => {
            lists++;
            if (failList) {
              failList = false;
              return Effect.fail(new RemoteAgentStoreError({ detail: "database is locked" }));
            }
            return real.list;
          }),
          put: (record) => counted(record.threadId, real.put(record)),
          update: (id, change) => counted(id, real.update(id, change)),
        };
        const h = harness({ ...options, registry: { store, sql } });
        return yield* h.run(
          Effect.gen(function* () {
            const poll = (yield* RemoteAgentBridge).pollOnce;
            return yield* body({
              h,
              store,
              get: (id) => real.get(id).pipe(Effect.map(Option.getOrThrow), Effect.orDie),
              poll,
              lists: () => lists,
              failNextList: () => void (failList = true),
              check: Effect.suspend(() => {
                writes = [];
                lists = 0;
                return poll.pipe(Effect.map(() => ({ writes, lists })));
              }),
            });
          }),
        );
      }).pipe(Effect.provide(registry));
    return { open, contents };
  });

  const seedAgents = (store: RemoteAgentStoreShape, record: Partial<RemoteAgentRecord> = {}) =>
    Effect.forEach(AGENTS, (threadId) =>
      store.put(makeRecord({ threadId, lastPhase: "running", lastActivityAt: at(0), ...record })),
    );
  const showThreads = (
    h: ReturnType<typeof harness>,
    updatedAt: string,
    overrides: Partial<OrchestrationThreadShell> = {},
  ) => {
    for (const id of AGENTS)
      h.peer.threads.set(id, makePeerThread(id, { updatedAt, ...overrides }));
  };
  const observedAt = (updatedAt: string) => ({
    lastPhase: "idle",
    lastActivityAt: updatedAt,
    workspaceObservedFor: updatedAt,
    workspaceRoot: "/work/acme",
  });

  it.effect("writes the file once per changed agent and reads the list once", () =>
    Effect.gen(function* () {
      const home = yield* makeHome;
      yield* home.open(({ h, store, get, check }) =>
        Effect.gen(function* () {
          yield* seedAgents(store);
          showThreads(h, at(1));
          expect(yield* check).toEqual({ writes: AGENTS, lists: 1 });
          for (const id of AGENTS) expect(yield* get(id)).toMatchObject(observedAt(at(1)));
          expect(yield* check).toEqual({ writes: [], lists: 1 });
          h.peer.state.reachable = false;
          expect(yield* check).toEqual({ writes: AGENTS, lists: 1 });
          h.peer.state.reachable = true;
          showThreads(h, at(2));
          yield* TestClock.adjust(Duration.minutes(2));
          // Being back is saved before the workspace is asked for, and then what was seen.
          expect(yield* check).toEqual({ writes: AGENTS.flatMap((id) => [id, id]), lists: 1 });
          for (const id of AGENTS) {
            const agent = yield* get(id);
            expect(agent).toMatchObject(observedAt(at(2)));
            expect(agent.unreachableSince).toBeUndefined();
          }
        }),
      );
    }),
  );

  it.effect("keeps its pace with one list read per pass", () =>
    Effect.gen(function* () {
      const home = yield* makeHome;
      let passes = 0;
      yield* home.open(({ h, store, lists, failNextList }) =>
        Effect.gen(function* () {
          const bridge = yield* RemoteAgentBridge;
          // Second by second, so every pass in between gets its turn.
          const wait = (seconds: number) =>
            Effect.gen(function* () {
              for (let second = 0; second < seconds; second++) {
                yield* TestClock.adjust(Duration.seconds(1));
                for (let i = 0; i < 100; i++) yield* Effect.yieldNow;
              }
            });
          yield* bridge.start();
          // Nothing to watch: 12 to 18 seconds between passes.
          yield* wait(11);
          expect(lists()).toBe(1);
          yield* seedAgents(store);
          showThreads(h, at(1));
          yield* wait(8);
          passes = lists();
          expect(passes).toBeGreaterThan(1);
          // Agents to watch: 2.4 to 3.6 seconds, so up to 4 with this clock.
          yield* wait(36);
          expect(lists() - passes).toBeGreaterThanOrEqual(9);
          expect(lists() - passes).toBeLessThanOrEqual(15);
          // One failed read does not make it forget them.
          passes = lists();
          failNextList();
          yield* wait(8);
          expect(lists() - passes).toBeGreaterThanOrEqual(2);
          yield* Effect.forEach(AGENTS, store.remove);
          yield* wait(4);
          passes = lists();
          yield* wait(7);
          expect(lists()).toBe(passes);
        }).pipe(Effect.scoped),
      );
    }),
  );

  it.effect("reads the list again after the pass changed it, and polls what is left", () =>
    Effect.gen(function* () {
      const home = yield* makeHome;
      yield* home.open(({ h, store, get, check }) =>
        Effect.gen(function* () {
          yield* seedAgents(store);
          showThreads(h, at(1));
          const send = { queuedAt: TEST_NOW, replyTo: COORDINATOR as string };
          yield* store.update("remote-2", (agent) => ({
            ...agent,
            queuedSends: [
              { ...send, messageId: "replaced", text: "Old.", superseded: true },
              { ...send, messageId: "current", text: "New." },
            ],
          }));
          expect((yield* check).lists).toBe(2);
          expect(h.appended.filter((c) => c.type === "thread.activity.append")).toHaveLength(1);
          const starts = () => h.peer.commands.filter((c) => c.type === "thread.turn.start");
          expect(starts().map((c) => c.commandId)).toEqual(["current"]);
          expect((yield* get("remote-2")).queuedSends).toEqual([]);
          expect((yield* check).lists).toBe(1);
          expect(starts()).toHaveLength(1);
        }),
      );
    }),
  );

  it.effect("leaves whole records and sends nothing twice when it stops between two agents", () =>
    Effect.gen(function* () {
      const home = yield* makeHome;
      const reached = yield* Deferred.make<void>();
      const flight = (id: string) => request({ messageId: `cp-agent-message:coordinator:${id}` });
      const prepare = (h: ReturnType<typeof harness>) => {
        showThreads(h, at(1), { latestTurn: completedTurn() });
        for (const id of AGENTS)
          h.peer.details.set(id, {
            messages: [
              { id: flight(id).messageId, role: "user", text: "Go.", streaming: false },
              { id: `${id}-reply`, role: "assistant", text: `Done ${id}.`, streaming: false },
            ] as never,
          });
      };
      const before = yield* home.open(
        ({ h, store, get, poll }) =>
          Effect.gen(function* () {
            for (const threadId of AGENTS)
              yield* store.put(
                makeRecord({ threadId, lastPhase: "running", inFlight: flight(threadId) }),
              );
            prepare(h);
            const untouched = yield* get("remote-2");
            const polling = yield* poll.pipe(Effect.forkChild);
            yield* Deferred.await(reached);
            // The server ends here, while the second agent's workspace is being read.
            yield* Fiber.interrupt(polling);
            return { untouched, pushes: h.pushes() };
          }),
        {
          beforeWorkspace: (id) =>
            id === "remote-2"
              ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.void,
        },
      );
      expect(before.pushes).toHaveLength(1);
      const after = yield* home.open(({ h, get, poll }) =>
        Effect.gen(function* () {
          expect(yield* get("remote-1")).toMatchObject({
            workspaceObservedFor: at(1),
            lastPhase: "completed",
            inFlight: null,
          });
          expect(yield* get("remote-2")).toEqual(before.untouched);
          prepare(h);
          yield* poll;
          yield* poll;
          for (const id of AGENTS)
            expect(yield* get(id)).toMatchObject({
              workspaceObservedFor: at(1),
              lastPhase: "completed",
              inFlight: null,
            });
          return h.pushes();
        }),
      );
      const texts = [...before.pushes, ...after].map((push) => push.message.text);
      expect(texts).toHaveLength(AGENTS.length);
      for (const id of AGENTS)
        expect(texts.filter((text) => text.includes(`Done ${id}.`))).toHaveLength(1);
    }),
  );

  it.effect("handles a machine that drops during the check and one that just returned", () =>
    Effect.gen(function* () {
      const home = yield* makeHome;
      let onWorkspace: (id: string) => Effect.Effect<void, PeerError> = () => Effect.void;
      yield* home.open(
        ({ h, store, get, poll }) =>
          Effect.gen(function* () {
            yield* seedAgents(store);
            showThreads(h, at(1));
            onWorkspace = (id) =>
              Effect.sync(() => {
                if (id === "remote-2") h.peer.state.reachable = false;
              });
            yield* poll;
            expect(yield* get("remote-1")).toMatchObject(observedAt(at(1)));
            for (const id of ["remote-2", "remote-3"]) {
              const agent = yield* get(id);
              // The phase it saw is saved. The missing workspace is asked for again later.
              expect(agent).toMatchObject({ lastPhase: "idle", lastActivityAt: at(1) });
              expect(agent.workspaceObservedFor).toBeUndefined();
              expect(agent.unreachableSince).toBeUndefined();
            }
            yield* poll;
            const since = (yield* get("remote-1")).unreachableSince;
            expect(since).toBeDefined();
            h.peer.state.reachable = true;
            showThreads(h, at(2));
            const duringRead: Array<string | undefined | null> = [];
            onWorkspace = (id) =>
              get(id).pipe(Effect.map((agent) => void duringRead.push(agent.unreachableSince)));
            yield* TestClock.adjust(Duration.minutes(2));
            yield* poll;
            // No agent looks unreachable while its machine is asked something.
            expect(duringRead).toEqual([undefined, undefined, undefined]);
            for (const id of AGENTS) {
              const agent = yield* get(id);
              expect(agent).toMatchObject(observedAt(at(2)));
              expect(agent.unreachableSince).toBeUndefined();
              expect(agent.waitId).toBeFalsy();
            }
            expect(h.peer.commands).toEqual([]);
            expect(h.pushes()).toEqual([]);
          }),
        { beforeWorkspace: (id) => onWorkspace(id) },
      );
    }),
  );

  const queued = {
    messageId: "added",
    text: "Continue.",
    queuedAt: TEST_NOW,
    replyTo: COORDINATOR as string,
  };
  for (const [name, change, expected] of [
    ["held", { waitId: "manual" }, { lastPhase: "idle", waitId: "manual" }],
    ["stopping", { stoppingAt: TEST_NOW }, { lastPhase: "idle", stoppingAt: TEST_NOW }],
    ["settled", { state: "settled", endedAt: TEST_NOW }, { lastPhase: "idle", state: "settled" }],
    ["moved", { machineId: "other" }, { lastPhase: "running", machineId: "other" }],
    ["given a message", { queuedSends: [queued] }, { ...observedAt(at(1)), queuedSends: [queued] }],
  ] as const)
    it.effect(`checks the agent again when it saves: ${name} during the workspace read`, () =>
      Effect.gen(function* () {
        const home = yield* makeHome;
        let during: Effect.Effect<void> = Effect.void;
        yield* home.open(
          ({ h, store, get, poll }) =>
            Effect.gen(function* () {
              yield* store.put(makeRecord({ lastPhase: "running" }));
              h.peer.threads.set("remote-1", makePeerThread("remote-1", { updatedAt: at(1) }));
              during = store
                .update("remote-1", (agent) => ({ ...agent, ...change }) as RemoteAgentRecord)
                .pipe(Effect.orDie, Effect.asVoid);
              yield* poll;
              const agent = yield* get("remote-1");
              expect(agent).toMatchObject(expected);
              if (name !== "given a message") expect(agent.workspaceObservedFor).toBeUndefined();
              expect(h.peer.commands).toEqual([]);
            }),
          { beforeWorkspace: () => Effect.suspend(() => during) },
        );
      }),
    );

  it.effect("asks for a workspace again when the read failed and nothing else changed", () =>
    Effect.gen(function* () {
      const home = yield* makeHome;
      let failures = 1;
      yield* home.open(
        ({ h, store, get, check }) =>
          Effect.gen(function* () {
            // The phase and time are already saved, so only the workspace is missing.
            yield* store.put(makeRecord({ lastPhase: "idle", lastActivityAt: at(1) }));
            h.peer.threads.set("remote-1", makePeerThread("remote-1", { updatedAt: at(1) }));
            expect((yield* check).writes).toEqual([]);
            expect((yield* get("remote-1")).workspaceObservedFor).toBeUndefined();
            expect((yield* check).writes).toEqual(["remote-1"]);
            expect(yield* get("remote-1")).toMatchObject(observedAt(at(1)));
            expect((yield* check).writes).toEqual([]);
          }),
        {
          beforeWorkspace: () =>
            Effect.suspend(() =>
              failures-- > 0
                ? Effect.fail(new PeerError({ kind: "timeout", detail: "No answer in time." }))
                : Effect.void,
            ),
        },
      );
    }),
  );

  const failure = { reason: "The agent's thread is gone.", notice: "n1" };
  for (const [name, record] of [
    ["a result to hand over", { manager: true, queuedSends: [{ ...queued, handover: "stopped" }] }],
    ["a failed message", { queuedSends: [{ ...queued, failure }] }],
    ["a dismissed agent's message", { state: "lost", queuedSends: [queued] }],
  ] as const)
    it.effect(`reads the list again after a pass handled ${name}`, () =>
      Effect.gen(function* () {
        const home = yield* makeHome;
        yield* home.open(({ store, check }) =>
          Effect.gen(function* () {
            yield* store.put(makeRecord(record as Partial<RemoteAgentRecord>));
            expect((yield* check).lists).toBe(2);
          }),
        );
      }),
    );

  it.effect("reads the list again after a manager's Stop was resolved", () =>
    Effect.gen(function* () {
      const home = yield* makeHome;
      yield* home.open(({ h, store, check }) =>
        Effect.gen(function* () {
          yield* store.put(makeRecord({ manager: true, stoppingAt: TEST_NOW }));
          h.peer.threads.set("remote-1", makePeerThread("remote-1", { pinnedAt: TEST_NOW }));
          expect((yield* check).lists).toBe(1);
          yield* store.update("remote-1", (agent) => ({ ...agent, stoppingAt: null }));
          expect((yield* check).lists).toBe(2);
          expect((yield* check).lists).toBe(1);
        }),
      );
    }),
  );

  for (const how of ["settled", "stopped with a request running"] as const)
    for (const when of [
      "during the summary refresh",
      "during the machine's answer",
      "on the machine but not saved yet",
    ] as const)
      it.effect(`does not call an agent lost that is ${how} and archived ${when}`, () =>
        Effect.gen(function* () {
          const home = yield* makeHome;
          const archived = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const unsaved = when === "on the machine but not saved yet";
          let close: Effect.Effect<void> = Effect.void;
          const closeOnce = Effect.suspend(() => {
            const run = close;
            close = Effect.void;
            return run;
          });
          let archive: Effect.Effect<void> = Effect.void;
          yield* home.open(
            ({ h, store, get, poll }) =>
              Effect.gen(function* () {
                const remote = yield* RemoteAgents;
                const stopping = how !== "settled";
                yield* store.put(
                  makeRecord({ lastPhase: "idle", ...(stopping && { inFlight: request() }) }),
                );
                h.peer.threads.set("remote-1", makePeerThread("remote-1"));
                archive = Effect.gen(function* () {
                  h.peer.threads.set("remote-1", makePeerThread("remote-1", { archivedAt: at(1) }));
                  yield* Deferred.succeed(archived, undefined);
                  if (unsaved) yield* Deferred.await(release);
                });
                const record = yield* get("remote-1");
                const closing = yield* Deferred.make<void>();
                const closed = (
                  stopping
                    ? remote.stop(record, { archive: true }).pipe(Effect.asVoid)
                    : remote.settle(record, { archive: true }).pipe(Effect.asVoid)
                ).pipe(
                  Effect.orDie,
                  Effect.andThen(Deferred.succeed(closing, undefined)),
                  Effect.asVoid,
                );
                close = unsaved
                  ? closed.pipe(Effect.forkDetach, Effect.andThen(Deferred.await(archived)))
                  : closed;
                const polling = yield* poll.pipe(Effect.forkChild);
                yield* Deferred.await(archived);
                // The pass gets as far as it can before the close is saved.
                if (unsaved) for (let i = 0; i < 200; i++) yield* Effect.yieldNow;
                yield* Deferred.succeed(release, undefined);
                yield* Fiber.join(polling);
                yield* Deferred.await(closing);
                yield* poll;
                expect(yield* get("remote-1")).toMatchObject({
                  state: "settled",
                  archiveConfirmed: true,
                  lastPhase: "idle",
                  inFlight: null,
                });
                expect(h.pushes()).toEqual([]);
              }),
            {
              beforeDispatch: (command) =>
                command.type === "thread.archive" ? Effect.suspend(() => archive) : Effect.void,
              beforeAppend: (command) =>
                command.type === "project.meta.update" && when !== "during the machine's answer"
                  ? closeOnce
                  : Effect.void,
              ...(when === "during the machine's answer" && { beforeShell: closeOnce }),
            },
          );
        }),
      );

  it.effect("keeps a close that is saved between the check and the lost mark", () =>
    Effect.gen(function* () {
      const home = yield* makeHome;
      let close: Effect.Effect<void> = Effect.void;
      yield* home.open(
        ({ store, get, poll }) =>
          Effect.gen(function* () {
            yield* store.put(makeRecord({ lastPhase: "idle", inFlight: request() }));
            close = store
              .update("remote-1", (agent) => ({ ...agent, state: "settled", endedAt: at(1) }))
              .pipe(Effect.orDie, Effect.asVoid);
            yield* poll;
            expect(yield* get("remote-1")).toMatchObject({ state: "settled", endedAt: at(1) });
          }),
        {
          beforeAppend: (command) =>
            command.type === "thread.message.user.append"
              ? Effect.suspend(() => close)
              : Effect.void,
        },
      );
    }),
  );

  it.effect("queues the notice about a lost worker for its linked manager", () =>
    Effect.gen(function* () {
      const home = yield* makeHome;
      const manager = "linked-manager";
      yield* home.open(({ h, store, get, poll }) =>
        Effect.gen(function* () {
          yield* store.put(makeRecord({ threadId: manager, manager: true }));
          h.peer.threads.set(
            manager,
            makePeerThread(manager, { pinnedAt: TEST_NOW, hasPendingApprovals: true }),
          );
          yield* store.put(
            makeRecord({ creatorThreadId: manager, inFlight: request({ replyTo: manager }) }),
          );
          yield* poll;
          expect(yield* get("remote-1")).toMatchObject({ state: "lost", inFlight: null });
          const sends = (yield* get(manager)).queuedSends;
          expect(sends).toHaveLength(1);
          expect(sends[0]!.text).toContain("is gone from Mac Mini.");
          expect(h.pushes()).toEqual([]);
        }),
      );
    }),
  );
});
