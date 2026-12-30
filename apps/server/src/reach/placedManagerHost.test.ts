import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationCommand,
} from "@cp/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";
import { PeerError } from "../agentMachines/AgentMachineClient.ts";
import { AgentMachines } from "../agentMachines/AgentMachines.ts";
import { RemoteAgents } from "../agentMachines/RemoteAgents.ts";
import {
  localOnlyRemoteAgents,
  makePeerThread,
  makeRecord,
  peerProject,
  TEST_NOW,
} from "../agentMachines/testFixtures.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { callManagerHome } from "../mcp/toolkits/agents/placedManagerClient.ts";
import { AgentListResult } from "../mcp/toolkits/agents/tools.ts";
import { unlinkedReach, type ReachShape } from "./Reach.ts";
import {
  agentDeliveryStartId,
  agentPushId,
  assignmentAnswer,
  capacityWaitId,
  followUpMessage,
} from "../orchestration/agentProtocol.ts";
import { AgentLineage } from "../orchestration/agentLineage.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { activeThreadReads } from "../orchestration/activeThreads.testHelper.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { ProjectionProjectRepository } from "../persistence/Services/ProjectionProjects.ts";
import { ProjectionThreadMessageRepository } from "../persistence/Services/ProjectionThreadMessages.ts";
import { ProjectionTurnRepository } from "../persistence/Services/ProjectionTurns.ts";
import { makeProviderRegistryLayer } from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makePlacedAgentPeerHost } from "./placedAgentPeers.ts";
import { AgentCreateLockLive, makePlacedManagerRpc } from "./placedManagerHost.ts";
import {
  PlacedManagerRpc,
  PlacedManagerRequest,
  type PlacedManagerOperation,
} from "./placedManagerProtocol.ts";

const isPlacedManagerRequest = Schema.is(PlacedManagerRequest);
const decodePlacedManagerRequest = Schema.decodeUnknownEffect(PlacedManagerRequest);

const manager = makePeerThread("manager", { pinnedAt: TEST_NOW });
const project = {
  ...peerProject,
  id: ProjectId.make("project-1"),
  assistant: { coordinatorThreadId: ThreadId.make("coordinator") },
};
const child = makePeerThread("child", { projectId: project.id });
const sibling = makePeerThread("sibling", { projectId: project.id });
const request = (operation: PlacedManagerOperation): PlacedManagerRequest => ({
  action: "manage",
  threadId: manager.id,
  projectId: manager.projectId,
  createdAt: manager.createdAt,
  homeProjectId: project.id,
  creatorThreadId: ThreadId.make("coordinator"),
  operation,
});

/** Runs the clock until the effect is over. */
const overTime = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const running = yield* Effect.forkChild(effect);
    const clock = yield* Effect.forkChild(
      TestClock.adjust("1 second").pipe(Effect.andThen(Effect.yieldNow), Effect.forever),
    );
    return yield* Fiber.join(running).pipe(Effect.ensuring(Fiber.interrupt(clock)));
  });

