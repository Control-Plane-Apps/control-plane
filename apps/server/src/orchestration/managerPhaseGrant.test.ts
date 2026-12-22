import { currentHandoffs, handoffStatus, recoveryWake } from "./handoffRecovery.ts";
import { assignmentEvidence, reportAssignment } from "./assignmentReceipts.ts";
import { AgentMachines } from "../agentMachines/AgentMachines.ts";
import { PeerError } from "../agentMachines/AgentMachineClient.ts";
import { makeFakePeer, makeRecord, MemoryRemoteAgentStore } from "../agentMachines/testFixtures.ts";
import { linkedBacklog, selectLinkedHost } from "../agentMachines/linkedBacklog.ts";
import type { PlacementInputs } from "../agentMachines/AgentMachines.ts";
import { RemoteAgentError, RemoteAgents, RemoteAgentsLive } from "../agentMachines/RemoteAgents.ts";
import type { RemoteAgentRecord } from "@cp/contracts";
import * as Option from "effect/Option";
import * as DateTime from "effect/DateTime";
import { managerPhases } from "./managerPhases.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  TurnId,
  AuthSessionId,
  CommandId,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ManagerPhaseApproval,
  type OrchestrationCommand,
} from "@cp/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Etag from "effect/unstable/http/Etag";
import * as HttpPlatform from "effect/unstable/http/HttpPlatform";
import * as HttpRouter from "effect/unstable/http/HttpRouter";
import * as HttpApi from "effect/unstable/httpapi/HttpApi";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { allowAllAdmission } from "../agentMachines/admission.testHelper.ts";
import { ProjectCloneTracker } from "../project/ProjectCloneTracker.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { orchestrationHttpApiLayer } from "./http.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";
import { agentCreateIds, agentPushId, AGENT_FIRST_MESSAGE_PREFIX } from "./agentProtocol.ts";
import { ServerConfig } from "../config.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { OrchestrationEngineLive } from "./Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./Layers/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import * as ThreadBackgroundLiveness from "./ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "./ThreadPlanProgress.ts";
const encodeRequestBody = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const BaseEngineLayer = OrchestrationEngineLive.pipe(
  Layer.provideMerge(OrchestrationProjectionSnapshotQueryLive),
  Layer.provideMerge(ThreadBackgroundLiveness.layer),
  Layer.provide(ThreadPlanProgress.layer),
  Layer.provideMerge(OrchestrationProjectionPipelineLive),
  Layer.provide(OrchestrationEventStoreLive),
  Layer.provide(OrchestrationCommandReceiptRepositoryLive),
  Layer.provide(RepositoryIdentityResolver.layer),
  Layer.provideMerge(SqlitePersistenceMemory),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "manager-phase-grant-" })),
  Layer.provideMerge(NodeServices.layer),
);

const EngineLayer = BaseEngineLayer.pipe(Layer.provideMerge(allowAllAdmission()));

const NOW = "2026-09-28T12:00:00.000Z";
const PROJECT = ProjectId.make("project-personal");
const COORDINATOR = ThreadId.make("coordinator");
const CODEX = ProviderInstanceId.make("codex");

const managerId = ThreadId.make("manager");
const approval: ManagerPhaseApproval = {
  projectId: PROJECT,
  managerId,
  assignmentId: "task",
  phaseId: "review",
  destinationId: "local",
  action: "Review",
  results: [{ workerId: ThreadId.make("worker"), requestId: MessageId.make("request") }],
};
const command = {
  type: "thread.turn.start",
  commandId: CommandId.make("decision"),
  threadId: COORDINATOR,
  message: {
    messageId: MessageId.make("decision"),
    role: "user",
    text: "Continue",
    attachments: [],
  },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdAt: NOW,
} satisfies OrchestrationCommand;

const setup = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  yield* engine.dispatch({
    type: "project.create",
    commandId: CommandId.make("project"),
    projectId: PROJECT,
    title: "Project",
    workspaceRoot: "/tmp/grant",
    createdAt: NOW,
  });
  for (const threadId of [COORDINATOR, managerId]) {
    yield* engine.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-" + threadId),
      projectId: PROJECT,
      threadId,
      title: threadId,
      modelSelection: { instanceId: CODEX, model: "gpt-5-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdAt: NOW,
      ...(threadId === managerId ? { createdByThreadId: COORDINATOR } : {}),
    });
    if (threadId === COORDINATOR) {
      yield* engine.dispatch({
        type: "project.meta.update",
        commandId: CommandId.make("marker"),
        projectId: PROJECT,
        assistant: { coordinatorThreadId: COORDINATOR },
      });
    }
  }
  yield* engine.dispatch({
    type: "thread.pin",
    commandId: CommandId.make("pin"),
    threadId: managerId,
  });
  return engine;
});

for (const [name, original, replay] of [
  ["add approval to an ordinary receipt", undefined, approval],
  ["omit the original approval", approval, undefined],
  ["change destination", approval, { ...approval, destinationId: "other" }],
  ["change assignment", approval, { ...approval, assignmentId: "other" }],
  ["change the action", approval, { ...approval, action: "Deploy" }],
  ["change the phase", approval, { ...approval, phaseId: "other" }],
  [
    "change prerequisites",
    approval,
    {
      ...approval,
      results: [{ workerId: ThreadId.make("worker"), requestId: MessageId.make("other") }],
    },
  ],
  ["replay exactly", approval, approval],
] as const) {
  it.effect("accepted coordinator command: " + name, () =>
    Effect.gen(function* () {
      const engine = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      const dispatch = (grant?: ManagerPhaseApproval) =>
        engine.dispatch(command, grant ? { managerPhaseApproval: grant } : undefined);
      const first = yield* dispatch(original);
      const phases = yield* sql`SELECT * FROM manager_phases`;
      assert.strictEqual(phases.length, original ? 1 : 0);
      const events = yield* sql`SELECT sequence FROM orchestration_events ORDER BY sequence`;
      const result = yield* Effect.result(dispatch(replay));
      assert.deepStrictEqual(yield* sql`SELECT * FROM manager_phases`, phases);
      assert.deepStrictEqual(yield* dispatch(original), first);
      assert.deepStrictEqual(
        yield* sql`SELECT sequence FROM orchestration_events ORDER BY sequence`,
        events,
      );
      if (original === replay) {
        if (result._tag === "Failure") return assert.fail("Expected replay to succeed");
        assert.deepStrictEqual(result.success, first);
      } else assert.strictEqual(result._tag, "Failure");
    }).pipe(Effect.provide(EngineLayer)),
  );
}

class PeerApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.orchestration) {}

for (const endpoint of ["dispatch", "agent-start", "estimated-agent-start"]) {
  it.effect("rejects manager approval before HTTP " + endpoint + " dispatch", () =>
    Effect.gen(function* () {
      const engine = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      let calls = 0;
      const routes = HttpApiBuilder.layer(PeerApi).pipe(
        Layer.provide(orchestrationHttpApiLayer),
        Layer.provide(
          Layer.succeed(EnvironmentAuthenticatedAuth, (request) =>
            request.pipe(
              Effect.provideService(EnvironmentAuthenticatedPrincipal, {
                sessionId: AuthSessionId.make("peer"),
                subject: "peer",
                method: "bearer-access-token",
                scopes: new Set(["orchestration:operate"] as const),
              }),
            ),
          ),
        ),
        Layer.provide(
          Layer.mock(OrchestrationEngineService)({
            dispatch: (payload, options) => {
              calls++;
              return engine.dispatch(payload, options);
            },
          }),
        ),
        Layer.provide(Layer.mock(ProjectCloneTracker)({})),
        Layer.provide(Layer.mock(ProviderRegistry)({})),
        Layer.provide(Layer.mock(GitVcsDriver)({})),
        Layer.provide(Layer.succeed(ProjectionSnapshotQuery, yield* ProjectionSnapshotQuery)),
        Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)),
        Layer.provideMerge(Layer.succeed(ServerConfig, yield* ServerConfig)),
        Layer.provideMerge(WorkspacePaths.layer),
        Layer.provide(HttpPlatform.layer),
        Layer.provide(Etag.layerWeak),
        Layer.provideMerge(NodeServices.layer),
      );
      const web = HttpRouter.toWebHandler(routes, { disableLogger: true });
      yield* Effect.addFinalizer(() => Effect.promise(() => web.dispose()));
      const peerCommand = {
        ...command,
        message: { ...command.message, messageId: AGENT_FIRST_MESSAGE_PREFIX + "peer" },
      };
      const post = (payload: unknown) =>
        Effect.promise(() =>
          web.handler(
            new Request("http://localhost/api/orchestration/" + endpoint, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: encodeRequestBody(
                endpoint === "estimated-agent-start"
                  ? { command: payload, estimate: { workload: "review", bytes: 1, millicores: 1 } }
                  : payload,
              ),
            }),
          ),
        );
      for (const identity of [
        {},
        { actor: "status-model", expectedRevision: null },
        { actorThreadId: COORDINATOR },
      ]) {
        const rejected = yield* post({
          type: "project.status.set",
          commandId: "client-status",
          projectId: PROJECT,
          createdAt: NOW,
          change: { kind: "upsert", id: "work", title: "Work", summary: "Ready" },
          ...identity,
        });
        assert.strictEqual(rejected.status, 400);
        assert.strictEqual(calls, 0);
      }
      const response = yield* post({ ...peerCommand, managerPhaseApproval: approval });
      assert.deepStrictEqual(
        { status: response.status, calls, phases: yield* sql`SELECT * FROM manager_phases` },
        { status: 400, calls: 0, phases: [] },
      );
      const ordinary = yield* post(peerCommand);
      assert.strictEqual(ordinary.status, 200);
      assert.strictEqual(calls, 1);
    }).pipe(Effect.scoped, Effect.provide(EngineLayer)),
  );
}

