/** What a slow answer may still change once it arrives. Made-up machines, on the test clock. */
import { EventId, ProjectId, ThreadId, type OrchestrationCommand } from "@cp/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { AgentCompletionReactor } from "../orchestration/AgentCompletionReactor.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { PeerError, STILL_ANSWERING } from "./AgentMachineClient.ts";
import { AgentMachines } from "./AgentMachines.ts";
import { makeRemoteAgentBridge, RemoteAgentBridge } from "./RemoteAgentBridge.ts";
import { RemoteAgentsLive } from "./RemoteAgents.ts";
import {
  RemoteAgentStore,
  type RemoteAgentRecord,
  type RemoteAgentStoreShape,
} from "./RemoteAgentStore.ts";
import {
  makeFakePeer,
  makeMemoryRemoteAgentStore,
  makePeerThread,
  makeRecord,
  peerProject,
  TEST_NOW,
} from "./testFixtures.ts";

const STEP_MS = 250;
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const timeout = (code?: string) =>
  new PeerError({ kind: "timeout", detail: "Made-up timeout.", ...(code ? { code } : {}) });

const completedTurn = {
  turnId: "turn-1" as never,
  state: "completed" as const,
  requestedAt: TEST_NOW,
  startedAt: TEST_NOW,
  completedAt: TEST_NOW,
  assistantMessageId: null,
};
const endedSession = {
  threadId: ThreadId.make("remote-1"),
  status: "error" as const,
  providerName: "codex",
  runtimeMode: "approval-required" as const,
  activeTurnId: null,
  lastError: "Made-up error.",
  updatedAt: TEST_NOW,
};
const REQUEST_ID = "cp-agent-message:coordinator:r1";
const request: NonNullable<RemoteAgentRecord["inFlight"]> = {
  messageId: REQUEST_ID,
  replyTo: "coordinator",
  sentAt: TEST_NOW,
  baselineTurnId: null,
  suppressed: false,
};
const answered = [
  { id: REQUEST_ID, role: "user", text: "Compare plans.", streaming: false },
  { id: "a1", role: "assistant", text: "Plan B wins.", streaming: false },
] as never;
const queued = (id: string, queuedAt = TEST_NOW, wakes?: string) => ({
  messageId: `cp-remote-send:remote-1:${id}`,
  text: id,
  replyTo: "coordinator",
  queuedAt,
  ...(wakes ? { wakes } : {}),
});

type Read = { readonly machine: string; readonly at: number; end: number | null };

/**
 * The real bridge over fake machines. A patient read shows the machine as it was
 * when the read began and takes `readMs`; every other call answers at once.
 */
