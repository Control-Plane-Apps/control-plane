import {
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  CommandId,
  OrchestrationAgentMessageSource,
  RemoteAgentRecord,
  ProjectId,
  EnvironmentId,
  ThreadId,
  TurnId,
  MessageId,
  type OrchestrationThreadDetailPage,
} from "@cp/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as TestClock from "effect/testing/TestClock";
import * as Schema from "effect/Schema";
import { AgentsUnavailableError } from "../mcp/toolkits/agents/tools.ts";
import { PlacedManagerAuthority } from "../mcp/toolkits/agents/placedManagerAuthority.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { formatPeerMessage } from "../orchestration/agentPeers.ts";
import {
  agentCreateIds,
  agentPeerMessageId,
  assignmentAnswer,
  resumeAssignment,
} from "../orchestration/agentProtocol.ts";
import { linkedCreationTime } from "../orchestration/linkedCreation.ts";
import { canonicalizeClientCommandTimestamps } from "../orchestration/Normalizer.ts";
import { linkTokenSubject } from "./linkToken.ts";
import { PEER_REQUEST_TIMEOUT, PeerError, TURN_DISPATCH_TIMEOUT } from "./AgentMachineClient.ts";
import { withSendDeadline } from "./patientShell.ts";
import { AgentMachines } from "./AgentMachines.ts";
import {
  RemoteAgentError,
  RemoteAgents,
  RemoteAgentsLive,
  type CreateRemoteInput,
} from "./RemoteAgents.ts";
import { RemoteAgentStore } from "./RemoteAgentStore.ts";
import {
  MemoryRemoteAgentStore,
  TEST_NOW,
  makeFakePeer,
  peerProject,
  makePeerThread,
  makeRecord,
  type FakePeerOptions,
} from "./testFixtures.ts";

const encodeQuestionSource = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationAgentMessageSource),
);
const decodeRemoteAgent = Schema.decodeUnknownSync(RemoteAgentRecord);
const ids = agentCreateIds("coordinator", "request-1");

const createInput = (overrides: Partial<CreateRemoteInput> = {}): CreateRemoteInput => ({
  machineId: "mini",
  machineLabel: "Mac Mini",
  peerProjectId: "peer-project",
  home: {
    project: { id: "project-1", title: "Acme", workspaceRoot: "/work/acme" },
    label: "This Mac",
  },
  creator: { id: "coordinator", title: "Acme" },
  ids,
  threadId: "remote-1",
  title: "Pricing",
  message: "Compare plans.",
  runtimeMode: "approval-required",
  baseModel: { instanceId: "codex" as never, model: "gpt-5.4" },
  requestedModel: undefined,
  createdAt: TEST_NOW,
  ...overrides,
});

const finishedTurn = (turnId: string) => ({
  turnId: TurnId.make(turnId),
  state: "completed" as const,
  requestedAt: TEST_NOW,
  startedAt: TEST_NOW,
  completedAt: TEST_NOW,
  assistantMessageId: null,
});
const idleSession = (threadId: string, status: "ready" | "stopped") => ({
  threadId: ThreadId.make(threadId),
  status,
  providerName: "codex",
  runtimeMode: "approval-required" as const,
  activeTurnId: null,
  lastError: null,
  updatedAt: TEST_NOW,
});
/** What the agent's machine reports for a stopped session; 0.0.141 reports nothing. */
const stopEvidence = (state: string) =>
  state === "asleep"
    ? { sessionStop: "idle" as const }
    : state === "stopped"
      ? { sessionStop: "requested" as const }
      : {};

const harness = (
  options?: FakePeerOptions & {
    bare?: boolean;
    afterDispatch?: () => Effect.Effect<void>;
    afterWorkspace?: () => void;
    afterShell?: (machineId: string) => void;
    duringShell?: () => Effect.Effect<unknown, PeerError>;
    coordinator?: () => ThreadId | undefined;
  },
  agentTurns?: OrchestrationThreadDetailPage["agentTurns"],
) => {
  const peer = makeFakePeer(options);
  const layer = RemoteAgentsLive.pipe(
    Layer.provideMerge(SqlitePersistenceMemory),
    Layer.provideMerge(
      options?.bare
        ? Layer.succeed(AgentMachines, {
            ...peer.service,
            dispatch: (...args) =>
              peer.service.dispatch(...args).pipe(
                Effect.tap(() => options.afterDispatch?.() ?? Effect.void),
                Effect.tap(() =>
                  Effect.sync(() => {
                    const [, command, , manager] = args;
                    if (command.type === "thread.create" && manager) {
                      peer.threads.set(
                        command.threadId,
                        makePeerThread(command.threadId, {
                          createdAt: command.createdAt,
                          pinnedAt: command.createdAt,
                        }),
                      );
                    }
                  }),
                ),
              ),
            workspace: (...args) =>
              peer.service
                .workspace(...args)
                .pipe(Effect.tap(() => Effect.sync(() => options.afterWorkspace?.()))),
            shell: (...args) =>
              peer.service.shell(...args).pipe(
                Effect.tap(() => Effect.sync(() => options.afterShell?.(args[0]))),
                Effect.tap(() => options.duringShell?.() ?? Effect.void),
                Effect.map((shell) => ({
                  ...shell,
                  projects: shell.projects.map((project) => {
                    const coordinatorThreadId = options.coordinator?.();
                    return {
                      ...project,
                      assistant: coordinatorThreadId ? { coordinatorThreadId } : null,
                    };
                  }),
                })),
              ),
          })
        : !agentTurns
          ? peer.layer
          : Layer.succeed(AgentMachines, {
              ...peer.service,
              thread: (...args) =>
                peer.service.thread(...args).pipe(
                  Effect.map(
                    Option.map((detail) => ({
                      ...detail,
                      page: {
                        ...(args[4] && !agentTurns.length ? { uncommittedDecision: args[4] } : {}),
                        agentTurns,
                        beforeCursor: null,
                        hasMore: false,
                        snapshotSequence: detail.snapshotSequence,
                      },
                    })),
                  ),
                ),
            }),
    ),
    Layer.provideMerge(MemoryRemoteAgentStore),
  );
  const run = <A, E>(
    effect: Effect.Effect<A, E, RemoteAgents | RemoteAgentStore | SqlClient.SqlClient>,
  ) => effect.pipe(Effect.provide(layer));
  return { peer, run };
};

describe("RemoteAgents.verifyRevision", () => {
  for (const legacy of [false, true]) {
    it.effect(
      `checks the original child creation without changing state (legacy: ${legacy})`,
      () => {
        const otherTime = "1970-01-01T00:00:01.000Z";
        const child = makeRecord(legacy ? {} : { peerCreatedAt: otherTime });
        const requestId = MessageId.make("request");
        const turnId = TurnId.make("turn");
        const binding = {
          peerCreatedAt: child.peerCreatedAt ?? child.createdAt,
          machineId: child.machineId,
          projectId: ProjectId.make(child.peerProjectId),
          recipient: ThreadId.make(child.creatorThreadId),
          requestId,
          turnId,
        };
        const { peer, run } = harness(undefined, [
          { requestId, turnId, state: "completed", verifiedEdit: true },
        ]);
        peer.details.set(child.threadId, {
          messages: [
            {
              id: requestId,
              role: "user",
              text: "Review",
              turnId,
              createdAt: otherTime,
              updatedAt: otherTime,
              streaming: false,
              source: { kind: "agent", threadId: binding.recipient },
            },
          ],
        });
        return run(
          Effect.gen(function* () {
            const remote = yield* RemoteAgents;
            const store = yield* RemoteAgentStore;
            const sql = yield* SqlClient.SqlClient;
            yield* store.put(child);
            const before = yield* sql`SELECT total_changes() AS writes`;
            const verify = (createdAt: string) => {
              peer.threads.set(child.threadId, makePeerThread(child.threadId, { createdAt }));
              return remote.verifyRevision(child, binding);
            };
            expect(yield* verify(legacy ? TEST_NOW : otherTime)).toBe(true);
            const details = peer.details.get(child.threadId);
            peer.details.set(child.threadId, { ...details, settledAt: otherTime });
            expect(yield* verify(legacy ? TEST_NOW : otherTime)).toBe(false);
            peer.details.set(child.threadId, { ...details, settledAt: null });
            expect(yield* verify(legacy ? otherTime : TEST_NOW)).toBe(false);
            const replacement = makeRecord(
              legacy ? { createdAt: otherTime } : { peerCreatedAt: TEST_NOW },
            );
            yield* store.put(replacement);
            expect(yield* remote.verifyRevision(replacement, binding)).toBe(false);
            const { peerCreatedAt: _missing, ...oldProof } = binding;
            expect(yield* remote.verifyRevision(replacement, oldProof)).toBe(false);
            expect(yield* store.list).toEqual([replacement]);
            expect(yield* sql`SELECT total_changes() AS writes`).toEqual(before);
            expect(peer.commands).toEqual([]);
          }),
        );
      },
    );
  }
});

describe("remote revision delivery", () => {
  const later = "1970-01-01T00:00:01.000Z";
  const input = {
    text: "Revise",
    sender: { id: "coordinator", title: "Coordinator" },
    replyTo: "coordinator",
    runtimeMode: "approval-required" as const,
    revisionOf: TurnId.make("edit"),
  };
  const child = makeRecord({ peerCreatedAt: later });
  const live = makePeerThread(child.threadId, { createdAt: later });
  for (const change of ["settled", "peer receipt", "workspace"] as const) {
    it.effect(`refuses a stale revision before changing ${change}`, () => {
      const { peer, run } = harness({
        bare: true,
        afterShell: () => {
          if (change !== "settled")
            peer.threads.set(child.threadId, makePeerThread(child.threadId));
        },
      });
      const record =
        change === "workspace"
          ? {
              ...child,
              resumeCheckpoint: { root: "/work/acme", branch: "feature", commit: "a".repeat(40) },
            }
          : child;
      peer.threads.set(child.threadId, {
        ...live,
        hasPendingApprovals: change === "peer receipt",
        settledAt: change === "settled" ? later : null,
      });
      return run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const remote = yield* RemoteAgents;
          yield* store.put(record);
          yield* Effect.flip(remote.send(record, { ...input, peer: change === "peer receipt" }));
          expect(yield* store.list).toEqual([record]);
          expect(peer.commands).toEqual([]);
        }),
      );
    });
  }

  it.effect("requires the current linked assignment and no hold or outstanding send", () => {
    const requestId = MessageId.make("assignment");
    const turnId = input.revisionOf;
    const binding = {
      peerCreatedAt: later,
      machineId: child.machineId,
      projectId: ProjectId.make(child.peerProjectId),
      recipient: ThreadId.make(child.creatorThreadId),
      requestId,
      turnId,
    };
    const { peer, run } = harness(undefined, [{ requestId, turnId, state: "completed" }]);
    const latestTurn = {
      turnId,
      state: "completed" as const,
      requestedAt: later,
      startedAt: later,
      completedAt: later,
      assistantMessageId: null,
    };
    peer.threads.set(child.threadId, { ...live, latestTurn });
    peer.details.set(child.threadId, {
      messages: [
        {
          id: requestId,
          role: "user",
          text: "Verify",
          turnId,
          createdAt: later,
          updatedAt: later,
          streaming: false,
          source: { kind: "agent", threadId: binding.recipient },
        },
      ],
    });
    return run(
      Effect.gen(function* () {
        const remote = yield* RemoteAgents;
        expect(yield* remote.verifyRevision(child, binding)).toBe(false);
        expect(yield* remote.verifyRevision(child, binding, true)).toBe(true);
        for (const blocked of [
          {
            inFlight: {
              messageId: "unconfirmed",
              replyTo: child.creatorThreadId,
              sentAt: later,
              baselineTurnId: null,
              suppressed: false,
            },
          },
          { stoppingAt: later },
          { waitId: "held" },
          { creatorThreadId: "other" },
        ])
          expect(yield* remote.verifyRevision({ ...child, ...blocked }, binding, true)).toBe(false);
        peer.threads.set(child.threadId, {
          ...live,
          latestTurn: { ...latestTurn, turnId: TurnId.make("newer") },
        });
        expect(yield* remote.verifyRevision(child, binding, true)).toBe(false);
      }),
    );
  });

  const turn = (turnId: string) => ({
    turnId: TurnId.make(turnId),
    state: "completed" as const,
    requestedAt: TEST_NOW,
    startedAt: TEST_NOW,
    completedAt: TEST_NOW,
    assistantMessageId: null,
  });

  for (const kind of ["answer", "continuation"] as const)
    it.effect(`a queued ${kind} never traps the queue after another turn ran`, () => {
      const { peer, run } = harness();
      const moved = { ...live, latestTurn: turn("newer") };
      peer.threads.set(child.threadId, moved);
      const stale = {
        messageId: `cp-remote-send:${child.threadId}:stale`,
        text: kind === "answer" ? assignmentAnswer("Use the corrected total") : resumeAssignment,
        replyTo: child.creatorThreadId,
        queuedAt: TEST_NOW,
        revisionOf: input.revisionOf,
      };
      return run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const remote = yield* RemoteAgents;
          const saved = store.get(child.threadId).pipe(Effect.map(Option.getOrThrow));
          yield* store.put({ ...child, queuedSends: [stale] });
          yield* remote.startQueued(yield* saved, moved);
          expect(peer.commands).toEqual([]);
          yield* remote.startQueued(yield* saved, moved);
          const record = yield* saved;
          if (kind === "continuation") {
            // Repeating finished work is not safe, so its sender is told instead.
            expect(peer.commands).toEqual([]);
            expect(record.queuedSends).toMatchObject([{ superseded: true }]);
            return;
          }
          expect(peer.commands).toMatchObject([{ message: { text: stale.text } }]);
          expect(record.queuedSends).toEqual([]);
        }),
      );
    });

  it.effect("refuses an answer from a manager the worker no longer has", () => {
    const { peer, run } = harness();
    peer.threads.set(child.threadId, { ...live, latestTurn: turn("done") });
    return run(
      Effect.gen(function* () {
        const store = yield* RemoteAgentStore;
        const remote = yield* RemoteAgents;
        yield* store.put({ ...child, creatorThreadId: "replacement" });
        const { revisionOf: _turn, ...rest } = input;
        const error = yield* Effect.flip(
          remote.send(child, { ...rest, text: assignmentAnswer("Use the corrected total") }),
        );
        expect(error).toMatchObject({
          turnRefused: true,
          detail: expect.stringContaining("another manager now"),
        });
        expect(peer.commands).toEqual([]);
      }),
    );
  });

  for (const peerMessage of [true, false])
    it.effect(
      `refuses an answer when the worker is reassigned while its machine is read (peer: ${peerMessage})`,
      () => {
        let reassign: Effect.Effect<unknown> = Effect.void;
        const { peer, run } = harness({ bare: true, duringShell: () => reassign });
        peer.threads.set(child.threadId, { ...live, latestTurn: turn("newer") });
        return run(
          Effect.gen(function* () {
            const store = yield* RemoteAgentStore;
            const remote = yield* RemoteAgents;
            yield* store.put(child);
            reassign = store
              .update(child.threadId, (record) => ({ ...record, creatorThreadId: "replacement" }))
              .pipe(Effect.orDie);
            const { revisionOf: _turn, ...rest } = input;
            const error = yield* Effect.flip(
              remote.send(child, {
                ...rest,
                ...(peerMessage ? { peer: true } : {}),
                text: assignmentAnswer("Use the corrected total"),
              }),
            );
            expect(error.detail).toContain(peerMessage ? "another manager now" : "no longer open");
            expect(peer.commands).toEqual([]);
            expect(Option.getOrThrow(yield* store.get(child.threadId)).queuedSends).toEqual([]);
          }),
        );
      },
    );

  for (const state of ["settled", "open"] as const)
    it.effect(`tells the owner how to wake a settled worker (home record: ${state})`, () => {
      const { peer, run } = harness();
      peer.threads.set(child.threadId, { ...live, settledAt: TEST_NOW });
      return run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const remote = yield* RemoteAgents;
          yield* store.put({ ...child, state });
          const { revisionOf: _turn, ...rest } = input;
          for (const [sender, words] of [
            [child.creatorThreadId, "Send it with cp_thread_send"],
            ["someone-else", "Only its manager can wake it"],
          ] as const) {
            const error = yield* Effect.flip(
              remote.send(child, {
                ...rest,
                peer: true,
                sender: { id: sender, title: "Sender" },
                replyTo: sender,
              }),
            );
            expect(error.detail).toContain(words);
          }
          expect(peer.commands).toEqual([]);
        }),
      );
    });

  for (const change of ["pinned", "promoted"] as const)
    it.effect(`refuses a directly managed worker ${change} after queueing before dispatch`, () => {
      const completed = {
        ...live,
        latestTurn: {
          turnId: input.revisionOf,
          state: "completed" as const,
          requestedAt: TEST_NOW,
          startedAt: TEST_NOW,
          completedAt: TEST_NOW,
          assistantMessageId: null,
        },
      };
      let queued = false;
      let reads = 0;
      const { peer, run } = harness({
        bare: true,
        coordinator: () => (change === "promoted" && reads > 1 ? live.id : undefined),
        afterShell: () => {
          if (queued && ++reads === 1 && change === "pinned")
            peer.threads.set(child.threadId, { ...completed, pinnedAt: later });
        },
      });
      peer.threads.set(child.threadId, completed);
      return run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const remote = yield* RemoteAgents;
          yield* store.put(child);
          yield* remote.send(child, {
            ...input,
            text: "Continue the existing assignment within its original scope.",
          });
          const pending = Option.getOrThrow(yield* store.get(child.threadId));
          queued = true;
          const result = yield* Effect.result(remote.startQueued(pending, completed));
          expect(peer.commands).toEqual([]);
          expect(result._tag).toBe("Failure");
          expect(Option.getOrThrow(yield* store.get(child.threadId))).toEqual(pending);
        }),
      );
    });

  it.effect("delivers a linked continuation once from its existing queue after a wait", () => {
    const { peer, run } = harness();
    const completed = {
      ...live,
      latestTurn: {
        turnId: input.revisionOf,
        state: "completed" as const,
        requestedAt: TEST_NOW,
        startedAt: TEST_NOW,
        completedAt: TEST_NOW,
        assistantMessageId: null,
      },
    };
    peer.threads.set(child.threadId, completed);
    return run(
      Effect.gen(function* () {
        const store = yield* RemoteAgentStore;
        const remote = yield* RemoteAgents;
        const context = {
          criteria: ["review"],
          dependencies: ["build"],
          approvalRefs: ["decision"],
          nextAction: "retry checks",
        };
        const original = {
          ...child,
          firstMessageId: ids.messageId,
          assignment: { version: 3, requestId: ids.messageId, action: "Review", since: TEST_NOW },
        };
        yield* store.put(original);
        const sent = yield* remote.send(original, {
          ...input,
          assignmentContext: context,
          text: "Continue the existing assignment within its original scope.",
        });
        expect(sent.queued).toBe(true);
        const queued = Option.getOrThrow(yield* store.get(child.threadId));
        yield* remote.startQueued(queued, { ...completed, hasPendingUserInput: true });
        expect(peer.commands).toHaveLength(0);
        yield* remote.startQueued(queued, completed);
        yield* remote.startQueued(queued, completed);
        expect(peer.commands).toHaveLength(1);
        const started = Option.getOrThrow(yield* store.get(child.threadId));
        expect(started.inFlight?.messageId).toBe(queued.queuedSends[0]?.messageId);
        expect(started.assignment).toMatchObject({
          version: 4,
          context,
          originalAction: "Review",
          requestId: started.inFlight?.messageId,
        });
        const moved = yield* remote.reassign(started, "replacement", {
          archive: false,
          linked: false,
          coordinatorId: "coordinator",
        });
        expect(moved.assignment).toMatchObject({ version: 5, context, transferred: true });
        expect(moved.firstMessageId).toBe(ids.messageId);
        expect(moved.inFlight).toEqual(started.inFlight);
        const again = yield* remote.reassign(moved, "replacement", {
          archive: false,
          linked: false,
          coordinatorId: "coordinator",
        });
        expect(again.assignment).toEqual(moved.assignment);
      }),
    );
  });

  it.effect("keeps an accepted peer revision queued until the current child is free", () => {
    const { peer, run } = harness();
    peer.threads.set(child.threadId, { ...live, hasPendingUserInput: true });
    return run(
      Effect.gen(function* () {
        const store = yield* RemoteAgentStore;
        const remote = yield* RemoteAgents;
        yield* store.put(child);
        const result = yield* remote.send(child, { ...input, peer: true });
        expect(result.queued).toBe(true);
        const queued = Option.getOrThrow(yield* store.get(child.threadId));
        expect(queued.peerReceipts).toHaveLength(1);
        peer.threads.set(child.threadId, live);
        const settled = { ...live, settledAt: later };
        expect(yield* Effect.flip(remote.startQueued(queued, settled))).toMatchObject({
          final: true,
        });
        expect(peer.commands).toEqual([]);
        expect(Option.getOrThrow(yield* store.get(child.threadId)).queuedSends).toMatchObject([
          { superseded: true, failure: { reason: expect.stringContaining("settled") } },
        ]);
        yield* store.put(queued);
        yield* remote.startQueued(queued, live);
        expect(peer.commands).toHaveLength(1);
        expect(Option.getOrThrow(yield* store.get(child.threadId)).queuedSends).toEqual([]);
      }),
    );
  });

  for (const state of ["lost", "settled"] as const) {
    it.effect(`does not reopen a child marked ${state} during revision dispatch`, () => {
      let finish = Effect.void;
      const { peer, run } = harness({ bare: true, afterDispatch: () => finish });
      peer.threads.set(child.threadId, live);
      return run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const remote = yield* RemoteAgents;
          yield* store.put(child);
          const terminal = { ...child, state, endedAt: later };
          finish = store.put(terminal).pipe(Effect.orDie);
          yield* Effect.result(remote.send(child, input));
          expect(peer.commands).toHaveLength(1);
          expect(yield* store.list).toEqual([terminal]);
        }),
      );
    });
  }

  for (const change of [
    { hasPendingApprovals: true },
    { hasPendingUserInput: true },
    { settledAt: later },
  ]) {
    it.effect(`preserves the queued revision on late ${Object.keys(change)[0]}`, () => {
      let changeOnRead = false;
      const { peer, run } = harness({
        bare: true,
        afterShell: () => {
          if (changeOnRead) peer.threads.set(child.threadId, { ...live, ...change });
        },
      });
      peer.threads.set(child.threadId, { ...live, hasPendingApprovals: true });
      return run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const remote = yield* RemoteAgents;
          yield* store.put(child);
          yield* remote.send(child, input);
          const queued = Option.getOrThrow(yield* store.get(child.threadId));
          peer.threads.set(child.threadId, live);
          changeOnRead = true;
          yield* Effect.result(remote.startQueued(queued, live));
          expect(peer.commands).toEqual([]);
          expect(yield* store.list).toEqual([queued]);
        }),
      );
    });
  }

  for (const legacy of [false, true]) {
    const record = makeRecord(legacy ? {} : { peerCreatedAt: later });
    const original = makePeerThread(record.threadId, { createdAt: legacy ? TEST_NOW : later });
    const replaced = { ...original, createdAt: legacy ? later : TEST_NOW };

    it.effect(
      `refuses a replacement between the initial read and revision dispatch (legacy: ${legacy})`,
      () => {
        const { peer, run } = harness({
          bare: true,
          afterShell: () => {
            peer.threads.set(record.threadId, replaced);
          },
        });
        peer.threads.set(record.threadId, original);
        return run(
          Effect.gen(function* () {
            const store = yield* RemoteAgentStore;
            const remote = yield* RemoteAgents;
            yield* store.put(record);
            yield* Effect.flip(remote.send(record, input));
            expect(peer.commands).toEqual([]);
            expect(yield* store.list).toEqual([record]);
          }),
        );
      },
    );

    for (const replay of [false, true]) {
      it.effect(
        `checks the queued revision before mutation (legacy: ${legacy}, replay: ${replay})`,
        () => {
          let replaceAfterRead = false;
          const { peer, run } = harness({
            bare: true,
            afterShell: () => {
              if (replaceAfterRead) peer.threads.set(record.threadId, replaced);
            },
          });
          peer.threads.set(record.threadId, { ...original, hasPendingApprovals: true });
          return run(
            Effect.gen(function* () {
              const store = yield* RemoteAgentStore;
              const remote = yield* RemoteAgents;
              yield* store.put(record);
              expect(yield* remote.send(record, input)).toEqual({ queued: true });
              const saved = decodeRemoteAgent(Option.getOrThrow(yield* store.get(record.threadId)));
              const queued = replay
                ? {
                    ...saved,
                    queuedSends: saved.queuedSends.map((q) => ({ ...q, baselineTurnId: null })),
                  }
                : saved;
              const refuse = Effect.fnUntraced(function* (
                current: RemoteAgentRecord,
                final = false,
              ) {
                yield* store.put(current);
                const error = yield* Effect.flip(remote.startQueued(current, original));
                expect(error.final ?? false).toBe(final);
                if (final)
                  expect((yield* store.list)[0]?.queuedSends).toMatchObject([{ superseded: true }]);
                else expect(yield* store.list).toEqual([current]);
                expect(peer.commands).toEqual([]);
              });
              peer.threads.set(record.threadId, original);
              replaceAfterRead = true;
              yield* refuse(queued);
              replaceAfterRead = false;
              yield* refuse(queued);
              yield* refuse(
                {
                  ...queued,
                  ...(legacy ? { createdAt: later } : { peerCreatedAt: TEST_NOW }),
                },
                true,
              );
              peer.threads.set(record.threadId, original);
              yield* refuse(
                {
                  ...queued,
                  queuedSends: queued.queuedSends.map(({ revisionPlacement: _old, ...q }) => q),
                },
                true,
              );
              yield* store.put(queued);
              yield* remote.startQueued(queued, original);
              expect(peer.commands).toMatchObject([
                {
                  type: "thread.turn.start",
                  message: { source: { revisionOf: input.revisionOf } },
                },
              ]);
              expect(Option.getOrThrow(yield* store.get(record.threadId)).queuedSends).toEqual([]);
            }),
          );
        },
      );
    }
  }
});

