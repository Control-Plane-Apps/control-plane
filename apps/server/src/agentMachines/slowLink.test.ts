import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  EventId,
  ExecutionEnvironmentDescriptor,
  type OrchestrationCommand,
  ProjectId,
  ThreadId,
} from "@cp/contracts";
import {
  HostProcessEnvironment,
  HostProcessHomeDirectory,
  HostProcessPlatform,
} from "@cp/shared/hostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/unstable/http/HttpClient";
import * as HttpClientResponse from "effect/unstable/http/HttpClientResponse";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { AgentCompletionReactor } from "../orchestration/AgentCompletionReactor.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  AGENT_MACHINE_PROTOCOL_VERSION,
  provesUnsent,
  REACH_ROUTE_PATH,
  STILL_ANSWERING,
} from "./AgentMachineClient.ts";
import { AgentMachines, AgentMachinesLive, type AgentMachinesShape } from "./AgentMachines.ts";
import { LocalStallMeter } from "./linkLiveness.ts";
import { encodeTokenSecret } from "./machineToken.ts";
import { limitBeforeSend, withSendDeadline } from "./patientShell.ts";
import { makeRemoteAgentBridge, RemoteAgentBridge } from "./RemoteAgentBridge.ts";
import { RemoteAgents, RemoteAgentsLive } from "./RemoteAgents.ts";
import { RemoteAgentStore } from "./RemoteAgentStore.ts";
import {
  makePeerThread,
  makeRecord,
  MemoryRemoteAgentStore,
  peerProject,
  TEST_NOW,
} from "./testFixtures.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);
const decodeCommand = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ commandId: Schema.String })),
);
const LINK_DELAY_MS = 750;
const CHUNK_MS = 500;
const STEP_MS = 250;

interface Peer {
  /** How long any answer takes to begin. */
  delayMs: number;
  /** How much longer a read of one thread takes. */
  threadMs: number;
  /** How long its answer to a start takes. It has the message at once. */
  startMs: number;
  /** How much longer the identity check takes: it opens the connection. */
  connectMs: number;
  /** What its agents wrote and were told. */
  messages: Record<string, ReadonlyArray<object>>;
  /** How long the shell's body takes after its first bytes. */
  bodyMs: number;
  /** How much longer it is silent once, in the middle of a body. */
  pauseMs: number;
  /** Where the peer stops: refuses connections, never answers, or goes silent this far into a body. */
  gone: "refused" | "silent" | number | null;
  status: number;
  contentType: string;
  environmentId: string;
  threads: Array<ReturnType<typeof makePeerThread>>;
  workspaceRoot: string;
  /** When each shell was asked for. */
  readonly shells: Array<number>;
  /** Ids of the commands it took. */
  readonly took: Array<string>;
  /** How many cross-server requests reached it. It never answers one. */
  reached: number;
}

const makePeer = (id: string): Peer => ({
  delayMs: LINK_DELAY_MS,
  threadMs: 0,
  startMs: 0,
  connectMs: 0,
  messages: {},
  bodyMs: 0,
  pauseMs: 0,
  gone: null,
  status: 200,
  contentType: "application/json",
  environmentId: id,
  threads: [makePeerThread(`${id}-agent`)],
  workspaceRoot: "/work/acme",
  shells: [],
  took: [],
  reached: 0,
});

const descriptor = (environmentId: string) => ({
  environmentId,
  label: environmentId,
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.0.149",
  orchestrationProtocolVersion: AGENT_MACHINE_PROTOCOL_VERSION,
  capabilities: {},
});

/** The effect with the services of here, to run beside the polls. */
const bound = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.context<R>(), (context) => Effect.provideContext(effect, context));

/** Lets every promise a body read is made of settle. Nothing here waits for time or the disk. */
const settle = Effect.promise(async () => {
  for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
});