const requirements = {
  dependsOn: [],
  capabilities: ["linux"] as const,
  nextPhase: { workload: "verify", bytes: 1024, millicores: 100 },
};
function offers(now: number, first: number, expires: number): PlacementInputs {
  const candidate = (id: string, headroom: number, expiresAt: number) => ({
    id,
    label: id,
    ineligibleReason: null,
    capacity: {
      machine: id,
      environmentId: id,
      platform: "linux",
      architecture: "x64",
      execution: { manager: true, worker: true, standing: true },
      headroom,
      expiresAt,
    },
  });
  return {
    settings: {
      mode: "balanced",
      singleMachineId: null,
      localPreference: 50,
      allowLocalFallback: true,
      machines: {},
    },
    localOnly: false,
    candidates: [
      candidate("local", 80, now + 1000),
      candidate("a", first, expires),
      candidate("b", 2, now + 1000),
      candidate("outside", 40, now + 1000),
    ],
    peerProjectIds: new Map([
      ["a", "peerA"],
      ["b", "peerB"],
      ["outside", "other"],
    ]),
  };
}
it("selects only approved candidates and honors pinned placement", () => {
  const inputs = offers(100, 1, 200);
  assert.strictEqual(selectLinkedHost(inputs, ["a", "b"], requirements)?.machineId, "b");
  assert.strictEqual(selectLinkedHost(inputs, ["a"], requirements)?.machineId, "a");
  assert.strictEqual(
    selectLinkedHost(inputs, ["a", "b"], { ...requirements, capabilities: ["darwin"] }),
    null,
  );
  assert.strictEqual(
    selectLinkedHost(
      { ...inputs, settings: { ...inputs.settings, mode: "single", singleMachineId: "a" } },
      ["b"],
      requirements,
    ),
    null,
  );
});

it.effect("requeues a refused admitted launch and the next wake starts it elsewhere", () =>
  Effect.gen(function* () {
    yield* setup;
    const snapshots = yield* ProjectionSnapshotQuery;
    const sql = yield* SqlClient.SqlClient;
    const phases = managerPhases(sql);
    const thread = ThreadId.make("refused-linked-worker");
    const grant = {
      ...approval,
      results: [],
      destinationId: "a",
      nextWorkerId: thread,
      coordinatorId: COORDINATOR,
      decisionId: "decision",
      linkedWorker: { title: "verify", alternateDestinationIds: ["b"] },
    };
    const id = yield* phases.approve(grant);
    if (!id) return assert.fail("expected approval");
    assert.isTrue(
      yield* phases.bind(id, PROJECT, thread, grant.action, {
        kind: "agent",
        threadId: managerId,
        replyPath: [managerId],
        replyTo: managerId,
        backlog: requirements,
      }),
    );
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    // b ranks first; its own launch check then refuses before creating.
    let inputs = offers(now, 1, now + 1000);
    let stored: RemoteAgentRecord | null = null;
    const starts: Array<{ machineId: string; automatic: boolean | undefined }> = [];
    const pass = () =>
      linkedBacklog(
        sql,
        { placementInputs: () => Effect.succeed(inputs) },
        {
          homeLabel: Effect.succeed("home"),
          get: () => Effect.succeed(Option.fromNullishOr(stored)),
          reserve: (input) =>
            Effect.sync(() => {
              const record: RemoteAgentRecord = {
                threadId: thread,
                machineId: input.machineId,
                machineLabel: input.machineLabel,
                peerProjectId: input.peerProjectId,
                homeProjectId: PROJECT,
                title: input.title,
                creatorThreadId: managerId,
                runtimeMode: input.runtimeMode,
                createdAt: input.createdAt,
                state: "pending",
                firstMessageId: input.ids.messageId,
                createAttempted: false,
                endedAt: null,
                inFlight: null,
                queuedSends: [],
                lastPhase: "starting",
                lastActivityAt: null,
              };
              stored = record;
              return { record, existed: false };
            }),
          start: (input, record, check, beforeFirstTurn) =>
            Effect.gen(function* () {
              if (check) yield* check;
              if (beforeFirstTurn) yield* beforeFirstTurn;
              starts.push({ machineId: input.machineId, automatic: input.automatic });
              if (input.machineId === "b") {
                // What RemoteAgents.start does on a proven refusal: the record is gone.
                stored = null;
                return yield* new RemoteAgentError({
                  detail: "Not enough memory on b",
                  stage: "create",
                  createRefused: true,
                });
              }
              stored = {
                ...record,
                createAttempted: true,
                firstMessageAccepted: true,
                state: "open",
              };
              return stored;
            }),
          recoverStart: () => Effect.succeed(null),
        },
        snapshots,
        "home",
        () => Effect.succeed(undefined),
      );
    yield* pass();
    assert.deepStrictEqual(starts, [{ machineId: "b", automatic: true }]);
    // Back in the queue with no route and the refusal as its reason.
    assert.deepStrictEqual(
      yield* sql`SELECT linked_route,linked_sent,accepted,blocker FROM manager_phases`,
      [
        {
          linked_route: null,
          linked_sent: 0,
          accepted: 0,
          blocker: "Waiting for fresh eligible linked capacity: Not enough memory on b",
        },
      ],
    );
    // The bridge's next wake re-plans from fresh readings, where b now reports
    // its shortage, and starts the same request on a. Nobody resubmits it.
    inputs = {
      ...inputs,
      candidates: inputs.candidates.map((c) =>
        c.id === "b" ? { ...c, capacity: null, ineligibleReason: "Not enough memory on b" } : c,
      ),
    };
    yield* pass();
    assert.deepStrictEqual(starts, [
      { machineId: "b", automatic: true },
      { machineId: "a", automatic: true },
    ]);
    assert.deepStrictEqual(yield* sql`SELECT accepted FROM manager_phases`, [{ accepted: 1 }]);
  }).pipe(Effect.provide(EngineLayer)),
);