describe("RemoteAgents.reserve and start", () => {
  for (const replaced of [false, true]) {
    it.effect(
      `linked create uses home identity across clock skew (replacement: ${replaced})`,
      () => {
        const received = "2026-12-18T03:25:22.857Z";
        const input = createInput({ createdAt: "2026-12-18T03:25:22.209Z" });
        const principal = {
          method: "bearer-access-token",
          subject: linkTokenSubject("home"),
          scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
        };
        const { peer, run } = harness({
          bare: true,
          afterDispatch: () =>
            Effect.sync(() => {
              const command = peer.commands.at(-1);
              if (command?.type !== "thread.create") return;
              const normalized = canonicalizeClientCommandTimestamps(command, received);
              if (normalized.type !== "thread.create") throw new Error("Expected create");
              expect(normalized.createdAt).toBe(received);
              const createdAt = linkedCreationTime("dispatch", principal, command);
              expect(createdAt).toBe(input.createdAt);
              expect(linkedCreationTime("remoteManagerCreate", principal, command)).toBe(
                input.createdAt,
              );
              for (const other of [
                { ...principal, subject: "desktop" },
                { ...principal, method: "cookie" },
                { ...principal, scopes: [AuthOrchestrationOperateScope] },
              ]) {
                expect(linkedCreationTime("dispatch", other, command)).toBeUndefined();
              }
              expect(
                linkedCreationTime("dispatch", principal, {
                  ...command,
                  commandId: CommandId.make("other"),
                }),
              ).toBeUndefined();
              expect(
                linkedCreationTime("dispatch", principal, { ...command, historyImport: true }),
              ).toBeUndefined();
              expect(linkedCreationTime("handoffDispatch", principal, command)).toBeUndefined();
              peer.threads.set(
                command.threadId,
                makePeerThread(command.threadId, {
                  createdAt: replaced ? received : (createdAt ?? normalized.createdAt),
                }),
              );
            }),
        });
        return run(
          Effect.gen(function* () {
            const remote = yield* RemoteAgents;
            const { record } = yield* remote.reserve(input);
            const start = remote.start(input, record, Effect.void);
            if (replaced) {
              expect((yield* Effect.flip(start)).detail).toContain("original agent placement");
              expect(peer.commands).toHaveLength(1);
            } else {
              expect((yield* start).state).toBe("open");
              expect(peer.commands.map((c) => c.type)).toEqual([
                "thread.create",
                "thread.turn.start",
              ]);
            }
          }),
        );
      },
    );
  }

  it.effect("frees the placement when authority is revoked before anything is sent", () =>
    Effect.gen(function* () {
      const { peer, run } = harness();
      const input = createInput();
      yield* run(
        Effect.gen(function* () {
          const remote = yield* RemoteAgents;
          const store = yield* RemoteAgentStore;
          const { record } = yield* remote.reserve(input);
          const revoked = new RemoteAgentError({ detail: "Caller lost authority" });
          const recheck = Effect.gen(function* () {
            const current = Option.getOrThrow(yield* remote.get(record.threadId));
            if (current.createAttempted) return yield* revoked;
          });
          expect(yield* Effect.flip(remote.start(input, record, recheck))).toBe(revoked);
          expect(peer.commands).toEqual([]);
          expect(yield* store.list).toEqual([]);

          const retry = yield* remote.reserve(input);
          expect(retry).toEqual({ existed: false, record });
          const started = yield* remote.start(input, retry.record, Effect.void);
          expect(started.state).toBe("open");
          expect(peer.commands.map((command) => command.type)).toEqual([
            "thread.create",
            "thread.turn.start",
          ]);
        }),
      );
    }),
  );

  it.effect("leaves no record when the last check refuses and nothing was sent", () => {
    const { peer, run } = harness();
    const input = createInput();
    return run(
      Effect.gen(function* () {
        const remote = yield* RemoteAgents;
        const { record } = yield* remote.reserve(input);
        const refusal = new RemoteAgentError({ detail: "Management changed. Nothing was sent." });
        const recheck = Effect.gen(function* () {
          const current = Option.getOrThrow(yield* remote.get(record.threadId));
          if (current.createAttempted) return yield* refusal;
        });
        expect(yield* Effect.flip(remote.start(input, record, recheck))).toBe(refusal);
        expect(peer.commands).toEqual([]);
        expect(yield* remote.get(record.threadId)).toEqual(Option.none());
        // The same request may be starting again, here or elsewhere.
        expect((yield* Effect.flip(remote.read(record, 1))).detail).toBe(
          "Pricing is no longer being launched on Mac Mini as it was. That launch was given up or placed again, there or on another machine. Check the agent list before launching it again.",
        );
      }),
    );
  });

  for (const automatic of [false, true])
    it.effect(`says a launch may still be starting while it is (bundled: ${automatic})`, () =>
      Effect.gen(function* () {
        const { run } = harness();
        const input = createInput({ automatic });
        yield* run(
          Effect.gen(function* () {
            const remote = yield* RemoteAgents;
            const { record } = yield* remote.reserve(input);
            const current = remote.get(record.threadId).pipe(Effect.map(Option.getOrThrow));
            const said = (seen: RemoteAgentRecord) =>
              remote.read(seen, 1).pipe(
                Effect.flip,
                Effect.orDie,
                Effect.map((error) => error.detail),
              );
            const steps: Array<string> = [];
            const recheck = Effect.gen(function* () {
              const seen = yield* current;
              if (seen.createAttempted === false && steps.length === 0)
                steps.push(yield* said(seen));
              // The reader looked the agent up before the launch was marked.
              if (seen.createAttempted === true && steps.length === 1)
                steps.push(yield* said(record));
            });
            yield* remote.start(input, record, recheck);
            expect(steps).toEqual([
              "Pricing has not started on Mac Mini yet, and may still be starting. Do not launch it again. Read it again in a moment.",
              "Control Plane does not know whether Pricing started. Its thread is not on Mac Mini now. Check Mac Mini before launching it again.",
            ]);
          }),
        );
      }),
    );

  it.effect("reads what a pending launch became while the machine answered", () => {
    const { run } = harness();
    return run(
      Effect.gen(function* () {
        const remote = yield* RemoteAgents;
        const store = yield* RemoteAgentStore;
        const { record } = yield* remote.reserve(createInput());
        const said = (next: Partial<RemoteAgentRecord>) =>
          store.put({ ...record, ...next }).pipe(
            Effect.andThen(Effect.flip(remote.read(record, 1))),
            Effect.map((error) => error.detail),
          );
        expect(yield* said({ state: "open", createAttempted: true })).toBe(
          "Pricing started on Mac Mini while it was being read. Read it again.",
        );
        // Another placement of the same request.
        expect(yield* said({ machineId: "other" })).toContain("Check the agent list");
        expect(yield* said({ state: "settled", endedAt: TEST_NOW })).toBe(
          "Pricing never started on Mac Mini: nothing was sent.",
        );
      }),
    );
  });

  it.effect("keeps the reservation when its thread is already on the other machine", () => {
    const { peer, run } = harness();
    const input = createInput({ automatic: true });
    return run(
      Effect.gen(function* () {
        const remote = yield* RemoteAgents;
        // This home lost its record of an earlier start with the same request.
        const { record } = yield* remote.reserve(input);
        peer.threads.set(record.threadId, makePeerThread(record.threadId));
        expect((yield* Effect.flip(remote.start(input, record))).detail).toBe(
          "The thread of Pricing is already on Mac Mini, but this machine has no record of starting it. Check there before launching it again, or the same work may run twice.",
        );
        expect(peer.commands).toEqual([]);
        // It pins the next try to that machine, so the work cannot start on another one.
        // The launcher has its answer, so there is nothing to report later.
        expect(yield* remote.get(record.threadId)).toEqual(
          Option.some({ ...record, createAttempted: true }),
        );
      }),
    );
  });

  for (const automatic of [false, true])
    it.effect(`keeps a launch that crashed between its mark and its send (${automatic})`, () => {
      const { peer, run } = harness();
      const input = createInput({ automatic });
      return run(
        Effect.gen(function* () {
          const remote = yield* RemoteAgents;
          const store = yield* RemoteAgentStore;
          const { record } = yield* remote.reserve(input);
          let crashed: RemoteAgentRecord | undefined;
          const recheck = Effect.gen(function* () {
            const current = Option.getOrThrow(yield* remote.get(record.threadId));
            if (!current.createAttempted) return;
            crashed = current;
            return yield* new RemoteAgentError({ detail: "Stopped." });
          });
          yield* Effect.flip(remote.start(input, record, recheck));
          // A crash skips the cleanup, so the disk still has the mark.
          yield* store.put(crashed!);
          yield* Effect.flip(remote.start(input, crashed!, recheck));
          expect(yield* remote.get(record.threadId)).toEqual(Option.some(crashed));
          expect(peer.commands).toEqual([]);
        }),
      );
    });

  it.effect("keeps an earlier attempt's marks when a retry is refused before it sends", () => {
    const { peer, run } = harness({ failOn: ["thread.create"] });
    const input = createInput();
    return run(
      Effect.gen(function* () {
        const remote = yield* RemoteAgents;
        const { record } = yield* remote.reserve(input);
        yield* Effect.flip(remote.start(input, record));
        const first = Option.getOrThrow(yield* remote.get(record.threadId));
        expect(first).toMatchObject({ createAttempted: true, startUnconfirmedAt: TEST_NOW });
        expect((yield* Effect.flip(remote.read(first, 1))).detail).toBe(
          "Control Plane does not know whether Pricing started. Its thread is not on Mac Mini now. Check Mac Mini before launching it again.",
        );
        yield* TestClock.adjust("1 minute");
        const recheck = Effect.gen(function* () {
          const current = Option.getOrThrow(yield* remote.get(record.threadId));
          if (current.startUnconfirmedAt !== TEST_NOW)
            return yield* new RemoteAgentError({ detail: "Nothing was sent." });
        });
        yield* Effect.flip(remote.start(input, first, recheck));
        expect(Option.getOrThrow(yield* remote.get(record.threadId))).toEqual(first);
        expect(peer.commands).toEqual([]);
      }),
    );
  });

  it.effect("lets a waiting retry see only what the start before it left", () =>
    Effect.gen(function* () {
      const { peer, run } = harness();
      const input = createInput();
      yield* run(
        Effect.gen(function* () {
          const remote = yield* RemoteAgents;
          const { record } = yield* remote.reserve(input);
          const marked = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const first = yield* remote
            .start(
              input,
              record,
              Effect.gen(function* () {
                const current = Option.getOrThrow(yield* remote.get(record.threadId));
                if (!current.createAttempted) return;
                yield* Deferred.succeed(marked, undefined);
                yield* Deferred.await(release);
                return yield* new RemoteAgentError({ detail: "Nothing was sent." });
              }),
            )
            .pipe(Effect.flip, Effect.forkChild);
          yield* Deferred.await(marked);
          let seen: RemoteAgentRecord | undefined;
          const retry = yield* remote
            .start(
              input,
              record,
              Effect.gen(function* () {
                seen ??= Option.getOrThrow(yield* remote.get(record.threadId));
              }),
            )
            .pipe(Effect.flip, Effect.forkChild);
          for (let i = 0; i < 50; i++) yield* Effect.yieldNow;
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(first);
          // The reservation it waited for is gone, so it sends nothing. The next retry starts.
          expect((yield* Fiber.join(retry)).detail).toContain("no longer available");
          expect(seen).toBeUndefined();
          expect(peer.commands).toEqual([]);
          const again = yield* remote.reserve(input);
          expect((yield* remote.start(input, again.record)).state).toBe("open");
          expect(peer.commands).toHaveLength(2);
          expect(Option.getOrThrow(yield* remote.get(record.threadId))).not.toHaveProperty(
            "startUnconfirmedAt",
          );
        }),
      );
    }),
  );

  for (const manager of [false, true]) {
    it.effect(`refuses stale creation retries under the lock (manager: ${manager})`, () =>
      Effect.gen(function* () {
        const { peer, run } = harness({ bare: true });
        const input = createInput({ manager, home: { ...createInput().home, machineId: "home" } });
        yield* run(
          Effect.gen(function* () {
            const remote = yield* RemoteAgents;
            const store = yield* RemoteAgentStore;
            const { record } = yield* remote.reserve(input);
            yield* store.remove(record.threadId);
            yield* Effect.flip(remote.start(input, record));
            const changes: Partial<RemoteAgentRecord>[] = [
              { manager: !manager },
              { creatorThreadId: "replacement" },
              { homeProjectId: "other" },
              { machineId: "other" },
              { peerProjectId: "other" },
              { createdAt: "other" },
              { peerCreatedAt: "other" },
              { stoppingAt: TEST_NOW },
              { state: "lost" },
              { state: "settled", firstMessageAccepted: true },
              { waitId: "hold" },
            ];
            for (const change of changes) {
              yield* store.put({ ...record, ...change });
              yield* Effect.flip(remote.start(input, record));
            }
            const retry = { ...record, createAttempted: true };
            yield* store.put(retry);
            peer.threads.set(
              record.threadId,
              makePeerThread(record.threadId, { pinnedAt: manager ? null : TEST_NOW }),
            );
            yield* Effect.flip(remote.start(input, retry));
            expect(peer.commands).toEqual([]);
          }),
        );
      }),
    );
  }

  it.effect("leaves a replacement untouched if ownership changes during model resolution", () =>
    Effect.gen(function* () {
      let replace: Effect.Effect<void> = Effect.void;
      const { peer, run } = harness({
        resolveModel: () => replace.pipe(Effect.as(createInput().baseModel)),
      });
      yield* run(
        Effect.gen(function* () {
          const remote = yield* RemoteAgents;
          const store = yield* RemoteAgentStore;
          const input = createInput();
          const { record } = yield* remote.reserve(input);
          const replacement = { ...record, creatorThreadId: "new-owner" };
          replace = store.put(replacement).pipe(Effect.orDie);
          yield* Effect.flip(remote.start(input, record));
          expect(Option.getOrThrow(yield* store.get(record.threadId))).toEqual(replacement);
          expect(peer.commands).toEqual([]);
        }),
      );
    }),
  );

  it.effect("records the explicit role and refuses retries that change it", () =>
    Effect.gen(function* () {
      const { peer, run } = harness({ bare: true });
      const input = createInput({
        manager: true,
        home: { ...createInput().home, machineId: "home" },
      });
      yield* run(
        Effect.gen(function* () {
          const remote = yield* RemoteAgents;
          const { record } = yield* remote.reserve(input);
          expect(record.manager).toBe(true);
          expect((yield* Effect.flip(remote.reserve(createInput()))).detail).toContain("role");
          yield* Effect.flip(remote.start(createInput(), record));
          expect(peer.commands).toEqual([]);
          const started = yield* remote.start(input, record);
          expect(started).toMatchObject({ manager: true, state: "open" });
          expect((yield* Effect.flip(remote.reserve(createInput()))).detail).toContain("role");
          const worker = createInput({ threadId: "plain", title: "manager: only a title" });
          const ordinary = yield* remote.reserve(worker);
          expect(ordinary.record.manager).toBeUndefined();
          yield* Effect.flip(remote.reserve({ ...input, threadId: "plain" }));
        }),
      );
    }),
  );

  it.effect("ships the home's Project context on the first message only", () =>
    Effect.gen(function* () {
      const { peer, run } = harness();
      const input = createInput({
        home: {
          machineId: "home-env",
          project: { id: "project-1", title: "Acme", workspaceRoot: "/work/acme" },
          label: "This Mac",
        },
        projectContext: "<placed_agent>shared rules</placed_agent>",
      });
      yield* run(
        Effect.gen(function* () {
          const remote = yield* RemoteAgents;
          const reserved = yield* remote.reserve(input);
          return yield* remote.start(input, reserved.record);
        }),
      );
      const start = peer.commands.find((command) => command.type === "thread.turn.start");
      expect(start?.type === "thread.turn.start" && start.message.source).toMatchObject({
        kind: "agent",
        placementHome: { machineId: "home-env", projectId: "project-1" },
        placementContext: "<placed_agent>shared rules</placed_agent>",
      });
      // The context rides in the source, never in the visible message text.
      if (start?.type === "thread.turn.start") {
        expect(start.message.text).not.toContain("shared rules");
      }
    }),
  );

  it.effect("creates the peer thread and sends the first message with no creator or replyTo", () =>
    Effect.gen(function* () {
      const { peer, run } = harness();
      const record = yield* run(
        Effect.gen(function* () {
          const remote = yield* RemoteAgents;
          const reserved = yield* remote.reserve(createInput());
          expect(reserved.existed).toBe(false);
          expect(reserved.record.state).toBe("pending");
          return yield* remote.start(createInput(), reserved.record);
        }),
      );

      expect(peer.commands.map((command) => command.type)).toEqual([
        "thread.create",
        "thread.turn.start",
      ]);
      const [create, start] = peer.commands;
      expect(create).toMatchObject({
        commandId: ids.createCommandId,
        threadId: "remote-1",
        projectId: "peer-project",
        title: "Pricing",
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
      });
      expect(create).not.toHaveProperty("createdByThreadId");
      expect(start?.type === "thread.turn.start" && start.message.source).toEqual({
        kind: "agent",
        threadId: "coordinator",
        threadTitle: "Acme",
      });
      if (start?.type === "thread.turn.start") {
        expect(start.message.messageId).toBe(ids.messageId);
        expect(start.message.text).toContain("You are running on Mac Mini");
        expect(start.message.text).toContain("Compare plans.");
        expect(start.runtimeMode).toBe("approval-required");
      }
      expect(record.state).toBe("open");
      expect(record.inFlight).toMatchObject({
        messageId: ids.messageId,
        replyTo: "coordinator",
        baselineTurnId: null,
        suppressed: false,
      });
    }),
  );

  it.effect("creates with the provider instance and model resolved by the destination", () =>
    Effect.gen(function* () {
      const { peer, run } = harness({
        projectRequiredModel: true,
        resolveModel: () =>
          Effect.succeed({ instanceId: "destination-provider" as never, model: "canonical-slug" }),
      });
      yield* run(
        Effect.gen(function* () {
          const remote = yield* RemoteAgents;
          const reserved = yield* remote.reserve(createInput({ requestedModel: "gpt-5.4-mini" }));
          yield* remote.start(createInput({ requestedModel: "gpt-5.4-mini" }), reserved.record);
        }),
      );
      expect(peer.commands[1]).toMatchObject({
        message: { source: { requiredModel: "gpt-5.4-mini" } },
      });
      expect(peer.commands[0]).toMatchObject({
        modelSelection: { instanceId: "destination-provider", model: "canonical-slug" },
      });
    }),
  );

  it.effect("refuses a required model before creating a worker on an older peer", () =>
    Effect.gen(function* () {
      const { peer, run } = harness();
      const input = createInput({ requestedModel: "required" });
      yield* run(
        Effect.gen(function* () {
          const remote = yield* RemoteAgents;
          const { record } = yield* remote.reserve(input);
          const failure = yield* Effect.flip(remote.start(input, record));
          expect(failure.detail).toContain("verify required model required");
          expect(peer.commands).toEqual([]);
        }),
      );
    }),
  );

  it.effect(
    "recovers a lost dispatch reply after restart once, only with the original model requirement",
    () =>
      Effect.gen(function* () {
        const input = createInput({ requestedModel: "required" });
        const first = harness({ projectRequiredModel: true, failOn: ["thread.turn.start"] });
        const pending = yield* first.run(
          Effect.gen(function* () {
            const remote = yield* RemoteAgents;
            const { record } = yield* remote.reserve(input);
            yield* Effect.flip(remote.start(input, record));
            return Option.getOrThrow(yield* remote.get(input.threadId));
          }),
        );
        const { peer, run } = harness({ projectRequiredModel: true });
        peer.threads.set(input.threadId, makePeerThread(input.threadId));
        yield* run(
          Effect.gen(function* () {
            const store = yield* RemoteAgentStore;
            const remote = yield* RemoteAgents;
            yield* store.put(decodeRemoteAgent(pending));
            const observe = (requiredModel: string) => {
              peer.details.set(input.threadId, {
                messages: [
                  {
                    id: MessageId.make(ids.messageId),
                    role: "user",
                    text: input.message,
                    turnId: null,
                    createdAt: TEST_NOW,
                    updatedAt: TEST_NOW,
                    streaming: false,
                    source: {
                      kind: "agent",
                      threadId: ThreadId.make(input.creator.id),
                      requiredModel,
                    },
                  },
                ],
              });
              return remote.recoverStart(pending, ids.messageId);
            };
            expect(yield* observe("wrong")).toBeNull();
            expect(yield* observe("required")).toMatchObject({
              firstMessageAccepted: true,
              inFlight: { messageId: ids.messageId },
            });
            expect(yield* observe("required")).toBeNull();
            expect(peer.commands).toEqual([]);
          }),
        );
      }),
  );

  it.effect("keeps legacy pending placements pinned across a failed preflight", () =>
    Effect.gen(function* () {
      const { peer, run } = harness();
      yield* run(
        Effect.gen(function* () {
          const remote = yield* RemoteAgents;
          const store = yield* RemoteAgentStore;
          const { record } = yield* remote.reserve(createInput());
          expect(record.createAttempted).toBe(false);
          const { createAttempted: _marker, ...legacy } = record;
          yield* store.put(legacy);
          peer.state.reachable = false;
          const failure = yield* Effect.flip(remote.start(createInput(), legacy));
          expect(failure.stage).toBe("start");
          expect(Option.getOrThrow(yield* store.get(record.threadId))).toEqual(legacy);
        }),
      );
    }),
  );

  it.effect("keeps the original placement when create acknowledgement is ambiguous", () =>
    Effect.gen(function* () {
      const { peer, run } = harness({ failOn: ["thread.create"] });
      const outcome = yield* run(
        Effect.gen(function* () {
          const remote = yield* RemoteAgents;
          const store = yield* RemoteAgentStore;
          const reserved = yield* remote.reserve(createInput());
          const failure = yield* Effect.flip(remote.start(createInput(), reserved.record));
          return { failure, left: yield* store.list };
        }),
      );
      expect(outcome.failure.stage).toBe("start");
      expect(outcome.left).toMatchObject([{ machineId: "mini", createAttempted: true }]);
      expect(peer.commands).toEqual([]);
    }),
  );

  it.effect(
    "keeps the record pending when only the first message failed, and a retry finishes it",
    () =>
      Effect.gen(function* () {
        const estimate = { workload: "review", bytes: 2048, millicores: 500 };
        const { peer, run } = harness({ failOn: ["thread.turn.start"] });
        const result = yield* run(
          Effect.gen(function* () {
            const remote = yield* RemoteAgents;
            const store = yield* RemoteAgentStore;
            const reserved = yield* remote.reserve(createInput({ estimate }));
            const failure = yield* Effect.flip(
              remote.start(createInput({ estimate }), reserved.record),
            );
            const pending = yield* store.get("remote-1");
            return { failure, pending };
          }),
        );
        expect(result.failure.stage).toBe("start");
        expect(Option.getOrThrow(result.pending).state).toBe("pending");

        // The same ids on a healthy peer: reserve finds the record, start sends again.
        const retry = harness();
        const finished = yield* retry.run(
          Effect.gen(function* () {
            const remote = yield* RemoteAgents;
            const store = yield* RemoteAgentStore;
            yield* store.put(Option.getOrThrow(result.pending));
            // Estimates never decide capacity, so a different one is not a conflict.
            const changed = yield* remote.reserve(
              createInput({ estimate: { ...estimate, bytes: 1 } }),
            );
            expect(changed.existed).toBe(true);
            const again = yield* remote.reserve(createInput());
            expect(again.record.estimate).toEqual(estimate);
            expect(again.existed).toBe(true);
            return yield* remote.start(createInput(), again.record);
          }),
        );
        expect(finished.state).toBe("open");
        expect(peer.commands.map((command) => command.type)).toEqual(["thread.create"]);
      }),
  );

  it.effect(
    "returns an open record with a request in flight as it is (a retry after a landed start)",
    () =>
      Effect.gen(function* () {
        const { peer, run } = harness();
        const record = makeRecord({
          state: "open",
          inFlight: {
            messageId: "cp-agent-message:x",
            replyTo: "coordinator",
            sentAt: TEST_NOW,
            baselineTurnId: null,
            suppressed: false,
          },
        });
        const result = yield* run(
          Effect.gen(function* () {
            const remote = yield* RemoteAgents;
            yield* (yield* RemoteAgentStore).put(record);
            peer.threads.set(record.threadId, makePeerThread(record.threadId));
            return yield* remote.start(createInput(), record);
          }),
        );
        expect(result).toEqual(record);
        expect(peer.commands).toEqual([]);
      }),
  );
});