/** Real polling against made-up machines, on the test clock. */
const slowLink = <A, E>(
  use: (h: {
    readonly mini: Peer;
    readonly mac: Peer;
    readonly stall: { ms: number };
    /** Texts passed on to the thread that asked. */
    readonly pushes: () => ReadonlyArray<string>;
    /** Polls as the server does for this long and returns when `mini` was first marked, in ms. */
    readonly poll: (ms: number) => Effect.Effect<number | null>;
  }) => Effect.Effect<
    A,
    E,
    RemoteAgentBridge | RemoteAgentStore | AgentMachines | RemoteAgents | Scope.Scope
  >,
) =>
  Effect.gen(function* () {
    const peers: Record<string, Peer> = { mini: makePeer("mini"), mac: makePeer("mac") };
    const stall = { ms: 0 };
    const appended: Array<OrchestrationCommand> = [];
    const pushes = () =>
      appended.flatMap((command) =>
        command.type === "thread.message.user.append" ? [command.message.text] : [],
      );
    const scope = yield* Effect.scope;
    const http = HttpClient.make((request, url) =>
      Effect.gen(function* () {
        const peer = peers[url.hostname.split(".")[0]!]!;
        if (peer.gone === "refused") return yield* Effect.fail(new Error("ECONNREFUSED") as never);
        const isShell = url.pathname === "/api/orchestration/shell";
        if (isShell) peer.shells.push(yield* Clock.currentTimeMillis);
        yield* Effect.sleep(peer.delayMs);
        if (peer.gone === "silent") return yield* Effect.never;
        const answer = (body: string | ReadableStream<Uint8Array>, status = 200) =>
          HttpClientResponse.fromWeb(
            request,
            new Response(body, { status, headers: { "content-type": peer.contentType } }),
          );
        if (url.pathname === "/.well-known/t3/environment") {
          yield* Effect.sleep(peer.connectMs);
          return answer(encodeJson(descriptor(peer.environmentId)));
        }
        if (url.pathname.endsWith("/workspace"))
          return answer(
            encodeJson({
              workspace: { root: peer.workspaceRoot, branch: "main", commit: "a".repeat(40) },
              idle: true,
            }),
          );
        if (url.pathname === REACH_ROUTE_PATH) {
          peer.reached++;
          return yield* Effect.never;
        }
        if (request.method === "POST" && request.body._tag === "Uint8Array") {
          const command = decodeCommand(new TextDecoder().decode(request.body.body));
          if (!peer.took.includes(command.commandId)) peer.took.push(command.commandId);
          yield* Effect.sleep(peer.startMs);
          return answer(encodeJson({ sequence: peer.took.length }));
        }
        const read = peer.threads.find((one) => url.pathname.endsWith(`/threads/${one.id}`));
        if (read) yield* Effect.sleep(peer.threadMs);
        if (read)
          return answer(
            encodeJson({
              snapshotSequence: 1,
              thread: {
                ...read,
                deletedAt: null,
                messages: peer.messages[read.id] ?? [],
                proposedPlans: [],
                activities: [],
                checkpoints: [],
              },
              page: {
                snapshotSequence: 1,
                beforeCursor: null,
                hasMore: false,
                agentTurns: (peer.messages[read.id] ?? []).flatMap((message: any) =>
                  message.role === "user"
                    ? [{ requestId: message.id, turnId: message.turnId, state: "completed" }]
                    : [],
                ),
              },
            }),
          );
        if (!isShell) return answer("{}", 404);
        if (peer.status !== 200) return answer("{}", peer.status);
        const bytes = new TextEncoder().encode(
          encodeJson({
            snapshotSequence: 1,
            projects: [peerProject],
            threads: peer.threads,
            updatedAt: TEST_NOW,
          }),
        );
        const chunks = Math.ceil(peer.bodyMs / CHUNK_MS) + 1;
        const size = Math.ceil(bytes.length / chunks);
        let body!: ReadableStreamDefaultController<Uint8Array>;
        const stream = new ReadableStream<Uint8Array>({
          start: (controller) => void (body = controller),
        });
        yield* Effect.gen(function* () {
          for (let sent = 0; sent < chunks; sent++) {
            if (typeof peer.gone === "number" && sent * CHUNK_MS >= peer.gone) return;
            if (sent > 0) yield* Effect.sleep(CHUNK_MS);
            if (sent === chunks >> 1) yield* Effect.sleep(peer.pauseMs);
            // The reader may have hung up, or the peer may be gone by now.
            if (peer.gone === "silent" || body.desiredSize === null) return;
            yield* Effect.try(() => body.enqueue(bytes.subarray(sent * size, (sent + 1) * size)));
          }
          yield* Effect.try(() => body.close());
        }).pipe(Effect.ignore, Effect.forkIn(scope));
        return answer(stream);
      }),
    );
    const home = {
      ...peerProject,
      id: ProjectId.make("project-1"),
      workspaceRoot: "/work/acme",
      assistant: { coordinatorThreadId: ThreadId.make("coordinator") },
    };
    const link = (id: string) => ({
      label: id,
      baseUrl: `https://${id}.example.test`,
      enabled: true,
      preference: 50 as const,
    });
    const machines = AgentMachinesLive.pipe(
      Layer.provide(Layer.succeed(LocalStallMeter, () => stall.ms)),
      Layer.provide(Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([]) })),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
      Layer.provide(
        ServerSettings.layerTest({
          agentPlacement: { machines: { mini: link("mini"), mac: link("mac") } },
        }),
      ),
      Layer.provide(
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("env-home")),
          getDescriptor: Effect.succeed(decodeDescriptor(descriptor("env-home"))),
        }),
      ),
      Layer.provide(
        Layer.mock(ServerSecretStore.ServerSecretStore)({
          get: () =>
            Effect.succeed(
              Option.some(
                new TextEncoder().encode(
                  encodeTokenSecret({ token: "made-up", expiresAt: "2099-01-01T00:00:00.000Z" }),
                ),
              ),
            ),
        }),
      ),
      Layer.provide(Layer.succeed(HostProcessPlatform, "linux")),
      Layer.provide(Layer.succeed(HostProcessEnvironment, {})),
      Layer.provide(Layer.succeed(HostProcessHomeDirectory, "/synthetic/home")),
    );
    const layer = Layer.effect(RemoteAgentBridge, makeRemoteAgentBridge).pipe(
      Layer.provideMerge(RemoteAgentsLive),
      Layer.provideMerge(machines),
      Layer.provideMerge(MemoryRemoteAgentStore),
      Layer.provide(
        Layer.mock(ProjectionSnapshotQuery)({
          getShellSnapshot: () =>
            Effect.succeed({
              snapshotSequence: 1,
              projects: [home],
              threads: [],
              updatedAt: TEST_NOW,
            }),
          getProjectShellById: () => Effect.succeed(Option.some(home)),
          getThreadShellById: (id) =>
            Effect.succeed(
              id === "coordinator"
                ? Option.some(makePeerThread(id, { projectId: home.id }))
                : Option.none(),
            ),
        }),
      ),
      Layer.provide(
        Layer.mock(OrchestrationEngineService)({
          latestSequence: Effect.sync(() => appended.length),
          dispatch: (command) =>
            Effect.sync(() => {
              const prior = appended.findIndex((item) => item.commandId === command.commandId);
              return { sequence: prior < 0 ? appended.push(command) : prior + 1 };
            }),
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
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "cp-slow-link-" })),
      Layer.provide(NodeServices.layer),
    );
    return yield* Effect.gen(function* () {
      const bridge = yield* RemoteAgentBridge;
      const store = yield* RemoteAgentStore;
      yield* store.put(makeRecord({ threadId: "mini-agent", machineId: "mini" }));
      yield* bridge.pollOnce.pipe(
        Effect.andThen(Effect.sleep(3_000)),
        Effect.forever,
        Effect.forkScoped,
      );
      const poll = (ms: number) =>
        Effect.gen(function* () {
          let marked: number | null = null;
          for (let at = 0; at < ms; at += STEP_MS) {
            yield* settle;
            yield* TestClock.adjust(STEP_MS);
            yield* settle;
            const record = Option.getOrThrow(yield* store.get("mini-agent").pipe(Effect.orDie));
            if (record.unreachableSince) marked ??= at + STEP_MS;
          }
          return marked;
        });
      // Starts from a link that works.
      expect(yield* poll(5_000)).toBeNull();
      return yield* use({ mini: peers.mini!, mac: peers.mac!, stall, pushes, poll });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped);

const agent = Effect.gen(function* () {
  const store = yield* RemoteAgentStore;
  return Option.getOrThrow(yield* store.get("mini-agent"));
});

/** Asks `mini` twice with the short limit, `afterMs` from now, and lists how the calls ended. */
const cutOffCalls = (machines: AgentMachinesShape, afterMs = 0) =>
  Effect.gen(function* () {
    const codes: Array<string | undefined> = [];
    yield* Effect.sleep(afterMs).pipe(
      Effect.andThen(
        Effect.flip(machines.shell("mini", { fresh: true })).pipe(
          Effect.tap((error) => Effect.sync(() => codes.push(error.code))),
          Effect.repeat({ times: 1 }),
        ),
      ),
      Effect.forkScoped,
    );
    return codes;
  });

describe("a machine that answers slowly", () => {
  for (const bodyMs of [2_000, 4_000, 8_000])
    it.effect(`is polled to the end and never marked: ${bodyMs} ms body`, () =>
      slowLink(({ mini, poll }) =>
        Effect.gen(function* () {
          mini.bodyMs = bodyMs;
          const updatedAt = "2026-09-01T10:00:00.000Z";
          mini.threads = [makePeerThread("mini-agent", { updatedAt })];
          expect(yield* poll(60_000)).toBeNull();
          expect((yield* agent).lastActivityAt).toBe(updatedAt);
        }),
      ),
    );

  it.effect("is marked when no whole answer comes for a minute, though bytes do", () =>
    slowLink(({ mini, poll }) =>
      Effect.gen(function* () {
        // The same for a peer too slow to finish and a proxy that trickles JSON.
        mini.bodyMs = 600_000;
        const asked = mini.shells.length;
        expect(yield* poll(60_000)).toBeNull();
        // Each read is given up after 15 s and asked again.
        expect(mini.shells.length - asked).toBeGreaterThanOrEqual(3);
        expect(yield* poll(60_000)).not.toBeNull();
        // One whole answer starts the minute anew.
        mini.bodyMs = 0;
        yield* poll(40_000);
        expect((yield* agent).unreachableSince).toBeUndefined();
        mini.bodyMs = 600_000;
        expect(yield* poll(60_000)).toBeNull();
      }),
    ),
  );

  it.effect("neither forgives misses nor brings a lost link back with a cut-off answer", () =>
    slowLink(({ mini, poll }) =>
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        mini.gone = "silent";
        expect(yield* poll(10_000)).toBeNull();
        mini.gone = null;
        mini.bodyMs = 600_000;
        expect(yield* poll(18_000)).toBeNull();
        mini.gone = "silent";
        expect(yield* poll(16_000)).not.toBeNull();
        expect(yield* machines.isReachable("mini")).toBe(false);
        mini.gone = null;
        yield* poll(40_000);
        expect(yield* machines.isReachable("mini")).toBe(false);
      }),
    ),
  );

  it.effect("is not marked while it flaps between fast, slow and one lost answer", () =>
    slowLink(({ mini, poll }) =>
      Effect.gen(function* () {
        for (let round = 0; round < 5; round++) {
          mini.bodyMs = 0;
          expect(yield* poll(6_000)).toBeNull();
          mini.bodyMs = 8_000;
          expect(yield* poll(16_000)).toBeNull();
          mini.gone = "silent";
          expect(yield* poll(4_000)).toBeNull();
          mini.gone = null;
        }
      }),
    ),
  );

  it.effect("stays up through callers that keep the short limit", () =>
    slowLink(({ mini, poll }) =>
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        mini.bodyMs = 8_000;
        const kinds: Array<string | undefined> = [];
        const waits: Array<number> = [];
        yield* Effect.gen(function* () {
          const from = yield* Clock.currentTimeMillis;
          const error = yield* Effect.flip(machines.shell("mini", { fresh: true }));
          kinds.push(`${error.kind} ${error.code}`);
          waits.push((yield* Clock.currentTimeMillis) - from);
        }).pipe(Effect.repeat({ times: 5 }), Effect.forkScoped);
        expect(yield* poll(30_000)).toBeNull();
        expect(kinds).toEqual(Array.from({ length: 6 }, () => `timeout ${STILL_ANSWERING}`));
        expect(waits).toEqual(Array.from({ length: 6 }, () => 3_000));
        expect(yield* machines.isReachable("mini")).toBe(true);
      }).pipe(Effect.scoped),
    ),
  );

  // Callers with the short limit are cut off earlier than the poll, with a code of their own.
  it.effect("keeps a lost link lost when a short caller's answer is cut off", () =>
    slowLink(({ mini, poll }) =>
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        mini.gone = "silent";
        expect(yield* poll(30_000)).not.toBeNull();
        expect(yield* machines.isReachable("mini")).toBe(false);
        mini.gone = null;
        mini.bodyMs = 600_000;
        const codes = yield* cutOffCalls(machines);
        yield* poll(10_000);
        expect(codes).toEqual([STILL_ANSWERING, STILL_ANSWERING]);
        expect(yield* machines.isReachable("mini")).toBe(false);
        // It still takes two whole answers.
        mini.bodyMs = 0;
        const reachable: Array<boolean> = [];
        const asked = mini.shells.length;
        yield* machines.shell("mini", { fresh: true }).pipe(
          Effect.andThen(machines.isReachable("mini")),
          Effect.tap((up) => Effect.sync(() => reachable.push(up))),
          Effect.repeat({ times: 1 }),
          Effect.forkScoped,
        );
        yield* poll(4_000);
        expect(mini.shells.length - asked).toBe(2);
        expect(reachable).toEqual([false, true]);
      }).pipe(Effect.scoped),
    ),
  );

  it.effect("keeps counting earlier misses when a short caller's answer is cut off", () =>
    slowLink(({ mini, poll }) =>
      Effect.gen(function* () {
        const codes = yield* cutOffCalls(yield* AgentMachines, 10_000);
        mini.gone = "silent";
        expect(yield* poll(10_000)).toBeNull();
        mini.gone = null;
        mini.bodyMs = 600_000;
        expect(yield* poll(18_000)).toBeNull();
        expect(codes).toContain(STILL_ANSWERING);
        // Too short for an outage that starts from nothing.
        mini.gone = "silent";
        expect(yield* poll(16_000)).not.toBeNull();
      }).pipe(Effect.scoped),
    ),
  );

  it.effect("loses the mark of an earlier outage and its hold", () =>
    slowLink(({ mini, poll }) =>
      Effect.gen(function* () {
        mini.gone = "silent";
        yield* poll(150_000);
        const away = yield* agent;
        expect(away.lastPhase).toBe("stale");
        expect(away.waitId).toBeTruthy();
        mini.gone = null;
        mini.bodyMs = 4_000;
        yield* poll(80_000);
        const back = yield* agent;
        expect(back.unreachableSince).toBeUndefined();
        expect(back.lastPhase).toBe("idle");
        expect(back.waitId).toBeNull();
      }),
    ),
  );

  it.effect("keeps the hold when another workspace answers", () =>
    slowLink(({ mini, poll }) =>
      Effect.gen(function* () {
        mini.gone = "silent";
        yield* poll(150_000);
        mini.gone = null;
        mini.bodyMs = 4_000;
        mini.workspaceRoot = "/work/other";
        yield* poll(80_000);
        expect((yield* agent).waitId).toBeTruthy();
      }),
    ),
  );

  it.effect("does not hold up another machine", () =>
    slowLink(({ mini, mac, poll }) =>
      Effect.gen(function* () {
        const store = yield* RemoteAgentStore;
        yield* store.put(makeRecord({ threadId: "mac-agent", machineId: "mac" }));
        mini.bodyMs = 12_000;
        yield* poll(60_000);
        const gaps = mac.shells.slice(1).map((at, index) => at - mac.shells[index]!);
        expect(gaps.length).toBeGreaterThan(5);
        expect(Math.max(...gaps)).toBeLessThanOrEqual(8_500);
      }),
    ),
  );

  it.effect("does not judge an agent by a read that began before it", () =>
    slowLink(({ mini, poll }) =>
      Effect.gen(function* () {
        const store = yield* RemoteAgentStore;
        mini.bodyMs = 8_000;
        const asked = mini.shells.length;
        for (let step = 0; step < 40 && mini.shells.length === asked; step++) yield* poll(STEP_MS);
        expect(mini.shells.length).toBe(asked + 1);
        // Created and started while the read is under way, so its answer lacks both.
        yield* poll(6_000);
        mini.threads = [makePeerThread("mini-agent"), makePeerThread("mini-new")];
        yield* store.put(makeRecord({ threadId: "mini-new", machineId: "mini" }));
        yield* poll(8_000);
        expect(Option.getOrThrow(yield* store.get("mini-new")).state).toBe("open");
        yield* poll(20_000);
        expect(Option.getOrThrow(yield* store.get("mini-new")).state).toBe("open");
      }),
    ),
  );
});