const slowAnswer = <A, E>(
  use: (h: {
    readonly peer: ReturnType<typeof makeFakePeer>;
    readonly store: RemoteAgentStoreShape;
    /** How long a read of this machine takes, and how it ends. */
    readonly link: {
      readMs: (machine: string) => number;
      fails: PeerError | "dies" | null;
      short: PeerError | null;
      /** How a read of one thread fails. */
      detail: PeerError | null;
      workspaceMs: (machine: string) => number;
    };
    readonly reads: Array<Read>;
    readonly probes: Array<{ machine: string; thread: string; at: number }>;
    /** When each message was sent to a machine. */
    readonly starts: Array<{ id: string; at: number }>;
    /** Results passed on at home. */
    readonly pushes: () => Array<OrchestrationCommand>;
    /** Polls as the server does for this long. */
    readonly poll: (ms: number) => Effect.Effect<void>;
  }) => Effect.Effect<A, E>,
  wrapStore: (store: RemoteAgentStoreShape) => RemoteAgentStoreShape = (store) => store,
) =>
  Effect.gen(function* () {
    const peer = makeFakePeer();
    const reads: Array<Read> = [];
    const probes: Array<{ machine: string; thread: string; at: number }> = [];
    const starts: Array<{ id: string; at: number }> = [];
    const appended: Array<OrchestrationCommand> = [];
    const store = wrapStore(yield* makeMemoryRemoteAgentStore);
    const link = {
      readMs: (_machine: string) => 0,
      fails: null as PeerError | "dies" | null,
      short: null as PeerError | null,
      detail: null as PeerError | null,
      workspaceMs: (_machine: string) => 0,
    };
    const machines = Layer.succeed(AgentMachines, {
      ...peer.service,
      shell: (machine, options) =>
        Effect.gen(function* () {
          if (!options?.patient) {
            if (link.short) return yield* link.short;
            return yield* peer.service.shell(machine, options);
          }
          const read: Read = { machine, at: yield* Clock.currentTimeMillis, end: null };
          reads.push(read);
          return yield* Effect.gen(function* () {
            const snapshot = yield* peer.service.shell(machine, options);
            yield* Effect.sleep(link.readMs(machine));
            if (link.fails === "dies") return yield* Effect.die(new Error("made-up defect"));
            if (link.fails) return yield* link.fails;
            return snapshot;
          }).pipe(
            Effect.ensuring(Effect.map(Clock.currentTimeMillis, (now) => void (read.end = now))),
          );
        }),
      thread: (...args) =>
        Effect.suspend(() =>
          link.detail ? Effect.fail(link.detail) : peer.service.thread(...args),
        ),
      workspace: (machine, project, thread) =>
        Effect.gen(function* () {
          probes.push({ machine, thread: thread!, at: yield* Clock.currentTimeMillis });
          if (link.workspaceMs(machine) === 0)
            return yield* peer.service.workspace(machine, project, thread);
          yield* Effect.sleep(link.workspaceMs(machine));
          return yield* timeout();
        }),
      dispatch: (machine, command, ...rest) =>
        Effect.gen(function* () {
          if (command.type === "thread.turn.start")
            starts.push({ id: command.message.messageId, at: yield* Clock.currentTimeMillis });
          return yield* peer.service.dispatch(machine, command, ...rest);
        }),
    });
    const home = {
      ...peerProject,
      id: ProjectId.make("project-1"),
      assistant: { coordinatorThreadId: ThreadId.make("coordinator") },
    };
    const coordinator = makePeerThread("coordinator", { projectId: home.id });
    const layer = Layer.effect(RemoteAgentBridge, makeRemoteAgentBridge).pipe(
      Layer.provide(RemoteAgentsLive),
      Layer.provide(machines),
      Layer.provide(Layer.succeed(RemoteAgentStore, store)),
      Layer.provide(
        Layer.mock(ProjectionSnapshotQuery)({
          getProjectShellById: () => Effect.succeed(Option.some(home)),
          getThreadShellById: (id) =>
            Effect.succeed(id === coordinator.id ? Option.some(coordinator) : Option.none()),
        }),
      ),
      Layer.provide(
        Layer.mock(OrchestrationEngineService)({
          latestSequence: Effect.sync(() => appended.length),
          dispatch: (command) => Effect.sync(() => ({ sequence: appended.push(command) })),
          readEvents: (after) => {
            const command = appended[after];
            return command?.type !== "thread.message.user.append"
              ? Stream.empty
              : Stream.succeed({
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
      ),
      Layer.provide(Layer.mock(AgentCompletionReactor)({ enqueueProject: () => Effect.void })),
      Layer.provide(SqlitePersistenceMemory),
    );
    const poll = (ms: number) =>
      Effect.gen(function* () {
        for (let at = 0; at < ms; at += STEP_MS) {
          yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));
          yield* TestClock.adjust(STEP_MS);
        }
        yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));
      });
    const pushes = () => appended.filter((c) => c.type === "thread.message.user.append");
    yield* Effect.gen(function* () {
      const bridge = yield* RemoteAgentBridge;
      yield* Effect.sleep(1).pipe(
        Effect.andThen(bridge.pollOnce.pipe(Effect.andThen(Effect.sleep(3_000)), Effect.forever)),
        Effect.forkScoped,
      );
      yield* use({ peer, store, link, reads, probes, starts, pushes, poll });
    }).pipe(Effect.provide(layer), Effect.scoped);
    return { reads };
  });

const get = (store: RemoteAgentStoreShape, id = "remote-1") =>
  Effect.map(store.get(id), Option.getOrThrow);

/** One agent whose request is finished on its machine. */
const finished = (
  h: { peer: ReturnType<typeof makeFakePeer>; store: RemoteAgentStoreShape },
  record: Partial<RemoteAgentRecord> = {},
) =>
  Effect.gen(function* () {
    h.peer.threads.set("remote-1", makePeerThread("remote-1", { latestTurn: completedTurn }));
    h.peer.details.set("remote-1", { messages: answered });
    yield* h.store.put(makeRecord({ inFlight: request, ...record }));
  });

describe("a slow answer", () => {
  it.effect("is used when it arrives, however long another machine keeps the pass", () =>
    slowAnswer((h) =>
      Effect.gen(function* () {
        h.link.readMs = (machine) => (machine === "mini" ? 7_000 : 0);
        h.link.workspaceMs = (machine) => (machine === "mini" ? 0 : 3_000);
        h.peer.threads.set("remote-1", makePeerThread("remote-1"));
        yield* h.store.put(makeRecord({ queuedSends: [queued("m2")] }));
        for (let i = 0; i < 20; i++) {
          h.peer.threads.set(`other-${i}`, makePeerThread(`other-${i}`));
          yield* h.store.put(makeRecord({ threadId: `other-${i}`, machineId: "other" }));
        }
        yield* h.poll(15_000);
        expect(h.starts.map((start) => start.at)).toEqual([7_001]);
        // Settled on its own machine: nothing that was read before may wake it.
        h.peer.threads.set("remote-1", makePeerThread("remote-1", { settledAt: iso(15_000) }));
        yield* h.poll(120_000);
        expect(h.starts).toHaveLength(1);
        // Never two polls of one machine at once, also while the answer is still being applied.
        for (const machine of ["mini", "other"]) {
          const own = h.reads.filter((read) => read.machine === machine);
          expect(own.length).toBeGreaterThan(2);
          for (const [index, read] of own.slice(1).entries()) {
            expect(read.at).toBeGreaterThanOrEqual(own[index]!.end!);
            for (const probe of h.probes.filter((one) => one.machine === machine))
              if (h.link.workspaceMs(machine) > 0)
                expect(read.at >= probe.at + 3_000 || read.at <= probe.at).toBe(true);
          }
        }
      }),
    ),
  );

  it.effect("judges nobody once it is too old, and the next one starts with who was left", () =>
    slowAnswer((h) =>
      Effect.gen(function* () {
        h.link.readMs = () => 7_000;
        h.link.workspaceMs = () => 3_000;
        for (let i = 0; i < 20; i++) {
          h.peer.threads.set(`a-${i}`, makePeerThread(`a-${i}`));
          yield* h.store.put(makeRecord({ threadId: `a-${i}` }));
        }
        yield* h.poll(150_000);
        for (const probe of h.probes) {
          const read = h.reads.findLast((one) => one.end !== null && one.end <= probe.at)!;
          expect(probe.at - read.at).toBeLessThanOrEqual(25_000);
        }
        expect(new Set(h.probes.map((probe) => probe.thread)).size).toBe(20);
      }),
    ),
  );

  it.effect("is thrown away and read again when it is too old on arrival", () =>
    slowAnswer((h) =>
      Effect.gen(function* () {
        // As after this machine slept in the middle of a read.
        h.link.readMs = () => (h.reads.length === 1 ? 40_000 : 1_000);
        yield* finished(h);
        yield* h.poll(40_500);
        expect(h.pushes()).toHaveLength(0);
        yield* h.poll(10_000);
        expect(h.pushes()).toHaveLength(1);
      }),
    ),
  );

  it.effect("is dropped with the last agent of its machine", () =>
    slowAnswer((h) =>
      Effect.gen(function* () {
        h.link.readMs = () => 14_000;
        const same = makeRecord({ queuedSends: [queued("m2")] });
        h.peer.threads.set("remote-1", makePeerThread("remote-1"));
        yield* h.store.put(same);
        yield* h.poll(2_000);
        yield* h.store.remove("remote-1");
        yield* h.poll(8_000);
        expect(h.reads.map((read) => read.end! < 11_000)).toEqual([true]);
        // The same record comes back, settled on its machine meanwhile.
        h.peer.threads.set("remote-1", makePeerThread("remote-1", { settledAt: iso(9_000) }));
        yield* h.store.put(same);
        yield* h.poll(60_000);
        expect(h.reads.length).toBeGreaterThan(1);
        expect(h.starts).toHaveLength(0);
      }),
    ),
  );

  it.effect("delivers a result once although the record keeps changing", () =>
    slowAnswer((h) =>
      Effect.gen(function* () {
        h.link.readMs = () => 8_000;
        yield* finished(h, { manager: true });
        for (let round = 0; round < 10; round++) {
          yield* h.poll(6_000);
          // A worker's receipt and a message behind the first one, as a busy manager gets them.
          yield* h.store.update("remote-1", (record) => ({
            ...record,
            resultReceipts: [...(record.resultReceipts ?? []), `receipt-${round}`],
            title: `Pricing ${round}`,
          }));
          if (round < 3) expect(h.pushes().length).toBe(round === 0 ? 0 : 1);
        }
        expect(h.pushes()).toHaveLength(1);
      }),
    ),
  );

  it.effect("does not count a copy of the same record as a change", () =>
    slowAnswer(
      (h) =>
        Effect.gen(function* () {
          h.link.readMs = () => 8_000;
          yield* finished(h);
          yield* h.poll(9_000);
          expect(h.pushes()).toHaveLength(1);
        }),
      (store) => ({
        ...store,
        list: Effect.map(store.list, (records) => records.map((one) => structuredClone(one))),
      }),
    ),
  );

  it.effect("does not act on a send, hold, Stop, handoff or settle it cannot know about", () =>
    Effect.gen(function* () {
      const handoff = { placement: null, note: null, requestedAt: TEST_NOW };
      const waiting = { queuedSends: [queued("m2")] };
      const changes: Array<[Partial<RemoteAgentRecord>, Partial<RemoteAgentRecord>]> = [
        [waiting, { queuedSends: [queued("m3", iso(4_000))] }],
        [waiting, { waitId: "held" }],
        [{ ...waiting, waitId: "held" }, { waitId: null }],
        [waiting, { stoppingAt: iso(4_000) }],
        [{ ...waiting, stoppingAt: TEST_NOW }, { stoppingAt: null }],
        [{ ...waiting, handoff: handoff as never }, { handoff: null }],
        [waiting, { state: "settled", endedAt: iso(4_000) }],
      ];
      for (const [before, change] of changes)
        yield* slowAnswer((h) =>
          Effect.gen(function* () {
            h.link.readMs = () => 8_000;
            h.peer.threads.set("remote-1", makePeerThread("remote-1"));
            yield* h.store.put(makeRecord(before));
            yield* h.poll(4_000);
            yield* h.store.update("remote-1", (record) => ({ ...record, ...change }));
            yield* h.poll(5_000);
            expect(h.reads.filter((read) => read.end !== null)).toHaveLength(1);
            // @effect-diagnostics-next-line preferSchemaOverJson:off - names the case in a failure.
            expect(h.starts, JSON.stringify([before, change])).toHaveLength(0);
            expect((yield* get(h.store)).queuedSends).toHaveLength(1);
          }),
        );
    }),
  );

  it.effect(
    "does not fail a request sent after it began, or lose an agent started or moved since",
    () =>
      slowAnswer((h) =>
        Effect.gen(function* () {
          h.link.readMs = () => 8_000;
          const old = { createdAt: iso(-200_000), state: "pending" as const };
          const sent = { inFlight: { ...request, sentAt: iso(4_000) } };
          // What each agent was when the read began, and what it is once the machine has it.
          const agents: Record<string, [Partial<RemoteAgentRecord>, Partial<RemoteAgentRecord>]> = {
            sent: [{}, sent],
            started: [{ state: "pending", createAttempted: true }, { state: "open" }],
            created: [{ ...old, createAttempted: false }, { createAttempted: true }],
            moved: [{ peerProjectId: "old-project" }, { peerProjectId: "peer-project" }],
          };
          h.peer.threads.set("sent", makePeerThread("sent", { session: endedSession }));
          for (const [threadId, [before]] of Object.entries(agents))
            yield* h.store.put(makeRecord({ threadId, ...before }));
          yield* h.poll(4_000);
          for (const [id, [before, change]] of Object.entries(agents)) {
            const { createdAt } = makeRecord(before);
            h.peer.threads.set(id, makePeerThread(id, { createdAt, latestTurn: completedTurn }));
            h.peer.details.set(id, { messages: answered });
            yield* h.store.update(id, (record) => ({ ...record, ...change }));
          }
          yield* h.poll(5_000);
          expect(h.pushes()).toHaveLength(0);
          for (const [id, state] of [
            ["sent", "open"],
            ["started", "open"],
            ["created", "pending"],
            ["moved", "open"],
          ] as const)
            expect((yield* get(h.store, id)).state, id).toBe(state);
          yield* h.poll(20_000);
          expect(h.pushes()).toHaveLength(1);
          // @effect-diagnostics-next-line preferSchemaOverJson:off - looks for the words anywhere in the command.
          expect(JSON.stringify(h.pushes())).not.toContain("failed to start");
        }),
      ),
  );

  it.effect("does not end a message queued after it began", () =>
    slowAnswer((h) =>
      Effect.gen(function* () {
        h.link.readMs = () => 8_000;
        const thread = (settledAt: number) =>
          h.peer.threads.set("remote-1", makePeerThread("remote-1", { settledAt: iso(settledAt) }));
        thread(0);
        yield* h.store.put(makeRecord({ queuedSends: [queued("m1")] }));
        yield* h.poll(4_000);
        // Settled again there, and a message meant to wake it from that.
        thread(3_000);
        yield* h.store.update("remote-1", (record) => ({
          ...record,
          queuedSends: [...record.queuedSends, queued("m2", iso(4_000), iso(3_000))],
        }));
        yield* h.poll(5_000);
        expect((yield* get(h.store)).queuedSends.map((send) => send.text)).toEqual(["m2"]);
        yield* h.poll(20_000);
        expect(h.starts.map((start) => start.id)).toEqual([queued("m2").messageId]);
      }),
    ),
  );

  it.effect("measures a start's grace from when the read began", () =>
    slowAnswer((h) =>
      Effect.gen(function* () {
        h.link.readMs = () => 14_000;
        const session = { ...endedSession, status: "stopped" as const };
        // Sent just before the read, which therefore cannot show its turn yet.
        yield* finished(h, { inFlight: { ...request, sentAt: iso(-3_000) } });
        h.peer.threads.set("remote-1", makePeerThread("remote-1", { session }));
        yield* h.poll(2_000);
        h.peer.threads.set("remote-1", makePeerThread("remote-1", { latestTurn: completedTurn }));
        yield* h.poll(13_000);
        expect(h.reads[0]!.end).toBe(14_001);
        expect(h.pushes()).toHaveLength(0);
        yield* h.poll(20_000);
        expect(h.pushes()).toHaveLength(1);
        // @effect-diagnostics-next-line preferSchemaOverJson:off - looks for the words anywhere in the command.
        expect(JSON.stringify(h.pushes())).toContain("Plan B wins.");
      }),
    ),
  );
});

describe("a message queued for an agent", () => {
  const waiting = (h: { peer: ReturnType<typeof makeFakePeer>; store: RemoteAgentStoreShape }) => {
    h.peer.threads.set("remote-1", makePeerThread("remote-1"));
    return h.store.put(makeRecord({ queuedSends: [queued("m2")] }));
  };
  const cases = [
    ["settled there during the read", { settledAt: iso(4_000) }],
    [
      "busy there since the read began",
      { latestTurn: { ...completedTurn, state: "running" as const } },
    ],
  ] as const;
  for (const [name, change] of cases)
    it.effect(`does not reach one that was ${name}`, () =>
      slowAnswer((h) =>
        Effect.gen(function* () {
          h.link.readMs = () => 14_000;
          yield* waiting(h);
          yield* h.poll(4_000);
          h.peer.threads.set("remote-1", makePeerThread("remote-1", change));
          yield* h.poll(11_000);
          expect(h.starts).toHaveLength(0);
          expect((yield* get(h.store)).queuedSends).toHaveLength(1);
        }),
      ),
    );

  it.effect("waits while that check gets no answer, then goes out once", () =>
    slowAnswer((h) =>
      Effect.gen(function* () {
        h.link.readMs = () => 8_000;
        h.link.detail = timeout();
        yield* waiting(h);
        yield* h.poll(40_000);
        expect(h.starts).toHaveLength(0);
        expect((yield* get(h.store)).queuedSends).toHaveLength(1);
        h.link.detail = null;
        yield* h.poll(40_000);
        expect(h.starts).toHaveLength(1);
      }),
    ),
  );

  it.effect("needs no check after a quick answer", () =>
    slowAnswer((h) =>
      Effect.gen(function* () {
        h.link.detail = timeout();
        yield* waiting(h);
        yield* h.poll(2_000);
        expect(h.starts).toHaveLength(1);
      }),
    ),
  );
});

describe("a slow read that fails", () => {
  it.effect("marks the agents of now, not those of when it began", () =>
    slowAnswer((h) =>
      Effect.gen(function* () {
        h.link.readMs = () => 10_000;
        h.link.fails = timeout();
        h.peer.state.linkUp = false;
        yield* h.store.put(makeRecord());
        yield* h.poll(5_000);
        yield* h.store.update("remote-1", (record) => ({ ...record, queuedSends: [queued("m2")] }));
        yield* h.store.put(makeRecord({ threadId: "remote-2" }));
        yield* h.store.put(makeRecord({ threadId: "elsewhere", machineId: "far" }));
        yield* h.poll(5_500);
        expect(h.reads.filter((read) => read.machine === "mini")).toHaveLength(1);
        expect((yield* get(h.store)).unreachableSince).toBeTruthy();
        expect((yield* get(h.store, "remote-2")).unreachableSince).toBeTruthy();
        expect((yield* get(h.store, "elsewhere")).unreachableSince).toBeUndefined();
      }),
    ),
  );

  it.effect("frees its machine for the next one when it dies", () =>
    slowAnswer((h) =>
      Effect.gen(function* () {
        h.link.readMs = () => 7_000;
        h.link.fails = "dies";
        yield* finished(h);
        yield* h.poll(8_000);
        h.link.fails = null;
        yield* h.poll(20_000);
        expect(h.pushes()).toHaveLength(1);
      }),
    ),
  );

  it.effect("ends with the server", () =>
    Effect.gen(function* () {
      const { reads } = yield* slowAnswer((h) =>
        Effect.gen(function* () {
          h.link.readMs = () => 3_600_000;
          yield* h.store.put(makeRecord());
          yield* h.poll(9_000);
          expect(h.reads.map((read) => read.end)).toEqual([null]);
        }),
      );
      expect(reads.map((read) => read.end)).toEqual([9_000]);
    }),
  );
});

describe("a closed manager's waiting result", () => {
  it.effect("that cannot be passed on leaves the machine's other agents alone", () =>
    slowAnswer((h) =>
      Effect.gen(function* () {
        const receipt = "cp-push:child:req";
        h.link.readMs = () => 4_000;
        h.link.short = timeout(STILL_ANSWERING);
        h.peer.threads.set("manager", makePeerThread("manager", { settledAt: TEST_NOW }));
        yield* h.store.put(
          makeRecord({
            threadId: "manager",
            manager: true,
            resultReceipts: [receipt],
            queuedSends: [
              {
                messageId: `cp-remote-send:manager:result:${encodeURIComponent(receipt)}`,
                text: "done",
                replyTo: "coordinator",
                queuedAt: TEST_NOW,
                sender: { id: "child", title: "Child" },
              },
            ],
          }),
        );
        yield* finished(h);
        yield* h.poll(6_000);
        expect(h.pushes()).toHaveLength(1);
        // It stays queued until its own check gets an answer.
        expect((yield* get(h.store, "manager")).queuedSends).toHaveLength(1);
        yield* h.poll(20_000);
        expect(h.pushes()).toHaveLength(1);
      }),
    ),
  );
});