describe("RemoteAgents.find, list", () => {
  it.effect("finds by id in any Project and by title only in the given Project", () =>
    Effect.gen(function* () {
      const { run } = harness();
      const found = yield* run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const remote = yield* RemoteAgents;
          yield* store.put(makeRecord({ threadId: "a", title: "Pricing" }));
          yield* store.put(
            makeRecord({ threadId: "b", title: "Pricing", homeProjectId: "project-2" }),
          );
          return {
            byId: yield* remote.find({ projectId: "project-1", ref: "b" }),
            byTitle: yield* remote.find({ projectId: "project-1", ref: " pricing " }),
          };
        }),
      );
      expect(found.byId.map((record) => record.threadId)).toEqual(["b"]);
      expect(found.byTitle.map((record) => record.threadId)).toEqual(["a"]);
    }),
  );

  it.effect("a send to a silent machine answers its tool within half a minute", () =>
    Effect.gen(function* () {
      let shells = 0;
      let started = 0;
      // Each check takes as long as it may and gets no answer, until the machine is only slow.
      const { peer, run } = harness({
        bare: true,
        duringShell: () =>
          Effect.gen(function* () {
            shells++;
            const silent = (yield* Clock.currentTimeMillis) - started < 15_000;
            yield* Effect.sleep(PEER_REQUEST_TIMEOUT);
            if (silent) return yield* new PeerError({ kind: "timeout", detail: "No answer." });
          }),
        afterDispatch: () => Effect.sleep(TURN_DISPATCH_TIMEOUT),
      });
      const error = yield* run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const remote = yield* RemoteAgents;
          const record = makeRecord({ lastPhase: "idle" });
          yield* store.put(record);
          peer.threads.set(record.threadId, makePeerThread(record.threadId));
          const send = remote.send(record, {
            text: "Check the total",
            sender: { id: record.creatorThreadId, title: "Acme" },
            replyTo: record.creatorThreadId,
            runtimeMode: "full-access",
          });
          started = yield* Clock.currentTimeMillis;
          const fiber = yield* Effect.forkChild(withSendDeadline(send).pipe(Effect.flip));
          const clock = yield* Effect.forkChild(
            TestClock.adjust("1 second").pipe(Effect.andThen(Effect.yieldNow), Effect.forever),
          );
          const failed = yield* Fiber.join(fiber).pipe(Effect.ensuring(Fiber.interrupt(clock)));
          expect((yield* Clock.currentTimeMillis) - started).toBeLessThanOrEqual(30_000);
          return failed;
        }),
      );
      expect(shells).toBeGreaterThan(1);
      expect(peer.commands).toEqual([]);
      expect(error).toMatchObject({ turnRefused: true });
    }),
  );

  it.effect("keeps the observed phase during the first minute of a missed bridge poll", () =>
    Effect.gen(function* () {
      const { peer, run } = harness();
      peer.state.reachable = false;
      yield* run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const remote = yield* RemoteAgents;
          const unreachableSince = DateTime.formatIso(yield* DateTime.now);
          yield* store.put(makeRecord({ lastPhase: "running", unreachableSince }));
          yield* TestClock.adjust("59 seconds");
          expect((yield* remote.list("project-1"))[0]?.phase).toBe("running");
          yield* TestClock.adjust("1 second");
          expect((yield* remote.list("project-1"))[0]?.phase).toBe("stale");
          peer.state.reachable = true;
          expect((yield* remote.list("project-1"))[0]?.phase).toBe("running");
        }),
      );
    }),
  );

  it.effect("lists an open agent as stale while its machine is unreachable", () =>
    Effect.gen(function* () {
      const { peer, run } = harness();
      peer.state.reachable = false;
      const listed = yield* run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const remote = yield* RemoteAgents;
          yield* store.put(makeRecord({ threadId: "a", lastPhase: "running" }));
          yield* store.put(makeRecord({ threadId: "b", state: "settled", lastPhase: "completed" }));
          return yield* remote.list("project-1");
        }),
      );
      expect(listed.map((entry) => [entry.record.threadId, entry.phase])).toEqual([
        ["a", "stale"],
        ["b", "completed"],
      ]);
    }),
  );
});

describe("RemoteAgents.read", () => {
  it.effect("reports a collected refusal only for the matching latest request", () =>
    Effect.gen(function* () {
      const { peer, run } = harness();
      peer.threads.set("remote-1", makePeerThread("remote-1"));
      peer.details.set("remote-1", {
        messages: [{ id: "m1", role: "user", text: "Work", streaming: false }] as never,
      });
      yield* run(
        Effect.gen(function* () {
          const remote = yield* RemoteAgents;
          for (const id of ["m1", "old"]) {
            const read = yield* remote.read(makeRecord({ failedStartRequestId: id }), 1);
            expect(read.turns[0]?.state).toBe(id === "m1" ? "failed" : "queued");
            expect(read.phase).toBe(id === "m1" ? "failed" : "idle");
          }
        }),
      );
    }),
  );
  it.effect("maps the peer's messages to requests and results", () =>
    Effect.gen(function* () {
      const { peer, run } = harness();
      peer.threads.set(
        "remote-1",
        makePeerThread("remote-1", {
          latestTurn: {
            turnId: "turn-1" as never,
            state: "completed",
            requestedAt: TEST_NOW,
            startedAt: TEST_NOW,
            completedAt: TEST_NOW,
            assistantMessageId: null,
          },
        }),
      );
      peer.details.set("remote-1", {
        messages: [
          { id: "m1", role: "user", text: "Compare plans.", streaming: false },
          { id: "m2", role: "assistant", text: "Plan B wins.", streaming: false },
        ] as never,
      });
      const read = yield* run(
        Effect.gen(function* () {
          const remote = yield* RemoteAgents;
          return yield* remote.read(makeRecord(), 1);
        }),
      );
      expect(read.turns).toEqual([
        { state: "completed", request: "Compare plans.", result: "Plan B wins." },
      ]);
      expect(read.phase).toBe("completed");
    }),
  );

  it.effect("says so when the peer thread is gone", () =>
    Effect.gen(function* () {
      const { run } = harness();
      const failure = yield* run(
        Effect.gen(function* () {
          const remote = yield* RemoteAgents;
          return yield* Effect.flip(remote.read(makeRecord(), 1));
        }),
      );
      expect(failure.detail).toContain("no longer on Mac Mini");
    }),
  );

  it.effect("names the machine when it cannot be reached", () =>
    Effect.gen(function* () {
      const { peer, run } = harness();
      peer.state.reachable = false;
      const failure = yield* run(
        Effect.gen(function* () {
          const remote = yield* RemoteAgents;
          return yield* Effect.flip(remote.read(makeRecord(), 1));
        }),
      );
      expect(failure.detail).toContain("Could not reach Mac Mini");
    }),
  );
});