describe("a poll that has to connect first", () => {
  /** Two round trips of 1.5 s to connect and ask, then one for each request. */
  const farAway = (peer: Peer) => Object.assign(peer, { delayMs: 1_500, connectMs: 1_600 });
  const finished = (id: string, n = 1) => {
    const turnId = `turn-${n}` as never;
    const messageId = `cp-remote-send:${id}:m1`;
    return {
      thread: makePeerThread(id, {
        latestTurn: {
          turnId,
          state: "completed",
          requestedAt: TEST_NOW,
          startedAt: TEST_NOW,
          completedAt: TEST_NOW,
          assistantMessageId: null,
        },
      }),
      messages: [
        { role: "user", id: messageId, text: "Check the total" },
        { role: "assistant", id: `${id}-reply`, text: `Done by ${id}.` },
      ].map((message) => ({
        ...message,
        turnId,
        streaming: false,
        createdAt: TEST_NOW,
        updatedAt: TEST_NOW,
        ...(message.role === "user"
          ? { source: { kind: "agent", threadId: "coordinator", threadTitle: "Acme" } }
          : {}),
      })),
      record: makeRecord({
        threadId: id,
        machineId: "mini",
        inFlight: {
          messageId,
          replyTo: "coordinator",
          sentAt: TEST_NOW,
          baselineTurnId: null,
          suppressed: false,
        },
      }),
    };
  };

  it.effect("passes on every result once over a round trip of 1.5 s", () =>
    slowLink(({ mini, pushes, poll }) =>
      Effect.gen(function* () {
        const store = yield* RemoteAgentStore;
        // The identity last confirmed is forgotten after a minute, and after a miss.
        farAway(mini);
        yield* poll(61_000);
        const agents = [1, 2, 3, 4, 5].map((n) => finished(`mini-worker-${n}`));
        for (const { thread, messages, record } of agents) {
          mini.threads = [...mini.threads, thread];
          mini.messages[thread.id] = messages;
          yield* store.put(record);
        }
        expect(yield* poll(60_000)).toBeNull();
        expect(pushes()).toHaveLength(5);
        for (const { thread } of agents)
          expect(pushes().filter((text) => text.includes(`Done by ${thread.id}.`))).toHaveLength(1);
      }),
    ),
  );

  it.effect("keeps the machine up although other requests are cut at 3 s", () =>
    slowLink(({ mini, poll }) =>
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        farAway(mini);
        mini.threadMs = 5_000;
        const read = yield* bound(Effect.result(machines.thread("mini", "mini-agent", 1)));
        yield* read.pipe(Effect.andThen(Effect.sleep(1_000)), Effect.forever, Effect.forkScoped);
        expect(yield* poll(120_000)).toBeNull();
        expect(yield* machines.isReachable("mini")).toBe(true);
      }),
    ),
  );

  it.effect("does not delay the polls of another machine", () =>
    slowLink(({ mini, mac, poll }) =>
      Effect.gen(function* () {
        const store = yield* RemoteAgentStore;
        yield* store.put(makeRecord({ threadId: "mac-agent", machineId: "mac" }));
        yield* poll(3_000);
        Object.assign(mini, { delayMs: 5_500, bodyMs: 8_000 });
        const before = mac.shells.length;
        yield* poll(60_000);
        const gaps = mac.shells.slice(before).map((at, i, all) => (i ? at - all[i - 1]! : 0));
        expect(gaps.length).toBeGreaterThan(5);
        // One pass waits up to 5 s for a slow machine, then the usual 3 s follow.
        expect(Math.max(...gaps)).toBeLessThanOrEqual(8_500);
      }),
    ),
  );

  it.effect("ends within 21 s at the slowest, so its answer is still used", () =>
    slowLink(({ mini, poll }) =>
      Effect.gen(function* () {
        Object.assign(mini, { delayMs: 5_900, bodyMs: 9_000 });
        // Past the minute after which the identity is asked for again.
        expect(yield* poll(130_000)).toBeNull();
        const updatedAt = "2026-09-01T10:00:00.000Z";
        mini.threads = [makePeerThread("mini-agent", { updatedAt })];
        yield* poll(50_000);
        expect((yield* agent).lastActivityAt).toBe(updatedAt);
      }),
    ),
  );

  for (const lag of [0.1, 0.15, 0.2, 0.3])
    it.effect(`marks a silent machine while this one lags by ${lag * 100} %`, () =>
      slowLink(({ mini, stall, poll }) =>
        Effect.gen(function* () {
          mini.gone = "silent";
          let marked: number | null = null;
          for (let ms = 0; ms < 90_000 && marked === null; ms += STEP_MS) {
            stall.ms += STEP_MS * lag;
            if ((yield* poll(STEP_MS)) !== null) marked = ms + STEP_MS;
          }
          expect(marked).not.toBeNull();
          expect(marked).toBeLessThanOrEqual(30_000);
        }),
      ),
    );

  for (const lag of [0.2, 0.3])
    it.effect(`leaves a slow machine up while this one lags by ${lag * 100} %`, () =>
      slowLink(({ mini, stall, poll }) =>
        Effect.gen(function* () {
          Object.assign(farAway(mini), { bodyMs: 8_000 });
          for (let ms = 0; ms < 150_000; ms += STEP_MS) {
            stall.ms += STEP_MS * lag;
            expect(yield* poll(STEP_MS)).toBeNull();
          }
        }),
      ),
    );

  for (const hangMs of [1_500, 1_900])
    it.effect(`leaves it up when this machine hangs for ${hangMs} ms while a body pauses`, () =>
      slowLink(({ mini, stall, poll }) =>
        Effect.gen(function* () {
          const machines = yield* AgentMachines;
          Object.assign(farAway(mini), { bodyMs: 4_000, pauseMs: 3_000 });
          let reads = mini.shells.length;
          for (let ms = 0; ms < 150_000; ms += STEP_MS) {
            // Once in each read, so every one of them is cut while this machine hangs.
            if (mini.shells.length > reads) {
              reads = mini.shells.length;
              stall.ms += hangMs;
            }
            expect(yield* poll(STEP_MS)).toBeNull();
          }
          expect(yield* machines.isReachable("mini")).toBe(true);
        }),
      ),
    );
});