it.effect("pins a lost linked start across fresh offers, holds, restart and receipt recovery", () =>
  Effect.gen(function* () {
    yield* setup;
    const snapshots = yield* ProjectionSnapshotQuery;
    const sql = yield* SqlClient.SqlClient;
    const phases = managerPhases(sql);
    const thread = ThreadId.make("new-linked-worker");
    const grant = {
      ...approval,
      scope: { version: 2, criteria: ["Review"], nextAction: "Verify" },
      results: [],
      destinationId: "a",
      nextWorkerId: thread,
      coordinatorId: COORDINATOR,
      decisionId: "decision",
      linkedWorker: { title: "verify", alternateDestinationIds: ["b"] },
    };
    const id = yield* phases.approve(grant);
    if (!id) return assert.fail("expected approval");
    assert.strictEqual(
      yield* phases.matchApproval({
        ...grant,
        linkedWorker: { ...grant.linkedWorker, alternateDestinationIds: ["outside"] },
      }),
      null,
    );
    assert.isTrue(
      yield* phases.bind(id, PROJECT, thread, grant.action, {
        kind: "agent",
        threadId: managerId,
        replyPath: [managerId],
        replyTo: managerId,
        backlog: requirements,
      }),
    );
    assert.deepStrictEqual(yield* phases.waiting(PROJECT), []);
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    let inputs = offers(now, 1, now + 1000);
    let stored: RemoteAgentRecord | null = null;
    const starts: string[] = [];
    let reconciled = 0;
    let staleRegistry = false;
    const pass = () =>
      linkedBacklog(
        sql,
        { placementInputs: () => Effect.succeed(inputs) },
        {
          homeLabel: Effect.succeed("home"),
          get: () =>
            Effect.succeed(
              stored
                ? Option.some(staleRegistry ? { ...stored, createAttempted: false } : stored)
                : Option.none(),
            ),
          reserve: (input) =>
            Effect.sync(() => {
              const record: RemoteAgentRecord = {
                threadId: thread,
                machineId: input.machineId,
                machineLabel: input.machineLabel,
                peerProjectId: input.peerProjectId,
                homeProjectId: PROJECT,
                title: input.title,
                creatorThreadId: managerId,
                runtimeMode: input.runtimeMode,
                createdAt: input.createdAt,
                state: "pending",
                firstMessageId: input.ids.messageId,
                createAttempted: false,
                endedAt: null,
                inFlight: null,
                queuedSends: [],
                lastPhase: "starting",
                lastActivityAt: null,
              };
              stored = record;
              return { record, existed: false };
            }),
          start: (input, record, check, beforeFirstTurn) =>
            Effect.gen(function* () {
              if (check) yield* check;
              if (beforeFirstTurn) yield* beforeFirstTurn;
              starts.push(input.machineId);
              stored = { ...record, createAttempted: true };
              return yield* new RemoteAgentError({ detail: "lost reply", stage: "start" });
            }),
          recoverStart: (record) =>
            Effect.sync(() => {
              reconciled++;
              if (reconciled === 1) return null;
              stored = { ...record, firstMessageAccepted: true, state: "open" };
              return stored;
            }),
        },
        snapshots,
        "home",
        () => Effect.succeed(undefined),
      );
    const healthy = inputs;
    inputs = {
      ...healthy,
      candidates: healthy.candidates.map((c) => ({
        ...c,
        capacity: null,
        ineligibleReason: "Not enough memory on b: 2 GB available, 8 GB cushion",
      })),
    };
    yield* pass();
    assert.deepStrictEqual(starts, []);
    assert.deepStrictEqual(yield* sql`SELECT blocker FROM manager_phases`, [
      { blocker: "Waiting for fresh eligible linked capacity" },
    ]);
    inputs = healthy;
    yield* phases.hold(id, "hold");
    yield* pass();
    assert.deepStrictEqual(starts, []);
    yield* phases.hold(id, null);
    yield* pass();
    assert.deepStrictEqual(starts, ["b"]);
    inputs = offers(now, 20, now + 1000);
    staleRegistry = true;
    yield* Effect.all([pass(), pass()], { concurrency: "unbounded" });
    assert.strictEqual(reconciled, 0);
    assert.deepStrictEqual(starts, ["b"]);
    assert.deepStrictEqual(yield* sql`SELECT linked_sent,blocker FROM manager_phases`, [
      { linked_sent: 1, blocker: "Linked start needs reconciliation" },
    ]);
    staleRegistry = false;
    yield* pass();
    yield* pass();
    assert.strictEqual(reconciled, 2);
    yield* pass();
    assert.deepStrictEqual(
      yield* sql`SELECT scope_version,receipt_state,receipt_revision FROM manager_phases`,
      [{ scope_version: 2, receipt_state: "delivered", receipt_revision: 2 }],
    );
    assert.deepStrictEqual(starts, ["b"]);
    assert.deepStrictEqual(yield* sql`SELECT accepted FROM manager_phases`, [{ accepted: 1 }]);
    const engine = yield* OrchestrationEngineService;
    const ids = agentCreateIds(managerId, id);
    const push = agentPushId(thread, ids.messageId);
    yield* engine.dispatch({
      type: "thread.message.user.append",
      commandId: CommandId.make(push),
      threadId: managerId,
      message: {
        messageId: MessageId.make(push),
        text: "Verified",
        attachments: [],
        source: {
          kind: "agent",
          threadId: thread,
          replyPath: [managerId, thread],
          linkedResult: {
            recipient: managerId,
            requestId: MessageId.make(ids.messageId),
            projectId: ProjectId.make("peerB"),
            machineId: "b",
            peerCreatedAt: DateTime.formatIso(yield* DateTime.now),
            turnId: TurnId.make("verified"),
          },
        },
      },
      createdAt: NOW,
    });
    yield* sql`UPDATE manager_phases SET linked_route=json_set(linked_route,'$.scopeVersion',1)`;
    yield* pass();
    assert.deepStrictEqual(yield* sql`SELECT linked_completed FROM manager_phases`, [
      { linked_completed: null },
    ]);
    yield* sql`UPDATE manager_phases SET linked_route=json_set(linked_route,'$.scopeVersion',2)`;
    yield* pass();
    yield* pass();
    assert.deepStrictEqual(starts, ["b"]);
    assert.deepStrictEqual(yield* sql`SELECT linked_completed FROM manager_phases`, [
      { linked_completed: push },
    ]);
  }).pipe(Effect.provide(EngineLayer)),
);

const bindLinked = (worker: string) =>
  Effect.gen(function* () {
    const phases = managerPhases(yield* SqlClient.SqlClient);
    const thread = ThreadId.make(worker);
    const grant = {
      ...approval,
      assignmentId: worker,
      results: [],
      destinationId: "b",
      nextWorkerId: thread,
      coordinatorId: COORDINATOR,
      decisionId: "decision",
      linkedWorker: { title: "verify", alternateDestinationIds: [] },
    };
    const id = yield* phases.approve(grant);
    if (!id) return assert.fail("missing approval");
    assert.isTrue(
      yield* phases.bind(id, PROJECT, thread, grant.action, {
        kind: "agent",
        threadId: managerId,
        replyPath: [managerId],
        replyTo: managerId,
        backlog: { ...requirements, exclusiveWriter: "shared" },
      }),
    );
    return id;
  });

it.effect(
  "continues only a verified empty create after a lost acknowledgment and sends one first turn",
  () => {
    const peer = makeFakePeer({ machineId: "b" });
    const layer = RemoteAgentsLive.pipe(
      Layer.provide(MemoryRemoteAgentStore),
      Layer.provide(
        Layer.succeed(AgentMachines, {
          ...peer.service,
          dispatch: (...args) =>
            peer.service
              .dispatch(...args)
              .pipe(
                Effect.tap(() =>
                  args[1].type === "thread.create"
                    ? Effect.fail(
                        new PeerError({ kind: "unreachable", detail: "lost acknowledgment" }),
                      )
                    : Effect.void,
                ),
              ),
        }),
      ),
      Layer.provideMerge(EngineLayer),
    );
    return Effect.gen(function* () {
      yield* setup;
      const sql = yield* SqlClient.SqlClient;
      const remote = yield* RemoteAgents;
      const snapshots = yield* ProjectionSnapshotQuery;
      const id = yield* bindLinked("lost-create");
      const inputs = offers(DateTime.toEpochMillis(yield* DateTime.now), 1, 0);
      const pass = () =>
        linkedBacklog(
          sql,
          {
            placementInputs: () =>
              Effect.succeed({ ...inputs, peerProjectIds: new Map([["b", "peer-project"]]) }),
          },
          remote,
          snapshots,
          "home",
          () => Effect.succeed(undefined),
        );
      yield* pass();
      assert.deepStrictEqual(
        peer.commands.map((c) => c.type),
        ["thread.create"],
      );
      const original = peer.threads.get("lost-create");
      if (!original) return assert.fail("missing shell");
      peer.threads.set("lost-create", { ...original, createdAt: NOW });
      yield* pass();
      peer.threads.delete("lost-create");
      yield* pass();
      peer.threads.set("lost-create", original);
      yield* pass();
      assert.strictEqual(peer.commands.length, 1);
      peer.threads.set("lost-create", { ...original, latestUserMessageAt: null });
      yield* pass();
      yield* pass();
      assert.deepStrictEqual(
        peer.commands.map((c) => c.type),
        ["thread.create", "thread.turn.start"],
      );
      assert.strictEqual(
        peer.commands[1]?.commandId,
        CommandId.make(agentCreateIds(managerId, id).messageId),
      );
      assert.deepStrictEqual(yield* sql`SELECT accepted FROM manager_phases`, [{ accepted: 1 }]);
    }).pipe(Effect.provide(layer));
  },
);