describe("RemoteAgents.stop", () => {
  const inFlight = {
    messageId: "m",
    replyTo: "coordinator",
    sentAt: TEST_NOW,
    baselineTurnId: null,
    suppressed: false,
  };

  it.effect("suppresses the result first, interrupts a working agent, and stops its session", () =>
    Effect.gen(function* () {
      const { peer, run } = harness();
      const outcome = yield* run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const remote = yield* RemoteAgents;
          yield* store.put(
            makeRecord({
              inFlight,
              queuedSends: [
                { messageId: "q", text: "later", replyTo: "coordinator", queuedAt: TEST_NOW },
              ],
            }),
          );
          const stopped = yield* remote.stop(
            makeRecord({
              inFlight,
              queuedSends: [
                { messageId: "q", text: "later", replyTo: "coordinator", queuedAt: TEST_NOW },
              ],
            }),
            { archive: false },
          );
          return { stopped, record: Option.getOrThrow(yield* store.get("remote-1")) };
        }),
      );
      expect(outcome.stopped).toEqual({ stopped: true, archived: false });
      expect(peer.commands.map((command) => command.type)).toEqual([
        "thread.turn.interrupt",
        "thread.session.stop",
      ]);
      expect(outcome.record.inFlight).toBeNull();
      // It never starts, and stays only until its sender was told.
      expect(outcome.record.queuedSends).toMatchObject([
        {
          messageId: "q",
          superseded: true,
          failure: { reason: expect.stringContaining("stopped") },
        },
      ]);
    }),
  );

  it.effect("retains the queue and baseline until stop is acknowledged", () =>
    Effect.gen(function* () {
      const { run } = harness({ failOn: ["thread.session.stop"] });
      yield* run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const remote = yield* RemoteAgents;
          const record = makeRecord({
            inFlight,
            queuedSends: [
              { messageId: "q", text: "later", replyTo: "manager", queuedAt: TEST_NOW },
            ],
          });
          yield* store.put(record);
          yield* Effect.flip(remote.stop(record, { archive: false }));
          const saved = Option.getOrThrow(yield* store.get(record.threadId));
          expect(saved.queuedSends).toEqual(record.queuedSends);
          expect(saved.inFlight).toEqual(inFlight);
          expect(saved.stoppingAt).toBeTruthy();
          let checks = 0;
          const authorize = Effect.suspend(() =>
            ++checks === 1
              ? Effect.void
              : Effect.fail(new RemoteAgentError({ detail: "transferred" })),
          );
          yield* Effect.flip(remote.stop(saved, { archive: false, authorize }));
          expect(Option.getOrThrow(yield* store.get(record.threadId))).toEqual(saved);
        }),
      );
    }),
  );

  it.effect("does not interrupt an idle agent, and reports nothing was stopped", () =>
    Effect.gen(function* () {
      const { peer, run } = harness();
      const stopped = yield* run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const remote = yield* RemoteAgents;
          yield* store.put(makeRecord());
          return yield* remote.stop(makeRecord(), { archive: false });
        }),
      );
      expect(stopped.stopped).toBe(false);
      expect(peer.commands.map((command) => command.type)).toEqual(["thread.session.stop"]);
    }),
  );

  it.effect("reconciles a lost archive response after restart without restarting the queue", () =>
    Effect.gen(function* () {
      const peer = makeFakePeer();
      const record = makeRecord({
        creatorThreadId: "manager",
        inFlight,
        queuedSends: [{ messageId: "held", text: "later", replyTo: "manager", queuedAt: TEST_NOW }],
      });
      peer.threads.set(record.threadId, makePeerThread(record.threadId));
      const options = { archive: true, oneOffOnly: true };
      let accepted: string | undefined;
      const restart = () =>
        RemoteAgentsLive.pipe(
          Layer.provideMerge(SqlitePersistenceMemory),
          Layer.provideMerge(MemoryRemoteAgentStore),
          Layer.provideMerge(
            Layer.succeed(AgentMachines, {
              ...peer.service,
              dispatch: (machine, command) =>
                Effect.gen(function* () {
                  yield* peer.service.dispatch(machine, command);
                  if (command.type !== "thread.archive") return;
                  if (command.archiveReceiptOnly && command.commandId === accepted) return;
                  accepted = command.commandId;
                  peer.threads.delete(record.threadId);
                  return yield* new PeerError({ kind: "timeout", detail: "Lost archive response" });
                }),
            }),
          ),
        );
      const persisted = yield* Effect.gen(function* () {
        const store = yield* RemoteAgentStore;
        const remote = yield* RemoteAgents;
        yield* store.put(record);
        yield* Effect.flip(remote.stop(record, options));
        return Option.getOrThrow(yield* store.get(record.threadId));
      }).pipe(Effect.provide(restart()));
      expect(persisted.stoppingAt).toBeTruthy();
      expect(persisted.queuedSends).toEqual(record.queuedSends);
      expect(accepted).toBe(`cp-remote-archive:${record.threadId}:${persisted.stoppingAt}`);
      yield* Effect.gen(function* () {
        const store = yield* RemoteAgentStore;
        const remote = yield* RemoteAgents;
        yield* store.put(persisted);
        yield* Effect.flip(remote.stop({ ...persisted, creatorThreadId: "other" }, options));
        expect(yield* remote.stop(persisted, options)).toEqual({ stopped: true, archived: true });
        expect(Option.getOrThrow(yield* store.get(record.threadId))).toMatchObject({
          state: "settled",
          stoppingAt: null,
          inFlight: null,
          queuedSends: [
            {
              messageId: "held",
              superseded: true,
              failure: { reason: expect.stringContaining("stopped") },
            },
          ],
        });
        expect(peer.commands.map((c) => c.type)).toEqual([
          "thread.turn.interrupt",
          "thread.session.stop",
          "thread.archive",
          "thread.archive",
        ]);
        expect(peer.commands.at(-1)).toMatchObject({
          archiveReceiptOnly: true,
          commandId: accepted,
        });
      }).pipe(Effect.provide(restart()));
    }),
  );

  it.effect("archives on request and settles the record", () =>
    Effect.gen(function* () {
      const { peer, run } = harness();
      const record = yield* run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const remote = yield* RemoteAgents;
          yield* store.put(makeRecord());
          yield* remote.stop(makeRecord(), { archive: true });
          return Option.getOrThrow(yield* store.get("remote-1"));
        }),
      );
      expect(peer.commands.map((command) => command.type)).toEqual([
        "thread.session.stop",
        "thread.archive",
      ]);
      expect(record.state).toBe("settled");
      expect(record.endedAt).not.toBeNull();
    }),
  );
});

