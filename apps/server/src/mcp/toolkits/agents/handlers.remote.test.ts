import { SqlitePersistenceMemory } from "../../../persistence/Layers/Sqlite.ts";
import { ServerConfig } from "../../../config.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type AgentPlacementSettings,
  type OrchestrationCommand,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
  type ServerProvider,
} from "@cp/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import { TestClock } from "effect/testing";
import { AgentAdmission } from "../../../agentMachines/admission.ts";

import { AgentCapacityDeferred } from "../../../orchestration/Errors.ts";
import { CREATE_REFUSED, PeerError } from "../../../agentMachines/AgentMachineClient.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  AgentMachines,
  type AgentMachinesShape,
  type PlacementInputs,
} from "../../../agentMachines/AgentMachines.ts";
import {
  RemoteAgentError,
  RemoteAgents,
  RemoteAgentsLive,
} from "../../../agentMachines/RemoteAgents.ts";
import {
  RemoteAgentStore,
  type RemoteAgentStoreShape,
} from "../../../agentMachines/RemoteAgentStore.ts";
import {
  MemoryRemoteAgentStore,
  TEST_NOW,
  makeFakePeer,
  makePeerThread,
  makeRecord,
} from "../../../agentMachines/testFixtures.ts";
import { AgentLineage } from "../../../orchestration/agentLineage.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProjectionProjectRepository } from "../../../persistence/Services/ProjectionProjects.ts";
import { ProjectionThreadMessageRepository } from "../../../persistence/Services/ProjectionThreadMessages.ts";
import { ProjectionTurnRepository } from "../../../persistence/Services/ProjectionTurns.ts";
import { makeProviderRegistryLayer } from "../../../provider/testUtils/providerRegistryMock.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { AgentCreateLockLive } from "../../../reach/placedManagerHost.ts";
import { AgentsToolkitHandlers } from "./handlers.ts";
import {
  AgentCreateInput,
  AgentCreateResult,
  AgentListResult,
  AgentReadResult,
  AgentReassignResult,
  AgentSettleResult,
  AgentStopResult,
  AgentsToolkit,
} from "./tools.ts";

const MEMORY_SHORTAGE = "Not enough memory on Mini: 5 GB available, 6 GB cushion";

const PROJECT_ID = ProjectId.make("project-1");
const COORDINATOR_ID = ThreadId.make("coordinator");
const STANDING_ID = ThreadId.make("standing");
const CODEX = ProviderInstanceId.make("codex");
const LONG_AGO = "2026-08-20T00:00:00.000Z";

const homeThread = (
  id: string,
  overrides: Partial<OrchestrationThreadShell> = {},
): OrchestrationThreadShell =>
  makePeerThread(id, { projectId: PROJECT_ID, runtimeMode: "full-access", ...overrides });

const running = (id: string) =>
  homeThread(id, {
    session: {
      threadId: ThreadId.make(id),
      status: "running",
      providerName: "codex",
      runtimeMode: "full-access",
      activeTurnId: null,
      lastError: null,
      updatedAt: LONG_AGO,
    },
  });

const defaultProject: OrchestrationProjectShell = {
  id: PROJECT_ID,
  title: "Acme",
  workspaceRoot: "/work/acme",
  defaultModelSelection: null,
  assistant: { coordinatorThreadId: COORDINATOR_ID },
  scripts: [],
  createdAt: LONG_AGO,
  updatedAt: LONG_AGO,
};

const provider: ServerProvider = {
  instanceId: CODEX,
  driver: ProviderDriverKind.make(CODEX),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: LONG_AGO,
  models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
};

const settings = (overrides: Partial<AgentPlacementSettings> = {}): AgentPlacementSettings => ({
  mode: "local",
  singleMachineId: null,
  localPreference: 50,
  allowLocalFallback: true,
  machines: {},
  ...overrides,
});

const mini = {
  label: "Mac Mini",
  baseUrl: "https://mini.tail1234.ts.net",
  enabled: true,
  preference: 50,
} as const;

const missing = FileSystem.makeNoop({});
/** The home Project's memory files, by absolute path. */
const MEMORY_FILES: Record<string, string> = {
  "/work/acme/MEMORY.md": "# Memory\n- [Kept](memory/kept.md): kept\n",
  "/work/acme/memory/kept.md": "---\nid: kept\npinned: true\n---\nKEPT RULE",
  "/work/acme/memory/gone.md": "---\nid: gone\npinned: true\n---\nGONE RULE",
};

interface HarnessInput {
  /** Gives the home memory files, and runs before each read of one. */
  readonly onMemoryRead?: (path: string) => Effect.Effect<void>;
  readonly memoryFiles?: Record<string, string>;
  /** Runs before each lookup of a linked agent's record. */
  readonly onGet?: () => Effect.Effect<void>;
  readonly beforeStartReceipt?: Effect.Effect<void>;
  readonly stopDuringPlan?: boolean;
  readonly onPlan?: () => void;
  readonly changeReceipt?: (
    record: ReturnType<typeof makeRecord>,
    stage: "get" | "reserve",
  ) => ReturnType<typeof makeRecord>;
  readonly refuseReservation?: boolean;
  readonly project?: OrchestrationProjectShell;
  readonly caller: ThreadId;
  readonly threads?: ReadonlyArray<OrchestrationThreadShell>;
  readonly placement: PlacementInputs;
  readonly peerHold?: boolean;
  readonly loseStartReply?: boolean;
  readonly refusal?: string;
  readonly firstShortage?: "local" | "peer";
  readonly failPeerOn?: ReadonlyArray<"thread.create" | "thread.turn.start">;
  /** Applies the destination's lifecycle guard: no thread, archived, or another incarnation. */
  readonly peerLifecycleGuard?: boolean;
  /**
   * The destination's answer to an admitted create: a refusal reason, "lost" for
   * an unknown outcome, or undefined to create. Older peers never see the flag.
   */
  readonly admitCreate?: (
    machineId: string,
  ) => string | "lost" | undefined | Effect.Effect<string | undefined>;
}

const LIFECYCLE_REFUSAL =
  "Orchestration command invariant failed (thread.session.stop): The agent or its management authority changed before dispatch.";