const fixture = Effect.gen(function* () {
  let record = makeRecord({ threadId: manager.id, manager: true });
  let live = manager;
  let assistant: Record<string, unknown> = project.assistant;
  let timeouts = 0;
  let linked = makeRecord({
    threadId: "linked-child",
    machineId: "linked-worker",
    creatorThreadId: manager.id,
  });
  let worker = makePeerThread(linked.threadId);
  const sent: string[] = [];
  const commands: OrchestrationCommand[] = [];
  const local = [child, sibling];
  let sequence = 0;
  const dependencies = Layer.mergeAll(
    AgentCreateLockLive,
    Layer.mock(ServerEnvironment)({ getEnvironmentId: Effect.succeed(EnvironmentId.make("home")) }),
    Layer.mock(AgentMachines)({
      isReachable: () => Effect.succeed(true),
      shell: (id) =>
        Effect.gen(function* () {
          if (timeouts > 0) {
            timeouts--;
            return yield* new PeerError({ kind: "timeout", detail: "Shell timed out" });
          }
          return {
            snapshotSequence: 1,
            updatedAt: TEST_NOW,
            projects: [{ ...peerProject, assistant: null }],
            threads: id === linked.machineId ? [worker] : [live],
          };
        }),
    }),
    Layer.mock(RemoteAgents)({
      ...localOnlyRemoteAgents,
      get: (id) =>
        Effect.sync(() => Option.fromNullishOr([record, linked].find((r) => r.threadId === id))),
      verifyRevision: (target, binding, resume) =>
        Effect.succeed(
          resume === true &&
            target.threadId === linked.threadId &&
            binding.requestId === "assignment" &&
            binding.turnId === "completed" &&
            binding.recipient === manager.id,
        ),
      send: (target, delivery) =>
        Effect.sync(() => {
          expect(delivery.replyTo).toBe(manager.id);
          sent.push(target.threadId);
          return { queued: true };
        }),
    }),
    Layer.mock(ProjectionSnapshotQuery)({
      getProjectShellById: (id) =>
        Effect.sync(() =>
          id === project.id
            ? Option.some({ ...project, assistant } as unknown as typeof project)
            : Option.none(),
        ),
      getThreadShellById: (id) =>
        Effect.succeed(Option.fromNullishOr(local.find((thread) => thread.id === id))),
      getShellSnapshot: () =>
        Effect.succeed({
          snapshotSequence: 1,
          updatedAt: TEST_NOW,
          projects: [project],
          threads: local,
        }),
      ...activeThreadReads(() => local),
    }),
    Layer.mock(OrchestrationEngineService)({
      latestSequence: Effect.sync(() => commands.length),
      dispatch: (command) => Effect.sync(() => ({ sequence: commands.push(command) })),
    }),
    Layer.succeed(AgentLineage, {
      creatorOf: (id) => Effect.succeed(id === child.id ? manager.id : sibling.id),
    }),
    Layer.mock(ProjectionTurnRepository)({
      listByThreadId: () => Effect.succeed([]),
      getPendingTurnStartByThreadId: () => Effect.succeed(Option.none()),
    }),
    Layer.mock(ProjectionThreadMessageRepository)({ listByThreadId: () => Effect.succeed([]) }),
    Layer.mock(ProjectionProjectRepository)({}),
    makeProviderRegistryLayer([
      {
        instanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        installed: true,
        version: "1",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: TEST_NOW,
        models: [{ slug: "gpt-5.4", name: "Test", isCustom: false, capabilities: null }],
        slashCommands: [],
        skills: [],
      },
    ]),
    ServerSettings.layerTest(),
    SqlitePersistenceMemory,
  ).pipe(Layer.provideMerge(NodeServices.layer));
  const context = yield* Layer.build(dependencies);
  const host = yield* Effect.gen(function* () {
    const rpc = yield* makePlacedManagerRpc;
    return yield* makePlacedAgentPeerHost.pipe(Effect.provideService(PlacedManagerRpc, rpc));
  }).pipe(Effect.provide(context));
  const call = (input: PlacedManagerRequest, environmentId = "mini") =>
    host({
      op: "agent.peers",
      requestId: `test-request-${++sequence}`,
      caller: { environmentId, label: "worker", threadId: manager.id, threadTitle: "" },
      input,
    });
  return {
    commands,
    sql: yield* SqlClient.SqlClient.pipe(Effect.provide(context)),
    recoverWorker: (id: string) => {
      linked = { ...linked, recoveredRequestId: id };
    },
    finishChild: () => {
      local[0] = {
        ...child,
        latestTurn: {
          turnId: TurnId.make("done"),
          state: "completed",
          requestedAt: TEST_NOW,
          startedAt: TEST_NOW,
          completedAt: TEST_NOW,
          assistantMessageId: null,
        },
        session: {
          threadId: child.id,
          status: "ready",
          providerName: "codex",
          runtimeMode: child.runtimeMode,
          activeTurnId: null,
          lastError: null,
          updatedAt: TEST_NOW,
        },
      };
    },
    call,
    sent,
    failReads: (count: number) => {
      timeouts = count;
    },
    change: (patch: Partial<typeof record>) => {
      record = { ...record, ...patch };
    },
    finishWorker: () => {
      worker = {
        ...worker,
        latestTurn: {
          turnId: TurnId.make("completed"),
          state: "completed",
          requestedAt: TEST_NOW,
          startedAt: TEST_NOW,
          completedAt: TEST_NOW,
          assistantMessageId: null,
        },
      };
    },
    pinWorker: () => {
      worker = { ...worker, pinnedAt: TEST_NOW };
    },
    changeWorker: (patch: Partial<typeof worker>) => {
      worker = { ...worker, ...patch };
    },
    changeLinked: (patch: Partial<typeof linked>) => {
      linked = { ...linked, ...patch };
    },
    changeChild: (patch: Partial<typeof child>) => {
      local[0] = { ...child, ...patch };
    },
    startChild: () => {
      local[0] = {
        ...child,
        session: {
          threadId: child.id,
          status: "running",
          providerName: "codex",
          runtimeMode: child.runtimeMode,
          activeTurnId: null,
          lastError: null,
          updatedAt: TEST_NOW,
        },
      };
    },
    changeManager: (patch: Partial<typeof live>) => {
      live = { ...live, ...patch };
    },
    changeAssistant: (patch: Record<string, unknown>) => {
      assistant = { ...assistant, ...patch };
    },
    unpin: () => {
      live = { ...live, pinnedAt: null };
    },
    revoke: () => {
      record = { ...record, manager: false };
    },
  };
});