describe("placed manager follow-ups", () => {
  const owner = makeRecord({
    threadId: "manager",
    creatorThreadId: "peer-coordinator",
    manager: true,
    machineId: "owner-machine",
  });
  const placement = {
    createdAt: owner.createdAt,
    peerCreatedAt: owner.createdAt,
    machineId: owner.machineId,
    peerProjectId: owner.peerProjectId,
  };
  const child = makeRecord({ creatorThreadId: owner.threadId, creatorPlacement: placement });
  const input = {
    text: "Follow up",
    sender: { id: owner.threadId, title: "Manager" },
    replyTo: owner.threadId,
    runtimeMode: child.runtimeMode,
    managedOneOff: true,
  };
  const view = makePeerThread(child.threadId);
  const actor = makePeerThread(owner.threadId, { pinnedAt: TEST_NOW });

  const asManager = <A, E, R>(
    operation: Effect.Effect<A, E, R>,
    before: Effect.Effect<void> = Effect.void,
    claimed = false,
  ) =>
    operation.pipe(
      Effect.provideService(PlacedManagerAuthority, {
        claimed,
        validate: before.pipe(
          Effect.as({
            machineId: owner.machineId,
            peerProjectId: owner.peerProjectId,
            project: { ...peerProject, id: ProjectId.make(owner.homeProjectId) },
            environmentId: EnvironmentId.make("home"),
            invocation: null,
            role: "standing" as const,
            caller: { ...actor, projectId: ProjectId.make(owner.homeProjectId) },
            revalidate: Effect.void,
          }),
        ),
      }),
    );

  for (const state of ["awake", "asleep", "stopped", "unknown"] as const) {
    it.effect(`a placed manager answers its linked worker's finished report (${state})`, () =>
      Effect.gen(function* () {
        const { peer, run } = harness({ bare: true });
        peer.threads.set(owner.threadId, actor);
        peer.threads.set(child.threadId, {
          ...view,
          latestTurn: finishedTurn("done"),
          session: idleSession(child.threadId, state === "awake" ? "ready" : "stopped"),
          ...stopEvidence(state),
        });
        yield* run(
          Effect.gen(function* () {
            const remote = yield* RemoteAgents;
            const store = yield* RemoteAgentStore;
            yield* store.put(owner);
            yield* store.put(child);
            const result = yield* Effect.result(
              asManager(
                remote.send(child, {
                  ...input,
                  text: assignmentAnswer("Use the corrected total"),
                  revisionOf: TurnId.make("done"),
                  receiptId: "cp-push:remote-1:assignment",
                }),
              ),
            );
            if (state === "awake" || state === "asleep") {
              expect(result).toMatchObject({ _tag: "Success", success: { queued: false } });
              expect(peer.commands).toHaveLength(1);
              return;
            }
            expect(peer.commands).toEqual([]);
            expect(result).toMatchObject({
              _tag: "Failure",
              failure: {
                turnRefused: true,
                detail: expect.stringMatching(
                  state === "stopped" ? /was stopped/ : /Update Control Plane on Mac Mini/,
                ),
              },
            });
          }),
        );
      }),
    );
  }

  for (const state of ["asleep", "busy", "stopped", "unknown"] as const) {
    it.effect(`an answer without a current revision respects a Stop (${state})`, () =>
      Effect.gen(function* () {
        const { peer, run } = harness({ bare: true });
        peer.threads.set(child.threadId, {
          ...view,
          latestTurn: finishedTurn("later"),
          session: idleSession(child.threadId, "stopped"),
          ...stopEvidence(state),
        });
        yield* run(
          Effect.gen(function* () {
            const remote = yield* RemoteAgents;
            const store = yield* RemoteAgentStore;
            const inFlight = {
              messageId: "later",
              replyTo: owner.threadId,
              sentAt: TEST_NOW,
              baselineTurnId: "done",
              suppressed: false,
            };
            yield* store.put(state === "busy" ? { ...child, inFlight } : child);
            if (state === "busy")
              peer.threads.set(child.threadId, { ...view, latestTurn: finishedTurn("done") });
            const result = yield* Effect.result(
              remote.send(child, {
                text: assignmentAnswer("Use the corrected total"),
                sender: input.sender,
                replyTo: owner.threadId,
                runtimeMode: child.runtimeMode,
                receiptId: "report",
              }),
            );
            const queued = Option.getOrThrow(yield* store.get(child.threadId)).queuedSends;
            expect(peer.commands).toHaveLength(state === "asleep" ? 1 : 0);
            expect(queued).toHaveLength(state === "busy" ? 1 : 0);
            expect(result).toMatchObject(
              state === "asleep" || state === "busy"
                ? { _tag: "Success", success: { queued: state === "busy" } }
                : { _tag: "Failure", failure: { turnRefused: true } },
            );
            if (state !== "busy") return;
            // A Stop or settle that lands while the answer waits keeps it waiting.
            yield* store.update(child.threadId, (record) => ({ ...record, inFlight: null }));
            const idle = Option.getOrThrow(yield* store.get(child.threadId));
            const done = { ...view, latestTurn: finishedTurn("later") };
            for (const halted of [
              {
                ...done,
                session: idleSession(child.threadId, "stopped"),
                ...stopEvidence("stopped"),
              },
              { ...done, settledAt: TEST_NOW },
            ])
              yield* remote.startQueued(idle, halted);
            expect(peer.commands).toEqual([]);
            yield* remote.startQueued(idle, done);
            expect(peer.commands).toHaveLength(1);
          }),
        );
      }),
    );
  }

  // The home's own check has passed by now, so these are refused by the linked path itself.
  const unconfirmed = { ...owner, unreachableSince: TEST_NOW, lastPhase: "stale" as const };
  const met: ReadonlyArray<readonly [string, boolean, Partial<RemoteAgentRecord> | null]> = [
    ["new work", true, {}],
    ["any other message", false, {}],
    ["a Stop", true, { stoppingAt: TEST_NOW }],
    [
      "a Stop that is not confirmed",
      true,
      {
        inFlight: {
          messageId: "later",
          replyTo: "peer-coordinator",
          sentAt: TEST_NOW,
          baselineTurnId: null,
          suppressed: true,
        },
      },
    ],
    ["a hold", true, { waitId: "hold" }],
    ["a hold kept by a move", true, { preservedMoveWaitId: "hold" }],
    [
      "a handoff",
      true,
      {
        handoff: {
          waitId: "move",
          destinationId: "office",
          projectId: "peer-project",
          sourceRoot: "/work/acme",
          targetRoot: "/office/acme",
          branch: "main",
          commit: "c".repeat(40),
          digest: "d",
          createdAt: TEST_NOW,
        },
      },
    ],
    ["a lost record", true, { state: "lost" }],
    ["an ended record", true, { endedAt: TEST_NOW }],
    ["a removed record", true, null],
  ];
  for (const [state, claimed, change] of met)
    it.effect(`an unconfirmed manager's send to its linked worker meets ${state}`, () =>
      Effect.gen(function* () {
        const { peer, run } = harness({ bare: true });
        peer.threads.set(owner.threadId, actor);
        peer.threads.set(child.threadId, view);
        yield* run(
          Effect.gen(function* () {
            const remote = yield* RemoteAgents;
            const store = yield* RemoteAgentStore;
            yield* store.put(unconfirmed);
            yield* store.put(child);
            const during = (
              change === null
                ? store.remove(owner.threadId)
                : store.put({ ...unconfirmed, ...change })
            ).pipe(Effect.asVoid, Effect.orDie);
            const result = yield* Effect.result(
              asManager(remote.send(child, input), during, claimed),
            );
            const sent = state === "new work";
            expect(result._tag).toBe(sent ? "Success" : "Failure");
            expect(peer.commands).toHaveLength(sent ? 1 : 0);
          }),
        );
      }),
    );

  it.effect("a home check that times out keeps its reason and sends nothing", () =>
    Effect.gen(function* () {
      const { peer, run } = harness({ bare: true });
      peer.threads.set(owner.threadId, actor);
      peer.threads.set(child.threadId, view);
      yield* run(
        Effect.gen(function* () {
          const remote = yield* RemoteAgents;
          const store = yield* RemoteAgentStore;
          yield* store.put(owner);
          yield* store.put(child);
          const error = yield* remote.send(child, input).pipe(
            Effect.provideService(PlacedManagerAuthority, {
              validate: Effect.fail(new AgentsUnavailableError({ detail: "Mac Mini timed out." })),
            }),
            Effect.flip,
          );
          expect(error).toMatchObject({ detail: "Mac Mini timed out.", turnRefused: true });
          expect(peer.commands).toEqual([]);
        }),
      );
    }),
  );

  it.effect(
    "persists the original creator placement only on an authenticated first reservation",
    () =>
      harness().run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const remote = yield* RemoteAgents;
          const manager = {
            ...owner,
            createdAt: "1969-12-31T23:59:59.000Z",
            peerCreatedAt: TEST_NOW,
          };
          yield* store.put(manager);
          const request = createInput({ creator: input.sender });
          const { record } = yield* asManager(remote.reserve(request));
          const saved = Option.getOrThrow(yield* store.get(record.threadId));
          expect(decodeRemoteAgent(saved).creatorPlacement).toEqual({
            ...placement,
            createdAt: manager.createdAt,
          });
          expect(yield* asManager(remote.reserve(request))).toEqual({ record, existed: true });
          yield* Effect.flip(remote.reserve(request));
          for (const change of [
            { createdAt: TEST_NOW },
            { peerCreatedAt: "other" },
            { machineId: "other" },
            { peerProjectId: "other" },
            { stoppingAt: TEST_NOW },
            { waitId: "hold" },
            { preservedMoveWaitId: "hold" },
            { unreachableSince: TEST_NOW },
          ]) {
            yield* store.put({ ...manager, ...change });
            yield* Effect.flip(asManager(remote.reserve(request)));
            yield* Effect.flip(asManager(remote.start(request, record)));
          }
          expect(Option.getOrThrow(yield* store.get(record.threadId))).toEqual(saved);

          yield* store.put(manager);
          const held = { ...saved, waitId: "held" };
          yield* Effect.flip(
            asManager(remote.reserve(request), store.put(held).pipe(Effect.orDie)),
          );
          expect(Option.getOrThrow(yield* store.get(record.threadId))).toEqual(held);
        }),
      ),
  );

  it.effect("never adopts a local namesake or an older unbound worker on retry", () =>
    harness().run(
      Effect.gen(function* () {
        const store = yield* RemoteAgentStore;
        const remote = yield* RemoteAgents;
        yield* store.put(owner);
        const request = createInput({ creator: input.sender });
        const { record } = yield* remote.reserve(request);
        expect(record.creatorPlacement).toBeUndefined();
        yield* Effect.flip(asManager(remote.reserve(request)));
        yield* Effect.flip(asManager(remote.start(request, record)));
        expect(Option.getOrThrow(yield* store.get(record.threadId))).toEqual(record);
      }),
    ),
  );

  it.effect(
    "refuses a changed or held creator during initial authorization without writing a child",
    () =>
      harness().run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const remote = yield* RemoteAgents;
          const request = createInput({ creator: input.sender });
          for (const change of [
            { createdAt: "replacement", peerCreatedAt: TEST_NOW },
            { waitId: "hold" },
          ]) {
            yield* store.put(owner);
            yield* Effect.flip(
              asManager(
                remote.reserve(request),
                store.put({ ...owner, ...change }).pipe(Effect.orDie),
              ),
            );
            expect(Option.isNone(yield* store.get(request.threadId))).toBe(true);
          }
        }),
      ),
  );

  for (const change of ["pinned", "replaced"] as const) {
    it.effect(
      `refuses the first turn if the new child was ${change} during the workspace probe`,
      () =>
        Effect.gen(function* () {
          const { peer, run } = harness({
            bare: true,
            afterWorkspace: () => {
              peer.threads.set(
                child.threadId,
                makePeerThread(
                  child.threadId,
                  change === "pinned"
                    ? { pinnedAt: TEST_NOW }
                    : { createdAt: "2026-01-01T00:00:00.000Z" },
                ),
              );
            },
          });
          peer.threads.set(owner.threadId, actor);
          yield* run(
            Effect.gen(function* () {
              const store = yield* RemoteAgentStore;
              const remote = yield* RemoteAgents;
              yield* store.put(owner);
              const request = createInput({
                creator: input.sender,
                ids: agentCreateIds(owner.threadId, "child"),
              });
              const { record } = yield* asManager(remote.reserve(request));
              expect(record.createAttempted).toBe(false);
              yield* Effect.flip(asManager(remote.start(request, record)));
              expect(peer.commands.map((c) => c.type)).toEqual(["thread.create"]);
              expect(Option.getOrThrow(yield* store.get(child.threadId))).toMatchObject({
                state: "pending",
                createAttempted: true,
                inFlight: null,
              });
            }),
          );
        }),
    );
  }

  for (const retry of [false, true]) {
    it.effect(
      `refuses a queued turn when the manager loses its pin during the child read (retry: ${retry})`,
      () =>
        Effect.gen(function* () {
          let replay = false;
          const { peer, run } = harness({
            bare: true,
            afterShell: (machineId) => {
              if (replay && machineId === child.machineId)
                peer.threads.set(owner.threadId, { ...actor, pinnedAt: null });
            },
          });
          peer.threads.set(owner.threadId, actor);
          peer.threads.set(child.threadId, { ...view, hasPendingApprovals: true });
          yield* run(
            Effect.gen(function* () {
              const store = yield* RemoteAgentStore;
              const remote = yield* RemoteAgents;
              yield* store.put(owner);
              yield* store.put(child);
              expect(yield* asManager(remote.send(child, input))).toEqual({ queued: true });
              const saved = Option.getOrThrow(yield* store.get(child.threadId));
              const queued = retry
                ? {
                    ...saved,
                    queuedSends: saved.queuedSends.map((entry) => ({
                      ...entry,
                      baselineTurnId: null,
                    })),
                  }
                : saved;
              yield* store.put(queued);
              peer.threads.set(child.threadId, view);
              replay = true;
              yield* Effect.flip(remote.startQueued(queued, view));
              expect(peer.commands).toEqual([]);
              const current = Option.getOrThrow(yield* store.get(child.threadId));
              expect(current.inFlight).toBeNull();
              expect(current.queuedSends[0]?.messageId).toBe(queued.queuedSends[0]?.messageId);
            }),
          );
        }),
    );
  }

  for (const stage of ["model", "marked", "created", "retry"] as const) {
    it.effect(`rejects a manager replaced during child creation at ${stage}`, () =>
      Effect.gen(function* () {
        let replace: Effect.Effect<void> = Effect.void;
        const { peer, run } = harness({
          bare: true,
          resolveModel: () => replace.pipe(Effect.as(createInput().baseModel)),
        });
        peer.threads.set(owner.threadId, actor);
        yield* run(
          Effect.gen(function* () {
            const store = yield* RemoteAgentStore;
            const remote = yield* RemoteAgents;
            yield* store.put(owner);
            const request = createInput({
              creator: input.sender,
              ids: agentCreateIds(owner.threadId, "child"),
            });
            const { record } = yield* asManager(remote.reserve(request));
            const swap = store
              .put({ ...owner, createdAt: "2026-01-01T00:00:00.000Z", peerCreatedAt: TEST_NOW })
              .pipe(Effect.orDie);
            if (stage === "model") replace = swap;
            if (stage === "retry") {
              yield* store.put(child);
              peer.threads.set(child.threadId, view);
            }
            const onCheck = Effect.gen(function* () {
              const current = Option.getOrThrow(
                yield* store.get(record.threadId).pipe(Effect.orDie),
              );
              if (
                stage === "retry" ||
                (stage === "marked" && current.createAttempted) ||
                (stage === "created" && peer.commands.length > 0)
              )
                yield* swap;
            });
            yield* Effect.flip(asManager(remote.start(request, record), onCheck));
            expect(peer.commands.map((c) => c.type)).toEqual(
              stage === "created" ? ["thread.create"] : [],
            );
          }),
        );
      }),
    );
  }

  it.effect("keeps a valid placed creator and refuses an immediate send after a manager swap", () =>
    Effect.gen(function* () {
      const { peer, run } = harness({ bare: true });
      peer.threads.set(owner.threadId, actor);
      yield* run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const remote = yield* RemoteAgents;
          yield* store.put(owner);
          const request = createInput({
            creator: input.sender,
            ids: agentCreateIds(owner.threadId, "child"),
          });
          const { record } = yield* asManager(remote.reserve(request));
          yield* Effect.flip(remote.start(request, record));
          const active = yield* asManager(remote.start(request, record));
          expect(active.state).toBe("open");
          yield* asManager(remote.start(request, active));
          yield* store.put(child);
          yield* Effect.flip(remote.send(child, input));
          const swap = store
            .put({ ...owner, createdAt: "replacement", peerCreatedAt: TEST_NOW })
            .pipe(Effect.orDie);
          yield* Effect.flip(asManager(remote.send(child, input), swap));
          expect(peer.commands.map((c) => c.type)).toEqual(["thread.create", "thread.turn.start"]);
        }),
      );
    }),
  );

  it.effect(
    "rejects replaced, stopped or pinned children and revoked managers before sending",
    () =>
      Effect.gen(function* () {
        const { peer, run } = harness({ bare: true });
        peer.threads.set(owner.threadId, actor);
        peer.threads.set(child.threadId, view);
        yield* run(
          Effect.gen(function* () {
            const remote = yield* RemoteAgents;
            const store = yield* RemoteAgentStore;
            yield* store.put(owner);
            const changes: Partial<RemoteAgentRecord>[] = [
              { creatorThreadId: "other" },
              { homeProjectId: "other" },
              { manager: true },
              { machineId: "other" },
              { peerProjectId: "other" },
              { peerCreatedAt: "other" },
              { stoppingAt: TEST_NOW },
              { state: "lost" },
            ];
            for (const change of changes) {
              yield* store.put({ ...child, ...change });
              yield* Effect.flip(asManager(remote.send(child, input)));
            }
            yield* store.put(child);
            for (const changed of [
              { pinnedAt: TEST_NOW },
              { createdAt: "2026-01-01T00:00:00.000Z" },
              { archivedAt: TEST_NOW },
            ]) {
              peer.threads.set(child.threadId, { ...view, ...changed });
              yield* Effect.flip(asManager(remote.send(child, input)));
            }
            peer.threads.set(child.threadId, view);
            yield* store.put({ ...owner, manager: false });
            yield* Effect.flip(asManager(remote.send(child, input)));
            expect(peer.commands).toEqual([]);
            yield* store.put(owner);
            expect(yield* asManager(remote.send(child, input))).toEqual({ queued: false });
            expect(peer.commands).toHaveLength(1);
          }),
        );
      }),
  );

  for (const answer of [true, false])
    it.effect(
      `a queued ${answer ? "answer" : "message"} waits until its manager is confirmed, then runs once`,
      () =>
        Effect.gen(function* () {
          const { peer, run } = harness({ bare: true });
          peer.threads.set(owner.threadId, actor);
          peer.threads.set(child.threadId, { ...view, hasPendingApprovals: true });
          yield* run(
            Effect.gen(function* () {
              const remote = yield* RemoteAgents;
              const store = yield* RemoteAgentStore;
              const saved = store.get(child.threadId).pipe(Effect.map(Option.getOrThrow));
              yield* store.put(owner);
              yield* store.put(child);
              const text = answer ? assignmentAnswer("Use the corrected total") : input.text;
              for (const message of [text, "Then check the sources"])
                yield* asManager(remote.send(yield* saved, { ...input, text: message }));
              const { queuedSends } = yield* saved;
              expect(queuedSends).toHaveLength(2);
              // The agent is free, but nobody has confirmed the manager since an outage.
              peer.threads.set(child.threadId, view);
              yield* store.put(unconfirmed);
              for (let i = 0; i < 3; i++)
                yield* Effect.flip(remote.startQueued(yield* saved, view));
              expect(peer.commands).toEqual([]);
              expect((yield* saved).queuedSends).toEqual(queuedSends);
              yield* store.put(owner);
              yield* remote.startQueued(yield* saved, view);
              yield* remote.startQueued(yield* saved, view);
              expect(peer.commands).toHaveLength(1);
              expect(peer.commands[0]).toMatchObject({
                message: { messageId: queuedSends[0]!.messageId },
              });
              expect((yield* saved).queuedSends).toEqual(queuedSends.slice(1));
            }),
          );
        }),
    );

  it.effect("binds FIFO delivery to the original live child and manager across queue reloads", () =>
    Effect.gen(function* () {
      const { peer, run } = harness({ bare: true });
      peer.threads.set(owner.threadId, actor);
      peer.threads.set(child.threadId, { ...view, hasPendingApprovals: true });
      yield* run(
        Effect.gen(function* () {
          const remote = yield* RemoteAgents;
          const store = yield* RemoteAgentStore;
          yield* store.put(owner);
          yield* store.put(child);
          expect(yield* asManager(remote.send(child, input))).toEqual({ queued: true });
          const queued = Option.getOrThrow(yield* store.get(child.threadId));
          expect(queued.queuedSends[0]).toMatchObject({
            managedOneOff: true,
            managedManagerCreatedAt: owner.createdAt,
            managedManagerPeerCreatedAt: owner.createdAt,
            managedManagerMachineId: owner.machineId,
            managedManagerPeerProjectId: owner.peerProjectId,
            managedMachineId: child.machineId,
            managedPeerProjectId: child.peerProjectId,
            managedPeerCreatedAt: child.createdAt,
          });
          const missing = {
            ...queued,
            queuedSends: queued.queuedSends.map(
              ({ managedManagerCreatedAt: _created, ...entry }) => entry,
            ),
          };
          yield* store.put(missing);
          yield* Effect.flip(remote.startQueued(missing, view));
          yield* store.remove(owner.threadId);
          yield* store.put(queued);
          yield* Effect.flip(remote.startQueued(queued, view));
          for (const change of [
            { createdAt: "replacement", peerCreatedAt: TEST_NOW },
            { peerCreatedAt: "replacement" },
            { machineId: "replacement" },
            { peerProjectId: "replacement" },
          ]) {
            yield* store.put({ ...owner, ...change });
            yield* store.put(queued);
            yield* Effect.flip(remote.startQueued(queued, view));
          }
          yield* store.put(owner);
          peer.threads.set(child.threadId, { ...view, pinnedAt: TEST_NOW });
          yield* store.put(queued);
          yield* Effect.flip(remote.startQueued(queued, view));
          peer.threads.set(child.threadId, view);
          peer.threads.set(owner.threadId, { ...actor, pinnedAt: null });
          yield* store.put(queued);
          yield* Effect.flip(remote.startQueued(queued, view));
          peer.threads.set(owner.threadId, actor);
          yield* store.put({ ...owner, stoppingAt: TEST_NOW });
          yield* store.put(queued);
          yield* Effect.flip(remote.startQueued(queued, view));
          yield* store.put(owner);
          for (const change of [
            { machineId: "replacement" },
            { peerProjectId: "other" },
            { peerCreatedAt: "other" },
            { creatorThreadId: "other" },
            { manager: true },
          ]) {
            const replaced = { ...queued, ...change };
            yield* store.put(replaced);
            yield* Effect.flip(remote.startQueued(replaced, view));
          }
          const malformed = {
            ...queued,
            queuedSends: queued.queuedSends.map((entry) => ({
              ...entry,
              managedMachineId: "unrelated",
            })),
          };
          yield* store.put(malformed);
          yield* Effect.flip(remote.startQueued(malformed, view));
          yield* store.put(child);
          yield* Effect.flip(asManager(remote.send(queued, input)));
          yield* remote.startQueued(queued, view);
          expect(peer.commands).toEqual([]);
          yield* store.put(queued);
          yield* remote.startQueued(queued, view);
          expect(peer.commands).toHaveLength(1);
          expect(Option.getOrThrow(yield* store.get(child.threadId)).queuedSends).toEqual([]);
        }),
      );
    }),
  );
});