const makeHarness = Effect.fn("makeRemoteAgentsHarness")(function* (input: HarnessInput) {
  const project = input.project ?? defaultProject;
  const threads = new Map(
    (input.threads ?? [homeThread("coordinator", { title: "Acme" })]).map(
      (thread) => [thread.id, thread] as const,
    ),
  );
  const commands: Array<OrchestrationCommand> = [];
  const creators = new Map<string, ThreadId>();
  const roles = new Map<string, "manager" | "worker" | "standing">();
  const peer = makeFakePeer(input.failPeerOn ? { failOn: input.failPeerOn } : {});
  const blocked = yield* Deferred.make<void>();
  const attempts: string[] = [];
  const planned: unknown[] = [];
  const started: unknown[] = [];
  const creates: Array<{ machineId: string; admit: boolean }> = [];
  let plans = 0;
  const machines = Layer.succeed(AgentMachines, {
    ...peer.service,
    placementInputs: (home) =>
      Effect.gen(function* () {
        planned.push(home.estimate);
        plans++;
        input.onPlan?.();
        if (input.stopDuringPlan) threads.delete(input.caller);
        const snapshot = {
          ...input.placement,
          candidates: [...input.placement.candidates],
          peerProjectIds: new Map(input.placement.peerProjectIds),
        };
        if (
          snapshot.candidates.some((c) => c.ineligibleReason === (input.refusal ?? MEMORY_SHORTAGE))
        )
          yield* Deferred.succeed(blocked, undefined);
        return snapshot;
      }),
    dispatch: (machine, command, estimate, manager, bundledCreate) => {
      if (command.type === "thread.create") creates.push({ machineId: machine, admit: false });
      if (bundledCreate) {
        // The peer's one launch check for the create and its first turn.
        creates.push({ machineId: machine, admit: true });
        const answered = input.admitCreate?.(machine);
        if (Effect.isEffect(answered))
          return answered.pipe(
            Effect.flatMap((answer) =>
              answer === undefined
                ? peer.service
                    .dispatch(machine, bundledCreate)
                    .pipe(
                      Effect.andThen(
                        Effect.suspend(() => dispatchTurn(machine, command, estimate)),
                      ),
                    )
                : Effect.fail(
                    new PeerError({ kind: "deferred", code: CREATE_REFUSED, detail: answer }),
                  ),
            ),
          );
        const answer = answered;
        if (answer === "lost")
          return Effect.fail(new PeerError({ kind: "timeout", detail: "reply lost" }));
        if (answer !== undefined)
          return Effect.fail(
            new PeerError({ kind: "deferred", code: CREATE_REFUSED, detail: answer }),
          );
        return peer.service
          .dispatch(machine, bundledCreate)
          .pipe(Effect.andThen(Effect.suspend(() => dispatchTurn(machine, command, estimate))));
      }
      return dispatchTurn(machine, command, estimate);
    },
  } satisfies AgentMachinesShape);
  function dispatchTurn(
    machine: string,
    command: Parameters<AgentMachinesShape["dispatch"]>[1],
    estimate: Parameters<AgentMachinesShape["dispatch"]>[2],
  ) {
    {
      if (command.type === "thread.turn.start") {
        started.push(estimate);
        attempts.push(command.commandId);
        if (input.loseStartReply) {
          peer.details.set(command.threadId, {
            messages: [
              {
                ...command.message,
                attachments: [],
                id: command.message.messageId,
                createdAt: command.createdAt,
                updatedAt: command.createdAt,
                streaming: false,
                turnId: null,
              },
            ],
          });
          return Effect.fail(new PeerError({ kind: "unreachable", detail: "reply lost" }));
        }
        if (input.peerHold)
          return Effect.fail(
            new PeerError({ kind: "deferred", detail: "capacity controller: hold" }),
          );
        if (input.firstShortage === "peer" && attempts.length === 1)
          return Deferred.succeed(blocked, undefined).pipe(
            Effect.andThen(
              Effect.fail(
                new PeerError({ kind: "deferred", detail: input.refusal ?? MEMORY_SHORTAGE }),
              ),
            ),
          );
      }
      if (input.peerLifecycleGuard && "agentLifecycle" in command && command.agentLifecycle) {
        const thread = peer.threads.get(command.threadId);
        if (
          !thread ||
          thread.archivedAt !== null ||
          thread.createdAt !== command.agentLifecycle.createdAt
        )
          return Effect.fail(new PeerError({ kind: "turn-refused", detail: LIFECYCLE_REFUSAL }));
      }
      return peer.service.dispatch(machine, command);
    }
  }
  // Built once and shared: layers rebuild on every `provide`, and the store
  // must be the same instance for the handlers and the test.
  const built = yield* Layer.build(
    RemoteAgentsLive.pipe(
      Layer.provide(SqlitePersistenceMemory),
      Layer.provideMerge(machines),
      Layer.provideMerge(MemoryRemoteAgentStore),
    ),
  );
  const store = Context.get(built, RemoteAgentStore);
  const remote = Context.get(built, RemoteAgents);
  const reservations: Array<Parameters<typeof remote.reserve>[0]> = [];
  const lock = { held: 0, most: 0, entered: 0 };
  const onMemoryRead = input.onMemoryRead;
  const memoryFiles = input.memoryFiles ?? MEMORY_FILES;
  const remoteLayer = Layer.mergeAll(
    Layer.succeed(RemoteAgents, {
      ...remote,
      launching: (effect) =>
        remote.launching(
          Effect.acquireUseRelease(
            Effect.sync(() => {
              lock.entered++;
              lock.most = Math.max(lock.most, ++lock.held);
            }),
            () => effect,
            () => Effect.sync(() => void lock.held--),
          ),
        ),
      start: (...args) =>
        remote.start(...args).pipe(Effect.tap(() => input.beforeStartReceipt ?? Effect.void)),
      get: (id) =>
        Effect.suspend(() => input.onGet?.() ?? Effect.void).pipe(
          Effect.andThen(remote.get(id)),
          Effect.map(Option.map((record) => input.changeReceipt?.(record, "get") ?? record)),
        ),
      reserve: (request) => {
        reservations.push(request);
        return input.refuseReservation
          ? Effect.fail(new RemoteAgentError({ detail: "fixture refused", stage: "create" }))
          : remote.reserve(request).pipe(
              Effect.map((result) => ({
                ...result,
                record: input.changeReceipt?.(result.record, "reserve") ?? result.record,
              })),
            );
      },
    }),
    Layer.succeed(RemoteAgentStore, store),
  );

  const dependencies = Layer.mergeAll(
    AgentCreateLockLive,
    Layer.mock(AgentAdmission)({
      environmentId: EnvironmentId.make("local"),
      creationRole: (id) => Effect.succeed(roles.get(id)),
      creationEstimate: () => Effect.succeed(undefined),
    }),
    Layer.mock(ProjectionSnapshotQuery)({
      getThreadShellById: (threadId) => Effect.succeed(Option.fromNullishOr(threads.get(threadId))),
      getProjectShellById: (projectId) =>
        Effect.succeed(projectId === project.id ? Option.some(project) : Option.none()),
      getShellSnapshot: () =>
        Effect.succeed({
          snapshotSequence: 1,
          projects: [project],
          threads: [...threads.values()],
          updatedAt: LONG_AGO,
        }),
    }),
    Layer.mock(ProjectionTurnRepository)({ listByThreadId: () => Effect.succeed([]) }),
    Layer.mock(ProjectionProjectRepository)({}),
    Layer.mock(ProjectionThreadMessageRepository)({
      getByMessageId: () => Effect.succeed(Option.none()),
      listByThreadId: () => Effect.succeed([]),
    }),
    Layer.mock(OrchestrationEngineService)({
      readEvents: () => Stream.empty,
      dispatch: (command, options) => {
        if (command.type === "thread.turn.start") {
          started.push(options?.agentEstimate);
          attempts.push(command.commandId);
          if (input.firstShortage === "local" && attempts.length === 1)
            return Deferred.succeed(blocked, undefined).pipe(
              Effect.andThen(
                Effect.fail(
                  new AgentCapacityDeferred({ detail: input.refusal ?? MEMORY_SHORTAGE }),
                ),
              ),
            );
        }
        return Effect.sync(() => {
          commands.push(command);
          if (command.type === "thread.create") {
            if (options?.agentExecutionRole)
              roles.set(command.threadId, options.agentExecutionRole);
            threads.set(
              command.threadId,
              homeThread(command.threadId, {
                title: command.title,
                runtimeMode: command.runtimeMode,
                latestUserMessageAt: null,
              }),
            );
            if (command.createdByThreadId)
              creators.set(command.threadId, command.createdByThreadId);
          }
          if (command.type === "thread.pin" || command.type === "thread.turn.start") {
            const thread = threads.get(command.threadId);
            if (thread)
              threads.set(command.threadId, {
                ...thread,
                ...(command.type === "thread.pin"
                  ? { pinnedAt: TEST_NOW }
                  : { latestUserMessageAt: TEST_NOW }),
              });
          }
          return { sequence: commands.length };
        });
      },
      streamDomainEvents: Stream.empty,
      latestSequence: Effect.succeed(0),
    }),
    Layer.succeed(AgentLineage, {
      creatorOf: (threadId) => Effect.succeed(creators.get(threadId) ?? null),
    }),
    makeProviderRegistryLayer([provider]),
    remoteLayer,
    ServerSettings.layerTest({ agentPlacement: input.placement.settings }),
    NodeServices.layer,
    onMemoryRead
      ? Layer.mergeAll(
          Layer.succeed(ServerConfig, { stateDir: "/state" } as ServerConfig["Service"]),
          FileSystem.layerNoop({
            readFileString: (path) =>
              Effect.andThen(
                path in memoryFiles ? onMemoryRead(path) : Effect.void,
                Effect.suspend(() => {
                  const text = memoryFiles[path];
                  return text === undefined
                    ? missing.readFileString(path)
                    : Effect.succeed(text);
                }),
              ),
            readDirectory: (path) =>
              path === "/work/acme/memory"
                ? Effect.succeed(["gone.md", "kept.md"])
                : missing.readDirectory(path),
          }),
        )
      : Layer.empty,
  );
  const toolkit = yield* AgentsToolkit.pipe(
    Effect.provide(AgentsToolkitHandlers.pipe(Layer.provide(dependencies))),
  );
  const invocation: McpInvocationContext.McpInvocationScope = {
    environmentId: EnvironmentId.make("environment-1"),
    threadId: input.caller,
    providerSessionId: "provider-session-1",
    providerInstanceId: CODEX,
    capabilities: new Set(["agents"]),
    issuedAt: 1,
  };
  const run = <S extends Schema.ConstraintDecoder<unknown>, E, R>(
    handled: Effect.Effect<Stream.Stream<{ readonly result: unknown }, E, R>, E, R>,
    success: S,
  ) =>
    handled.pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((chunk) => Schema.decodeUnknownSync(success)(chunk.at(-1)!.result)),
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.provide(dependencies),
    );
  const seedRecord = (overrides: Parameters<typeof makeRecord>[0] = {}) =>
    store.put(makeRecord({ homeProjectId: PROJECT_ID, ...overrides }));
  return {
    commands,
    creators,
    roles,
    attempts,
    planned,
    started,
    creates,
    reservations,
    lock,
    plans: () => plans,
    blocked: Deferred.await(blocked),
    peer,
    threads,
    seedRecord,
    store,
    records: store.list,
    create: (params: Parameters<typeof toolkit.handle<"cp_agent_create">>[1]) =>
      run(toolkit.handle("cp_agent_create", params), AgentCreateResult),
    list: (params: Parameters<typeof toolkit.handle<"cp_agent_list">>[1] = {}) =>
      run(toolkit.handle("cp_agent_list", params), AgentListResult),
    read: (params: Parameters<typeof toolkit.handle<"cp_agent_read">>[1]) =>
      run(toolkit.handle("cp_agent_read", params), AgentReadResult),
    stop: (params: Parameters<typeof toolkit.handle<"cp_agent_stop">>[1]) =>
      run(toolkit.handle("cp_agent_stop", params), AgentStopResult),
    settle: (params: Parameters<typeof toolkit.handle<"cp_agent_settle">>[1]) =>
      run(toolkit.handle("cp_agent_settle", params), AgentSettleResult),
    reassign: (params: Parameters<typeof toolkit.handle<"cp_agent_reassign">>[1]) =>
      run(toolkit.handle("cp_agent_reassign", params), AgentReassignResult),
  };
});

const localCandidate = (load = 0) => ({
  id: "local",
  label: "This Mac",
  ineligibleReason: null,
  capacity: {
    execution: { worker: true, manager: true, standing: true },
    machine: "Mac16,1",
    environmentId: "home",
    expiresAt: 15000,
    headroom: 10 - load,
  },
});
const miniCandidate = (load = 0, ineligibleReason: string | null = null) => ({
  id: "mini",
  label: "Mac Mini",
  ineligibleReason,
  capacity: {
    execution: { worker: true, manager: true, standing: true },
    machine: "Office-1",
    environmentId: "mini",
    expiresAt: 15000,
    headroom: 10 - load,
  },
});

const officeCandidate = (load = 0) => ({
  ...miniCandidate(load),
  id: "office",
  label: "Office-1",
  capacity: { ...miniCandidate(load).capacity, environmentId: "office" },
});
const office = { ...mini, label: "Office-1", baseUrl: "https://office.tail1234.ts.net" } as const;

const placement = (
  overrides: Partial<AgentPlacementSettings>,
  candidates: PlacementInputs["candidates"],
): PlacementInputs => ({
  settings: settings(overrides),
  localOnly: false,
  candidates,
  peerProjectIds: new Map([
    ["mini", "peer-project"],
    ["office", "peer-project"],
  ]),
});

const types = (commands: ReadonlyArray<{ readonly type: string }>) =>
  commands.map((command) => command.type);