describe("a machine that is gone", () => {
  // Before slow answers were waited for, the same cases took 12, 18 and 20 seconds.
  for (const [name, gone, bodyMs, limitMs] of [
    ["refuses connections", "refused", 0, 12_000],
    ["never answers", "silent", 0, 22_500],
    ["goes silent after the first bytes", CHUNK_MS, 8_000, 23_000],
    ["goes silent in the middle of a slow body", 4_000, 8_000, 32_000],
  ] as const)
    it.effect(`is still marked: ${name}`, () =>
      slowLink(({ mini, poll }) =>
        Effect.gen(function* () {
          mini.gone = gone;
          mini.bodyMs = bodyMs;
          const marked = yield* poll(60_000);
          expect(marked).not.toBeNull();
          expect(marked).toBeLessThanOrEqual(limitMs);
        }),
      ),
    );

  it.effect("is still marked when it vanishes in the middle of a slow body", () =>
    slowLink(({ mini, poll }) =>
      Effect.gen(function* () {
        mini.bodyMs = 8_000;
        const asked = mini.shells.length;
        for (let step = 0; step < 40 && mini.shells.length === asked; step++) yield* poll(STEP_MS);
        yield* poll(2_500);
        mini.gone = "silent";
        const marked = yield* poll(60_000);
        expect(marked).not.toBeNull();
        // Before slow answers were waited for, this took 12.5 seconds.
        expect(marked).toBeLessThanOrEqual(20_000);
      }),
    ),
  );

  it.effect("is still marked when a page that is not the peer's trickles in", () =>
    slowLink(({ mini, poll }) =>
      Effect.gen(function* () {
        mini.bodyMs = 30_000;
        mini.contentType = "text/html";
        expect(yield* poll(30_000)).not.toBeNull();
      }),
    ),
  );

  it.effect("is still marked when another machine answers or the token is refused", () =>
    slowLink(({ mini, poll }) =>
      Effect.gen(function* () {
        mini.status = 401;
        expect(yield* poll(10_000)).not.toBeNull();
        const machines = yield* AgentMachines;
        expect((yield* machines.healthOf("mini")).status).toBe("needs-relink");
        mini.environmentId = "someone-else";
        yield* poll(70_000);
        expect((yield* machines.healthOf("mini")).status).toBe("wrong-environment");
        expect((yield* agent).unreachableSince).toBeTruthy();
      }),
    ),
  );

  it.effect("is not judged while this machine stalls", () =>
    slowLink(({ mini, stall, poll }) =>
      Effect.gen(function* () {
        mini.gone = "silent";
        for (let second = 0; second < 30; second++) {
          stall.ms += 1_000;
          expect(yield* poll(1_000)).toBeNull();
        }
      }),
    ),
  );
});