it.effect("requires the local worker wait and later admission for the exact assignment", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const { sql } = f;
    const assignment = "cp-send:child:queued";
    const push = "cp-push:child:" + assignment;
    const path = [manager.id, child.id];
    f.finishChild();
    f.change({
      resultReceipts: [push],
      inFlight: {
        messageId: "cp-remote-send:manager:result:" + encodeURIComponent(push),
        replyTo: "coordinator",
        replyPath: path,
        sentAt: TEST_NOW,
        baselineTurnId: null,
        suppressed: false,
      },
    });
    yield* sql`INSERT INTO projection_turns(thread_id,turn_id,pending_message_id,state,requested_at,checkpoint_files_json)
      VALUES('child','done',${assignment},'completed',${TEST_NOW},'[]')`;
    yield* sql`INSERT INTO orchestration_events(event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,command_id,actor_kind,payload_json,metadata_json)
      VALUES('sent','thread','child',1,'thread.message-sent',${TEST_NOW},'send','server',
        json_object('messageId',${assignment},'source',json_object('threadId','manager','replyTo','manager')),'{}')`;
    const receipt = (
      id: string,
      seq: number,
    ) => sql`INSERT INTO orchestration_command_receipts(command_id,aggregate_kind,aggregate_id,accepted_at,result_sequence,status)
      VALUES(${id},'thread','child',${TEST_NOW},${seq},'accepted')`;
    yield* receipt("send", 1);
    yield* receipt(capacityWaitId("other"), 2);
    yield* receipt(agentDeliveryStartId("other"), 3);
    const send = f.call(
      request({
        op: "send",
        input: {
          threadId: child.id,
          message: followUpMessage("capacity-ready"),
          replyPath: [...path, manager.id],
        },
      }),
    );
    expect((yield* Effect.result(send))._tag).toBe("Failure");
    yield* receipt(capacityWaitId(assignment), 4);
    expect((yield* Effect.result(send))._tag).toBe("Failure");
    expect(f.commands).toHaveLength(0);
    yield* receipt(agentDeliveryStartId(assignment), 5);
    yield* send;
    expect(f.commands).toMatchObject([{ type: "thread.message.user.append", threadId: child.id }]);
  }),
);

it.effect("checks the placed manager's assignment before answering a completed worker", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.finishWorker();
    const threadId = ThreadId.make("linked-child");
    const push = "cp-push:linked-child:assignment";
    const send = f.call(
      request({
        op: "send",
        input: {
          threadId,
          message: assignmentAnswer("Nick chose customApplianceBase."),
          replyPath: [manager.id, threadId, manager.id],
        },
      }),
    );
    f.change({
      firstMessageId: "root",
      firstMessageAccepted: true,
      inFlight: {
        messageId: "cp-remote-send:manager:result:" + encodeURIComponent(push),
        replyTo: "coordinator",
        sentAt: TEST_NOW,
        baselineTurnId: null,
        suppressed: false,
        replyPath: [manager.id, threadId],
      },
      resultReceipts: [push],
      resultPlacements: {
        [push]: {
          threadId,
          machineId: "linked-worker",
          peerProjectId: "peer-project",
          createdAt: TEST_NOW,
          peerCreatedAt: TEST_NOW,
        },
      },
    });
    expect((yield* Effect.result(send))._tag).toBe("Failure");
    f.change({ resultAssignments: { [push]: { assignment: "root", child: threadId } } });
    yield* send;
    f.change({ waitId: "hold" });
    expect((yield* Effect.result(send))._tag).toBe("Failure");
    expect(f.sent).toEqual([threadId]);
  }),
);