describe("cp_agent_create placement", () => {
  it("accepts only complete positive integer forecasts with a workload", () => {
    const valid = Schema.is(AgentCreateInput);
    const request = { title: "Review", message: "go" };
    const estimate = { workload: "review", bytes: 2048, millicores: 500 };
    expect(valid(request)).toBe(true);
    expect(valid({ ...request, estimate })).toBe(true);
    for (const invalid of [
      { workload: "" },
      { bytes: 0 },
      { millicores: -1 },
      { bytes: 1.5 },
      { millicores: undefined },
    ])
      expect(valid({ ...request, estimate: { ...estimate, ...invalid } })).toBe(false);
  });

  const unsafe = "capacity controller: unsafe";
  const pressureRequest = {
    title: "Review",
    message: "go",
    machine: "mini",
    clientRequestId: "pressure",
  };

  for (const scenario of [
    "Stop",
    "approval",
    "manager",
    "expiry",
    "cancel",
    "shortage",
    "success",
  ] as const) {
    it.effect("checks duplicate waiter after delayed successful dispatch: " + scenario, () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const candidates = [localCandidate(), miniCandidate()];
        const h = yield* makeHarness({
          caller: COORDINATOR_ID,
          placement: placement({ mode: "balanced", machines: { mini } }, candidates),
          beforeStartReceipt: Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
          ),
        });
        const owner = yield* h.create(pressureRequest).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        const waiter = yield* h
          .create({ ...pressureRequest })
          .pipe(Effect.result, Effect.forkChild);
        const finishedBeforeReceipt = yield* Effect.gen(function* () {
          yield* TestClock.adjust("1 millis");
          expect(waiter.pollUnsafe()).toBeUndefined();
          const [record] = yield* h.records;
          if (!record) return yield* Effect.die("Missing successful placement");
          if (scenario === "Stop") yield* h.stop({ agent: record.threadId });
          if (scenario === "approval")
            candidates[1] = miniCandidate(0, "no approved Project demand");
          if (scenario === "shortage") candidates[1] = miniCandidate(0, MEMORY_SHORTAGE);
          if (scenario === "manager") h.threads.delete(COORDINATOR_ID);
          if (scenario === "cancel") yield* Fiber.interrupt(waiter);
          if (scenario === "expiry") yield* TestClock.adjust("5999 millis");
          return waiter.pollUnsafe() !== undefined;
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
        const first = yield* Fiber.join(owner);
        expect(first.created).toBe(true);
        expect(h.reservations).toHaveLength(1);
        expect(finishedBeforeReceipt).toBe(scenario === "expiry" || scenario === "cancel");
        if (scenario !== "cancel") {
          const second = yield* Fiber.join(waiter);
          if (scenario === "success" || scenario === "shortage")
            expect(second).toMatchObject({ success: { threadId: first.threadId, created: false } });
          else {
            expect(second._tag).toBe("Failure");
            if (second._tag === "Failure") {
              if (scenario === "manager")
                expect(second.failure._tag).toBe("AgentsUnavailableError");
              else
                expect(second.failure.message).toContain(
                  scenario === "expiry"
                    ? "timed out"
                    : scenario === "Stop"
                      ? "stopped"
                      : "no approved Project demand",
                );
            }
          }
        }
        if (scenario === "expiry" || scenario === "cancel" || scenario === "success")
          expect(yield* h.create(pressureRequest)).toMatchObject({
            threadId: first.threadId,
            created: false,
          });
        expect(h.attempts).toHaveLength(1);
        expect(h.commands).toEqual([]);
      }),
    );
  }

  it.effect("releases a duplicate guard on cancellation without replaying the cancelled call", () =>
    Effect.gen(function* () {
      const candidates = [localCandidate(), miniCandidate(0, unsafe)];
      const h = yield* makeHarness({
        caller: COORDINATOR_ID,
        refusal: unsafe,
        placement: placement({ mode: "balanced", machines: { mini } }, candidates),
      });
      const waiting = yield* h.create(pressureRequest).pipe(Effect.forkChild);
      yield* h.blocked;
      yield* Fiber.interrupt(waiting);
      candidates[1] = miniCandidate();
      yield* TestClock.adjust("7 seconds");
      expect(h.attempts).toEqual([]);
      expect((yield* h.create(pressureRequest)).created).toBe(true);
      expect(h.attempts).toHaveLength(1);
    }),
  );

  it.effect("reports the retained thread when pressure outlasts a linked start", () =>
    Effect.gen(function* () {
      const candidates = [localCandidate(), miniCandidate()];
      const h = yield* makeHarness({
        caller: COORDINATOR_ID,
        refusal: unsafe,
        firstShortage: "peer",
        placement: placement({ mode: "balanced", machines: { mini } }, candidates),
      });
      const waiting = yield* h.create(pressureRequest).pipe(Effect.flip, Effect.forkChild);
      yield* h.blocked;
      const [record] = yield* h.records;
      if (!record) return yield* Effect.die("Missing pending placement");
      candidates[1] = miniCandidate(0, unsafe);
      yield* TestClock.adjust("6 seconds");
      expect((yield* Fiber.join(waiting)).message).toContain(record.threadId);
      candidates[1] = miniCandidate();
      expect((yield* h.create(pressureRequest)).threadId).toBe(record.threadId);
      expect(types(h.peer.commands)).toEqual(["thread.create", "thread.turn.start"]);
    }),
  );

  it.effect("sends every agent to the one chosen machine and records it", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        caller: COORDINATOR_ID,
        placement: placement({ mode: "single", singleMachineId: "mini", machines: { mini } }, [
          localCandidate(),
          miniCandidate(),
        ]),
      });
      const result = yield* h.create({ title: "Pricing", message: "Compare plans." });

      expect(result).toMatchObject({ title: "Pricing", created: true, machineLabel: "Mac Mini" });
      expect(types(h.peer.commands)).toEqual(["thread.create", "thread.turn.start"]);
      expect(types(h.commands)).toEqual([]);
      const records = yield* h.records;
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        threadId: result.threadId,
        machineId: "mini",
        homeProjectId: PROJECT_ID,
        creatorThreadId: "coordinator",
        state: "open",
      });
      expect(result.placement).toBeUndefined();
    }),
  );

  it.effect("balances by remaining headroom across this machine and a linked one", () =>
    Effect.gen(function* () {
      const busyHome = yield* makeHarness({
        caller: COORDINATOR_ID,
        placement: placement({ mode: "balanced", machines: { mini } }, [
          localCandidate(3),
          miniCandidate(0),
        ]),
      });
      expect((yield* busyHome.create({ title: "A", message: "go" })).machineLabel).toBe("Mac Mini");

      const busyPeer = yield* makeHarness({
        caller: COORDINATOR_ID,
        placement: placement({ mode: "balanced", machines: { mini } }, [
          localCandidate(0),
          miniCandidate(3),
        ]),
      });
      const local = yield* busyPeer.create({ title: "B", message: "go" });
      expect(local.machineLabel).toBeNull();
      expect(types(busyPeer.commands)).toContain("thread.create");
      expect(busyPeer.peer.commands).toEqual([]);
    }),
  );

  it.effect("never asks for looser runtime mode than the caller, on a linked machine either", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        caller: COORDINATOR_ID,
        threads: [homeThread("coordinator", { title: "Acme", runtimeMode: "approval-required" })],
        placement: placement({ mode: "single", singleMachineId: "mini", machines: { mini } }, [
          localCandidate(),
          miniCandidate(),
        ]),
      });
      const result = yield* h.create({
        title: "Pricing",
        message: "go",
        runtimeMode: "full-access",
      });
      expect(result.runtimeMode).toBe("approval-required");
      expect(h.peer.commands[0]).toMatchObject({ runtimeMode: "approval-required" });
    }),
  );

  it.effect("falls back to this machine when the linked one cannot be reached, and says so", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        caller: COORDINATOR_ID,
        placement: placement({ mode: "single", singleMachineId: "mini", machines: { mini } }, [
          localCandidate(),
          miniCandidate(),
        ]),
      });
      h.peer.state.reachable = false;
      const result = yield* h.create({ title: "Pricing", message: "go" });
      expect(result.machineLabel).toBeNull();
      expect(result.placement).toContain("Started on this machine instead");
      expect(types(h.commands)).toContain("thread.create");
      expect(yield* h.records).toEqual([]);
    }),
  );

  it.effect("does not fall back when fallback is off", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        caller: COORDINATOR_ID,
        failPeerOn: ["thread.create"],
        placement: placement(
          {
            mode: "single",
            singleMachineId: "mini",
            allowLocalFallback: false,
            machines: { mini },
          },
          [localCandidate(), miniCandidate()],
        ),
      });
      const error = yield* Effect.flip(h.create({ title: "Pricing", message: "go" }));
      expect(error.message).toContain("Could not reach");
      expect(types(h.commands)).toEqual([]);
    }),
  );

  it.effect(
    "isolates a final host hold without moving a bound request or blocking other work",
    () =>
      Effect.gen(function* () {
        const candidates = [localCandidate(3), miniCandidate()];
        const h = yield* makeHarness({
          caller: COORDINATOR_ID,
          peerHold: true,
          placement: placement({ mode: "balanced", machines: { mini } }, candidates),
        });
        const result = yield* h
          .create({ title: "Bound", message: "go", machine: "mini" })
          .pipe(Effect.flip);
        expect(result.message).toContain("hold");
        expect(types(h.peer.commands)).toEqual(["thread.create"]);
        expect(h.commands).toEqual([]);
        expect(h.attempts).toHaveLength(1);
        candidates[1] = miniCandidate(0, "capacity controller: hold");
        const independent = yield* h.create({ title: "Other", message: "go" });
        expect(independent.machineLabel).toBeNull();
        expect(types(h.commands).filter((t) => t === "thread.turn.start")).toHaveLength(1);
        expect(types(h.peer.commands)).toEqual(["thread.create"]);
      }),
  );

  it.effect("never falls back for an explicit machine", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        caller: COORDINATOR_ID,
        failPeerOn: ["thread.create"],
        placement: placement({ mode: "balanced", machines: { mini } }, [
          localCandidate(),
          miniCandidate(),
        ]),
      });
      const error = yield* Effect.flip(
        h.create({ title: "Pricing", message: "go", machine: "Mac Mini" }),
      );
      expect(error.message).toContain("Could not reach");
      expect(types(h.commands)).toEqual([]);
    }),
  );

  it.effect("rejects a named machine when the settings keep agents on this one", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        caller: COORDINATOR_ID,
        placement: placement({ mode: "local", machines: { mini } }, [
          localCandidate(),
          miniCandidate(),
        ]),
      });
      const error = yield* Effect.flip(
        h.create({ title: "Pricing", message: "go", machine: "mini" }),
      );
      expect(error.message).toContain("Agents run on this machine only");
    }),
  );

  it.effect("starts on this machine when the named machine is 'local'", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        caller: COORDINATOR_ID,
        placement: placement({ mode: "single", singleMachineId: "mini", machines: { mini } }, [
          localCandidate(),
          miniCandidate(),
        ]),
      });
      const result = yield* h.create({ title: "Pricing", message: "go", machine: "local" });
      expect(result.machineLabel).toBeNull();
      expect(h.peer.commands).toEqual([]);
    }),
  );

  it.effect("rejects explicit standing false for a manager before planning", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        caller: COORDINATOR_ID,
        placement: placement({}, [localCandidate()]),
      });
      const error = yield* Effect.flip(
        h.create({ title: "Audit", message: "go", manager: true, standing: false }),
      );
      expect(error.message).toContain("must be pinned");
      expect(h.plans()).toBe(0);
      expect(h.commands).toEqual([]);
      expect(h.reservations).toEqual([]);
    }),
  );

  it.effect("derives a pin from manager alone and accepts the old two-flag retry once", () =>
    Effect.gen(function* () {
      const home = localCandidate();
      const h = yield* makeHarness({
        caller: COORDINATOR_ID,
        placement: placement({}, [
          { ...home, capacity: { ...home.capacity, managerCapable: true } },
        ]),
      });
      const input = {
        title: "Audit",
        message: "go",
        manager: true,
        clientRequestId: "manager-only",
      };
      const [first, second] = yield* Effect.all(
        [h.create(input), h.create({ ...input, standing: true })],
        { concurrency: "unbounded" },
      );
      expect(first.threadId).toBe(second.threadId);
      expect([first.created, second.created].sort()).toEqual([false, true]);
      expect(h.roles.get(first.threadId)).toBe("manager");
      expect(types(h.commands)).toEqual(["thread.create", "thread.pin", "thread.turn.start"]);
    }),
  );

  for (const manager of [true, false]) {
    const request = {
      title: "Review",
      message: "go",
      ...(manager ? { manager: true } : {}),
    };
    it.effect(
      "routes by capacity and fences service hosts for " + (manager ? "managers" : "workers"),
      () =>
        Effect.gen(function* () {
          for (const winner of ["local", "a", "b"]) {
            const candidates = ["local", "a", "b"].map((id, index) => ({
              id,
              label: id,
              ineligibleReason: null,
              capacity: {
                environmentId: id,
                machine: ["Mac16,1", "Office-1", "Office-2"][index]!,
                execution: { worker: true, manager: true, standing: true },
                managerCapable: true,
                headroom: id === winner ? 9 : 2,
                expiresAt: 15000,
              },
            }));
            const h = yield* makeHarness({
              caller: COORDINATOR_ID,
              refuseReservation: true,
              placement: {
                ...placement(
                  { mode: "balanced", allowLocalFallback: false, machines: { a: mini, b: mini } },
                  candidates,
                ),
                peerProjectIds: new Map([
                  ["a", "pa"],
                  ["b", "pb"],
                ]),
              },
            });
            if (winner === "local") {
              const result = yield* h.create(request);
              expect(h.roles.get(result.threadId)).toBe(manager ? "manager" : "worker");
            } else {
              expect((yield* Effect.flip(h.create(request))).message).toContain("fixture refused");
              expect(h.reservations).toHaveLength(1);
              expect(h.reservations[0]).toMatchObject({
                machineId: winner,
                ...(manager ? { manager: true } : {}),
              });
              expect(h.reservations[0]).not.toHaveProperty("standing");
              if (!manager) expect(h.reservations[0]).not.toHaveProperty("manager");
            }
          }
          const home = localCandidate();
          const peer = miniCandidate();
          const h = yield* makeHarness({
            caller: COORDINATOR_ID,
            refuseReservation: true,
            placement: placement({ mode: "balanced", machines: { mini } }, [
              {
                ...home,
                capacity: {
                  ...home.capacity,
                  execution: { worker: false, manager: false, standing: true },
                  machine: "Mac14,3",
                  managerCapable: true,
                },
              },
              { ...peer, capacity: { ...peer.capacity, managerCapable: true, headroom: 1 } },
            ]),
          });
          yield* Effect.flip(h.create({ ...request, machine: "local" }));
          expect((yield* Effect.flip(h.create(request))).message).toContain("fixture refused");
          expect(h.reservations).toHaveLength(1);
          expect(h.commands).toEqual([]);
        }),
    );

    it.effect("checks authority after planning " + (manager ? "a manager" : "a worker"), () =>
      Effect.gen(function* () {
        const peer = miniCandidate();
        const h = yield* makeHarness({
          caller: COORDINATOR_ID,
          stopDuringPlan: true,
          placement: placement({ mode: "balanced", machines: { mini } }, [
            localCandidate(4),
            { ...peer, capacity: { ...peer.capacity, managerCapable: true } },
          ]),
        });
        expect((yield* Effect.flip(h.create(request)))._tag).toBe("AgentsUnavailableError");
        expect(h.reservations).toEqual([]);
        expect(h.commands).toEqual([]);
      }),
    );
  }

  it.effect("refuses manager creation by a standing caller before planning", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        caller: STANDING_ID,
        threads: [homeThread("coordinator"), homeThread("standing", { pinnedAt: LONG_AGO })],
        placement: placement({ mode: "balanced", machines: { mini } }, [
          localCandidate(),
          miniCandidate(),
        ]),
      });
      yield* Effect.flip(
        h.create({ title: "Review", message: "go", manager: true, standing: true }),
      );
      expect(h.plans()).toBe(0);
      expect(h.commands).toEqual([]);
      expect(h.peer.commands).toEqual([]);
    }),
  );

  it.effect("pins an explicit local manager and rejects a role change on pending replay", () =>
    Effect.gen(function* () {
      const home = localCandidate();
      const h = yield* makeHarness({
        caller: COORDINATOR_ID,
        placement: placement({ mode: "balanced", machines: { mini } }, [
          { ...home, capacity: { ...home.capacity, managerCapable: true } },
          miniCandidate(),
        ]),
      });
      const request = { title: "Review", message: "go", clientRequestId: "manager-1" };
      const result = yield* h.create({ ...request, manager: true, standing: true });
      expect(h.roles.get(result.threadId)).toBe("manager");
      expect(types(h.commands)).toEqual(["thread.create", "thread.pin", "thread.turn.start"]);
      yield* Effect.flip(h.create(request));
      expect(h.attempts).toHaveLength(1);
      expect(h.peer.commands).toEqual([]);
    }),
  );

  it.effect("never repins a revoked manager or replays a moved or replaced local receipt", () =>
    Effect.gen(function* () {
      const home = localCandidate();
      let duringPlan = () => {};
      const h = yield* makeHarness({
        caller: COORDINATOR_ID,
        onPlan: () => duringPlan(),
        placement: placement({}, [
          { ...home, capacity: { ...home.capacity, managerCapable: true } },
        ]),
      });
      const request = {
        title: "Review",
        message: "go",
        clientRequestId: "manager-retry",
        manager: true,
        standing: true,
      };
      const { threadId } = yield* h.create(request);
      const pinned = homeThread(threadId, { title: request.title, pinnedAt: LONG_AGO });
      for (const latestUserMessageAt of [null, LONG_AGO]) {
        for (const change of [
          { pinnedAt: null },
          { archivedAt: TEST_NOW },
          { projectId: ProjectId.make("other") },
        ]) {
          h.threads.set(threadId, { ...pinned, latestUserMessageAt, ...change });
          yield* Effect.flip(h.create(request));
        }
        h.threads.set(threadId, { ...pinned, latestUserMessageAt });
        h.creators.set(threadId, STANDING_ID);
        yield* Effect.flip(h.create(request));
        h.creators.set(threadId, COORDINATOR_ID);
      }
      h.threads.set(threadId, { ...pinned, latestUserMessageAt: null });
      duringPlan = () => {
        h.threads.set(threadId, { ...pinned, pinnedAt: null });
      };
      yield* Effect.flip(h.create(request));
      expect(types(h.commands)).toEqual(["thread.create", "thread.pin", "thread.turn.start"]);
      h.threads.set(threadId, { ...pinned, latestUserMessageAt: TEST_NOW });
      expect((yield* h.create(request)).created).toBe(false);
      expect(h.attempts).toHaveLength(1);
      duringPlan = () => {};
      h.threads.set(threadId, { ...pinned, latestUserMessageAt: null });
      expect((yield* h.create(request)).created).toBe(false);
      expect(types(h.commands.slice(3))).toEqual(["thread.turn.start"]);
    }),
  );

  it.effect(
    "checks remote ownership at lookup, locked replay and reservation before starting",
    () =>
      Effect.gen(function* () {
        for (const change of [{ creatorThreadId: "other" }, { homeProjectId: "other" }]) {
          for (const [stage, pending] of [
            ["lookup", false],
            ["lookup", true],
            ["locked", false],
            ["locked", true],
            ["reserve", false],
          ] as const) {
            let reads = 0;
            let checking = stage === "reserve";
            const h = yield* makeHarness({
              caller: COORDINATOR_ID,
              peerHold: pending,
              placement: placement({ mode: "balanced", machines: { mini } }, [
                localCandidate(3),
                miniCandidate(),
              ]),
              changeReceipt: (record, at) => {
                if (!checking) return record;
                if (at === "get") reads++;
                const replace =
                  stage === "reserve" ? at === "reserve" : reads === (stage === "lookup" ? 1 : 3);
                return replace ? { ...record, ...change } : record;
              },
            });
            const request = { title: "Review", message: "go", clientRequestId: "owner-retry" };
            if (pending) yield* Effect.flip(h.create(request));
            else if (!checking) yield* h.create(request);
            checking = true;
            const before = h.peer.commands.length;
            expect((yield* Effect.flip(h.create(request))).message).toContain(
              "original agent role",
            );
            expect(h.peer.commands).toHaveLength(before);
            expect(h.commands).toEqual([]);
            expect(h.reservations).toHaveLength(1);
          }
        }
      }),
  );

  it.effect("rejects manager intent changes on accepted, pending and legacy local receipts", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        caller: COORDINATOR_ID,
        placement: placement({}, [localCandidate()]),
      });
      const request = { title: "Review", message: "go", clientRequestId: "legacy-1" };
      const { threadId } = yield* h.create(request);
      const manager = { ...request, manager: true, standing: true };
      for (const latestUserMessageAt of [null, LONG_AGO]) {
        h.threads.set(
          threadId,
          homeThread(threadId, { title: request.title, latestUserMessageAt }),
        );
        h.roles.delete(threadId);
        expect((yield* Effect.flip(h.create(manager))).message).toContain("original agent role");
        h.roles.set(threadId, "manager");
        expect((yield* Effect.flip(h.create(request))).message).toContain("original agent role");
      }
      expect(h.plans()).toBe(1);
      expect(h.attempts).toHaveLength(1);
    }),
  );

  it.effect(
    "refuses manager promotion on pending and accepted peer receipts before replanning",
    () =>
      Effect.gen(function* () {
        for (const pending of [true, false]) {
          const h = yield* makeHarness({
            caller: COORDINATOR_ID,
            peerHold: pending,
            placement: placement({ mode: "balanced", machines: { mini } }, [
              localCandidate(3),
              miniCandidate(),
            ]),
          });
          const request = { title: "Review", message: "go", clientRequestId: "peer-1" };
          if (pending) yield* Effect.flip(h.create(request));
          else yield* h.create(request);
          const plans = h.plans();
          const error = yield* Effect.flip(h.create({ ...request, manager: true, standing: true }));
          expect(error.message).toContain("original agent role");
          expect(h.plans()).toBe(plans);
          expect(h.reservations).toHaveLength(1);
        }
      }),
  );

  it.effect("requires a capable peer and never uses Mini fallback after a transport failure", () =>
    Effect.gen(function* () {
      const home = localCandidate();
      const h = yield* makeHarness({
        caller: COORDINATOR_ID,
        placement: placement({ mode: "balanced", machines: { mini } }, [
          {
            ...home,
            capacity: {
              ...home.capacity,
              machine: "Mac14,3",
              execution: { worker: false, manager: false, standing: true },
            },
          },
          miniCandidate(),
        ]),
      });
      const request = { title: "Review", message: "go" };
      yield* Effect.flip(h.create({ ...request, manager: true, standing: true, machine: "mini" }));
      yield* Effect.flip(h.create({ ...request, machine: "local" }));
      h.peer.state.reachable = false;
      yield* Effect.flip(h.create(request));
      expect(h.commands).toEqual([]);
      expect(h.peer.commands).toEqual([]);
    }),
  );

  it.effect("keeps standing agents on this machine, and refuses a remote one", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        caller: COORDINATOR_ID,
        placement: placement({ mode: "single", singleMachineId: "mini", machines: { mini } }, [
          localCandidate(),
          miniCandidate(),
        ]),
      });
      const local = yield* h.create({ title: "Sales", message: "go", standing: true });
      expect(local.machineLabel).toBeNull();
      expect(h.peer.commands).toEqual([]);
      const error = yield* Effect.flip(
        h.create({ title: "Ops", message: "go", standing: true, machine: "Mac Mini" }),
      );
      expect(error.message).toContain("standing agent runs on this machine");
    }),
  );

  it.effect("admits local and remote starts beyond the former count", () =>
    Effect.gen(function* () {
      for (const [project, limit] of [
        [defaultProject, 10],
        [
          {
            ...defaultProject,
            assistant: { coordinatorThreadId: COORDINATOR_ID, maxConcurrentAgents: 20 },
          },
          20,
        ],
      ] as const) {
        const h = yield* makeHarness({
          project,
          caller: COORDINATOR_ID,
          threads: [
            homeThread("coordinator", { title: "Acme" }),
            ...Array.from({ length: limit - 1 }, (_, index) => running(`agent-${index}`)),
          ],
          placement: placement({ mode: "single", singleMachineId: "mini", machines: { mini } }, [
            localCandidate(),
            miniCandidate(),
          ]),
        });
        yield* h.create({ title: "One", message: "go" });
        expect((yield* h.create({ title: "Two", message: "go" })).created).toBe(true);
        expect((yield* h.create({ title: "Local", message: "go", standing: true })).created).toBe(
          true,
        );
      }
    }),
  );

  it.effect(
    "a retry with the same clientRequestId returns the agent it started and sends nothing more",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          caller: COORDINATOR_ID,
          placement: placement({ mode: "single", singleMachineId: "mini", machines: { mini } }, [
            localCandidate(),
            miniCandidate(),
          ]),
        });
        const first = yield* h.create({
          title: "Pricing",
          message: "go",
          clientRequestId: "req-1",
        });
        const sent = h.peer.commands.length;
        const again = yield* h.create({
          title: "Pricing",
          message: "go",
          clientRequestId: "req-1",
        });
        expect(again.threadId).toBe(first.threadId);
        expect(again.created).toBe(false);
        expect(h.peer.commands).toHaveLength(sent);
        expect(yield* h.records).toHaveLength(1);
      }),
  );

  it.effect("identifies the idle linked thread and retries its first turn only once", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        caller: COORDINATOR_ID,
        firstShortage: "peer",
        refusal: "capacity controller unavailable",
        placement: placement({ mode: "balanced", machines: { mini } }, [
          localCandidate(),
          miniCandidate(),
        ]),
      });
      const failure = yield* Effect.flip(h.create(pressureRequest));
      const [record] = yield* h.records;
      if (!record) return yield* Effect.die("Missing placement");
      expect(failure).toMatchObject({ detail: expect.stringContaining(record.threadId) });
      expect(types(h.peer.commands)).toEqual(["thread.create"]);
      expect(h.attempts).toHaveLength(1);
      expect((yield* h.create(pressureRequest)).threadId).toBe(record.threadId);
      expect((yield* h.create(pressureRequest)).threadId).toBe(record.threadId);
      expect(new Set(h.attempts).size).toBe(1);
      expect(types(h.peer.commands)).toEqual(["thread.create", "thread.turn.start"]);
    }),
  );

  it.effect("recovers a lost first turn reply before planning on a now full destination", () =>
    Effect.gen(function* () {
      const candidates = [localCandidate(3), miniCandidate()];
      const request = { title: "Review", message: "go", clientRequestId: "lost", machine: "mini" };
      const h = yield* makeHarness({
        caller: COORDINATOR_ID,
        loseStartReply: true,
        placement: placement({ mode: "balanced", machines: { mini } }, candidates),
      });
      yield* Effect.flip(h.create(request));
      const pending = (yield* h.records)[0]!;
      expect(pending.state).toBe("pending");
      expect(pending.firstMessageId).toBe(h.attempts[0]);
      candidates[1] = miniCandidate(0, "capacity controller: hold");
      const result = yield* h.create(request);
      expect(result.threadId).toBe(pending.threadId);
      expect(h.plans()).toBe(1);
      expect(h.attempts).toHaveLength(1);
      expect((yield* h.records)[0]?.inFlight?.messageId).toBe(pending.firstMessageId);
    }),
  );

  it.effect("rechecks a deferred request on resubmission without changing its target", () =>
    Effect.gen(function* () {
      const candidates = [localCandidate(3), miniCandidate()];
      const request = { title: "Bound", message: "go", clientRequestId: "retry-held" };
      const h = yield* makeHarness({
        caller: COORDINATOR_ID,
        peerHold: true,
        placement: placement({ mode: "balanced", machines: { mini } }, candidates),
      });
      yield* Effect.flip(h.create({ ...request, machine: "mini" }));
      yield* Effect.flip(h.create({ ...request, machine: "local" }));
      candidates[1] = miniCandidate(0, "capacity controller: hold");
      yield* Effect.flip(h.create({ ...request, machine: "mini" }));
      expect(h.commands).toEqual([]);
      expect(h.attempts).toHaveLength(1);
      expect(types(h.peer.commands)).toEqual(["thread.create"]);
    }),
  );

  it.effect("stays on the machine it started on when the settings change before a retry", () =>
    Effect.gen(function* () {
      const remoteSettings = placement(
        { mode: "single", singleMachineId: "mini", machines: { mini } },
        [localCandidate(), miniCandidate()],
      );
      const h = yield* makeHarness({ caller: COORDINATOR_ID, placement: remoteSettings });
      const first = yield* h.create({ title: "Pricing", message: "go", clientRequestId: "req-2" });
      expect(first.machineLabel).toBe("Mac Mini");
      // A retry after the user switched to "this machine only" must not start a second agent here.
      const h2 = yield* makeHarness({
        caller: COORDINATOR_ID,
        placement: placement({ mode: "local" }, [localCandidate()]),
      });
      const original = (yield* h.records).find((record) => record.threadId === first.threadId);
      if (!original) return yield* Effect.die("Missing original placement receipt");
      const peerThread = h.peer.threads.get(first.threadId);
      if (!peerThread) return yield* Effect.die("Missing original peer thread");
      h2.peer.threads.set(first.threadId, peerThread);
      yield* h2.seedRecord(original);
      const again = yield* h2.create({ title: "Pricing", message: "go", clientRequestId: "req-2" });
      expect(again.threadId).toBe(first.threadId);
      expect(types(h2.commands)).toEqual([]);
      expect(h2.peer.commands).toEqual([]);
    }),
  );

  it.effect("refuses a clientRequestId reused with a different title", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        caller: COORDINATOR_ID,
        placement: placement({ mode: "single", singleMachineId: "mini", machines: { mini } }, [
          localCandidate(),
          miniCandidate(),
        ]),
      });
      yield* h.create({ title: "Pricing", message: "go", clientRequestId: "req-3" });
      const error = yield* Effect.flip(
        h.create({ title: "Other", message: "go", clientRequestId: "req-3" }),
      );
      expect(error._tag).toBe("ClientRequestIdConflictError");
    }),
  );
});