describe("RemoteAgents.send and startQueued", () => {
  const sender = { id: "coordinator", title: "Acme" };

  it.effect(
    "starts a turn on an idle agent, recording the turn before the send as the baseline",
    () =>
      Effect.gen(function* () {
        const { peer, run } = harness();
        peer.threads.set(
          "remote-1",
          makePeerThread("remote-1", {
            latestTurn: {
              turnId: "turn-1" as never,
              state: "completed",
              requestedAt: TEST_NOW,
              startedAt: TEST_NOW,
              completedAt: TEST_NOW,
              assistantMessageId: null,
            },
          }),
        );
        const outcome = yield* run(
          Effect.gen(function* () {
            const store = yield* RemoteAgentStore;
            const remote = yield* RemoteAgents;
            yield* store.put(makeRecord({ state: "settled", endedAt: TEST_NOW }));
            const sent = yield* remote.send(makeRecord(), {
              text: "Also compare annual pricing.",
              sender,
              replyTo: "coordinator",
              runtimeMode: "approval-required",
            });
            return { sent, record: Option.getOrThrow(yield* store.get("remote-1")) };
          }),
        );
        expect(outcome.sent).toEqual({ queued: false });
        expect(peer.commands.map((command) => command.type)).toEqual(["thread.turn.start"]);
        const start = peer.commands[0];
        expect(start?.type === "thread.turn.start" && start.message.messageId).toMatch(
          /^cp-remote-send:remote-1:/,
        );
        expect(outcome.record.state).toBe("open");
        expect(outcome.record.inFlight?.baselineTurnId).toBe("turn-1");
      }),
  );

  it.effect(
    "keeps the home limits across in-flight and queued sends and respects legacy workers",
    () =>
      Effect.gen(function* () {
        for (const supported of [true, false]) {
          const { peer, run } = harness({ projectPeerMessageLimits: supported });
          peer.threads.set("remote-1", makePeerThread("remote-1"));
          yield* run(
            Effect.gen(function* () {
              const store = yield* RemoteAgentStore;
              const remote = yield* RemoteAgents;
              const record = makeRecord();
              yield* store.put(record);
              const peerMessageLimits = { total: 40, perSender: 12 };
              const send = (text: string) =>
                remote.send(record, {
                  text,
                  sender,
                  peer: true,
                  peerMessageLimits,
                  replyTo: null,
                  runtimeMode: "approval-required",
                });
              for (let i = 0; i < (supported ? 12 : 4); i++) yield* send(String(i));
              expect((yield* send("1")).duplicate).toBe(true);
              expect((yield* Effect.flip(send("next"))).detail).toContain(
                supported ? "12 per sender" : "Update Control Plane",
              );
              const stored = Option.getOrThrow(yield* store.get(record.threadId));
              expect(stored.queuedSends).toHaveLength(supported ? 11 : 3);
              if (supported) {
                expect(peer.commands[0]).toMatchObject({ remotePeerLimits: peerMessageLimits });
                expect(stored.queuedSends[0]?.peerMessageLimits).toEqual(peerMessageLimits);
              }
            }),
          );
        }
      }),
  );
  it.effect("counts queued messages at the advertised total and rechecks downgraded workers", () =>
    Effect.gen(function* () {
      for (const total of [100, 1000]) {
        const { peer, run } = harness({
          projectPeerMessageLimits: true,
          ...(total === 1000 ? { projectPeerMessageMaxTotal: total } : {}),
        });
        const view = makePeerThread("remote-1");
        peer.threads.set("remote-1", view);
        yield* run(
          Effect.gen(function* () {
            const store = yield* RemoteAgentStore;
            const remote = yield* RemoteAgents;
            const record = makeRecord({
              peerReceipts: Array.from({ length: total - 2 }, (_, index) => ({
                messageId: String(index),
                senderThreadId: "other-" + Math.floor(index / 100),
                text: String(index),
              })),
            });
            yield* store.put(record);
            const send = (text: string) =>
              remote.send(record, {
                text,
                sender,
                peer: true,
                peerMessageLimits: { total: 1000, perSender: 100 },
                replyTo: null,
                runtimeMode: "approval-required",
              });
            yield* send("first");
            const queued = yield* send("last");
            expect(queued.queued).toBe(true);
            expect(yield* send("last")).toMatchObject({
              duplicate: true,
              queued: true,
              messageId: queued.messageId,
            });
            const error = yield* Effect.flip(send("overflow"));
            expect(error.detail).toContain(`(${total} total)`);
            expect(error.detail.includes("Update Control Plane")).toBe(total === 100);
            const saved = Option.getOrThrow(yield* store.get(record.threadId));
            expect(saved.peerReceipts).toHaveLength(total);
            expect(saved.queuedSends).toHaveLength(1);
            expect(saved.queuedSends[0]?.peerMessageLimits).toEqual({ total, perSender: 100 });
            expect(peer.commands[0]).toMatchObject({ remotePeerLimits: { total, perSender: 100 } });
            const idle = { ...saved, inFlight: null };
            yield* store.put(idle);
            yield* remote.startQueued(idle, view, { projectPeerMessageLimits: true });
            expect(peer.commands[1]).toMatchObject({
              remotePeerLimits: { total: 100, perSender: 100 },
            });
          }),
        );
      }
    }),
  );

  it.effect("deduplicates linked deliveries across a retry and enforces the sender budget", () =>
    Effect.gen(function* () {
      const { peer, run } = harness();
      peer.threads.set("remote-1", makePeerThread("remote-1"));
      yield* run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const remote = yield* RemoteAgents;
          const record = makeRecord();
          yield* store.put(record);
          const send = (text: string) =>
            remote.send(record, {
              text,
              sender,
              peer: true,
              replyTo: null,
              runtimeMode: "approval-required",
            });
          const original = yield* send("one");
          const duplicate = yield* send("one");
          expect(duplicate).toMatchObject({ duplicate: true, messageId: original.messageId });
          for (const text of ["two", "three", "four"]) yield* send(text);
          expect((yield* Effect.flip(send("five"))).detail).toContain("budget exhausted");
          expect(peer.commands).toHaveLength(1);
        }),
      );
    }),
  );

  it.effect("keys linked peer duplicates on the caller receipt id, not repeated wording", () =>
    Effect.gen(function* () {
      const { peer, run } = harness();
      peer.threads.set("remote-1", makePeerThread("remote-1"));
      yield* run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const remote = yield* RemoteAgents;
          const record = makeRecord();
          yield* store.put(record);
          const send = (receiptId: string) =>
            remote.send(record, {
              text: "Release cleared to marketing.",
              sender,
              peer: true,
              receiptId,
              replyTo: null,
              runtimeMode: "approval-required",
            });
          const first = yield* send("handoff-1");
          expect(yield* send("handoff-1")).toMatchObject({
            duplicate: true,
            messageId: first.messageId,
          });
          const second = yield* send("handoff-2");
          expect(second.duplicate).toBeUndefined();
          expect(second.messageId).not.toBe(first.messageId);
          const saved = Option.getOrThrow(yield* store.get(record.threadId));
          expect(saved.peerReceipts?.map((item) => item.messageId)).toEqual([
            first.messageId,
            second.messageId,
          ]);
          expect(peer.commands).toHaveLength(1);
        }),
      );
    }),
  );

  it.effect("persists a causal reply path across a busy linked queue and later start", () =>
    Effect.gen(function* () {
      const { peer, run } = harness();
      const replyPath = [ThreadId.make("prior"), ThreadId.make(sender.id)];
      peer.threads.set("remote-1", makePeerThread("remote-1"));
      yield* run(
        Effect.gen(function* () {
          const remote = yield* RemoteAgents;
          const store = yield* RemoteAgentStore;
          const record = makeRecord({
            inFlight: {
              messageId: "working",
              replyTo: sender.id,
              sentAt: TEST_NOW,
              baselineTurnId: null,
              suppressed: false,
            },
          });
          yield* store.put(record);
          const sent = yield* remote.send(record, {
            text: "Follow up",
            sender,
            replyTo: sender.id,
            replyPath,
            runtimeMode: "approval-required",
          });
          expect(sent.queued).toBe(true);
          const saved = Option.getOrThrow(yield* store.get(record.threadId));
          const codec = Schema.fromJsonString(RemoteAgentRecord);
          const restored = yield* Schema.decodeUnknownEffect(codec)(
            yield* Schema.encodeEffect(codec)(saved),
          );
          expect(restored.queuedSends[0]?.replyPath).toEqual(replyPath);
          const idle = { ...restored, inFlight: null };
          yield* store.put(idle);
          yield* remote.startQueued(idle, makePeerThread(record.threadId));
          const current = Option.getOrThrow(yield* store.get(record.threadId));
          expect(current.inFlight?.replyPath).toEqual(replyPath);
          expect(peer.commands[0]).toMatchObject({
            type: "thread.turn.start",
            message: { source: { replyPath } },
          });
        }),
      );
    }),
  );

  it.effect("recovers the pre-dispatch baseline when an acknowledgement was lost", () =>
    Effect.gen(function* () {
      const queued = makeRecord({
        queuedSends: [{ messageId: "q", text: "next", replyTo: "coordinator", queuedAt: TEST_NOW }],
      });
      const failed = harness({ failOn: ["thread.turn.start"] });
      const pending = yield* failed.run(
        Effect.gen(function* () {
          const remote = yield* RemoteAgents;
          const store = yield* RemoteAgentStore;
          yield* store.put(queued);
          yield* Effect.flip(remote.startQueued(queued, makePeerThread("remote-1")));
          return Option.getOrThrow(yield* store.get(queued.threadId));
        }),
      );
      expect(pending.queuedSends[0]?.baselineTurnId).toBeNull();
      const retry = harness();
      yield* retry.run(
        Effect.gen(function* () {
          const remote = yield* RemoteAgents;
          const store = yield* RemoteAgentStore;
          yield* store.put(pending);
          yield* remote.startQueued(
            pending,
            makePeerThread("remote-1", {
              latestTurn: {
                turnId: "already-landed" as never,
                state: "completed",
                requestedAt: TEST_NOW,
                startedAt: TEST_NOW,
                completedAt: TEST_NOW,
                assistantMessageId: null,
              },
            }),
          );
          expect(
            Option.getOrThrow(yield* store.get(queued.threadId)).inFlight?.baselineTurnId,
          ).toBeNull();
        }),
      );
    }),
  );

  it.effect(
    "persists a terminal peer refusal, reports it on retry, and admits the next delivery",
    () =>
      Effect.gen(function* () {
        const { peer, run } = harness({ refuseTurn: (id) => id.endsWith(":refused") });
        peer.threads.set("remote-1", makePeerThread("remote-1"));
        const refusedId = "cp-remote-send:remote-1:peer:refused";
        const acceptedId = "cp-remote-send:remote-1:peer:second";
        const entries = [refusedId, acceptedId].map((messageId) => ({
          messageId,
          text: messageId,
          replyTo: sender.id,
          sender,
          queuedAt: TEST_NOW,
        }));
        const queued = makeRecord({
          queuedSends: entries,
          peerReceipts: entries.map((item) => ({
            messageId: item.messageId,
            text: item.text,
            senderThreadId: sender.id,
          })),
        });
        yield* run(
          Effect.gen(function* () {
            const service = yield* RemoteAgents;
            const store = yield* RemoteAgentStore;
            yield* store.put(queued);
            const view = makePeerThread("remote-1");
            const failure = yield* Effect.flip(service.startQueued(queued, view));
            expect(failure.turnRefused).toBe(true);
            const saved = Option.getOrThrow(yield* store.get(queued.threadId));
            // The refused one waits last, only until the bridge has told its sender.
            expect(saved.queuedSends).toMatchObject([
              { messageId: acceptedId },
              { messageId: refusedId, superseded: true, failure: { reason: failure.detail } },
            ]);
            expect(saved.peerReceipts?.find((item) => item.messageId === refusedId)?.refusal).toBe(
              failure.detail,
            );
            const retry = yield* Effect.flip(
              service.send(saved, {
                text: refusedId,
                sender,
                peer: true,
                replyTo: null,
                runtimeMode: "approval-required",
                receiptId: "refused",
              }),
            );
            expect(retry.detail).toBe(failure.detail);
            yield* service.startQueued(saved, view);
            expect(Option.getOrThrow(yield* store.get(queued.threadId)).inFlight?.messageId).toBe(
              acceptedId,
            );
            expect(peer.commands).toHaveLength(1);
            // A manager's follow-up releases the budget window. The same command ID is still refused.
            yield* store.update(queued.threadId, (current) => ({
              ...current,
              inFlight: null,
              // The bridge has told the sender.
              queuedSends: current.queuedSends.filter((send) => !send.failure),
            }));
            yield* service.send(saved, {
              text: "Next task",
              sender,
              peer: false,
              replyTo: null,
              runtimeMode: "approval-required",
            });
            const reopened = Option.getOrThrow(yield* store.get(queued.threadId));
            const replay = yield* Effect.flip(
              service.send(reopened, {
                text: refusedId,
                sender,
                peer: true,
                replyTo: null,
                runtimeMode: "approval-required",
                receiptId: "refused",
              }),
            );
            expect(replay.detail).toBe(failure.detail);
            const fresh = yield* service.send(reopened, {
              text: refusedId,
              sender,
              peer: true,
              replyTo: null,
              runtimeMode: "approval-required",
              receiptId: "new-window",
            });
            expect(fresh.queued).toBe(true);
          }),
        );
      }),
  );

  it.effect("retains an ambiguously acknowledged peer delivery and its original id", () =>
    Effect.gen(function* () {
      const { run } = harness({ failOn: ["thread.turn.start"] });
      const id = "cp-remote-send:remote-1:peer:ambiguous";
      const queued = makeRecord({
        queuedSends: [
          { messageId: id, text: "later", sender, replyTo: sender.id, queuedAt: TEST_NOW },
        ],
        peerReceipts: [{ messageId: id, text: "later", senderThreadId: sender.id }],
      });
      yield* run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const remote = yield* RemoteAgents;
          yield* store.put(queued);
          const error = yield* Effect.flip(remote.startQueued(queued, makePeerThread("remote-1")));
          expect(error.turnRefused).toBeUndefined();
          const stored = Option.getOrThrow(yield* store.get(queued.threadId));
          expect(stored.queuedSends.map((item) => item.messageId)).toEqual([id]);
          expect(stored.peerReceipts).toEqual(queued.peerReceipts);
        }),
      );
    }),
  );

  const runningRequest = makeRecord({
    inFlight: {
      messageId: "original-request",
      replyTo: "coordinator",
      sentAt: TEST_NOW,
      baselineTurnId: null,
      suppressed: false,
    },
  });

  const runningEvidence = {
    requestId: MessageId.make("original-request"),
    turnId: TurnId.make("current"),
    state: "running" as const,
    guardedAnswer: true as const,
  };
  it.effect(
    "rejects a revision steer with replacement detail despite matching turn evidence",
    () => {
      const { peer, run } = harness(undefined, [runningEvidence]);
      peer.threads.set(
        "remote-1",
        makePeerThread("remote-1", {
          latestTurn: {
            turnId: runningEvidence.turnId,
            state: "running",
            requestedAt: TEST_NOW,
            startedAt: TEST_NOW,
            completedAt: null,
            assistantMessageId: null,
          },
        }),
      );
      return run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const store = yield* RemoteAgentStore;
          const remote = yield* RemoteAgents;
          yield* store.put(runningRequest);
          const questionSource = yield* encodeQuestionSource({
            kind: "agent",
            threadId: ThreadId.make(runningRequest.threadId),
          });
          const question = agentPeerMessageId(sender.id, runningRequest.threadId, "question");
          yield* sql`INSERT INTO projection_thread_messages
        (message_id, thread_id, role, text, is_streaming, created_at, updated_at, source_json)
        VALUES (${question}, ${sender.id}, 'user', 'Which plan?', 0, ${TEST_NOW}, ${TEST_NOW},
        ${questionSource})`;
          const send = remote.send(runningRequest, {
            sender,
            replyTo: sender.id,
            runtimeMode: "approval-required",
            text: "Revise",
            revisionOf: TurnId.make("edit"),
          });
          peer.details.set("remote-1", { createdAt: "1970-01-01T00:00:01.000Z" });
          yield* Effect.result(send);
          expect(peer.commands).toEqual([]);
          expect(yield* store.list).toEqual([runningRequest]);
          peer.details.clear();
          yield* send;
          expect(peer.commands).toMatchObject([
            { message: { source: { answerTurnId: runningEvidence.turnId } } },
          ]);
        }),
      );
    },
  );

  for (const peerMessage of [false, true]) {
    it.effect(`guards an inferred answer (peer: ${peerMessage})`, () =>
      Effect.gen(function* () {
        const { peer, run } = harness({ projectPeerMessageLimits: true }, [runningEvidence]);
        peer.threads.set(
          "remote-1",
          makePeerThread("remote-1", {
            latestTurn: {
              turnId: "current" as never,
              state: "running",
              requestedAt: TEST_NOW,
              startedAt: TEST_NOW,
              completedAt: null,
              assistantMessageId: null,
            },
          }),
        );
        yield* run(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const store = yield* RemoteAgentStore;
            const remote = yield* RemoteAgents;
            const legacyHold = {
              ...runningRequest,
              waitId: "remote-1:1234",
              workspaceCheckpoint: { root: "/work/acme", branch: "main", commit: "a".repeat(40) },
            };
            yield* store.put(legacyHold);
            const questionSource = yield* encodeQuestionSource({
              kind: "agent",
              threadId: ThreadId.make(runningRequest.threadId),
              threadTitle: "Pricing",
            });
            const questionId = agentPeerMessageId(sender.id, runningRequest.threadId, "question");
            yield* sql`INSERT INTO projection_thread_messages
            (message_id, thread_id, role, text, is_streaming, created_at, updated_at, source_json)
            VALUES (${questionId}, ${sender.id}, 'user', 'Which plan?', 0, ${TEST_NOW}, ${TEST_NOW},
              ${questionSource})`;
            const send = (text: string) =>
              remote.send(runningRequest, {
                text,
                sender,
                peer: peerMessage,
                ...(peerMessage ? { peerMessageLimits: { total: 1000, perSender: 100 } } : {}),
                replyTo: sender.id,
                runtimeMode: "approval-required",
              });
            expect((yield* send("Compare annual.")).queued).toBe(false);
            expect(peer.commands).toMatchObject([
              {
                type: "thread.turn.start",
                threadId: "remote-1",
                ...(peerMessage ? { remotePeerLimits: { total: 100, perSender: 100 } } : {}),
                runtimeMode: "approval-required",
                message: {
                  text: "Compare annual.",
                  source: { answerTurnId: runningEvidence.turnId },
                },
              },
            ]);
            const saved = Option.getOrThrow(yield* store.get(runningRequest.threadId));
            expect(saved.waitId).toBeNull();
            expect(saved.inFlight).toEqual({
              ...runningRequest.inFlight,
              answeredPeerMessageId: questionId,
              answers: [
                {
                  question: questionId,
                  sender: sender.id,
                  turnId: runningEvidence.turnId,
                  messageId: expect.any(String),
                },
              ],
            });
            expect(saved.queuedSends).toHaveLength(0);
            if (peerMessage) {
              expect(yield* send("Compare annual.")).toMatchObject({
                queued: false,
                duplicate: true,
              });
            }
            expect((yield* send("Later, follow up.")).queued).toBe(true);
            expect(peer.commands).toHaveLength(1);
            // A lost acknowledgment leaves the pre-dispatch record on disk.
            yield* store.put(legacyHold);
            expect((yield* send("Compare annual.")).queued).toBe(false);
            expect(peer.commands[1]?.commandId).toBe(peer.commands[0]?.commandId);
          }),
        );
      }),
    );
  }

  for (const mode of ["human T2", "missing evidence", "old question"] as const) {
    it.effect(`queues independent work behind an unproven inferred answer (${mode})`, () =>
      Effect.gen(function* () {
        const { peer, run } = harness(
          undefined,
          mode === "missing evidence" ? undefined : [runningEvidence],
        );
        peer.threads.set(
          "remote-1",
          makePeerThread("remote-1", {
            latestTurn: {
              turnId: mode === "human T2" ? TurnId.make("human-t2") : runningEvidence.turnId,
              state: "running",
              requestedAt: TEST_NOW,
              startedAt: TEST_NOW,
              completedAt: null,
              assistantMessageId: null,
            },
          }),
        );
        yield* run(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const store = yield* RemoteAgentStore;
            const remote = yield* RemoteAgents;
            yield* store.put(runningRequest);
            const question = agentPeerMessageId(sender.id, runningRequest.threadId, "stale");
            yield* sql`INSERT INTO projection_thread_messages
            (message_id, thread_id, role, text, is_streaming, created_at, updated_at, source_json)
            VALUES (${question}, ${sender.id}, 'user', 'Which plan?', 0, ${TEST_NOW}, ${TEST_NOW},
            json_object('kind','agent','threadId',${runningRequest.threadId},'clarificationOf',${mode === "old question" ? "previous" : runningEvidence.requestId}))`;
            for (const text of ["Independent one", "Independent two"]) {
              const receipt = yield* remote.send(runningRequest, {
                text,
                sender,
                replyTo: sender.id,
                runtimeMode: "approval-required",
              });
              expect(receipt.queued).toBe(true);
            }
            const saved = Option.getOrThrow(yield* store.get(runningRequest.threadId));
            expect(saved.inFlight).toEqual(runningRequest.inFlight);
            expect(saved.queuedSends.map((entry) => entry.text)).toEqual([
              "Independent one",
              "Independent two",
            ]);
            expect(saved.queuedSends.some((entry) => entry.messageId.includes(":reply:"))).toBe(
              false,
            );
            expect(peer.commands).toHaveLength(0);
          }),
        );
      }),
    );
  }

  for (const flag of ["hasPendingApprovals", "hasPendingUserInput"] as const) {
    it.effect(`points the manager to the peer thread for a pending decision (${flag})`, () =>
      Effect.gen(function* () {
        const { peer, run } = harness();
        peer.threads.set("remote-1", makePeerThread("remote-1", { [flag]: true }));
        yield* run(
          Effect.gen(function* () {
            const store = yield* RemoteAgentStore;
            const remote = yield* RemoteAgents;
            const legacyHold = {
              ...runningRequest,
              waitId: "remote-1:1234",
              workspaceCheckpoint: { root: "/work/acme", branch: "main", commit: "a".repeat(40) },
            };
            yield* store.put(legacyHold);
            const failure = yield* Effect.flip(
              remote.send(runningRequest, {
                text: "Yes",
                sender,
                replyTo: sender.id,
                runtimeMode: "approval-required",
              }),
            );
            expect(failure.detail).toContain("Mac Mini");
            expect(failure.detail).toMatch(/approval|input/);
            expect(peer.commands).toHaveLength(0);
            const saved = Option.getOrThrow(yield* store.get(runningRequest.threadId));
            expect(saved.waitId).toBeNull();
            expect(saved.inFlight).toEqual(runningRequest.inFlight);
            expect(saved.queuedSends).toHaveLength(0);
          }),
        );
      }),
    );
  }

  it.effect(
    "queues a manager follow-up behind an idle peer's older send between bridge polls",
    () =>
      Effect.gen(function* () {
        const { peer, run } = harness();
        const view = makePeerThread("remote-1");
        peer.threads.set("remote-1", view);
        const old = {
          messageId: "cp-remote-send:remote-1:old",
          text: "Old.",
          replyTo: "coordinator",
          queuedAt: TEST_NOW,
        };
        const record = makeRecord({ queuedSends: [old] });
        yield* run(
          Effect.gen(function* () {
            const store = yield* RemoteAgentStore;
            const remote = yield* RemoteAgents;
            yield* store.put(record);
            const sent = yield* remote.send(record, {
              text: "New.",
              sender,
              replyTo: "coordinator",
              runtimeMode: "approval-required",
            });
            expect(sent).toEqual({ queued: true });
            expect(peer.commands).toHaveLength(0);
            const waiting = Option.getOrThrow(yield* store.get("remote-1"));
            expect(waiting.queuedSends.map((m) => m.text)).toEqual(["Old.", "New."]);
            yield* remote.startQueued(waiting, view);
            const active = Option.getOrThrow(yield* store.get("remote-1"));
            expect(active.inFlight?.messageId).toBe(old.messageId);
            expect(active.queuedSends.map((m) => m.text)).toEqual(["New."]);
          }),
        );
        expect(peer.commands).toHaveLength(1);
      }),
  );

  it.effect("queues a send while a request is in flight, and sends nothing", () =>
    Effect.gen(function* () {
      const { peer, run } = harness();
      peer.threads.set("remote-1", makePeerThread("remote-1"));
      const inFlightRecord = makeRecord({
        inFlight: {
          messageId: "m",
          replyTo: "coordinator",
          sentAt: TEST_NOW,
          baselineTurnId: null,
          suppressed: false,
        },
      });
      const outcome = yield* run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const remote = yield* RemoteAgents;
          yield* store.put(inFlightRecord);
          const sent = yield* remote.send(inFlightRecord, {
            text: "Then do this.",
            sender,
            replyTo: "coordinator",
            runtimeMode: "approval-required",
          });
          return { sent, record: Option.getOrThrow(yield* store.get("remote-1")) };
        }),
      );
      expect(outcome.sent).toEqual({ queued: true });
      expect(peer.commands).toEqual([]);
      expect(outcome.record.queuedSends[0]?.sender).toEqual(sender);
      expect(outcome.record.queuedSends.map((entry) => entry.text)).toEqual(["Then do this."]);
    }),
  );

  it.effect(
    "starts the oldest queued send once the peer is idle, and removes only the accepted request",
    () =>
      Effect.gen(function* () {
        const { peer, run } = harness();
        const queuedRecord = makeRecord({
          queuedSends: [
            {
              messageId: "cp-remote-send:remote-1:q1",
              text: "First.",
              sender: { id: "peer", title: "Research" },
              replyTo: "coordinator",
              queuedAt: TEST_NOW,
            },
            {
              messageId: "cp-remote-send:remote-1:q2",
              text: "Second.",
              replyTo: "coordinator",
              queuedAt: TEST_NOW,
            },
          ],
        });
        const view = makePeerThread("remote-1");
        const record = yield* run(
          Effect.gen(function* () {
            const store = yield* RemoteAgentStore;
            const remote = yield* RemoteAgents;
            yield* store.put(queuedRecord);
            yield* remote.startQueued(queuedRecord, view);
            return Option.getOrThrow(yield* store.get("remote-1"));
          }),
        );
        const start = peer.commands[0];
        expect(start?.type === "thread.turn.start" && start.message.source).toMatchObject({
          threadId: "peer",
          threadTitle: "Research",
        });
        expect(start?.type === "thread.turn.start" && start.message.text).toBe("First.");
        expect(record.queuedSends.map((entry) => entry.text)).toEqual(["Second."]);
        expect(record.inFlight?.messageId).toBe("cp-remote-send:remote-1:q1");
      }),
  );

  it.effect(
    "retains the queue and restores the hold when the branch changes after a manual resume",
    () =>
      Effect.gen(function* () {
        const { peer, run } = harness();
        const record = makeRecord({
          resumeCheckpoint: { root: "/work/acme", branch: "feature", commit: "a".repeat(40) },
          queuedSends: [
            { messageId: "queued", text: "Finish.", replyTo: "coordinator", queuedAt: TEST_NOW },
          ],
        });
        yield* run(
          Effect.gen(function* () {
            const store = yield* RemoteAgentStore;
            const agents = yield* RemoteAgents;
            yield* store.put(record);
            const result = yield* Effect.result(
              agents.startQueued(record, makePeerThread(record.threadId)),
            );
            expect(result._tag).toBe("Failure");
            const held = Option.getOrThrow(yield* store.get(record.threadId));
            expect(held.waitId).toBeTruthy();
            expect(held.queuedSends).toEqual(record.queuedSends);
            expect(peer.commands).toEqual([]);
          }),
        );
      }),
  );

  it.effect("does not hold an agent when its workspace check times out after a resume", () =>
    Effect.gen(function* () {
      const { peer, run } = harness();
      const record = makeRecord({
        resumeCheckpoint: { root: "/work/acme", branch: "main", commit: "a".repeat(40) },
        queuedSends: [
          { messageId: "queued", text: "Finish.", replyTo: "coordinator", queuedAt: TEST_NOW },
        ],
      });
      peer.state.workspaceTimeouts = 1;
      yield* run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const agents = yield* RemoteAgents;
          yield* store.put(record);
          const view = makePeerThread(record.threadId);
          // The machine is up but this machine stalled past the probe timeout.
          expect((yield* Effect.result(agents.startQueued(record, view)))._tag).toBe("Failure");
          const after = Option.getOrThrow(yield* store.get(record.threadId));
          expect(after.waitId ?? null).toBeNull();
          expect(after.queuedSends).toEqual(record.queuedSends);
          expect(peer.commands).toEqual([]);
          // The next pass verifies the workspace and delivers the queued send once.
          yield* agents.startQueued(after, view);
          yield* agents.startQueued(Option.getOrThrow(yield* store.get(record.threadId)), view);
          expect(peer.commands.filter((c) => c.type === "thread.turn.start")).toHaveLength(1);
          expect(Option.getOrThrow(yield* store.get(record.threadId)).queuedSends).toEqual([]);
        }),
      );
    }),
  );

  it.effect("does not start a queued send while the peer is busy", () =>
    Effect.gen(function* () {
      const { peer, run } = harness();
      const queuedRecord = makeRecord({
        queuedSends: [
          {
            messageId: "cp-remote-send:remote-1:q1",
            text: "First.",
            replyTo: "coordinator",
            queuedAt: TEST_NOW,
          },
        ],
      });
      const busy = makePeerThread("remote-1", { hasPendingApprovals: true });
      yield* run(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const remote = yield* RemoteAgents;
          yield* store.put(queuedRecord);
          yield* remote.startQueued(queuedRecord, busy);
        }),
      );
      expect(peer.commands).toEqual([]);
    }),
  );
});