it.effect("only relays the accepted coordinator answer on the exact active report", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.finishWorker();
    const threadId = ThreadId.make("linked-child");
    const push = agentPushId(threadId, "assignment");
    const report = "cp-remote-send:manager:result:" + encodeURIComponent(push);
    const messageId = "cp-remote-send:manager:peer:" + agentPushId(manager.id, report);
    const path = [manager.id, threadId, manager.id, project.assistant.coordinatorThreadId];
    const receipt = {
      messageId,
      senderThreadId: "coordinator",
      text: assignmentAnswer("Adjust totals"),
    };
    const inFlight = {
      messageId,
      replyTo: "coordinator",
      sentAt: TEST_NOW,
      baselineTurnId: "review",
      suppressed: false,
      replyPath: path,
    };
    const proof = {
      firstMessageId: "root",
      firstMessageAccepted: true,
      inFlight,
      resultReceipts: [push],
      peerReceipts: [receipt],
      resultAssignments: { [push]: { assignment: "root", child: threadId } },
      resultPlacements: {
        [push]: {
          threadId,
          machineId: "linked-worker",
          peerProjectId: "peer-project",
          createdAt: TEST_NOW,
          peerCreatedAt: TEST_NOW,
        },
      },
    };
    const send = f.call(
      request({
        op: "send",
        input: {
          threadId,
          message: assignmentAnswer("Correct totals"),
          adoptedMessageId: messageId,
          replyPath: [...path, manager.id],
        },
      }),
    );
    for (const invalid of [
      { peerReceipts: [] },
      { peerReceipts: [{ ...receipt, senderThreadId: "another" }] },
      { peerReceipts: [{ ...receipt, refusal: "stopped" }] },
      { firstMessageId: "superseded" },
      { resultReceipts: [] },
      { inFlight: { ...inFlight, suppressed: true } },
      { inFlight: { ...inFlight, replyPath: path.slice(1) } },
      { inFlight: { ...inFlight, messageId: "cp-remote-send:manager:peer:other" } },
      { inFlight: { ...inFlight, noResult: true as const } },
      { inFlight: { ...inFlight, answeredPeerMessageId: "answered" } },
      { inFlight: null },
    ]) {
      f.change({ ...proof, ...invalid });
      expect((yield* Effect.result(send))._tag).toBe("Failure");
    }
    expect(f.sent).toEqual([]);
    f.change(proof);
    yield* send;
    expect(f.sent).toEqual([threadId]);
  }),
);

for (const explicit of [false, true])
  it.effect(
    `rechecks a placed manager result receipt and child placement (explicit: ${explicit})`,
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const threadId = ThreadId.make("linked-child");
        const push = "cp-push:linked-child:assignment";
        const send = (message = "Continue the existing assignment within its original scope.") =>
          f.call(
            request({
              op: "send",
              input: { threadId, message, replyPath: [manager.id, threadId, manager.id] },
            }),
          );
        f.finishWorker();
        expect((yield* Effect.result(send()))._tag).toBe("Failure");
        const inFlight = {
          messageId: "cp-remote-send:manager:result:" + encodeURIComponent(push),
          replyTo: "coordinator",
          sentAt: TEST_NOW,
          baselineTurnId: null,
          suppressed: false,
          replyPath: [manager.id, threadId],
        };
        f.change({ inFlight, resultReceipts: [push] });
        expect((yield* Effect.result(send()))._tag).toBe("Failure");
        f.change({
          resultPlacements: {
            [push]: {
              threadId,
              machineId: "linked-worker",
              peerProjectId: "peer-project",
              createdAt: TEST_NOW,
              peerCreatedAt: TEST_NOW,
            },
          },
        });
        expect((yield* Effect.result(send("Change scope")))._tag).toBe("Failure");
        expect((yield* Effect.result(send()))._tag).toBe("Failure");
        f.recoverWorker("another-assignment");
        expect((yield* Effect.result(send()))._tag).toBe("Failure");
        if (!explicit) {
          f.recoverWorker("assignment");
          yield* send();
        } else {
          const path = [manager.id, threadId, manager.id, threadId];
          const repeated = f.call(
            request({
              op: "send",
              input: {
                threadId,
                message: followUpMessage("capacity-ready"),
                replyPath: [...path, manager.id],
              },
            }),
          );
          expect((yield* Effect.result(repeated))._tag).toBe("Failure");
          f.change({
            recoveredRequestId: inFlight.messageId,
            inFlight: { ...inFlight, replyPath: path },
          });
          yield* repeated;
        }
        f.change({ inFlight: { ...inFlight, suppressed: true } });
        expect((yield* Effect.result(send()))._tag).toBe("Failure");
        expect(f.sent).toEqual([threadId]);
      }),
  );