describe("cp_agent_list, cp_agent_read and cp_agent_stop with remote agents", () => {
  const seededHarness = (caller: ThreadId = COORDINATOR_ID) =>
    makeHarness({
      caller,
      threads: [
        homeThread("coordinator", { title: "Acme" }),
        homeThread("standing", { title: "Sales", pinnedAt: LONG_AGO }),
        homeThread("local-agent", { title: "Local agent" }),
      ],
      placement: placement({ mode: "local" }, [localCandidate()]),
    });

  it.effect("lists remote agents next to local ones, with their machine", () =>
    Effect.gen(function* () {
      const h = yield* seededHarness();
      yield* h.seedRecord({ lastPhase: "running" });
      const { agents } = yield* h.list();
      expect(agents.map((agent) => [agent.title, agent.machine])).toEqual(
        expect.arrayContaining([
          ["Pricing", "Mac Mini"],
          ["Local agent", null],
        ]),
      );
      expect(agents.find((agent) => agent.title === "Pricing")).toMatchObject({
        threadId: "remote-1",
        phase: "running",
        standing: false,
        settled: false,
      });
    }),
  );

  it.effect("lists durable manager status independently of the title", () =>
    Effect.gen(function* () {
      const h = yield* seededHarness();
      const manager = { threadId: "lead", title: "Review", manager: true as const };
      yield* h.seedRecord(manager);
      yield* h.seedRecord({ threadId: "ordinary", title: "manager: Review" });
      const { agents } = yield* h.list();
      expect(agents.find((agent) => agent.threadId === "lead")?.standing).toBe(true);
      expect(agents.find((agent) => agent.threadId === "ordinary")?.standing).toBe(false);
    }),
  );

  it.effect("hides settled remote agents unless asked", () =>
    Effect.gen(function* () {
      const h = yield* seededHarness();
      yield* h.seedRecord({ state: "settled", endedAt: TEST_NOW });
      expect((yield* h.list()).agents.some((agent) => agent.title === "Pricing")).toBe(false);
      expect(
        (yield* h.list({ includeSettled: true })).agents.find((agent) => agent.title === "Pricing")
          ?.settled,
      ).toBe(true);
    }),
  );

  it.effect("a standing agent lists only the remote agents it started", () =>
    Effect.gen(function* () {
      const h = yield* seededHarness(STANDING_ID);
      yield* h.seedRecord({ threadId: "mine", title: "Mine", creatorThreadId: "standing" });
      yield* h.seedRecord({ threadId: "theirs", title: "Theirs", creatorThreadId: "coordinator" });
      const protectedManager = {
        threadId: "pinned",
        title: "Pinned",
        creatorThreadId: "standing",
        manager: true as const,
      };
      yield* h.seedRecord(protectedManager);
      const titles = (yield* h.list()).agents.map((agent) => agent.title);
      expect(titles).not.toContain("Pinned");
      expect(titles).toContain("Mine");
      expect(titles).not.toContain("Theirs");
    }),
  );

  it.effect("reads a remote agent by title", () =>
    Effect.gen(function* () {
      const h = yield* seededHarness();
      yield* h.seedRecord();
      h.peer.threads.set("remote-1", makePeerThread("remote-1"));
      h.peer.details.set("remote-1", {
        messages: [
          { id: "m1", role: "user", text: "Compare plans.", streaming: false },
          { id: "m2", role: "assistant", text: "Plan B wins.", streaming: false },
        ] as never,
      });
      const read = yield* h.read({ agent: "Pricing" });
      expect(read.threadId).toBe("remote-1");
      expect(read.turns.at(-1)).toMatchObject({
        request: "Compare plans.",
        result: "Plan B wins.",
      });
    }),
  );

  it.effect("refuses a remote agent that another manager started", () =>
    Effect.gen(function* () {
      const h = yield* seededHarness(STANDING_ID);
      yield* h.seedRecord({ threadId: "theirs", title: "Theirs", creatorThreadId: "coordinator" });
      const byId = yield* Effect.flip(h.read({ agent: "theirs" }));
      const byTitle = yield* Effect.flip(h.read({ agent: "Theirs" }));
      expect(byId._tag).toBe("NotYourAgentError");
      expect(byTitle._tag).toBe("NotYourAgentError");
    }),
  );

  it.effect("reports several agents with one title, local and remote, as ambiguous", () =>
    Effect.gen(function* () {
      const h = yield* seededHarness();
      yield* h.seedRecord({ title: "Local agent" });
      const error = yield* Effect.flip(h.read({ agent: "Local agent" }));
      expect(error._tag).toBe("AgentAmbiguousError");
    }),
  );

  it.effect("stops a remote agent on its machine, and only touches the peer", () =>
    Effect.gen(function* () {
      const h = yield* seededHarness();
      yield* h.seedRecord({
        inFlight: {
          messageId: "m",
          replyTo: "coordinator",
          sentAt: TEST_NOW,
          baselineTurnId: null,
          suppressed: false,
        },
      });
      const stopped = yield* h.stop({ agent: "Pricing" });
      expect(stopped).toEqual({ threadId: "remote-1", stopped: true, archived: false });
      expect(types(h.peer.commands)).toEqual(["thread.turn.interrupt", "thread.session.stop"]);
      expect(types(h.commands)).toEqual([]);
    }),
  );

  it.effect("settles an idle remote agent on its machine and archives on request", () =>
    Effect.gen(function* () {
      const h = yield* seededHarness();
      yield* h.seedRecord({ lastPhase: "completed" });
      const settled = yield* h.settle({ agent: "Pricing", archive: true });
      expect(settled).toEqual({ threadId: "remote-1", settled: true, archived: true });
      expect(types(h.peer.commands)).toEqual(["thread.settle", "thread.archive"]);
      expect(types(h.commands)).toEqual([]);
      expect((yield* h.records)[0]?.state).toBe("settled");
    }),
  );

  it.effect("refuses to settle a remote agent with a request in flight", () =>
    Effect.gen(function* () {
      const h = yield* seededHarness();
      yield* h.seedRecord({
        lastPhase: "running",
        inFlight: {
          messageId: "m",
          replyTo: "coordinator",
          sentAt: TEST_NOW,
          baselineTurnId: null,
          suppressed: false,
        },
      });
      const error = yield* Effect.flip(h.settle({ agent: "Pricing" }));
      expect(error._tag).toBe("AgentBusyError");
      expect(h.peer.commands).toEqual([]);
    }),
  );

  it.effect("lets a standing manager settle its own linked one-off agent", () =>
    Effect.gen(function* () {
      const h = yield* seededHarness(STANDING_ID);
      yield* h.seedRecord({ creatorThreadId: "standing" });
      h.peer.threads.set("remote-1", makePeerThread("remote-1"));
      const result = yield* h.settle({ agent: "Pricing" });
      expect(result).toEqual({ threadId: "remote-1", settled: true, archived: false });
      expect(types(h.peer.commands)).toEqual(["thread.settle"]);
    }),
  );

  it.effect("finds nothing for an unknown agent", () =>
    Effect.gen(function* () {
      const h = yield* seededHarness();
      const error = yield* Effect.flip(h.read({ agent: "Nobody" }));
      expect(error._tag).toBe("AgentNotFoundError");
    }),
  );
});