describe("RemoteAgents.settle", () => {
  const stale = makeRecord({ creatorThreadId: "sales", lastPhase: "completed" });
  const changed = {
    creator: { creatorThreadId: "research" },
    project: { homeProjectId: "other" },
    stop: { stoppingAt: TEST_NOW },
    approval: { lastPhase: "waiting_for_approval" },
    input: { lastPhase: "waiting_for_input" },
    queued: {
      queuedSends: [{ messageId: "q", text: "Review", replyTo: "sales", queuedAt: TEST_NOW }],
    },
    active: {
      inFlight: {
        messageId: "new",
        replyTo: "sales",
        sentAt: TEST_NOW,
        baselineTurnId: null,
        suppressed: false,
      },
    },
  } satisfies Record<string, Partial<typeof stale>>;

  for (const [name, change] of Object.entries(changed)) {
    it.effect(`rejects a stale idle snapshot when the locked record changed (${name})`, () =>
      Effect.gen(function* () {
        const { peer, run } = harness();
        peer.threads.set(stale.threadId, makePeerThread(stale.threadId));
        yield* run(
          Effect.gen(function* () {
            const store = yield* RemoteAgentStore;
            const remote = yield* RemoteAgents;
            yield* store.put(stale);
            const snapshot = Option.getOrThrow(yield* store.get(stale.threadId));
            const current = { ...stale, ...change };
            yield* store.put(current);
            yield* Effect.flip(remote.settle(snapshot, { archive: true }));
            if (name === "creator" || name === "project") {
              yield* Effect.flip(remote.stop(snapshot, { archive: true }));
            }
            expect(peer.commands).toEqual([]);
            expect(Option.getOrThrow(yield* store.get(stale.threadId))).toEqual(current);
          }),
        );
      }),
    );
  }
});

describe("remote lifecycle identity", () => {
  it.effect("uses the verified handoff identity and clears a refused Stop before retry", () =>
    Effect.gen(function* () {
      const { peer, run } = harness();
      yield* run(
        Effect.gen(function* () {
          const remote = yield* RemoteAgents;
          const store = yield* RemoteAgentStore;
          const peerCreatedAt = "2026-11-22T11:22:33.000Z";
          const record = makeRecord({ peerCreatedAt });
          yield* store.put(record);
          peer.threads.set(
            record.threadId,
            makePeerThread(record.threadId, { createdAt: peerCreatedAt }),
          );
          let checks = 0;
          const authorize = Effect.suspend(() =>
            ++checks === 1
              ? Effect.void
              : Effect.fail(new RemoteAgentError({ detail: "transferred" })),
          );
          yield* Effect.flip(remote.stop(record, { archive: false, oneOffOnly: true, authorize }));
          expect(Option.getOrThrow(yield* store.get(record.threadId)).stoppingAt).toBeNull();
          expect(peer.commands).toEqual([]);
          yield* remote.settle(record, { archive: false, oneOffOnly: true });
          expect(peer.commands).toMatchObject([
            { type: "thread.settle", agentLifecycle: { createdAt: peerCreatedAt } },
          ]);
        }),
      );
    }),
  );

  for (const attempted of [false, true]) {
    it.effect(`does not retry stopped pending work (attempted: ${attempted})`, () =>
      Effect.gen(function* () {
        const { peer, run } = harness();
        yield* run(
          Effect.gen(function* () {
            const remote = yield* RemoteAgents;
            const store = yield* RemoteAgentStore;
            const record = makeRecord({ state: "pending", createAttempted: attempted });
            yield* store.put(record);
            if (attempted) peer.threads.set(record.threadId, makePeerThread(record.threadId));
            expect((yield* remote.stop(record, { archive: false, oneOffOnly: true })).stopped).toBe(
              true,
            );
            yield* Effect.flip(remote.start(createInput(), record));
            expect(peer.commands.map((c) => c.type)).toEqual(
              attempted ? ["thread.session.stop"] : [],
            );
            expect(Option.getOrThrow(yield* store.get(record.threadId)).state).toBe("settled");
          }),
        );
      }),
    );
  }
  it.effect("settles an agent held only by a stale outage once its machine shows it idle", () =>
    Effect.gen(function* () {
      const { peer, run } = harness();
      yield* run(
        Effect.gen(function* () {
          const remote = yield* RemoteAgents;
          const store = yield* RemoteAgentStore;
          const held = {
            waitId: "remote-1:1797600000000",
            unreachableSince: TEST_NOW,
            lastPhase: "stale" as const,
          };
          // Settled on its machine: only the home record changes.
          const settled = makeRecord(held);
          yield* store.put(settled);
          peer.threads.set(
            settled.threadId,
            makePeerThread(settled.threadId, { settledAt: TEST_NOW, settledOverride: "settled" }),
          );
          yield* remote.settle(settled, { archive: false });
          expect(peer.commands).toEqual([]);
          expect(Option.getOrThrow(yield* store.get(settled.threadId))).toMatchObject({
            state: "settled",
            waitId: null,
          });

          // Idle but open on its machine: settle it there too.
          const open = makeRecord({
            ...held,
            threadId: "remote-2",
            waitId: "remote-2:1797600000000",
            lastPhase: "starting",
          });
          yield* store.put(open);
          peer.threads.set(open.threadId, makePeerThread(open.threadId));
          yield* remote.settle(open, { archive: false });
          expect(peer.commands).toMatchObject([{ type: "thread.settle", threadId: "remote-2" }]);
          expect(Option.getOrThrow(yield* store.get(open.threadId)).state).toBe("settled");
        }),
      );
    }),
  );

  it.effect("keeps refusing settle for work, a manual hold or a busy machine", () =>
    Effect.gen(function* () {
      const { peer, run } = harness();
      yield* run(
        Effect.gen(function* () {
          const remote = yield* RemoteAgents;
          const store = yield* RemoteAgentStore;
          const outage = (threadId: string) => ({
            threadId,
            waitId: `${threadId}:1797600000000`,
            lastPhase: "stale" as const,
          });
          const cases = [
            makeRecord(outage("busy")),
            makeRecord({ waitId: "manual-hold", threadId: "manual" }),
            makeRecord({ ...outage("stopping"), stoppingAt: TEST_NOW }),
            makeRecord({
              ...outage("queued"),
              queuedSends: [{ messageId: "q", text: "Next", replyTo: "sales", queuedAt: TEST_NOW }],
            }),
          ];
          for (const record of cases) {
            yield* store.put(record);
            peer.threads.set(
              record.threadId,
              makePeerThread(record.threadId, {
                settledAt: TEST_NOW,
                ...(record.threadId === "busy"
                  ? {
                      session: {
                        threadId: ThreadId.make("busy"),
                        status: "running",
                        providerName: "codex",
                        runtimeMode: "approval-required",
                        activeTurnId: null,
                        lastError: null,
                        updatedAt: TEST_NOW,
                      },
                    }
                  : {}),
              }),
            );
            yield* Effect.flip(remote.settle(record, { archive: false }));
            expect(Option.getOrThrow(yield* store.get(record.threadId))).toEqual(record);
          }
          expect(peer.commands).toEqual([]);
        }),
      );
    }),
  );

  it.effect("settles a legacy held agent whose peer thread was stamped just after home", () =>
    Effect.gen(function* () {
      const { peer, run } = harness();
      yield* run(
        Effect.gen(function* () {
          const remote = yield* RemoteAgents;
          const store = yield* RemoteAgentStore;
          // Before peerCreatedAt was stored, the peer stamped its own thread a moment later.
          const peerCreatedAt = "1970-01-01T00:00:00.500Z";
          const held = (threadId: string) => ({
            threadId,
            waitId: `${threadId}:1797535813082`,
            lastPhase: "stale" as const,
          });
          const settled = makeRecord(held("legacy-settled"));
          expect(settled.peerCreatedAt).toBeUndefined();
          yield* store.put(settled);
          peer.threads.set(
            settled.threadId,
            makePeerThread(settled.threadId, {
              createdAt: peerCreatedAt,
              settledAt: TEST_NOW,
              settledOverride: "settled",
            }),
          );
          yield* remote.settle(settled, { archive: false });
          expect(peer.commands).toEqual([]);
          const after = Option.getOrThrow(yield* store.get(settled.threadId));
          expect(after).toMatchObject({ state: "settled", waitId: null });
          // The home identity is unchanged so existing bindings keep matching.
          expect(after.peerCreatedAt).toBeUndefined();

          // Idle but open on its machine: the settle command names the peer's own time.
          const open = makeRecord(held("legacy-open"));
          yield* store.put(open);
          peer.threads.set(
            open.threadId,
            makePeerThread(open.threadId, { createdAt: peerCreatedAt }),
          );
          yield* remote.settle(open, { archive: false });
          expect(peer.commands).toMatchObject([
            {
              type: "thread.settle",
              threadId: "legacy-open",
              agentLifecycle: { createdAt: peerCreatedAt },
            },
          ]);
          expect(Option.getOrThrow(yield* store.get(open.threadId)).state).toBe("settled");
        }),
      );
    }),
  );

  for (const [name, overrides, peerCreatedAt] of [
    ["a legacy peer thread stamped long after home", {}, "1970-01-01T00:02:00.000Z"],
    ["a legacy peer thread stamped before home", {}, "1969-12-31T23:59:59.500Z"],
    [
      "a near miss of a stored peerCreatedAt",
      { peerCreatedAt: "1970-01-01T00:00:00.400Z" },
      "1970-01-01T00:00:00.500Z",
    ],
  ] as const) {
    it.effect(`refuses to settle ${name}`, () =>
      Effect.gen(function* () {
        const { peer, run } = harness();
        yield* run(
          Effect.gen(function* () {
            const remote = yield* RemoteAgents;
            const store = yield* RemoteAgentStore;
            const record = makeRecord({
              ...overrides,
              waitId: "remote-1:1797535813082",
              lastPhase: "stale",
            });
            yield* store.put(record);
            peer.threads.set(
              record.threadId,
              makePeerThread(record.threadId, {
                createdAt: peerCreatedAt,
                settledAt: TEST_NOW,
                settledOverride: "settled",
              }),
            );
            const error = yield* Effect.flip(remote.settle(record, { archive: false }));
            expect(error.detail).toBe("The linked agent is busy or on hold.");
            expect(Option.getOrThrow(yield* store.get(record.threadId))).toEqual(record);
            expect(peer.commands).toEqual([]);
          }),
        );
      }),
    );
  }

  it.effect("settles a held agent whose stored peerCreatedAt matches exactly", () =>
    Effect.gen(function* () {
      const { peer, run } = harness();
      yield* run(
        Effect.gen(function* () {
          const remote = yield* RemoteAgents;
          const store = yield* RemoteAgentStore;
          const peerCreatedAt = "1970-01-01T00:00:00.500Z";
          const record = makeRecord({
            peerCreatedAt,
            waitId: "remote-1:1797535813082",
            lastPhase: "stale",
          });
          yield* store.put(record);
          peer.threads.set(
            record.threadId,
            makePeerThread(record.threadId, { createdAt: peerCreatedAt }),
          );
          yield* remote.settle(record, { archive: false });
          expect(peer.commands).toMatchObject([
            { type: "thread.settle", agentLifecycle: { createdAt: peerCreatedAt } },
          ]);
          expect(Option.getOrThrow(yield* store.get(record.threadId))).toMatchObject({
            state: "settled",
            waitId: null,
            peerCreatedAt,
          });
        }),
      );
    }),
  );

  it.effect("a manager's Stop goes out without waiting for the thread list", () =>
    Effect.gen(function* () {
      let lists = 0;
      const { peer, run } = harness({ duringShell: () => Effect.sync(() => void lists++) });
      yield* run(
        Effect.gen(function* () {
          const remote = yield* RemoteAgents;
          const store = yield* RemoteAgentStore;
          const record = makeRecord({
            inFlight: {
              messageId: "cp-remote-send:remote-1:m1",
              replyTo: "coordinator",
              sentAt: TEST_NOW,
              baselineTurnId: null,
              suppressed: false,
            },
          });
          yield* store.put(record);
          peer.threads.set(record.threadId, makePeerThread(record.threadId));
          expect(yield* remote.stop(record, { archive: false, oneOffOnly: true })).toEqual({
            stopped: true,
            archived: false,
          });
          expect(lists).toBe(0);
          expect(peer.commands).toMatchObject([
            { type: "thread.turn.interrupt", agentLifecycle: { oneOffOnly: true } },
            { type: "thread.session.stop", agentLifecycle: { oneOffOnly: true } },
          ]);
        }),
      );
    }),
  );

  for (const stoppingAt of [null, TEST_NOW])
    it.effect(
      `a manager's Stop that the machine refuses changes nothing for a pinned agent${stoppingAt ? " with an open Stop" : ""}`,
      () =>
        Effect.gen(function* () {
          const { peer, run } = harness();
          Object.assign(peer.service, {
            dispatch: () =>
              Effect.fail(new PeerError({ kind: "turn-refused", detail: "Refused." })),
          });
          yield* run(
            Effect.gen(function* () {
              const remote = yield* RemoteAgents;
              const store = yield* RemoteAgentStore;
              const record = makeRecord({ stoppingAt });
              yield* store.put(record);
              peer.threads.set(
                record.threadId,
                makePeerThread(record.threadId, { pinnedAt: TEST_NOW }),
              );
              const error = yield* Effect.flip(
                remote.stop(record, { archive: false, oneOffOnly: true }),
              );
              expect(error.detail).toBe("This is no longer a managed one-off agent.");
              expect(Option.getOrThrow(yield* store.get(record.threadId))).toMatchObject({
                state: "open",
                stoppingAt,
              });
            }),
          );
        }),
    );

  it.effect("refuses a recreated linked worker before issuing a command", () =>
    Effect.gen(function* () {
      const { peer, run } = harness();
      yield* run(
        Effect.gen(function* () {
          const remote = yield* RemoteAgents;
          const store = yield* RemoteAgentStore;
          const record = makeRecord();
          yield* store.put(record);
          peer.threads.set(
            record.threadId,
            makePeerThread(record.threadId, { createdAt: "2026-11-22T11:22:33.000Z" }),
          );
          const options = { archive: true, oneOffOnly: true };
          yield* Effect.flip(remote.stop(record, options));
          yield* Effect.flip(remote.settle(record, options));
          expect(peer.commands).toEqual([]);
        }),
      );
    }),
  );
});