it.effect("rechecks a transient shell timeout without replaying a manager command", () =>
  Effect.gen(function* () {
    const { call, failReads, commands } = yield* fixture;
    const create = request({ op: "create", input: { title: "Agent", message: "Inspect" } });
    failReads(1);
    yield* overTime(call(create));
    expect(commands.map((command) => command.type)).toEqual(["thread.create", "thread.turn.start"]);
    failReads(100);
    const result = yield* overTime(Effect.result(call(create)));
    expect(result).toMatchObject({ failure: { message: expect.stringContaining("timed out") } });
    expect(commands).toHaveLength(2);
  }),
);

it.effect("blocks stale, suppressed and stopped managers before local creation", () =>
  Effect.gen(function* () {
    const { call, change, commands } = yield* fixture;
    const create = request({ op: "create", input: { title: "Agent", message: "Inspect" } });
    change({ creatorThreadId: sibling.id });
    expect((yield* Effect.result(call({ ...create, creatorThreadId: sibling.id })))._tag).toBe(
      "Failure",
    );
    change({ creatorThreadId: create.creatorThreadId, lastPhase: "stale" });
    expect((yield* Effect.result(call(create)))._tag).toBe("Failure");
    change({ lastPhase: "idle", stoppingAt: TEST_NOW });
    expect((yield* Effect.result(call(create)))._tag).toBe("Failure");
    change({
      stoppingAt: null,
      inFlight: {
        messageId: "original",
        replyTo: "coordinator",
        sentAt: TEST_NOW,
        baselineTurnId: null,
        suppressed: true,
      },
    });
    expect((yield* Effect.result(call(create)))._tag).toBe("Failure");
    expect(commands).toEqual([]);
  }),
);

it.effect(
  "the home toolkit scopes all five operations and follow-ups to this manager's children",
  () =>
    Effect.gen(function* () {
      const { call, commands, startChild } = yield* fixture;
      expect(yield* call(request({ op: "list", input: {} }))).toMatchObject({
        agents: [{ threadId: child.id }],
      });
      for (const op of ["read", "stop", "settle"] as const) {
        expect(
          (yield* Effect.result(call(request({ op, input: { agent: sibling.id } }))))._tag,
        ).toBe("Failure");
        expect(yield* call(request({ op, input: { agent: child.id } }))).toMatchObject({
          threadId: child.id,
        });
      }
      const send = (threadId: ThreadId) =>
        call(
          request({
            op: "send",
            input: { threadId, message: "Continue", replyPath: [manager.id] },
          }),
        );
      expect((yield* Effect.result(send(sibling.id)))._tag).toBe("Failure");
      yield* send(child.id);
      expect(commands.at(-1)).toMatchObject({
        type: "thread.turn.start",
        threadId: child.id,
        message: { source: { threadId: manager.id, replyTo: manager.id } },
      });
      startChild();
      expect(yield* send(child.id)).toMatchObject({ queued: true });
      expect(commands.at(-1)).toMatchObject({
        type: "thread.message.user.append",
        threadId: child.id,
        message: { source: { threadId: manager.id, replyTo: manager.id } },
      });
      const input = { title: "Agent", message: "Inspect" };
      expect(
        (yield* Effect.result(call(request({ op: "create", input: { ...input, standing: true } }))))
          ._tag,
      ).toBe("Failure");
      yield* call(request({ op: "create", input }));
      expect(commands.slice(-2)).toMatchObject([
        { type: "thread.create", createdByThreadId: manager.id, projectId: project.id },
        { type: "thread.turn.start", message: { source: { replyTo: manager.id } } },
      ]);
    }),
);