describe("linked settlement authority", () => {
  const sales = homeThread("sales", { pinnedAt: LONG_AGO });
  const research = homeThread("research", { pinnedAt: LONG_AGO });
  const next = homeThread("next");
  const setup = (caller: ThreadId, coordinatorThreadId = COORDINATOR_ID) =>
    makeHarness({
      caller,
      project: { ...defaultProject, assistant: { coordinatorThreadId } },
      threads: [homeThread("coordinator", { pinnedAt: LONG_AGO }), sales, research, next],
      placement: placement({ mode: "balanced", machines: { mini } }, [
        localCandidate(),
        miniCandidate(),
      ]),
    });

  it.effect("restores exact creator authority and transfers Project-wide settlement", () =>
    Effect.gen(function* () {
      const completed: Array<ReturnType<typeof makeRecord>> = [];
      for (const caller of [sales.id, research.id]) {
        const h = yield* setup(caller);
        const { threadId } = yield* h.create({
          title: caller + " worker",
          message: "Review",
          machine: "mini",
        });
        const [record] = yield* h.records;
        if (!record) throw new Error("Missing linked worker");
        expect(record).toMatchObject({
          creatorThreadId: caller,
          threadId,
          homeProjectId: PROJECT_ID,
        });
        expect((yield* Effect.flip(h.settle({ agent: threadId })))._tag).toBe("AgentBusyError");
        expect(types(h.peer.commands)).toEqual(["thread.create", "thread.turn.start"]);
        completed.push({ ...record, inFlight: null, lastPhase: "completed" });
      }

      // The former coordinator remains pinned and can still invoke manager tools.
      for (const caller of [sales.id, research.id, COORDINATOR_ID, next.id]) {
        const h = yield* setup(caller, next.id);
        for (const record of completed) {
          yield* h.seedRecord(record);
          h.peer.threads.set(record.threadId, makePeerThread(record.threadId));
        }
        for (const { threadId, creatorThreadId, title } of completed) {
          if (caller === creatorThreadId || caller === next.id) {
            expect(yield* h.settle({ agent: title })).toEqual({
              threadId,
              settled: true,
              archived: false,
            });
          } else {
            const denied = yield* Effect.flip(h.settle({ agent: threadId }));
            expect(denied._tag).toBe("NotYourAgentError");
            expect((yield* Effect.flip(h.stop({ agent: title })))._tag).toBe("NotYourAgentError");
          }
        }
        const expected = completed.filter(
          (r) => caller === next.id || r.creatorThreadId === caller,
        );
        expect(h.peer.commands).toMatchObject(
          expected.map(({ threadId }) => ({ type: "thread.settle", threadId })),
        );
        expect(h.commands).toEqual([]);
      }
    }),
  );

  it.effect("settles only the completed linked worker while its manager has busy siblings", () =>
    Effect.gen(function* () {
      const h = yield* setup(sales.id);
      const owned = { creatorThreadId: sales.id };
      const siblings = [
        makeRecord({
          ...owned,
          threadId: "busy",
          lastPhase: "running",
          inFlight: {
            messageId: "m",
            replyTo: sales.id,
            sentAt: TEST_NOW,
            baselineTurnId: null,
            suppressed: false,
          },
        }),
        makeRecord({ ...owned, threadId: "stopping", stoppingAt: TEST_NOW }),
        makeRecord({ ...owned, threadId: "approval", lastPhase: "waiting_for_approval" }),
        makeRecord({
          ...owned,
          threadId: "queued",
          queuedSends: [{ messageId: "q", text: "Review", replyTo: sales.id, queuedAt: TEST_NOW }],
        }),
      ];
      const done = makeRecord({ ...owned, threadId: "done", lastPhase: "completed" });
      for (const record of [...siblings, done]) {
        yield* h.seedRecord({ ...record, title: record.threadId });
        h.peer.threads.set(
          record.threadId,
          makePeerThread(record.threadId, { hasPendingApprovals: record.threadId === "approval" }),
        );
      }
      const before = structuredClone(yield* h.records);
      expect(yield* h.settle({ agent: "done" })).toMatchObject({ threadId: "done", settled: true });
      expect(h.peer.commands).toMatchObject([{ type: "thread.settle", threadId: "done" }]);
      const settled = yield* h.records;
      expect(settled).toEqual(
        before.map((record) =>
          record.threadId === "done" ? { ...record, state: "settled", endedAt: TEST_NOW } : record,
        ),
      );
      expect(yield* h.stop({ agent: "queued" })).toMatchObject({ stopped: true });
      expect(h.peer.commands.slice(1)).toMatchObject([
        { type: "thread.session.stop", threadId: "queued" },
      ]);
      expect(yield* h.records).toEqual(
        settled.map((record) =>
          record.threadId === "queued" ? { ...record, stoppingAt: null, queuedSends: [] } : record,
        ),
      );
      expect(h.peer.threads.get("approval")?.hasPendingApprovals).toBe(true);
      expect(h.commands).toEqual([]);
    }),
  );

  it.effect("checks live peer decisions and pins even when the registry says idle", () =>
    Effect.gen(function* () {
      const h = yield* setup(sales.id);
      yield* h.seedRecord({ creatorThreadId: sales.id });
      const agent = "remote-1";
      for (const state of [
        { hasPendingApprovals: true },
        { hasPendingUserInput: true },
        { pinnedAt: LONG_AGO },
      ]) {
        h.peer.threads.set(agent, makePeerThread(agent, state));
        yield* Effect.flip(h.settle({ agent }));
      }
      yield* Effect.flip(h.stop({ agent }));
      expect(h.peer.commands).toEqual([]);
      expect((yield* h.records)[0]?.state).toBe("open");
      h.peer.threads.set(agent, makePeerThread(agent));
      yield* h.settle({ agent });
      expect(types(h.peer.commands)).toEqual(["thread.settle"]);
    }),
  );

  it.effect("rejects foreign records and leaves queued work for an explicit Stop", () =>
    Effect.gen(function* () {
      const h = yield* setup(sales.id);
      yield* h.seedRecord({ creatorThreadId: sales.id, homeProjectId: "other" });
      expect((yield* Effect.flip(h.settle({ agent: "remote-1" })))._tag).toBe("NotYourAgentError");
      const queuedSends = [
        { messageId: "q", text: "Review", replyTo: sales.id, queuedAt: TEST_NOW },
      ];
      yield* h.seedRecord({ creatorThreadId: sales.id, queuedSends });
      h.peer.threads.set("remote-1", makePeerThread("remote-1"));
      yield* Effect.flip(h.settle({ agent: "remote-1", archive: true }));
      expect(h.peer.commands).toEqual([]);
      expect((yield* h.records)[0]?.queuedSends).toEqual(queuedSends);
      const stopped = yield* h.stop({ agent: "remote-1" });
      expect(stopped).toMatchObject({ stopped: true, archived: false });
      expect(types(h.peer.commands)).toEqual(["thread.session.stop"]);
      expect((yield* h.records)[0]?.queuedSends).toEqual([]);
    }),
  );
});