for (const marker of [0, 1, 2, 3]) {
  it.effect(`Stop releases only an inert writer at dispatch marker ${marker}`, () =>
    Effect.gen(function* () {
      yield* setup;
      const sql = yield* SqlClient.SqlClient;
      const phases = managerPhases(sql);
      const owner = yield* bindLinked("owner");
      const next = yield* bindLinked("next");
      yield* sql`UPDATE manager_phases SET linked_route='claimed',linked_sent=${marker} WHERE request_id=${owner}`;
      assert.strictEqual(yield* phases.reason(next), "Exclusive writer still active");
      yield* phases.stop(owner, "Stopped");
      assert.strictEqual(
        yield* phases.reason(next),
        marker === 1 ? "Exclusive writer still active" : null,
      );
    }).pipe(Effect.provide(EngineLayer)),
  );
}

it.effect(
  "a confirmed refusal after Stop releases the writer while accepted work stays exclusive",
  () =>
    Effect.gen(function* () {
      yield* setup;
      const sql = yield* SqlClient.SqlClient;
      const phases = managerPhases(sql);
      const owner = yield* bindLinked("owner");
      const next = yield* bindLinked("next");
      yield* sql`UPDATE manager_phases SET linked_route='claimed',linked_sent=1 WHERE request_id=${owner}`;
      yield* phases.stop(owner, "Stopped");
      assert.strictEqual(yield* phases.reason(next), "Exclusive writer still active");
      yield* sql`UPDATE manager_phases SET linked_sent=2 WHERE request_id=${owner}`;
      assert.isNull(yield* phases.reason(next));
      const active = yield* bindLinked("active");
      yield* sql`UPDATE manager_phases SET linked_route='active',linked_sent=1,accepted=1 WHERE request_id=${active}`;
      yield* phases.stop(active, "Stopped");
      assert.strictEqual(yield* phases.reason(next), "Exclusive writer still active");
    }).pipe(Effect.provide(EngineLayer)),
);

it.effect(
  "Stop after peer creation prevents the delayed first turn and frees the next writer",
  () => {
    const peer = makeFakePeer({ machineId: "b" });
    const layer = RemoteAgentsLive.pipe(
      Layer.provide(MemoryRemoteAgentStore),
      Layer.provide(peer.layer),
      Layer.provideMerge(EngineLayer),
    );
    return Effect.gen(function* () {
      yield* setup;
      const sql = yield* SqlClient.SqlClient;
      const phases = managerPhases(sql);
      const remote = yield* RemoteAgents;
      const snapshots = yield* ProjectionSnapshotQuery;
      const id = yield* bindLinked("created");
      const inputs = offers(DateTime.toEpochMillis(yield* DateTime.now), 1, 0);
      const pass = () =>
        linkedBacklog(
          sql,
          {
            placementInputs: () =>
              Effect.succeed({ ...inputs, peerProjectIds: new Map([["b", "peer-project"]]) }),
          },
          {
            ...remote,
            start: (input, record, guard, beforeFirstTurn) =>
              remote.start(
                input,
                record,
                guard,
                Effect.gen(function* () {
                  yield* phases.stop(id, "Stopped").pipe(Effect.orDie);
                  if (beforeFirstTurn) yield* beforeFirstTurn;
                }),
              ),
          },
          snapshots,
          "home",
          () => Effect.succeed(undefined),
        );
      yield* pass();
      yield* pass();
      assert.deepStrictEqual(
        peer.commands.map((c) => c.type),
        ["thread.create"],
      );
      assert.deepStrictEqual(yield* sql`SELECT stopped,linked_route FROM manager_phases`, [
        { stopped: "Stopped", linked_route: null },
      ]);
      assert.isNull(yield* phases.reason(yield* bindLinked("next")));
    }).pipe(Effect.provide(layer));
  },
);

it.effect("Stop during context loading releases the claim before reservation", () => {
  const peer = makeFakePeer({ machineId: "b" });
  const layer = RemoteAgentsLive.pipe(
    Layer.provide(MemoryRemoteAgentStore),
    Layer.provide(peer.layer),
    Layer.provideMerge(EngineLayer),
  );
  return Effect.gen(function* () {
    yield* setup;
    const sql = yield* SqlClient.SqlClient;
    const remote = yield* RemoteAgents;
    const phases = managerPhases(sql);
    const snapshots = yield* ProjectionSnapshotQuery;
    const id = yield* bindLinked("inert");
    const inputs = offers(DateTime.toEpochMillis(yield* DateTime.now), 1, 0);
    yield* linkedBacklog(
      sql,
      { placementInputs: () => Effect.succeed(inputs) },
      remote,
      snapshots,
      "home",
      () =>
        Effect.gen(function* () {
          const [claimed] =
            yield* sql`SELECT 1 FROM manager_phases WHERE linked_route IS NOT NULL AND linked_sent=0`;
          assert.isDefined(claimed);
          yield* phases.stop(id, "Stopped");
          return undefined;
        }).pipe(Effect.orDie),
    );
    assert.isTrue(Option.isNone(yield* remote.get("inert")));
    assert.deepStrictEqual(yield* sql`SELECT linked_route,stopped FROM manager_phases`, [
      { linked_route: null, stopped: "Stopped" },
    ]);
    const next = yield* bindLinked("ready");
    assert.isNull(yield* phases.reason(next));
  }).pipe(Effect.provide(layer));
});

for (const scenario of [
  "late acceptance",
  "lost acceptance",
  "accepted before Stop",
  "stale placement",
  "foreign request",
] as const) {
  it.effect(`reconciles stopped linked writers from terminal receipts only: ${scenario}`, () => {
    const peer = makeFakePeer({ machineId: "b" });
    const layer = RemoteAgentsLive.pipe(
      Layer.provide(MemoryRemoteAgentStore),
      Layer.provide(peer.layer),
      Layer.provideMerge(EngineLayer),
    );
    return Effect.gen(function* () {
      yield* setup;
      const sql = yield* SqlClient.SqlClient;
      const phases = managerPhases(sql);
      const remote = yield* RemoteAgents;
      const snapshots = yield* ProjectionSnapshotQuery;
      const engine = yield* OrchestrationEngineService;
      const owner = yield* bindLinked("owner");
      const inputs = offers(DateTime.toEpochMillis(yield* DateTime.now), 1, 0);
      const pass = () =>
        linkedBacklog(
          sql,
          {
            placementInputs: () =>
              Effect.succeed({ ...inputs, peerProjectIds: new Map([["b", "peer-project"]]) }),
          },
          {
            ...remote,
            start: (input, record, guard, before) =>
              Effect.gen(function* () {
                if (input.threadId !== "owner" || scenario === "accepted before Stop")
                  return yield* remote.start(input, record, guard, before);
                if (!before) return yield* Effect.die("Missing first-turn claim");
                // Stop lands after the first turn reached the peer, before its acceptance is recorded.
                const started = yield* remote.start(input, record, guard, before);
                yield* phases.stop(owner, "Stopped").pipe(Effect.orDie);
                if (scenario === "lost acceptance")
                  return yield* new RemoteAgentError({ stage: "start", detail: "lost reply" });
                return started;
              }),
            recoverStart: () => Effect.die("Stopped assignments cannot retry"),
          },
          snapshots,
          "home",
          () => Effect.succeed(undefined),
        );
      yield* pass();
      if (scenario === "accepted before Stop") yield* phases.stop(owner, "Stopped");
      const next = yield* bindLinked("next");
      peer.state.reachable = false;
      yield* pass();
      assert.strictEqual(yield* phases.reason(next), "Exclusive writer still active");
      const thread = ThreadId.make("owner");
      const request = agentCreateIds(managerId, owner).messageId;
      const push = agentPushId(thread, request);
      const created = peer.threads.get(thread)?.createdAt;
      if (!created) return assert.fail("missing linked worker");
      const receipt = engine.dispatch({
        type: "thread.message.user.append",
        commandId: CommandId.make(push),
        threadId: managerId,
        message: {
          messageId: MessageId.make(push),
          text: "Verified",
          attachments: [],
          source: {
            kind: "agent",
            threadId: thread,
            replyPath: [managerId, thread],
            linkedResult: {
              recipient: managerId,
              requestId: MessageId.make(scenario === "foreign request" ? "another" : request),
              projectId: ProjectId.make("peer-project"),
              machineId: "b",
              peerCreatedAt: scenario === "stale placement" ? NOW : created,
              turnId: TurnId.make("terminal"),
            },
          },
        },
        createdAt: NOW,
      });
      yield* receipt;
      yield* receipt;
      yield* pass();
      const exact = scenario !== "stale placement" && scenario !== "foreign request";
      assert.deepStrictEqual(
        yield* sql`SELECT stopped,blocker,linked_completed FROM manager_phases WHERE request_id=${owner}`,
        [{ stopped: "Stopped", blocker: "Stopped", linked_completed: exact ? push : null }],
      );
      assert.strictEqual(yield* phases.reason(owner), "Stopped");
      peer.state.reachable = true;
      yield* pass();
      yield* pass();
      assert.deepStrictEqual(
        peer.commands.filter((c) => c.type === "thread.turn.start").map((c) => c.threadId),
        exact ? ["owner", "next"] : ["owner"],
      );
    }).pipe(Effect.provide(layer));
  });
}