it.effect("a linked follow-up returns to the manager and a newly pinned worker is refused", () =>
  Effect.gen(function* () {
    const { call, pinWorker, sent } = yield* fixture;
    const input = request({
      op: "send",
      input: {
        threadId: ThreadId.make("linked-child"),
        message: "Continue",
        replyPath: [manager.id],
      },
    });
    expect(yield* call(input)).toMatchObject({ queued: true });
    pinWorker();
    expect((yield* Effect.result(call(input)))._tag).toBe("Failure");
    expect(sent).toEqual(["linked-child"]);
  }),
);

it.effect("a refused send says who created the agent only when that is the reason", () =>
  Effect.gen(function* () {
    const linked = ThreadId.make("linked-child");
    type Fixture = Effect.Success<typeof fixture>;
    const notCreated = "You do not manage this agent";
    const cases: ReadonlyArray<[string, ThreadId, ((f: Fixture) => void) | null]> = [
      ["your own thread", manager.id, null],
      ["your coordinator", project.assistant.coordinatorThreadId, null],
      ["no active agent with that ID", ThreadId.make("unknown"), null],
      ["no active agent with that ID", linked, (f) => f.changeLinked({ homeProjectId: "another" })],
      [notCreated, sibling.id, null],
      [notCreated, linked, (f) => f.changeLinked({ creatorThreadId: "another" })],
      ["is archived", child.id, (f) => f.changeChild({ archivedAt: TEST_NOW })],
      ["no longer a one-off", child.id, (f) => f.changeChild({ pinnedAt: TEST_NOW })],
      ["no longer a one-off", linked, (f) => f.changeLinked({ manager: true })],
      ["still being created", linked, (f) => f.changeLinked({ state: "pending" })],
      ["will not come back", linked, (f) => f.changeLinked({ state: "lost" })],
      ["is archived", linked, (f) => f.changeWorker({ archivedAt: TEST_NOW })],
      ["no longer a one-off", linked, (f) => f.changeWorker({ pinnedAt: TEST_NOW })],
      ["you created", linked, (f) => f.changeWorker({ createdAt: "2026-01-01T00:00:00.000Z" })],
      ["still yours", linked, (f) => f.changeWorker({ id: ThreadId.make("moved") })],
    ];
    for (const [reason, threadId, change] of cases) {
      const f = yield* fixture;
      change?.(f);
      const error = yield* f
        .call(
          request({
            op: "send",
            input: { threadId, message: "New work", replyPath: [manager.id] },
          }),
        )
        .pipe(Effect.asVoid, Effect.flip);
      expect(error.message).toContain(reason);
      expect(error.message).toMatch(/Nothing was sent\.$/);
      expect(error.message.includes(notCreated)).toBe(reason === notCreated);
      expect(error).toMatchObject({ unsent: true });
      expect([...f.sent, ...f.commands]).toEqual([]);
    }
  }),
);