describe("stuck linked agents", () => {
  const sales = homeThread("sales", { title: "Sales", pinnedAt: LONG_AGO });
  const formerManager = homeThread("former", {
    title: "Former",
    pinnedAt: LONG_AGO,
    settledAt: LONG_AGO,
  });
  const setup = (caller: ThreadId = COORDINATOR_ID) =>
    makeHarness({
      caller,
      peerLifecycleGuard: true,
      threads: [homeThread("coordinator", { title: "Acme" }), sales, formerManager],
      placement: placement({ mode: "local" }, [localCandidate()]),
    });
  const runningPeer = (id: string, overrides: Partial<OrchestrationThreadShell> = {}) =>
    makePeerThread(id, {
      session: {
        threadId: ThreadId.make(id),
        status: "running",
        providerName: "codex",
        runtimeMode: "full-access",
        activeTurnId: null,
        lastError: null,
        updatedAt: LONG_AGO,
      },
      ...overrides,
    });
  const held = { lastPhase: "stale" as const, waitId: "remote-1:1", creatorThreadId: "former" };

  it.effect("stops an agent whose machine no longer has its thread, and records it lost", () =>
    Effect.gen(function* () {
      const h = yield* setup();
      yield* h.seedRecord(held);
      expect(yield* h.stop({ agent: "remote-1" })).toEqual({
        threadId: "remote-1",
        stopped: true,
        archived: false,
      });
      expect((yield* h.records)[0]).toMatchObject({
        state: "lost",
        endedAt: TEST_NOW,
        stoppingAt: null,
        waitId: null,
      });
      expect(yield* h.settle({ agent: "remote-1" })).toMatchObject({ settled: true });
      expect(h.peer.commands).toEqual([]);
    }),
  );

  it.effect("keeps the refusal while the machine still runs the thread", () =>
    Effect.gen(function* () {
      const h = yield* setup();
      yield* h.seedRecord({ ...held, state: "pending", createAttempted: true });
      h.peer.threads.set("remote-1", runningPeer("remote-1", { createdAt: LONG_AGO }));
      const error = yield* Effect.flip(h.stop({ agent: "remote-1" }));
      expect(error).toMatchObject({ detail: LIFECYCLE_REFUSAL });
      expect((yield* h.records)[0]).toMatchObject({ state: "pending", stoppingAt: null });
    }),
  );

  it.effect("treats an agent that a Stop already settled as settled", () =>
    Effect.gen(function* () {
      const h = yield* setup();
      yield* h.seedRecord({ state: "settled", endedAt: TEST_NOW, lastPhase: "starting" });
      expect(yield* h.settle({ agent: "remote-1" })).toEqual({
        threadId: "remote-1",
        settled: true,
        archived: false,
      });
      expect(h.peer.commands).toEqual([]);
    }),
  );

  it.effect("clears an unconfirmed Stop once the machine reports the thread idle", () =>
    Effect.gen(function* () {
      const h = yield* setup();
      yield* h.seedRecord({ stoppingAt: TEST_NOW, lastPhase: "completed" });
      h.peer.threads.set("remote-1", runningPeer("remote-1"));
      yield* Effect.flip(h.settle({ agent: "remote-1" }));
      expect((yield* h.records)[0]?.stoppingAt).toBe(TEST_NOW);
      h.peer.state.reachable = false;
      yield* Effect.flip(h.settle({ agent: "remote-1" }));
      expect((yield* h.records)[0]?.stoppingAt).toBe(TEST_NOW);
      h.peer.state.reachable = true;
      h.peer.threads.set("remote-1", makePeerThread("remote-1"));
      expect(yield* h.settle({ agent: "remote-1" })).toMatchObject({ settled: true });
      expect(types(h.peer.commands)).toEqual(["thread.settle"]);
      expect((yield* h.records)[0]).toMatchObject({ state: "settled", stoppingAt: null });
    }),
  );

  it.effect("lets the coordinator dismiss a stale held agent without its machine", () =>
    Effect.gen(function* () {
      const h = yield* setup();
      yield* h.seedRecord(held);
      // An outage hold is rechecked on the machine, which no longer has the thread.
      expect(yield* Effect.flip(h.settle({ agent: "remote-1" }))).toMatchObject({
        _tag: "AgentToolFailedError",
        detail: expect.stringContaining("busy or on hold"),
      });
      expect((yield* h.records)[0]).toMatchObject({ state: "open", waitId: "remote-1:1" });
      h.peer.state.reachable = false;
      expect(yield* h.settle({ agent: "remote-1", dismiss: true })).toEqual({
        threadId: "remote-1",
        settled: true,
        archived: false,
        dismissed: true,
      });
      expect((yield* h.records)[0]).toMatchObject({
        state: "lost",
        endedAt: TEST_NOW,
        waitId: null,
        stoppingAt: null,
      });
      expect(h.peer.commands).toEqual([]);
    }),
  );

  it.effect("never dismisses an agent with a queued result, a request in flight or live work", () =>
    Effect.gen(function* () {
      const queuedSends = [
        {
          messageId: "cp-remote-send:remote-1:result:r",
          text: "Result",
          replyTo: "coordinator",
          queuedAt: TEST_NOW,
        },
      ];
      const inFlight = {
        messageId: "m",
        replyTo: "former",
        sentAt: TEST_NOW,
        baselineTurnId: null,
        suppressed: false,
      };
      for (const overrides of [{ queuedSends }, { inFlight }]) {
        const h = yield* setup();
        yield* h.seedRecord({ ...held, ...overrides });
        const before = yield* h.records;
        const error = yield* Effect.flip(h.settle({ agent: "remote-1", dismiss: true }));
        expect(error).toMatchObject({ detail: expect.stringContaining("outstanding") });
        expect(yield* h.records).toEqual(before);
      }
      const h = yield* setup();
      yield* h.seedRecord(held);
      h.peer.threads.set("remote-1", runningPeer("remote-1"));
      const working = yield* Effect.flip(h.settle({ agent: "remote-1", dismiss: true }));
      expect(working).toMatchObject({ detail: expect.stringContaining("still working") });
      expect((yield* h.records)[0]?.state).toBe("open");
    }),
  );

  it.effect("refuses Dismiss to a standing manager", () =>
    Effect.gen(function* () {
      const h = yield* setup(ThreadId.make("sales"));
      yield* h.seedRecord({ ...held, creatorThreadId: "sales" });
      const error = yield* Effect.flip(h.settle({ agent: "remote-1", dismiss: true }));
      expect(error).toMatchObject({ detail: expect.stringContaining("coordinator") });
      expect((yield* h.records)[0]?.state).toBe("open");
    }),
  );

  it.effect("reassigns an orphaned linked worker so its new manager can settle it", () =>
    Effect.gen(function* () {
      const h = yield* setup();
      yield* h.seedRecord({ creatorThreadId: "former", lastPhase: "completed" });
      const asSales = yield* setup(ThreadId.make("sales"));
      yield* asSales.seedRecord({ creatorThreadId: "former", lastPhase: "completed" });
      expect((yield* Effect.flip(asSales.settle({ agent: "remote-1" })))._tag).toBe(
        "NotYourAgentError",
      );
      expect(yield* h.reassign({ agent: "remote-1", manager: "Sales" })).toEqual({
        threadId: "remote-1",
        manager: "sales",
      });
      const [moved] = yield* h.records;
      expect(moved).toMatchObject({ creatorThreadId: "sales" });
      expect(moved && "creatorPlacement" in moved).toBe(false);
      yield* asSales.seedRecord(moved!);
      asSales.peer.threads.set("remote-1", makePeerThread("remote-1"));
      expect(yield* asSales.settle({ agent: "remote-1" })).toMatchObject({ settled: true });
    }),
  );

  it.effect("reassigns to an active linked manager and binds its placement", () =>
    Effect.gen(function* () {
      const h = yield* setup();
      const lead = makeRecord({
        threadId: "lead",
        title: "Lead",
        manager: true,
        lastPhase: "running",
        peerCreatedAt: TEST_NOW,
      });
      yield* h.seedRecord(lead);
      yield* h.seedRecord({ creatorThreadId: "gone-manager" });
      expect(yield* h.reassign({ agent: "remote-1", manager: "lead" })).toEqual({
        threadId: "remote-1",
        manager: "lead",
      });
      expect((yield* h.records).find((r) => r.threadId === "remote-1")).toMatchObject({
        creatorThreadId: "lead",
        creatorPlacement: {
          createdAt: TEST_NOW,
          peerCreatedAt: TEST_NOW,
          machineId: "mini",
          peerProjectId: "peer-project",
        },
      });
      yield* h.seedRecord({ ...lead, lastPhase: "stale" });
      expect(yield* Effect.flip(h.reassign({ agent: "remote-1", manager: "lead" }))).toMatchObject({
        detail: expect.stringContaining("not an active manager"),
      });
    }),
  );

  it.effect("limits reassignment to the coordinator and to linked workers", () =>
    Effect.gen(function* () {
      const asSales = yield* setup(ThreadId.make("sales"));
      yield* asSales.seedRecord({ creatorThreadId: "sales" });
      expect(
        yield* Effect.flip(asSales.reassign({ agent: "remote-1", manager: "Former" })),
      ).toMatchObject({ detail: expect.stringContaining("coordinator") });
      const h = yield* setup();
      yield* h.seedRecord({ creatorThreadId: "former" });
      expect((yield* Effect.flip(h.reassign({ agent: "remote-1", manager: "nobody" })))._tag).toBe(
        "AgentNotFoundError",
      );
      expect(yield* Effect.flip(h.reassign({ agent: "sales", manager: "Former" }))).toMatchObject({
        detail: expect.stringContaining("linked machines"),
      });
      expect((yield* h.records)[0]?.creatorThreadId).toBe("former");
    }),
  );
});