describe("RemoteAgents.launching", () => {
  it.effect("a queued launch plans on the readings left by the launch before it", () => {
    const { peer, run } = harness();
    const offer = (environmentId: string, headroom: number) => ({
      execution: { worker: true, manager: true, standing: true },
      machine: "Office",
      environmentId,
      expiresAt: 100,
      headroom,
    });
    let miniHeadroom = 30;
    Object.assign(peer.service, {
      placementInputs: () =>
        Effect.sync(() => ({
          settings: {
            mode: "balanced" as const,
            singleMachineId: null,
            localPreference: 50,
            allowLocalFallback: true,
            machines: {
              mini: { label: "Mac Mini", baseUrl: "http://mini", enabled: true, preference: 50 },
            },
          },
          localOnly: false,
          candidates: [
            { id: "local", label: "This Mac", ineligibleReason: null, capacity: offer("home", 20) },
            {
              id: "mini",
              label: "Mac Mini",
              ineligibleReason: null,
              capacity: offer("mini", miniHeadroom),
            },
          ],
          peerProjectIds: new Map([["mini", "peer-project"]]),
        })),
    });
    const project = { id: "project-1", title: "Acme", workspaceRoot: "/work/acme" };
    return run(
      Effect.gen(function* () {
        const remote = yield* RemoteAgents;
        const choose = remote
          .plan({ project, requested: undefined })
          .pipe(
            Effect.map((plan) => (plan.decision.kind === "placed" ? plan.decision.machineId : "")),
          );
        const firstPlanned = yield* Deferred.make<void>();
        const releaseFirst = yield* Deferred.make<void>();
        const first = yield* remote
          .launching(
            Effect.gen(function* () {
              const picked = yield* choose;
              yield* Deferred.succeed(firstPlanned, undefined);
              yield* Deferred.await(releaseFirst);
              // The accepted start now shows in the destination's reading.
              miniHeadroom = 2;
              return picked;
            }),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(firstPlanned);
        const second = yield* remote.launching(choose).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* Deferred.succeed(releaseFirst, undefined);
        expect(yield* Fiber.join(first)).toBe("mini");
        expect(yield* Fiber.join(second)).toBe("local");
      }),
    );
  });

  it.effect("runs one launch decision at a time and releases on refusal", () => {
    const { run } = harness();
    return run(
      Effect.gen(function* () {
        const remote = yield* RemoteAgents;
        const order: string[] = [];
        const firstEntered = yield* Deferred.make<void>();
        const releaseFirst = yield* Deferred.make<void>();
        const first = yield* remote
          .launching(
            Effect.gen(function* () {
              order.push("first:start");
              yield* Deferred.succeed(firstEntered, undefined);
              yield* Deferred.await(releaseFirst);
              order.push("first:end");
              return yield* Effect.fail("refused" as const);
            }),
          )
          .pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(firstEntered);
        const second = yield* remote
          .launching(Effect.sync(() => order.push("second")))
          .pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        expect(order).toEqual(["first:start"]);
        yield* Deferred.succeed(releaseFirst, undefined);
        expect(yield* Fiber.join(first)).toBe("refused");
        yield* Fiber.join(second);
        expect(order).toEqual(["first:start", "first:end", "second"]);
      }),
    );
  });
});

describe("RemoteAgents.start late workspace observation after a bundled launch", () => {
  const bridgeRoot = "/bridge/acme";
  const bridgeCheckpoint = { root: bridgeRoot, branch: "main", commit: "b".repeat(40) };
  const bridgeObservedFor = "2026-12-21T00:00:00.000Z";
  type Race = "none" | "bridge" | "request" | "Stop" | "hold" | "handoff";

  // Starts an automatic worker, whose create rides with its first turn. `race`
  // lands another writer between the post-turn workspace reading and its write.
  const launch = (race: Race, reading: "stale" | "failed") => {
    const peer = makeFakePeer();
    let store: typeof RemoteAgentStore.Service | undefined;
    const raced = (threadId: string) =>
      race === "none"
        ? Effect.void
        : store!
            .update(threadId, (current) => {
              switch (race) {
                case "bridge":
                  return {
                    ...current,
                    workspaceRoot: bridgeRoot,
                    workspacePosition: bridgeCheckpoint,
                    workspaceCheckpoint: bridgeCheckpoint,
                    workspaceObservedFor: bridgeObservedFor,
                  };
                case "request":
                  return {
                    ...current,
                    inFlight: { ...current.inFlight!, messageId: "cp-remote:newer" },
                  };
                case "Stop":
                  return { ...current, stoppingAt: TEST_NOW };
                case "hold":
                  return { ...current, waitId: `${current.threadId}:hold` };
                case "handoff":
                  return {
                    ...current,
                    handoff: {
                      waitId: `${current.threadId}:move`,
                      destinationId: "office",
                      projectId: "peer-project",
                      sourceRoot: "/work/acme",
                      targetRoot: "/office/acme",
                      branch: "main",
                      commit: "c".repeat(40),
                      digest: "d",
                      createdAt: TEST_NOW,
                    },
                  };
              }
            })
            .pipe(Effect.asVoid, Effect.orDie);
    const layer = RemoteAgentsLive.pipe(
      Layer.provideMerge(SqlitePersistenceMemory),
      Layer.provideMerge(
        Layer.succeed(AgentMachines, {
          ...peer.service,
          dispatch: (machine, command, estimate, manager, bundledCreate) =>
            bundledCreate
              ? peer.service
                  .dispatch(machine, bundledCreate)
                  .pipe(Effect.andThen(peer.service.dispatch(machine, command, estimate, manager)))
              : peer.service.dispatch(machine, command, estimate, manager),
          workspace: (_machine, _project, threadId) =>
            raced(threadId).pipe(
              Effect.andThen(
                reading === "failed"
                  ? Effect.fail(new PeerError({ kind: "timeout", detail: "slow" }))
                  : Effect.succeed({
                      workspace: { root: "/stale/acme", branch: "main", commit: "a".repeat(40) },
                      idle: true,
                    }),
              ),
            ),
        }),
      ),
      Layer.provideMerge(MemoryRemoteAgentStore),
    );
    return Effect.gen(function* () {
      const remote = yield* RemoteAgents;
      store = yield* RemoteAgentStore;
      const input = createInput({ automatic: true });
      const { record } = yield* remote.reserve(input);
      const exit = yield* remote.start(input, record, Effect.void).pipe(Effect.exit);
      // The create and first turn went out together, so this was the bundled path.
      expect(peer.commands.map((c) => c.type)).toEqual(["thread.create", "thread.turn.start"]);
      const stored = Option.getOrThrow(yield* store.get(record.threadId));
      return { exit, stored };
    }).pipe(Effect.provide(layer));
  };

  it.effect("records the reading when nothing changed meanwhile", () =>
    Effect.gen(function* () {
      const { exit, stored } = yield* launch("none", "stale");
      expect(exit._tag).toBe("Success");
      expect(stored.workspaceRoot).toBe("/stale/acme");
      expect(stored.workspaceCheckpoint?.root).toBe("/stale/acme");
    }),
  );

  for (const reading of ["stale", "failed"] as const)
    it.effect(`keeps a newer bridge observation over a late ${reading} reading`, () =>
      Effect.gen(function* () {
        const { exit, stored } = yield* launch("bridge", reading);
        expect(exit._tag).toBe("Success");
        expect(stored.workspaceRoot).toBe(bridgeRoot);
        expect(stored.workspacePosition).toEqual(bridgeCheckpoint);
        expect(stored.workspaceCheckpoint).toEqual(bridgeCheckpoint);
        expect(stored.workspaceObservedFor).toBe(bridgeObservedFor);
      }),
    );

  for (const race of ["request", "Stop", "hold", "handoff"] as const)
    it.effect(`leaves the workspace untouched when ${race} lands during the reading`, () =>
      Effect.gen(function* () {
        const { stored } = yield* launch(race, "stale");
        expect(stored.workspaceRoot ?? null).toBeNull();
        expect(stored.workspacePosition ?? null).toBeNull();
        expect(stored.workspaceCheckpoint ?? null).toBeNull();
        if (race === "Stop") expect(stored.stoppingAt).toBe(TEST_NOW);
        if (race === "hold") expect(stored.waitId).toBe(`${stored.threadId}:hold`);
        if (race === "handoff") expect(stored.handoff?.waitId).toBe(`${stored.threadId}:move`);
        if (race === "request") expect(stored.inFlight?.messageId).toBe("cp-remote:newer");
      }),
    );
});

const encodeDecisionMarker = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

describe("user decision delivery", () => {
  for (const scenario of [
    "current",
    "ack lost",
    "ack after replacement",
    "claimed before crash",
    "prepared before crash",
    "unconfirmed dispatch",
    "dependent after dispatch",
    "repeated peer answer",
    "forged",
    "stale",
    "scope",
    "uncertain",
    "dependency",
    "stop",
    "hold",
    "same sender",
    "settled, then a new message",
    "settled, then sent again",
  ] as const) {
    it.effect(scenario, () => {
      const evidence: Array<NonNullable<OrchestrationThreadDetailPage["agentTurns"]>[number]> = [];
      const { peer, run } = harness(undefined, evidence);
      return run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const remote = yield* RemoteAgents;
          const store = yield* RemoteAgentStore;
          const sender = { id: "coordinator", title: "Coordinator" };
          const view = makePeerThread("remote-1", { pinnedAt: TEST_NOW });
          peer.threads.set(view.id, view);
          const peers = Array.from({ length: 35 }, (_, i) => ({
            messageId: "cp-remote-send:remote-1:peer:" + i,
            replyTo: "peer" + i,
            text: "update " + i,
            queuedAt: TEST_NOW,
            sender:
              scenario === "same sender" && i === 1 ? sender : { id: "peer" + i, title: "Peer" },
            ...(i === 0 && scenario === "uncertain" ? { baselineTurnId: null } : {}),
          }));
          const record = makeRecord({
            manager: true,
            firstMessageAccepted: true,
            firstMessageId: "assignment",
            assignment: {
              requestId: "assignment",
              version: 1,
              action: "work",
              since: TEST_NOW,
              ...(scenario === "dependency"
                ? {
                    context: {
                      dependencies: ["prior"],
                      approvalRefs: [],
                      criteria: ["check"],
                      nextAction: "work",
                    },
                  }
                : {}),
            },
            queuedSends: peers.slice(0, 33),
          });
          yield* store.put(record);
          const marker = yield* encodeDecisionMarker({
            coordinatorThreadId: sender.id,
            statuses: [
              {
                id: "ship",
                kind: "decide",
                agents: [record.threadId],
                decision: { answerMessageId: "answer", openedAt: TEST_NOW, answeredAt: TEST_NOW },
              },
            ],
          });
          yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,assistant_json,created_at,updated_at)
          VALUES ('project-1','Acme','/tmp','[]',${marker},${TEST_NOW},${TEST_NOW})`;
          yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,model_selection_json,created_at,updated_at)
          VALUES ('coordinator','project-1','Acme','{}',${TEST_NOW},${TEST_NOW})`;
          yield* sql`INSERT INTO projection_thread_messages(message_id,thread_id,role,text,is_streaming,source_json,created_at,updated_at)
          VALUES ('answer','coordinator','user',${"Re: Release [status:ship@0]\n\nApproved"},0,${scenario === "forged" ? '{"kind":"agent"}' : null},${TEST_NOW},${TEST_NOW})`;
          yield* sql`INSERT INTO projection_thread_sessions(thread_id,status,active_turn_id,updated_at)
          VALUES ('coordinator','running','turn',${TEST_NOW})`;
          yield* sql`INSERT INTO projection_turns(thread_id,turn_id,pending_message_id,state,requested_at,checkpoint_files_json)
          VALUES ('coordinator','turn','answer','running',${TEST_NOW},'[]')`;
          const asPeer = scenario === "repeated peer answer";
          const text = asPeer
            ? formatPeerMessage({
                senderThreadId: sender.id,
                senderTitle: sender.title,
                senderIsCoordinator: true,
                resultReturns: true,
                message: "Approved",
              })
            : "Approved";
          const send = remote.send(record, {
            text,
            peer: asPeer,
            sender,
            replyTo: sender.id,
            runtimeMode: "approval-required",
          });
          if (asPeer) {
            const get = store.get(record.threadId).pipe(Effect.map(Option.getOrThrow));
            // Keep the agent busy through three identical answers to different questions.
            peer.threads.set(view.id, { ...view, hasPendingUserInput: true });
            for (const id of ["answer", "second", "third"]) {
              yield* sql`UPDATE projection_thread_messages SET message_id=${id} WHERE thread_id='coordinator'`;
              yield* sql`UPDATE projection_turns SET pending_message_id=${id} WHERE turn_id='turn'`;
              yield* sql`UPDATE projection_projects SET assistant_json=json_set(assistant_json,'$.statuses[0].decision.answerMessageId',${id})`;
              expect((yield* send).duplicate).not.toBe(true);
              expect((yield* send).duplicate).toBe(true);
              const queued = yield* get;
              expect(queued.queuedSends[0]?.decision?.answer).toBe(id);
              if (id !== "third")
                yield* sql`UPDATE projection_projects SET assistant_json=json_set(assistant_json,'$.statuses[0].decision.answerMessageId','other')`;
              const start = remote.startQueued(queued, view);
              if (id === "third") yield* start;
              else {
                expect(yield* Effect.flip(start)).toMatchObject({ final: true });
                expect((yield* get).peerReceipts).toHaveLength(0);
              }
            }
            expect(peer.commands).toHaveLength(1);
            return;
          }
          yield* send;
          const get = store.get(record.threadId).pipe(Effect.map(Option.getOrThrow));
          const queued = yield* get;
          const blocked = ["uncertain", "forged", "dependency", "same sender"].includes(scenario);
          expect(queued.queuedSends.findIndex((q) => q.text === "Approved")).toBe(blocked ? 33 : 0);
          if (blocked) return;
          expect(yield* send).toMatchObject({ duplicate: true });
          if (scenario.startsWith("settled")) {
            const settled = { ...view, settledAt: TEST_NOW };
            peer.threads.set(view.id, settled);
            const start = (shell: typeof view) =>
              Effect.gen(function* () {
                yield* remote.startQueued(yield* get, shell);
                yield* store.update(record.threadId, (r) => ({ ...r, inFlight: null }));
              });
            // The settle alone holds the user's answer.
            yield* start(settled);
            expect(peer.commands).toEqual([]);
            const again = scenario === "settled, then sent again";
            const sent = yield* again
              ? send
              : remote.send(yield* get, {
                  text: "New task",
                  sender,
                  replyTo: sender.id,
                  runtimeMode: "approval-required",
                });
            expect(sent.dropped ?? []).not.toContain("Approved");
            yield* start(settled);
            expect(peer.commands).toMatchObject([{ message: { text: "Approved" } }]);
            peer.threads.set(view.id, view);
            yield* start(view);
            expect(
              peer.commands.map((c) => (c.type === "thread.turn.start" ? c.message.text : c.type)),
            ).toEqual(again ? ["Approved"] : ["Approved", "New task"]);
            return;
          }
          const saved = decodeRemoteAgent({
            ...queued,
            queuedSends: [...queued.queuedSends, ...peers.slice(33)],
          });
          expect(saved.queuedSends).toHaveLength(36);
          yield* store.put({
            ...saved,
            ...(scenario === "stop" ? { stoppingAt: TEST_NOW } : {}),
            ...(scenario === "hold" ? { waitId: "manual" } : {}),
            ...(scenario === "scope" ? { assignment: { ...saved.assignment!, version: 2 } } : {}),
          });
          if (
            scenario === "claimed before crash" ||
            scenario === "prepared before crash" ||
            scenario === "unconfirmed dispatch" ||
            scenario === "dependent after dispatch"
          ) {
            const head = {
              ...saved.queuedSends[0]!,
              baselineTurnId: null,
              ...(scenario === "claimed before crash" ? { decisionClaimed: true as const } : {}),
              ...(scenario === "prepared before crash" ? { decisionPrepared: true as const } : {}),
            };
            const pending = decodeRemoteAgent({
              ...saved,
              queuedSends: [
                head,
                ...(scenario === "dependent after dispatch"
                  ? [{ ...peers[0]!, sender }, ...peers.slice(1)]
                  : peers),
              ],
            });
            yield* store.put(pending);
            yield* remote.startQueued(pending, view);
            if (scenario === "claimed before crash") {
              expect(peer.commands).toHaveLength(0);
              expect((yield* get).queuedSends[0]).toMatchObject({
                messageId: head.messageId,
                decisionPrepared: true,
              });
            }
            yield* remote.startQueued(yield* get, view);
            if (scenario === "dependent after dispatch") expect(peer.commands).toHaveLength(0);
            else
              expect(peer.commands).toMatchObject([
                {
                  message: {
                    messageId:
                      scenario === "prepared before crash" || scenario === "claimed before crash"
                        ? head.messageId
                        : peers[0]!.messageId,
                  },
                },
              ]);
            return;
          }
          if (scenario === "ack lost" || scenario === "ack after replacement") {
            const first = saved.queuedSends[0]!;
            const pending = {
              ...saved,
              queuedSends: [
                { ...first, baselineTurnId: null, decisionClaimed: true as const },
                ...peers,
              ],
            };
            yield* store.put(
              scenario === "ack lost"
                ? pending
                : {
                    ...pending,
                    assignment: { ...record.assignment!, version: 2, requestId: "newer" },
                  },
            );
            evidence.push({
              requestId: MessageId.make(first.messageId),
              turnId: TurnId.make("adopted"),
              state: "completed",
            });
            peer.details.set(view.id, {
              messages: [
                {
                  id: MessageId.make(first.messageId),
                  role: "user",
                  text: first.text,
                  source: { kind: "agent", threadId: ThreadId.make(sender.id) },
                  streaming: false,
                  turnId: null,
                  createdAt: TEST_NOW,
                  updatedAt: TEST_NOW,
                },
              ],
            });
            yield* remote.startQueued(pending, view);
            expect(peer.commands).toHaveLength(0);
            if (scenario === "ack after replacement") {
              expect(yield* get).toMatchObject({
                inFlight: null,
                assignment: { version: 2, requestId: "newer" },
                reconciledDecisions: [first.messageId],
                queuedSends: peers,
              });
              return;
            }
            expect(yield* get).toMatchObject({
              inFlight: { messageId: first.messageId },
              assignment: { requestId: first.messageId },
              queuedSends: peers,
            });
            return;
          }
          if (scenario === "stale")
            yield* sql`UPDATE projection_projects SET assistant_json=json_set(assistant_json,'$.statuses[0].decision.answerMessageId','other')`;
          yield* Effect.result(remote.startQueued(saved, view));
          expect(peer.commands).toHaveLength(scenario === "current" ? 1 : 0);
          if (scenario === "current") {
            expect(yield* send).toMatchObject({ duplicate: true, queued: false });
            yield* remote.startQueued(saved, view);
            expect(peer.commands).toMatchObject([{ message: { text: "Approved" } }]);
            expect((yield* get).queuedSends).toEqual(peers);
          }
        }),
      );
    });
  }
});