describe("an order over a slow link", () => {
  /** Sends as a tool does. Polls until it answered, and says how and after how long. */
  const order = (
    poll: (ms: number) => Effect.Effect<number | null>,
    send: Effect.Effect<{ readonly queued: boolean }, { readonly detail: string }>,
  ) =>
    Effect.gen(function* () {
      const from = yield* Clock.currentTimeMillis;
      let ms = 0;
      const fiber = yield* withSendDeadline(send).pipe(
        Effect.ensuring(Effect.map(Clock.currentTimeMillis, (now) => void (ms = now - from))),
        Effect.forkScoped,
      );
      while (!fiber.pollUnsafe()) yield* poll(STEP_MS);
      const exit = yield* Fiber.await(fiber);
      return {
        ms,
        sent: Exit.isSuccess(exit),
        ...(Exit.isSuccess(exit) && exit.value.queued ? { queued: true } : {}),
      };
    });
  const message = Effect.gen(function* () {
    const remote = yield* RemoteAgents;
    const record = yield* agent;
    return yield* remote.send(record, {
      text: "Check the total",
      sender: { id: record.creatorThreadId, title: "Acme" },
      replyTo: record.creatorThreadId,
      runtimeMode: "approval-required",
    });
  });
  const settled = Effect.gen(function* () {
    const store = yield* RemoteAgentStore;
    yield* store.update("mini-agent", (record) => ({
      ...record,
      state: "settled" as const,
      endedAt: TEST_NOW,
    }));
  });

  for (const wakes of [false, true])
    it.effect(
      `goes out once after a list that takes 4 s${wakes ? " and wakes its agent" : ""}`,
      () =>
        slowLink(({ mini, poll }) =>
          Effect.gen(function* () {
            if (wakes) {
              mini.threads = [
                makePeerThread("mini-agent", { settledAt: TEST_NOW, settledOverride: "settled" }),
              ];
              yield* settled;
            }
            mini.bodyMs = 4_000;
            const result = yield* order(poll, yield* bound(message));
            expect(result.sent).toBe(true);
            expect(result.ms).toBeLessThanOrEqual(10_000);
            yield* poll(20_000);
            expect(mini.took).toHaveLength(1);
          }),
        ),
    );

  it.effect("goes out when each small request takes 4 s, and leaves the machine up", () =>
    slowLink(({ mini, poll }) =>
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        const store = yield* RemoteAgentStore;
        const send = yield* bound(message);
        // Without a poll beside it: these are the send's own requests.
        yield* store.update("mini-agent", (record) => ({ ...record, state: "settled" as const }));
        yield* poll(3_000);
        mini.delayMs = 4_000;
        for (let round = 1; round <= 4; round++) {
          yield* store.update("mini-agent", (record) => ({
            ...record,
            state: "settled" as const,
            inFlight: null,
            queuedSends: [],
          }));
          yield* order(poll, send);
          expect(yield* machines.isReachable("mini")).toBe(true);
          expect(mini.took).toHaveLength(round);
        }
      }),
    ),
  );

  it.effect("leaves the queue once when the check after a slow list takes 4 s", () =>
    slowLink(({ mini, poll }) =>
      Effect.gen(function* () {
        const store = yield* RemoteAgentStore;
        mini.bodyMs = 4_000;
        mini.threadMs = 4_000;
        yield* store.update("mini-agent", (record) => ({
          ...record,
          queuedSends: [
            {
              messageId: "cp-remote-send:mini-agent:m2",
              text: "Check the total",
              replyTo: record.creatorThreadId,
              queuedAt: TEST_NOW,
            },
          ],
        }));
        expect(yield* poll(60_000)).toBeNull();
        expect(mini.took).toHaveLength(1);
        expect((yield* agent).queuedSends).toHaveLength(0);
        // Silence still counts, also with a message waiting.
        yield* store.update("mini-agent", (record) => ({
          ...record,
          inFlight: null,
          queuedSends: [
            {
              messageId: "cp-remote-send:mini-agent:m3",
              text: "Check it again",
              replyTo: record.creatorThreadId,
              queuedAt: TEST_NOW,
            },
          ],
        }));
        mini.gone = "silent";
        const marked = yield* poll(60_000);
        expect(marked).not.toBeNull();
        expect(marked).toBeLessThanOrEqual(32_000);
        expect(mini.took).toHaveLength(1);
      }),
    ),
  );

  it.effect("is reported once when the check after a slow list never gets an answer", () =>
    slowLink(({ mini, pushes, poll }) =>
      Effect.gen(function* () {
        const store = yield* RemoteAgentStore;
        mini.bodyMs = 4_000;
        mini.threadMs = 60_000;
        // On this clock the usual made-up date is still to come, and the wait would never start.
        mini.threads = [makePeerThread("mini-agent", { latestUserMessageAt: TEST_NOW })];
        yield* store.update("mini-agent", (record) => ({
          ...record,
          queuedSends: [
            {
              messageId: "cp-remote-send:mini-agent:m2",
              text: "Check the total",
              replyTo: record.creatorThreadId,
              queuedAt: "1970-01-01T00:10:00.000Z",
            },
          ],
        }));
        expect(yield* poll(240_000)).toBeNull();
        expect(pushes()).toEqual([]);
        expect(yield* poll(240_000)).toBeNull();
        expect(pushes()).toEqual([expect.stringContaining("It was not sent.")]);
        expect(mini.took).toEqual([]);
        expect((yield* agent).queuedSends).toEqual([]);
      }),
    ),
  );

  it.effect("ends after 10 s when the machine is silent, and nothing was sent", () =>
    slowLink(({ mini, poll }) =>
      Effect.gen(function* () {
        yield* settled;
        yield* poll(1_000);
        mini.gone = "silent";
        const result = yield* order(poll, yield* bound(message));
        expect(result).toEqual({ sent: false, ms: 10_000 });
        expect(mini.took).toHaveLength(0);
      }),
    ),
  );

  it.effect("is never called failed when it went out and its answer comes too late", () =>
    slowLink(({ mini, poll }) =>
      Effect.gen(function* () {
        // The list takes most of the time, so the start gets less than its usual 13 s.
        mini.bodyMs = 9_000;
        mini.startMs = 20_000;
        const result = yield* order(poll, yield* bound(message));
        expect(result.sent).toBe(true);
        expect(result.ms).toBeGreaterThan(20_000);
        expect(result.ms).toBeLessThanOrEqual(23_250);
        expect((yield* agent).queuedSends).toHaveLength(1);
        mini.startMs = 0;
        yield* poll(60_000);
        // Asked about again under the same id only.
        expect(mini.took).toHaveLength(1);
      }),
    ),
  );

  for (const [delayMs, bodyMs, startMs] of [
    [2_500, 7_000, 60_000],
    [2_900, 0, 60_000],
    [6_000, 3_500, 60_000],
    [9_500, 0, 0],
    [9_900, 0, 60_000],
  ] as const)
    it.effect(`ends within 27 s and arrives once or not at all: ${delayMs}+${bodyMs} ms`, () =>
      slowLink(({ mini, poll }) =>
        Effect.gen(function* () {
          yield* settled;
          Object.assign(mini, { delayMs, bodyMs, startMs });
          const result = yield* order(poll, yield* bound(message));
          expect(result.ms).toBeLessThanOrEqual(27_000);
          const record = yield* agent;
          const kept = record.queuedSends.length + (record.inFlight ? 1 : 0);
          // The sender hears a failure only when nothing left and nothing waits here.
          expect({ kept, took: result.sent ? 0 : mini.took.length }).toEqual({
            kept: result.sent ? 1 : 0,
            took: 0,
          });
          // Without having arrived it is only ever called queued.
          if (result.sent && mini.took.length === 0) expect(result.queued).toBe(true);
          Object.assign(mini, { delayMs: LINK_DELAY_MS, bodyMs: 0, startMs: 0 });
          yield* poll(60_000);
          expect(mini.took).toHaveLength(result.sent ? 1 : 0);
        }),
      ),
    );

  /** Asks `mini` across servers after `spentMs` of the send, with a slow identity check first. */
  const reach = (poll: (ms: number) => Effect.Effect<number | null>, spentMs: number, limitS = 8) =>
    Effect.gen(function* () {
      const machines = yield* AgentMachines;
      yield* settled;
      // The identity last confirmed is forgotten after a minute.
      yield* poll(61_000);
      const from = yield* Clock.currentTimeMillis;
      const asked = Effect.sleep(spentMs).pipe(
        Effect.andThen(
          machines.reach("mini", {}, { fresh: true, timeout: Duration.seconds(limitS) }),
        ),
        Effect.asVoid,
        Effect.flip,
        Effect.flatMap((error) =>
          Effect.map(Clock.currentTimeMillis, (now) => ({ error, ms: now - from })),
        ),
      );
      const fiber = yield* withSendDeadline(asked).pipe(Effect.forkScoped);
      while (!fiber.pollUnsafe()) yield* poll(STEP_MS);
      return yield* Fiber.join(fiber);
    });

  for (const limitS of [16, 20, 25])
    it.effect(`ends within 27 s across servers with its own limit of ${limitS} s`, () =>
      slowLink(({ mini, poll }) =>
        Effect.gen(function* () {
          mini.delayMs = 8_500;
          const { error, ms } = yield* reach(poll, 4_000, limitS);
          expect(ms).toBeLessThanOrEqual(27_000);
          expect(mini.reached).toBe(1);
          expect(provesUnsent(error)).toBe(false);
        }),
      ),
    );

  it.effect("says that nothing was sent when the check before it is cut short", () =>
    slowLink(({ mini, poll }) =>
      Effect.gen(function* () {
        mini.delayMs = 8_500;
        const { error, ms } = yield* reach(poll, 25_000);
        expect(ms).toBeLessThanOrEqual(27_000);
        expect(mini.reached).toBe(0);
        expect(provesUnsent(error)).toBe(true);
      }),
    ),
  );

  it.effect("ends after 3 s when the machine is known to be away", () =>
    slowLink(({ mini, poll }) =>
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        mini.gone = "silent";
        yield* poll(40_000);
        expect(yield* machines.isReachable("mini")).toBe(false);
        const result = yield* order(poll, yield* bound(message));
        expect(result).toEqual({ sent: false, ms: 3_000 });
        expect(mini.took).toHaveLength(0);
      }),
    ),
  );

  it.effect("does not hold up the polls of another machine", () =>
    slowLink(({ mini, mac, poll }) =>
      Effect.gen(function* () {
        const store = yield* RemoteAgentStore;
        yield* store.put(makeRecord({ threadId: "mac-agent", machineId: "mac" }));
        yield* settled;
        yield* poll(3_000);
        const send = yield* bound(message);
        mini.gone = "silent";
        const before = mac.shells.length;
        yield* order(poll, send);
        const gaps = mac.shells.slice(before).map((at, i, all) => (i ? at - all[i - 1]! : 0));
        expect(gaps.length).toBeGreaterThan(1);
        expect(Math.max(...gaps)).toBeLessThanOrEqual(4_500);
      }),
    ),
  );

  it.effect("leaves less time to a request the later it begins, and none after 27 s", () =>
    Effect.gen(function* () {
      const limits: Array<number> = [];
      const at = (ms: number) =>
        Effect.gen(function* () {
          yield* Effect.sleep(ms);
          limits.push(Duration.toMillis(yield* limitBeforeSend(true)()));
        });
      const fiber = yield* withSendDeadline(
        Effect.all([at(0), at(6_000), at(3_000), at(15_000), at(9_000)]),
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust(40_000);
      yield* Fiber.join(fiber);
      expect(limits).toEqual([10_000, 8_000, 5_000, 3_000, 0]);
      expect(Duration.toMillis(yield* limitBeforeSend(true)())).toBe(3_000);
    }),
  );
});