describe("cp_agent_create admitted create fallback", () => {
  const busyHome = () => ({
    ...localCandidate(),
    ineligibleReason: MEMORY_SHORTAGE,
    capacity: null,
  });
  const twoPeers = (refuse: (machineId: string) => string | "lost" | undefined) =>
    makeHarness({
      caller: COORDINATOR_ID,
      admitCreate: refuse,
      placement: placement({ mode: "balanced", machines: { mini, office } }, [
        busyHome(),
        miniCandidate(0),
        officeCandidate(2),
      ]),
    });

  it.effect("reranks to the next peer when the first refuses before creating", () =>
    Effect.gen(function* () {
      // Mini ranked first on the plan, then its load changed before the create.
      const h = yield* twoPeers((id) => (id === "mini" ? MEMORY_SHORTAGE : undefined));
      const result = yield* h.create({ title: "Pricing", message: "go", clientRequestId: "r-1" });
      expect(result.machineLabel).toBe("Office-1");
      expect(h.creates).toEqual([
        { machineId: "mini", admit: true },
        { machineId: "office", admit: true },
      ]);
      expect(h.plans()).toBe(2);
      // One thread, one owner, same request identity, nothing left on Mini.
      const records = yield* h.records;
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        threadId: result.threadId,
        machineId: "office",
        creatorThreadId: "coordinator",
      });
      expect(types(h.peer.commands)).toEqual(["thread.create", "thread.turn.start"]);
      // A retry with the same clientRequestId follows the recorded destination.
      const again = yield* h.create({ title: "Pricing", message: "go", clientRequestId: "r-1" });
      expect(again.threadId).toBe(result.threadId);
      expect(again.machineLabel).toBe("Office-1");
      expect(h.creates).toHaveLength(2);
    }),
  );

  it.effect("never reroutes an uncertain create", () =>
    Effect.gen(function* () {
      const h = yield* twoPeers((id) => (id === "mini" ? "lost" : undefined));
      const error = yield* Effect.flip(h.create({ title: "Pricing", message: "go" }));
      expect(error.message).toContain("reply lost");
      expect(h.creates).toEqual([{ machineId: "mini", admit: true }]);
      expect(h.plans()).toBe(1);
      // The record stays pinned to Mini for a same-id retry.
      expect((yield* h.records).map((r) => r.machineId)).toEqual(["mini"]);
    }),
  );

  it.effect("queues with the reason when every eligible destination refuses", () =>
    Effect.gen(function* () {
      let full = true;
      const h = yield* twoPeers(() => (full ? MEMORY_SHORTAGE : undefined));
      const error = yield* Effect.flip(
        h.create({ title: "Pricing", message: "go", clientRequestId: "r-2" }),
      );
      expect(error.message).toContain("Not enough memory");
      expect(h.creates.map((c) => c.machineId)).toEqual(["mini", "office"]);
      expect(h.plans()).toBe(3);
      expect(yield* h.records).toEqual([]);
      expect(h.peer.commands).toEqual([]);
      // Reconsidered with the same request once load drops.
      full = false;
      const result = yield* h.create({ title: "Pricing", message: "go", clientRequestId: "r-2" });
      expect(result.machineLabel).toBe("Mac Mini");
      expect(yield* h.records).toHaveLength(1);
    }),
  );

  it.effect("never asks a named machine to admit or reroute", () =>
    Effect.gen(function* () {
      const h = yield* twoPeers(() => MEMORY_SHORTAGE);
      // A named create is never refused up front: the peer's own first-turn check decides.
      const result = yield* h.create({ title: "Pricing", message: "go", machine: "Mac Mini" });
      expect(result.machineLabel).toBe("Mac Mini");
      expect(h.creates).toEqual([{ machineId: "mini", admit: false }]);
      expect(h.plans()).toBe(1);
    }),
  );
});

describe("cp_agent_create admitted launch: Stop, hold and cancellation at a refusal", () => {
  const busyHome = () => ({
    ...localCandidate(),
    ineligibleReason: MEMORY_SHORTAGE,
    capacity: null,
  });
  const candidates = () => [busyHome(), miniCandidate(0), officeCandidate(2)];

  for (const change of ["Stop", "hold"] as const)
    it.effect(`keeps the record and never reroutes when ${change} lands during a refusal`, () =>
      Effect.gen(function* () {
        let store: RemoteAgentStoreShape | undefined;
        const h = yield* makeHarness({
          caller: COORDINATOR_ID,
          admitCreate: (id) =>
            id !== "mini"
              ? undefined
              : Effect.gen(function* () {
                  const [record] = yield* store!.list;
                  yield* store!.update(record!.threadId, (current) =>
                    change === "Stop"
                      ? { ...current, stoppingAt: TEST_NOW }
                      : { ...current, waitId: `${current.threadId}:hold` },
                  );
                  return MEMORY_SHORTAGE;
                }).pipe(Effect.orDie),
          placement: placement({ mode: "balanced", machines: { mini, office } }, candidates()),
        });
        store = h.store;
        yield* Effect.flip(h.create({ title: "Pricing", message: "go" }));
        expect(h.creates).toEqual([{ machineId: "mini", admit: true }]);
        expect(h.plans()).toBe(1);
        const records = yield* h.records;
        expect(records).toHaveLength(1);
        expect(records[0]!.machineId).toBe("mini");
        expect(h.peer.commands).toEqual([]);
      }),
    );

  it.effect("a cancelled create stops after the refusal without trying another peer", () =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const h = yield* makeHarness({
        caller: COORDINATOR_ID,
        admitCreate: (id) =>
          id !== "mini"
            ? undefined
            : Deferred.succeed(reached, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as(MEMORY_SHORTAGE),
              ),
        placement: placement({ mode: "balanced", machines: { mini, office } }, candidates()),
      });
      const fiber = yield* h.create({ title: "Pricing", message: "go" }).pipe(Effect.forkChild);
      yield* Deferred.await(reached);
      // The interrupt is pending while the peer call runs uninterruptibly.
      const interrupting = yield* Fiber.interrupt(fiber).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(interrupting);
      const exit = yield* Fiber.await(fiber);
      expect(exit._tag).toBe("Failure");
      expect(h.creates).toEqual([{ machineId: "mini", admit: true }]);
      expect(yield* h.records).toEqual([]);
      expect(h.peer.commands).toEqual([]);
    }),
  );
});