for (const boundary of ["before", "after"] as const) {
  it.effect(`Stop just ${boundary} the dispatch marker commits sends no first turn`, () => {
    const peer = makeFakePeer({ machineId: "b" });
    const layer = RemoteAgentsLive.pipe(
      Layer.provide(MemoryRemoteAgentStore),
      Layer.provide(peer.layer),
      Layer.provideMerge(EngineLayer),
    );
    return Effect.gen(function* () {
      yield* setup;
      const sql = yield* SqlClient.SqlClient;
      const phases = managerPhases(sql);
      const remote = yield* RemoteAgents;
      const snapshots = yield* ProjectionSnapshotQuery;
      const id = yield* bindLinked("racing");
      const inputs = offers(DateTime.toEpochMillis(yield* DateTime.now), 1, 0);
      const stop = phases.stop(id, "Stopped").pipe(Effect.orDie);
      const markers: unknown[] = [];
      yield* linkedBacklog(
        sql,
        {
          placementInputs: () =>
            Effect.succeed({ ...inputs, peerProjectIds: new Map([["b", "peer-project"]]) }),
        },
        {
          ...remote,
          start: (input, record, guard, before) => {
            if (!before) return Effect.die("Missing first-turn claim");
            const claim = Effect.gen(function* () {
              if (boundary === "before") yield* stop;
              yield* before;
              markers.push(
                ...(yield* sql`SELECT linked_sent FROM manager_phases`.pipe(Effect.orDie)),
              );
              if (boundary === "after") yield* stop;
            });
            return remote.start(input, record, guard, claim);
          },
        },
        snapshots,
        "home",
        () => Effect.succeed(undefined),
      );
      assert.deepStrictEqual(markers, boundary === "after" ? [{ linked_sent: 1 }] : []);
      assert.deepStrictEqual(
        peer.commands.map((c) => c.type),
        ["thread.create"],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT stopped,linked_route,linked_sent,accepted FROM manager_phases`,
        [{ stopped: "Stopped", linked_route: null, linked_sent: 3, accepted: 0 }],
      );
      assert.isNull(yield* phases.reason(yield* bindLinked("next")));
    }).pipe(Effect.provide(layer));
  });
}

for (const stop of [false, true]) {
  for (const receipt of ["exact", "foreign"] as const) {
    it.effect(
      `an accepted writer without a registry entry is released only by an exact receipt: ${receipt}${stop ? " after Stop" : ""}`,
      () => {
        const peer = makeFakePeer({ machineId: "b" });
        const layer = RemoteAgentsLive.pipe(
          Layer.provide(MemoryRemoteAgentStore),
          Layer.provide(peer.layer),
          Layer.provideMerge(EngineLayer),
        );
        return Effect.gen(function* () {
          yield* setup;
          const sql = yield* SqlClient.SqlClient;
          const phases = managerPhases(sql);
          const remote = yield* RemoteAgents;
          const snapshots = yield* ProjectionSnapshotQuery;
          const engine = yield* OrchestrationEngineService;
          const owner = yield* bindLinked("owner");
          const inputs = offers(DateTime.toEpochMillis(yield* DateTime.now), 1, 0);
          let removed = false;
          const pass = () =>
            linkedBacklog(
              sql,
              {
                placementInputs: () =>
                  Effect.succeed({ ...inputs, peerProjectIds: new Map([["b", "peer-project"]]) }),
              },
              {
                ...remote,
                get: (threadId) => (removed ? Effect.succeed(Option.none()) : remote.get(threadId)),
                recoverStart: () => Effect.die("Accepted assignments cannot retry"),
              },
              snapshots,
              "home",
              () => Effect.succeed(undefined),
            );
          yield* pass();
          assert.deepStrictEqual(yield* sql`SELECT accepted FROM manager_phases`, [
            { accepted: 1 },
          ]);
          const created = peer.threads.get(ThreadId.make("owner"))?.createdAt;
          if (!created) return assert.fail("missing linked worker");
          removed = true;
          if (stop)
            yield* engine.dispatch({
              type: "thread.session.stop",
              commandId: CommandId.make("stop-manager"),
              threadId: managerId,
              createdAt: NOW,
            });
          const next = yield* bindLinked("next");
          yield* pass();
          assert.strictEqual(yield* phases.reason(next), "Exclusive writer still active");
          const thread = ThreadId.make("owner");
          const request = agentCreateIds(managerId, owner).messageId;
          const push = agentPushId(thread, request);
          yield* engine.dispatch({
            type: "thread.message.user.append",
            commandId: CommandId.make(push),
            threadId: managerId,
            message: {
              messageId: MessageId.make(push),
              text: "Verified",
              attachments: [],
              source: {
                kind: "agent",
                threadId: thread,
                replyPath: [managerId, thread],
                linkedResult: {
                  recipient: managerId,
                  requestId: MessageId.make(receipt === "exact" ? request : "another"),
                  projectId: ProjectId.make("peer-project"),
                  machineId: "b",
                  peerCreatedAt: created,
                  turnId: TurnId.make("terminal"),
                },
              },
            },
            createdAt: NOW,
          });
          yield* pass();
          const stopped = stop ? "Stopped after approval" : null;
          assert.deepStrictEqual(
            yield* sql`SELECT stopped,accepted,linked_completed FROM manager_phases WHERE request_id=${owner}`,
            [{ stopped, accepted: 1, linked_completed: receipt === "exact" ? push : null }],
          );
          // The released writer lets the next assignment start, and never starts more work itself.
          const sent = (thread: string) =>
            peer.commands.filter((c) => c.threadId === thread).map((c) => c.type);
          assert.deepStrictEqual(sent("owner"), ["thread.create", "thread.turn.start"]);
          assert.deepStrictEqual(
            sent("next"),
            receipt === "exact" ? ["thread.create", "thread.turn.start"] : [],
          );
          if (receipt !== "exact")
            assert.strictEqual(yield* phases.reason(next), "Exclusive writer still active");
        }).pipe(Effect.provide(layer));
      },
    );
  }
}

it.effect("requires owner consent and one exact completed scope before the sender verifies", () =>
  Effect.gen(function* () {
    yield* setup;
    const sql = yield* SqlClient.SqlClient;
    const phases = managerPhases(sql);
    const scope = {
      version: 2,
      criteria: ["reviewed"],
      nextAction: "Review",
      requestedModel: "gpt-5-codex",
    };
    const grant = { ...approval, coordinatorId: COORDINATOR, decisionId: "scope", scope };
    const requestId = yield* phases.approve(grant);
    if (!requestId) return assert.fail("expected grant");
    assert.isNull(
      yield* phases.matchApproval({ ...grant, scope: { ...scope, criteria: ["publish"] } }),
    );
    assert.isTrue(
      yield* phases.bind(requestId, PROJECT, managerId, grant.action, {
        kind: "agent",
        threadId: COORDINATOR,
        replyTo: COORDINATOR,
        replyPath: [COORDINATOR],
      }),
    );
    assert.isNull(
      yield* phases.approve({ ...grant, phaseId: "replacement", scope: { ...scope, version: 3 } }),
    );
    assert.isNull(
      yield* phases.approve({
        ...grant,
        phaseId: "different-manager",
        managerId: ThreadId.make("replacement"),
      }),
    );
    const report = {
      requestId,
      scopeVersion: 2,
      revision: 1,
      state: "accepted",
      evidence: "I accept",
    } as const;
    yield* sql`UPDATE manager_phases SET accepted=1 WHERE request_id=${requestId}`;
    assert.isFalse(yield* phases.receipt(PROJECT, managerId, report));
    assert.deepStrictEqual(
      yield* sql`SELECT receipt_state,json_extract(source_json,'$.requiredModel') AS model FROM manager_phases`,
      [{ receipt_state: "queued", model: scope.requestedModel }],
    );
    yield* sql`UPDATE manager_phases SET receipt_state='delivered',adopted_turn_id='actual' WHERE request_id=${requestId}`;
    const accept = { ...report, revision: 2 };
    assert.isFalse(yield* phases.receipt(PROJECT, COORDINATOR, accept));
    assert.isFalse(yield* phases.receipt(PROJECT, managerId, { ...accept, scopeVersion: 1 }));
    assert.isFalse(yield* phases.receipt(PROJECT, managerId, { ...accept, state: "working" }));
    yield* sql`INSERT INTO project_move_fences(project_id,move_id) VALUES (${PROJECT},'moving')`;
    assert.isFalse(yield* phases.receipt(PROJECT, managerId, accept));
    yield* sql`DELETE FROM project_move_fences WHERE project_id=${PROJECT}`;
    assert.isTrue(yield* phases.receipt(PROJECT, managerId, accept));
    const restored = managerPhases(sql);
    assert.isTrue(yield* restored.receipt(PROJECT, managerId, accept));
    assert.isFalse(
      yield* restored.receipt(PROJECT, managerId, { ...accept, evidence: "different" }),
    );
    const work = { ...accept, revision: 3, state: "working", evidence: "review started" } as const;
    yield* sql`UPDATE manager_phases SET hold='held' WHERE request_id=${requestId}`;
    assert.isFalse(yield* restored.receipt(PROJECT, managerId, work));
    yield* sql`UPDATE manager_phases SET hold=NULL WHERE request_id=${requestId}`;
    assert.isTrue(yield* restored.receipt(PROJECT, managerId, work));
    const verify = {
      ...accept,
      revision: 4,
      state: "verified",
      evidence: "review accepted",
    } as const;
    assert.isFalse(yield* restored.receipt(PROJECT, COORDINATOR, verify));
    yield* sql`INSERT INTO projection_turns(thread_id,turn_id,pending_message_id,state,requested_at,completed_at,checkpoint_files_json)
      VALUES(${managerId},'actual',${requestId},'completed',${NOW},${NOW},'[]')`;
    assert.isFalse(yield* restored.receipt(PROJECT, managerId, verify));
    assert.isTrue(yield* restored.receipt(PROJECT, COORDINATOR, verify));
    assert.isTrue(yield* restored.receipt(PROJECT, COORDINATOR, verify));
    assert.deepStrictEqual(
      (yield* sql<{
        state: string;
      }>`SELECT state FROM manager_phase_receipts ORDER BY revision`).map((r) => r.state),
      ["queued", "delivered", "accepted", "working", "verified"],
    );
  }).pipe(Effect.provide(EngineLayer)),
);

it.effect(
  "busy managed sends retain their assignment without counting peer messages as consent",
  () =>
    Effect.gen(function* () {
      const engine = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      const first = agentCreateIds(COORDINATOR, "ordinary").messageId;
      const source = {
        kind: "agent" as const,
        threadId: COORDINATOR,
        replyTo: COORDINATOR,
        assignmentVersion: 1,
        assignmentContext: {
          criteria: ["verify branch"],
          approvalRefs: ["original instruction"],
          dependencies: ["build"],
          nextAction: "review diff",
        },
      };
      const append = (messageId: string, followUp: boolean) =>
        engine.dispatch({
          type: "thread.message.user.append",
          commandId: CommandId.make(messageId),
          threadId: managerId,
          createdAt: NOW,
          message: {
            messageId: MessageId.make(messageId),
            text: "Review",
            attachments: [],
            source: followUp ? { ...source, assignmentFollowUp: true } : source,
          },
        });
      yield* append(first, false);
      yield* append("peer", false);
      const list = assignmentEvidence(sql, PROJECT, managerId, []);
      const [queued] = yield* list;
      assert.strictEqual(queued?.requestId, first);
      assert.strictEqual(queued?.receiptState, "queued");
      const accept = {
        requestId: first,
        scopeVersion: 1,
        revision: 0,
        state: "accepted",
        evidence: "Accepted review",
      } as const;
      const record = reportAssignment(sql, engine, PROJECT, managerId, [], accept);
      assert.isFalse(yield* record);
      yield* sql`INSERT INTO projection_turns(thread_id,turn_id,pending_message_id,state,requested_at,checkpoint_files_json)
      VALUES(${managerId},'live',${first},'running',${NOW},'[]')`;
      assert.isTrue(yield* record);
      assert.isTrue(yield* record);
      assert.strictEqual((yield* list)[0]?.revision, 1);
      yield* append("follow-up", true);
      const [next] = yield* list;
      assert.strictEqual(next?.assignmentId, first);
      assert.strictEqual(next?.requestId, "follow-up");
      assert.strictEqual(next?.scopeVersion, 2);
      assert.strictEqual(next?.revision, 0);
      assert.strictEqual(next?.consent, false);
      assert.strictEqual(next?.decisionId, null);
      assert.strictEqual(next?.dependenciesJson, '["build"]');
      assert.include(next?.scopeJson ?? "", "verify branch");
      assert.include(next?.scopeJson ?? "", "original instruction");
      assert.include(next?.scopeJson ?? "", "review diff");
      const handoffs = currentHandoffs(sql, [], PROJECT);
      assert.strictEqual((yield* handoffs)[0]?.request, "follow-up");
      yield* sql`UPDATE projection_threads SET settled_at=${NOW} WHERE thread_id=${managerId}`;
      const [settled] = yield* handoffs;
      assert.ok(settled);
      assert.isUndefined(recoveryWake(settled, Date.parse(NOW), 0));
      const cancel = {
        ...accept,
        requestId: "follow-up",
        scopeVersion: 2,
        state: "not-needed",
        evidence: "Replaced by another review",
      } as const;
      assert.isFalse(yield* reportAssignment(sql, engine, PROJECT, managerId, [], cancel));
      const close = reportAssignment(sql, engine, PROJECT, COORDINATOR, [], cancel);
      assert.isTrue(yield* close);
      assert.isTrue(yield* close);
      assert.deepStrictEqual(yield* handoffs, []);
      yield* sql`UPDATE projection_threads SET settled_at=NULL WHERE thread_id=${managerId}`;
      assert.strictEqual(next?.receiptState, "queued");
      assert.isFalse(yield* record);
      assert.deepStrictEqual(yield* sql`SELECT request_id FROM manager_phases`, []);
    }).pipe(Effect.provide(EngineLayer)),
);

it.effect(
  "fences old linked owners and versions while retaining the original task and evidence",
  () =>
    Effect.gen(function* () {
      const engine = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      const target = ThreadId.make("linked-ordinary");
      const first = agentCreateIds(managerId, "ordinary").messageId;
      const context = {
        criteria: ["check artifact"],
        dependencies: ["build"],
        approvalRefs: ["release"],
        nextAction: "verify",
      };
      const owner = makeRecord({
        threadId: target,
        homeProjectId: PROJECT,
        creatorThreadId: managerId,
        firstMessageId: first,
        firstMessageAccepted: true,
        requiredModel: "requested",
        assignment: { requestId: first, version: 1, context, action: "Review", since: NOW },
      });
      const accept = {
        requestId: first,
        scopeVersion: 1,
        revision: 0,
        state: "accepted",
        evidence: "received",
      } as const;
      const record = (r: RemoteAgentRecord, input: Parameters<typeof reportAssignment>[5]) =>
        reportAssignment(sql, engine, PROJECT, target, [r], input);
      assert.isTrue(yield* record(owner, accept));
      assert.isTrue(yield* record(owner, accept));
      assert.isFalse(yield* record(owner, { ...accept, evidence: "conflict" }));
      const moved = {
        ...owner,
        creatorThreadId: COORDINATOR,
        assignment: { ...owner.assignment!, version: 2, transferred: true },
      };
      assert.isFalse(yield* record(moved, accept));
      assert.isFalse(yield* record(moved, { ...accept, scopeVersion: 2 }));
      assert.deepStrictEqual(yield* assignmentEvidence(sql, PROJECT, managerId, [moved]), []);
      const requestId = "cp-remote-send:" + target + ":updated";
      const updated = {
        ...moved,
        assignment: { ...owner.assignment!, requestId, version: 3 },
        inFlight: {
          messageId: requestId,
          replyTo: COORDINATOR,
          sentAt: NOW,
          baselineTurnId: null,
          suppressed: false,
        },
      };
      const [row] = yield* assignmentEvidence(sql, PROJECT, target, [updated]);
      assert.strictEqual(row?.assignmentId, first);
      assert.strictEqual(row?.revision, 0);
      assert.isFalse(row?.consent);
      assert.strictEqual(row?.dependenciesJson, '["build"]');
      assert.include(row?.scopeJson ?? "", "requested");
      const next = { ...accept, requestId, scopeVersion: 3 };
      assert.isFalse(yield* record(updated, { ...next, state: "working" }));
      assert.isFalse(yield* record({ ...updated, waitId: "hold" }, next));
      assert.isTrue(yield* record(updated, next));
      assert.isTrue(
        yield* record(updated, { ...next, state: "working", revision: 1, evidence: "started" }),
      );
      const [restored] = yield* assignmentEvidence(sql, PROJECT, COORDINATOR, [updated]);
      assert.strictEqual(restored?.evidence, "started");
      assert.strictEqual(restored?.revision, 2);
      assert.deepStrictEqual(yield* sql`SELECT request_id FROM manager_phases`, []);
    }).pipe(Effect.provide(EngineLayer)),
);

for (const linked of [false, true]) {
  for (const settled of [false, true]) {
    it.effect(
      `owner verifies a ${linked ? "linked" : "local"} result ${settled ? "after settlement" : "while open"} without a working receipt`,
      () =>
        Effect.gen(function* () {
          const engine = yield* setup;
          const sql = yield* SqlClient.SqlClient;
          const target = linked ? ThreadId.make("remote") : managerId;
          const requestId = agentCreateIds(COORDINATOR, "review").messageId;
          const placement = makeRecord({
            threadId: target,
            homeProjectId: PROJECT,
            creatorThreadId: COORDINATOR,
            firstMessageId: requestId,
            firstMessageAccepted: true,
            lastPhase: "completed",
            state: settled ? "settled" : "open",
            endedAt: settled ? NOW : null,
            assignment: {
              requestId,
              version: 1,
              action: "Review",
              since: NOW,
              outcome: "completed",
            },
          });
          const records = linked ? [placement] : [];
          if (!linked) {
            yield* engine.dispatch({
              type: "thread.message.user.append",
              commandId: CommandId.make(requestId),
              threadId: target,
              createdAt: NOW,
              message: {
                messageId: MessageId.make(requestId),
                text: "Review",
                attachments: [],
                source: {
                  kind: "agent",
                  threadId: COORDINATOR,
                  replyTo: COORDINATOR,
                  assignmentVersion: 1,
                },
              },
            });
            yield* sql`INSERT INTO projection_turns(thread_id,turn_id,pending_message_id,state,requested_at,completed_at,checkpoint_files_json)
       VALUES(${target},'actual',${requestId},'completed',${NOW},${NOW},'[]')`;
            if (settled)
              yield* sql`UPDATE projection_threads SET settled_at=${NOW} WHERE thread_id=${target}`;
          }
          const verify = {
            requestId,
            scopeVersion: 1,
            revision: 0,
            state: "verified",
            evidence: "Compared the returned build with the brief",
          } as const;
          const close = reportAssignment(sql, engine, PROJECT, COORDINATOR, records, verify);
          assert.isFalse(yield* close);
          const push = agentPushId(target, requestId);
          yield* engine.dispatch({
            type: "thread.message.user.append",
            commandId: CommandId.make(push),
            threadId: COORDINATOR,
            createdAt: NOW,
            message: {
              messageId: MessageId.make(push),
              text: "Reviewed",
              attachments: [],
              source: {
                kind: "agent",
                threadId: target,
                replyPath: [COORDINATOR, target],
                ...(linked
                  ? {
                      linkedResult: {
                        recipient: COORDINATOR,
                        requestId: MessageId.make(requestId),
                        projectId: ProjectId.make(placement.peerProjectId),
                        machineId: placement.machineId,
                        peerCreatedAt: placement.createdAt,
                        turnId: TurnId.make("actual"),
                      },
                    }
                  : {}),
              },
            },
          });
          assert.isFalse(yield* reportAssignment(sql, engine, PROJECT, target, records, verify));
          if (linked)
            assert.isFalse(
              yield* reportAssignment(
                sql,
                engine,
                PROJECT,
                COORDINATOR,
                [{ ...placement, machineId: "other" }],
                verify,
              ),
            );
          assert.isTrue(yield* close);
          assert.isTrue(yield* close);
          assert.isFalse(
            yield* reportAssignment(sql, engine, PROJECT, COORDINATOR, records, {
              ...verify,
              evidence: "different",
            }),
          );
          assert.deepStrictEqual(yield* currentHandoffs(sql, records, PROJECT), []);
        }).pipe(Effect.provide(EngineLayer)),
    );
  }
}

it.effect("a placed manager closes only its own settled child with a drained matching result", () =>
  Effect.gen(function* () {
    const engine = yield* setup;
    const sql = yield* SqlClient.SqlClient;
    const manager = ThreadId.make("placed");
    const target = ThreadId.make("linked-child");
    const requestId = agentCreateIds(manager, "review").messageId;
    const assignment = agentCreateIds(COORDINATOR, "placed").messageId;
    const push = agentPushId(target, requestId);
    const placement = {
      createdAt: NOW,
      peerCreatedAt: NOW,
      machineId: "mini",
      peerProjectId: "peer-project",
    };
    const owner = makeRecord({
      ...placement,
      manager: true,
      threadId: manager,
      homeProjectId: PROJECT,
      creatorThreadId: COORDINATOR,
      firstMessageAccepted: true,
      firstMessageId: assignment,
      resultReceipts: [push],
      resultAssignments: { [push]: { assignment, child: target } },
      resultPlacements: { [push]: { ...placement, threadId: target } },
    });
    const child = makeRecord({
      ...placement,
      creatorPlacement: placement,
      threadId: target,
      homeProjectId: PROJECT,
      creatorThreadId: manager,
      firstMessageAccepted: true,
      firstMessageId: requestId,
      state: "settled",
      endedAt: NOW,
      lastPhase: "completed",
      assignment: { requestId, version: 1, since: NOW, action: "Review", outcome: "completed" },
    });
    const verify = {
      requestId,
      scopeVersion: 1,
      revision: 0,
      state: "verified",
      evidence: "Reviewed the returned artifact",
    } as const;
    const record = (worker: RemoteAgentRecord) =>
      reportAssignment(sql, engine, PROJECT, manager, [owner, worker], verify);
    assert.isFalse(
      yield* record({ ...child, creatorPlacement: { ...placement, machineId: "different" } }),
    );
    assert.isFalse(yield* record({ ...child, waitId: "held" }));
    assert.isTrue(yield* record(child));
    assert.isTrue(yield* record(child));
    assert.strictEqual(
      (yield* assignmentEvidence(sql, PROJECT, manager, [owner, child])).find(
        (r) => r.requestId === requestId,
      )?.receiptState,
      "verified",
    );
  }).pipe(Effect.provide(EngineLayer)),
);

it.effect("records a stopped phase as not needed without accepting or dispatching it", () =>
  Effect.gen(function* () {
    yield* setup;
    const sql = yield* SqlClient.SqlClient;
    const phases = managerPhases(sql);
    const requestId = yield* phases.approve({
      ...approval,
      coordinatorId: COORDINATOR,
      decisionId: "cancel",
      scope: { version: 1, criteria: ["review"], nextAction: "Review" },
    });
    if (!requestId) return assert.fail("expected phase");
    assert.isTrue(
      yield* phases.bind(requestId, PROJECT, managerId, approval.action, {
        kind: "agent",
        threadId: COORDINATOR,
        replyTo: COORDINATOR,
        replyPath: [COORDINATOR],
      }),
    );
    const close = phases.receipt(PROJECT, COORDINATOR, {
      requestId,
      scopeVersion: 1,
      revision: 1,
      state: "not-needed",
      evidence: "Cancelled before launch",
    });
    assert.isFalse(yield* close);
    yield* phases.stop(requestId, "Cancelled");
    assert.isTrue(yield* close);
    assert.isTrue(yield* close);
    assert.strictEqual(
      (yield* phases.evidence(PROJECT, COORDINATOR))[0]?.receiptState,
      "not-needed",
    );
    assert.deepStrictEqual(yield* phases.waiting(PROJECT), []);
    assert.deepStrictEqual(yield* currentHandoffs(sql, [], PROJECT), []);
    assert.deepStrictEqual(yield* sql`SELECT accepted,stopped FROM manager_phases`, [
      { accepted: 0, stopped: "Cancelled" },
    ]);
  }).pipe(Effect.provide(EngineLayer)),
);

for (const stopped of [true, false]) {
  it.effect(
    stopped
      ? "closes a stopped linked scope after its route is released"
      : "a cancelled result permits a fresh approval but cannot satisfy a dependency",
    () =>
      Effect.gen(function* () {
        yield* setup;
        const sql = yield* SqlClient.SqlClient;
        const phases = managerPhases(sql);
        const scope = { version: 2, criteria: ["review"], nextAction: "Review" };
        const worker = ThreadId.make("linked-review");
        const grant = {
          ...approval,
          scope,
          coordinatorId: COORDINATOR,
          decisionId: "review",
          nextWorkerId: worker,
          results: [],
          destinationId: "a",
          linkedWorker: { title: "Review", alternateDestinationIds: [] },
        };
        const requestId = yield* phases.approve(grant);
        if (!requestId) return assert.fail("missing phase");
        const source = {
          kind: "agent",
          threadId: managerId,
          replyTo: managerId,
          replyPath: [managerId],
          backlog: requirements,
        } as const;
        assert.isTrue(yield* phases.bind(requestId, PROJECT, worker, grant.action, source));
        yield* sql`UPDATE manager_phases SET linked_route='{"scopeVersion":2}' WHERE request_id=${requestId}`;
        const close = {
          requestId,
          scopeVersion: 2,
          revision: stopped ? 1 : 2,
          state: "not-needed",
          evidence: "Replaced the review",
        } as const;
        if (stopped) {
          yield* phases.stop(requestId, "Cancelled");
          assert.deepStrictEqual(yield* sql`SELECT linked_route FROM manager_phases`, [
            { linked_route: null },
          ]);
          assert.isFalse(yield* phases.receipt(PROJECT, managerId, { ...close, scopeVersion: 1 }));
          assert.isFalse(yield* phases.receipt(PROJECT, COORDINATOR, close));
        } else {
          yield* sql`UPDATE manager_phases SET accepted=1,receipt_state='delivered',linked_completed=${NOW} WHERE request_id=${requestId}`;
        }
        const replacement = {
          ...grant,
          decisionId: "fresh",
          nextWorkerId: ThreadId.make("replacement-worker"),
          phaseId: "fresh",
          scope: { ...scope, version: 3 },
        };
        if (!stopped) assert.isNull(yield* phases.approve(replacement));
        assert.isTrue(yield* phases.receipt(PROJECT, managerId, close));
        assert.isTrue(yield* managerPhases(sql).receipt(PROJECT, managerId, close));
        const dependent = yield* phases.approve({
          ...grant,
          assignmentId: "dependent",
          nextWorkerId: ThreadId.make("dependent-worker"),
        });
        if (!dependent) return assert.fail("missing dependent");
        assert.isTrue(
          yield* phases.bind(dependent, PROJECT, ThreadId.make("dependent-worker"), grant.action, {
            ...source,
            backlog: { ...requirements, dependsOn: [requestId] },
          }),
        );
        assert.strictEqual(yield* phases.reason(dependent), "Waiting for approved dependencies");
        assert.isNotNull(yield* phases.approve(replacement));
        assert.strictEqual(yield* phases.reason(dependent), "Waiting for approved dependencies");
      }).pipe(Effect.provide(EngineLayer)),
  );
}

it.effect("a running approved local phase stays in progress until accepted work returns", () =>
  Effect.gen(function* () {
    yield* setup;
    const sql = yield* SqlClient.SqlClient;
    const phases = managerPhases(sql);
    const requestId = yield* phases.approve({
      ...approval,
      coordinatorId: COORDINATOR,
      decisionId: "running",
      scope: { version: 1, criteria: ["checked"], nextAction: "Review" },
    });
    if (!requestId) return assert.fail("missing phase");
    assert.isTrue(
      yield* phases.bind(requestId, PROJECT, managerId, approval.action, {
        kind: "agent",
        threadId: COORDINATOR,
        replyTo: COORDINATOR,
        replyPath: [COORDINATOR],
      }),
    );
    yield* sql`UPDATE manager_phases SET accepted=1,receipt_state='delivered',adopted_turn_id='live' WHERE request_id=${requestId}`;
    yield* sql`INSERT INTO projection_turns(thread_id,turn_id,pending_message_id,state,requested_at,checkpoint_files_json)
 VALUES(${managerId},'live',${requestId},'running',${NOW},'[]')`;
    const check = Effect.gen(function* () {
      const rows = yield* currentHandoffs(sql, [], PROJECT);
      const row = rows[0];
      assert.ok(row);
      assert.isUndefined(recoveryWake(row, Date.parse(row.since) + 1000000, 1));
      assert.strictEqual(
        handoffStatus(
          {
            id: "task",
            title: "Review",
            summary: "Review",
            agents: [managerId],
            state: "queued",
            kind: "queued",
            updatedAt: NOW,
          },
          rows,
        ).kind,
        "in-progress",
      );
    });
    yield* check;
    assert.isTrue(
      yield* phases.receipt(PROJECT, managerId, {
        requestId,
        scopeVersion: 1,
        revision: 2,
        state: "accepted",
        evidence: "Reviewing",
      }),
    );
    yield* check;
    yield* sql`UPDATE projection_turns SET state='completed',completed_at=${NOW} WHERE turn_id='live'`;
    yield* sql`UPDATE projection_threads SET settled_at=${NOW} WHERE thread_id=${managerId}`;
    assert.isTrue(
      yield* phases.receipt(PROJECT, COORDINATOR, {
        requestId,
        scopeVersion: 1,
        revision: 3,
        state: "verified",
        evidence: "Reviewed result",
      }),
    );
    assert.deepStrictEqual(yield* currentHandoffs(sql, [], PROJECT), []);
  }).pipe(Effect.provide(EngineLayer)),
);

for (const approved of [true, false]) {
  it.effect(
    `cancelled ${approved ? "approved" : "ordinary"} local results cannot satisfy a later phase`,
    () =>
      Effect.gen(function* () {
        const engine = yield* setup;
        const sql = yield* SqlClient.SqlClient;
        const phases = managerPhases(sql);
        const worker = ThreadId.make("local-worker");
        yield* engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-worker"),
          projectId: PROJECT,
          threadId: worker,
          title: "Worker",
          modelSelection: { instanceId: CODEX, model: "gpt-5-codex" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt: NOW,
          createdByThreadId: managerId,
        });
        const grant = {
          ...approval,
          coordinatorId: COORDINATOR,
          decisionId: "decision",
          nextWorkerId: worker,
          results: [],
        };
        const requestId = approved
          ? yield* phases.approve(grant)
          : MessageId.make(agentCreateIds(managerId, "original").messageId);
        if (!requestId) return assert.fail("missing request");
        const source = {
          kind: "agent",
          threadId: managerId,
          replyPath: [managerId],
          replyTo: managerId,
          assignmentVersion: 1,
        } as const;
        if (approved) {
          assert.isTrue(yield* phases.bind(requestId, PROJECT, worker, approval.action, source));
          yield* sql`UPDATE manager_phases SET accepted=1,adopted_turn_id='actual',receipt_state='delivered' WHERE request_id=${requestId}`;
        }
        yield* engine.dispatch({
          type: "thread.message.user.append",
          commandId: CommandId.make("request"),
          threadId: worker,
          createdAt: NOW,
          message: { messageId: requestId, text: "Review", attachments: [], source },
        });
        yield* sql`INSERT INTO projection_turns(thread_id,turn_id,pending_message_id,state,requested_at,completed_at,checkpoint_files_json)
   VALUES(${worker},'actual',${requestId},'completed',${NOW},${NOW},'[]')`;
        const push = agentPushId(worker, requestId);
        yield* engine.dispatch({
          type: "thread.message.user.append",
          threadId: managerId,
          createdAt: NOW,
          commandId: CommandId.make(push),
          message: {
            messageId: MessageId.make(push),
            text: "Returned",
            attachments: [],
            source: { kind: "agent", threadId: worker, replyPath: [managerId, worker] },
          },
        });
        const dependent = yield* phases.approve({
          ...grant,
          assignmentId: "result-dependent",
          results: [{ workerId: worker, requestId }],
        });
        if (!dependent) return assert.fail("missing dependent");
        assert.isTrue(yield* phases.bind(dependent, PROJECT, worker, approval.action, source));
        assert.isNull(yield* phases.reason(dependent));
        let backlog;
        if (approved) {
          backlog = yield* phases.approve({ ...grant, assignmentId: "backlog-dependent" });
          if (!backlog) return assert.fail("missing backlog");
          assert.isTrue(
            yield* phases.bind(backlog, PROJECT, worker, approval.action, {
              ...source,
              backlog: { ...requirements, capabilities: [], dependsOn: [requestId] },
            }),
          );
          assert.isNull(yield* phases.reason(backlog));
        }
        const close = {
          requestId,
          scopeVersion: 1,
          revision: approved ? 2 : 0,
          state: "not-needed",
          evidence: "Review was superseded",
        } as const;
        assert.isTrue(
          approved
            ? yield* phases.receipt(PROJECT, managerId, close)
            : yield* reportAssignment(sql, engine, PROJECT, managerId, [], close),
        );
        if (backlog)
          assert.strictEqual(yield* phases.reason(backlog), "Waiting for approved dependencies");
        assert.strictEqual(yield* phases.reason(dependent), "Waiting for verified worker results");
      }).pipe(Effect.provide(EngineLayer)),
  );
}