it.effect("a valid manager that cannot work now is told why and that nothing was sent", () =>
  Effect.gen(function* () {
    type Fixture = Effect.Success<typeof fixture>;
    const cases: ReadonlyArray<[string, (f: Fixture) => unknown]> = [
      ["still confirming your own state", (f) => f.change({ unreachableSince: TEST_NOW })],
      ["still confirming your own state", (f) => f.change({ lastPhase: "stale" })],
      ["still confirming your own state", (f) => f.change({ state: "pending" })],
      ["on hold", (f) => f.change({ waitId: "hold" })],
      [
        "Your Project moved to another machine",
        (f) => f.change({ waitId: "hold", preservedMoveWaitId: "hold" }),
      ],
      ["no longer tracks your thread", (f) => f.change({ state: "lost", endedAt: TEST_NOW })],
      ["stopped or settled", (f) => f.change({ stoppingAt: TEST_NOW })],
      ["stopped or settled", (f) => f.change({ state: "settled", endedAt: TEST_NOW })],
      ["thread is moving", (f) => f.change({ handoff: {} as never })],
      ["archived or settled", (f) => f.changeManager({ settledAt: TEST_NOW })],
      ["archived or settled", (f) => f.changeManager({ archivedAt: TEST_NOW })],
      ["no longer a manager's", (f) => f.unpin()],
      ["does not list your own thread", (f) => f.changeManager({ id: ThreadId.make("gone") })],
      ["another coordinator", (f) => f.changeAssistant({ coordinatorThreadId: "newer" })],
      ["Project is archived", (f) => f.changeAssistant({ archivedAt: TEST_NOW })],
      ["Project is moving", () => undefined],
      ["Shell timed out", (f) => f.failReads(100)],
    ];
    const temporary = [
      "still confirming your own state",
      "on hold",
      "thread is moving",
      "Project is moving",
      "does not list your own",
    ];
    for (const [reason, change] of cases) {
      const f = yield* fixture;
      change(f);
      if (reason === "Project is moving")
        yield* f.sql`INSERT INTO project_move_fences(project_id,move_id) VALUES (${project.id},'move')`;
      const error = yield* overTime(
        f
          .call(
            request({
              op: "send",
              input: { threadId: child.id, message: "New work", replyPath: [manager.id] },
            }),
          )
          .pipe(Effect.asVoid, Effect.flip),
      );
      expect(error.message).toContain(reason);
      expect(error.message).toContain("Nothing was sent.");
      expect(error.message).not.toContain("Only an active Project's coordinator");
      expect(/temporary|Try again/.test(error.message)).toBe(
        temporary.some((text) => reason.startsWith(text)) || reason === "Shell timed out",
      );
      expect(error).toMatchObject({ unsent: true });
      expect([...f.sent, ...f.commands]).toEqual([]);
    }
  }),
);

it.effect("rechecks the live pin, placement and incarnation on successive calls", () =>
  Effect.gen(function* () {
    const { call, unpin, revoke, commands } = yield* fixture;
    const input = request({ op: "list", input: {} });
    yield* call(input);
    expect((yield* Effect.result(call(input, "different-machine")))._tag).toBe("Failure");
    for (const mismatch of [
      { createdAt: "2026-01-01T00:00:00Z" },
      { projectId: "other-peer-project" },
      { homeProjectId: "other-home-project" },
      { threadId: sibling.id },
      { creatorThreadId: sibling.id },
    ])
      expect((yield* Effect.result(call({ ...input, ...mismatch })))._tag).toBe("Failure");
    unpin();
    expect((yield* Effect.result(call(input)))._tag).toBe("Failure");
    revoke();
    expect((yield* Effect.result(call(input)))._tag).toBe("Failure");
    expect(commands).toEqual([]);
  }),
);

it("does not decode unrelated toolkit operations", () => {
  for (const op of ["cp_status_set", "cp_task_list", "cp_thread_send", "assistant"]) {
    expect(
      isPlacedManagerRequest({
        ...request({ op: "list", input: {} }),
        operation: { op, input: {} },
      }),
    ).toBe(false);
  }
});

it.effect("the peer sends the actual incarnation only to its verified home", () =>
  Effect.gen(function* () {
    const { call } = yield* fixture;
    const home = {
      machineId: "home",
      projectId: project.id,
      creatorThreadId: ThreadId.make("coordinator"),
    };
    const reach: ReachShape = {
      ...unlinkedReach,
      machines: Effect.succeed([
        { id: "other", label: "Other" },
        { id: "home", label: "Home" },
      ]),
      call: (machine, op, body, caller, result) =>
        Effect.gen(function* () {
          expect(machine.id).toBe(home.machineId);
          expect(op).toBe("agent.peers");
          expect(caller.threadId).toBe(manager.id);
          const input = yield* decodePlacedManagerRequest(body);
          const value = yield* call(input);
          return yield* Schema.decodeUnknownEffect(result)(value);
        }).pipe(Effect.orDie),
    };
    const operation = { op: "list" as const, input: {} };
    const result = yield* callManagerHome(reach, manager, home, operation, AgentListResult);
    expect(result.agents.map((agent) => agent.threadId)).toEqual([child.id]);
    yield* Effect.flip(callManagerHome(unlinkedReach, manager, home, operation, AgentListResult));
  }),
);