describe("cp_agent_create loads the Project context before the launch lock", () => {
  const INDEX = "/work/acme/MEMORY.md";
  const busyHome = () => ({
    ...localCandidate(),
    ineligibleReason: MEMORY_SHORTAGE,
    capacity: null,
  });
  const twoPeers = () =>
    placement({ mode: "balanced", machines: { mini, office } }, [
      busyHome(),
      miniCandidate(0),
      officeCandidate(2),
    ]);

  it.effect("a slow load does not hold up another launch", () =>
    Effect.gen(function* () {
      const reading = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let loads = 0;
      const h = yield* makeHarness({
        caller: COORDINATOR_ID,
        placement: twoPeers(),
        onMemoryRead: (path) =>
          path === INDEX && ++loads === 1
            ? Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(release)))
            : Effect.void,
      });
      const slow = yield* h.create({ title: "Slow", message: "go" }).pipe(Effect.forkChild);
      yield* Deferred.await(reading);
      expect(h.lock.entered).toBe(0);
      const other = yield* h.create({ title: "Other", message: "go" });
      expect(other.machineLabel).toBe("Mac Mini");
      expect((yield* h.records).map((record) => record.title)).toEqual(["Other"]);
      yield* Deferred.succeed(release, undefined);
      expect((yield* Fiber.join(slow)).machineLabel).toBe("Mac Mini");
      expect(h.reservations.every((sent) => sent.projectContext?.includes("KEPT RULE"))).toBe(true);
    }),
  );

  it.effect("two launches load together, then plan and start one at a time", () =>
    Effect.gen(function* () {
      const both = yield* Deferred.make<void>();
      const home = twoPeers();
      const candidates = [...home.candidates];
      let loads = 0;
      const h = yield* makeHarness({
        caller: COORDINATOR_ID,
        placement: { ...home, candidates },
        // Neither load finishes until both have started.
        onMemoryRead: (path) =>
          path !== INDEX
            ? Effect.void
            : ++loads === 2
              ? Deferred.succeed(both, undefined)
              : Deferred.await(both),
        // The first accepted start uses up Mini.
        beforeStartReceipt: Effect.sync(() => {
          candidates[1] = miniCandidate(0, MEMORY_SHORTAGE);
        }),
      });
      const results = yield* Effect.all(
        [
          h.create({ title: "First", message: "go" }),
          h.create({ title: "Second", message: "go" }),
        ],
        { concurrency: "unbounded" },
      );
      expect(results.map((result) => result.machineLabel).toSorted()).toEqual([
        "Mac Mini",
        "Office-1",
      ]);
      expect(h.lock).toEqual({ held: 0, most: 1, entered: 2 });
      expect(loads).toBe(2);
    }),
  );

  it.effect("still starts when a memory file is removed during the load", () =>
    Effect.gen(function* () {
      const memoryFiles = { ...MEMORY_FILES };
      const h = yield* makeHarness({
        caller: COORDINATOR_ID,
        placement: twoPeers(),
        memoryFiles,
        // Listed, then gone by the time it is read.
        onMemoryRead: () => Effect.sync(() => void delete memoryFiles["/work/acme/memory/gone.md"]),
      });
      const result = yield* h.create({ title: "Pricing", message: "go" });
      expect(result.machineLabel).toBe("Mac Mini");
      expect(h.reservations[0]!.projectContext).toContain("KEPT RULE");
      expect(h.reservations[0]!.projectContext).not.toContain("GONE RULE");
    }),
  );

  // Each change below lands inside the load: the call passed its first checks
  // and has not taken the launch lock yet, so only a later check can refuse it.
  for (const change of ["deleted", "archived", "no longer the coordinator"] as const)
    it.effect(`starts nothing when the caller is ${change} during the load`, () =>
      Effect.gen(function* () {
        let lose: (() => void) | undefined;
        const project = { ...defaultProject };
        const h = yield* makeHarness({
          caller: COORDINATOR_ID,
          project,
          placement: twoPeers(),
          onMemoryRead: (path) => Effect.sync(() => void (path === INDEX && lose?.())),
        });
        const caller = h.threads.get(COORDINATOR_ID)!;
        const enteredAtChange: number[] = [];
        lose = () => {
          enteredAtChange.push(h.lock.entered);
          if (change === "deleted") h.threads.delete(COORDINATOR_ID);
          else if (change === "archived")
            h.threads.set(COORDINATOR_ID, { ...caller, archivedAt: TEST_NOW });
          else
            Object.assign(project, { assistant: { coordinatorThreadId: ThreadId.make("next") } });
        };
        expect((yield* Effect.flip(h.create({ title: "Pricing", message: "go" })))._tag).toBe(
          "AgentsUnavailableError",
        );
        expect(enteredAtChange).toEqual([0]);
        expect(h.lock.entered).toBe(1);
        expect(h.reservations).toEqual([]);
        expect(yield* h.records).toEqual([]);
        expect(h.commands).toEqual([]);
        expect(h.peer.commands).toEqual([]);
      }),
    );

  it.effect("starts nothing when every machine is put on hold during the load", () =>
    Effect.gen(function* () {
      const home = twoPeers();
      const candidates = [...home.candidates];
      const plansAtChange: number[] = [];
      const h = yield* makeHarness({
        caller: COORDINATOR_ID,
        placement: { ...home, candidates },
        onMemoryRead: (path) =>
          Effect.sync(() => {
            if (path !== INDEX) return;
            plansAtChange.push(h.plans());
            candidates[1] = miniCandidate(0, "capacity controller: hold");
            candidates[2] = { ...candidates[1], id: "office", label: "Office-1" };
          }),
      });
      yield* Effect.flip(h.create({ title: "Pricing", message: "go" }));
      expect(plansAtChange).toEqual([0]);
      expect(yield* h.records).toEqual([]);
      expect(h.commands).toEqual([]);
      expect(h.peer.commands).toEqual([]);
    }),
  );

  it.effect("starts nothing when the call is cancelled during the load", () =>
    Effect.gen(function* () {
      const reading = yield* Deferred.make<void>();
      const h = yield* makeHarness({
        caller: COORDINATOR_ID,
        placement: twoPeers(),
        onMemoryRead: (path) =>
          path === INDEX
            ? Deferred.succeed(reading, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.void,
      });
      const fiber = yield* h.create({ title: "Pricing", message: "go" }).pipe(Effect.forkChild);
      yield* Deferred.await(reading);
      yield* Fiber.interrupt(fiber);
      expect(h.lock.entered).toBe(0);
      expect(yield* h.records).toEqual([]);
      expect(h.peer.commands).toEqual([]);
    }),
  );

  it.effect("a failed look at the request before the lock leaves the launch to the lock", () =>
    Effect.gen(function* () {
      let looks = 0;
      const h = yield* makeHarness({
        caller: COORDINATOR_ID,
        placement: twoPeers(),
        onMemoryRead: () => Effect.void,
        onGet: () => (++looks === 1 ? Effect.die("store busy") : Effect.void),
      });
      const request = { title: "Pricing", message: "go", clientRequestId: "busy" };
      expect((yield* h.create(request)).machineLabel).toBe("Mac Mini");
      expect(h.reservations[0]!.projectContext).toContain("KEPT RULE");
      // A conflict still reports itself, with or without the early look.
      for (const from of [0, 1]) {
        looks = from;
        expect((yield* Effect.flip(h.create({ ...request, title: "Other" })))._tag).toBe(
          "ClientRequestIdConflictError",
        );
      }
    }),
  );

  for (const change of ["Stop", "hold"] as const)
    it.effect(`a ${change} on the pending request during the load refuses its retry`, () =>
      Effect.gen(function* () {
        let onLoad: Effect.Effect<void> = Effect.void;
        const h = yield* makeHarness({
          caller: COORDINATOR_ID,
          peerHold: true,
          placement: twoPeers(),
          onMemoryRead: (path) => (path === INDEX ? Effect.suspend(() => onLoad) : Effect.void),
        });
        const request = {
          title: "Pricing",
          message: "go",
          machine: "mini",
          clientRequestId: "held",
        };
        yield* Effect.flip(h.create(request));
        expect(h.attempts).toHaveLength(1);
        const [record] = yield* h.records;
        const enteredAtChange: number[] = [];
        onLoad = h.store
          .update(record!.threadId, (current) =>
            change === "Stop"
              ? { ...current, stoppingAt: TEST_NOW }
              : { ...current, waitId: `${current.threadId}:hold` },
          )
          .pipe(
            Effect.andThen(Effect.sync(() => void enteredAtChange.push(h.lock.entered))),
            Effect.orDie,
          );
        const sent = h.peer.commands.length;
        yield* Effect.flip(h.create(request));
        // Only the first call had taken the lock when the change landed.
        expect(enteredAtChange).toEqual([1]);
        expect(h.lock.entered).toBe(2);
        expect(h.attempts).toHaveLength(1);
        expect(h.peer.commands).toHaveLength(sent);
        expect(h.commands).toEqual([]);
      }),
    );

  it.effect("loads once when the first peer refuses and another takes the agent", () =>
    Effect.gen(function* () {
      let loads = 0;
      const h = yield* makeHarness({
        caller: COORDINATOR_ID,
        admitCreate: (id) => (id === "mini" ? MEMORY_SHORTAGE : undefined),
        placement: twoPeers(),
        onMemoryRead: (path) => Effect.sync(() => void (path === INDEX && loads++)),
      });
      const request = { title: "Pricing", message: "go", clientRequestId: "once" };
      expect((yield* h.create(request)).machineLabel).toBe("Office-1");
      expect(loads).toBe(1);
      // The finished launch has nothing left to send.
      expect((yield* h.create(request)).machineLabel).toBe("Office-1");
      expect(loads).toBe(1);
    }),
  );

  it.effect("loads nothing for an agent that stays on this machine", () =>
    Effect.gen(function* () {
      let loads = 0;
      const local = { mode: "local" as const, machines: { mini } };
      const candidates = [localCandidate(), miniCandidate()];
      const onMemoryRead = () => Effect.sync(() => void loads++);
      const byDefault = yield* makeHarness({
        caller: COORDINATOR_ID,
        placement: placement(local, candidates),
        onMemoryRead,
      });
      yield* byDefault.create({ title: "Default", message: "go" });
      const h = yield* makeHarness({
        caller: COORDINATOR_ID,
        placement: placement({ ...local, mode: "balanced" }, candidates),
        onMemoryRead,
      });
      yield* h.create({ title: "Named", message: "go", machine: "local" });
      yield* h.create({ title: "Pinned", message: "go", standing: true });
      expect(loads).toBe(0);
    }),
  );
});
