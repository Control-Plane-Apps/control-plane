// @effect-diagnostics nodeBuiltinImport:off
import { publishCapacity, replaceDecision } from "../../../scripts/publish-agent-capacity.ts";
import { G, office, mac, target as destination } from "../../../scripts/agent-capacity.fixtures.ts";
import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  ApprovalRequestId,
  EnvironmentId,
  EventId,
  CheckpointRef,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MessageId,
  ProjectId,
  ThreadId,
  TurnId,
  type OrchestrationCommand,
  type OrchestrationEvent,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Clock from "effect/Clock";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  acquireProjectMoveFence,
  releaseProjectMoveFence,
  withProjectMovePermit,
} from "../../reach/projectMoveFence.ts";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { PersistenceSqlError } from "../../persistence/Errors.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import * as OrchestrationCommandReceipts from "../../persistence/Services/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import {
  makeSqlitePersistenceLive,
  SqlitePersistenceMemory,
} from "../../persistence/Layers/Sqlite.ts";
import {
  OrchestrationEventStore,
  type OrchestrationEventStoreShape,
} from "../../persistence/Services/OrchestrationEventStore.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { OrchestrationEngineLive } from "./OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";
import * as ThreadBackgroundLiveness from "../ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../ThreadPlanProgress.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import {
  OrchestrationProjectionPipeline,
  type OrchestrationProjectionPipelineShape,
} from "../Services/ProjectionPipeline.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import { agentStopId } from "../agentProtocol.ts";
import { PlacedManagerAuthority } from "../../mcp/toolkits/agents/placedManagerAuthority.ts";
import { RemoteAgentStore } from "../../agentMachines/RemoteAgentStore.ts";
import {
  makePeerThread,
  makeRecord,
  MemoryRemoteAgentStore,
  peerProject,
} from "../../agentMachines/testFixtures.ts";
import { verifiedRemoteManager } from "../../agentMachines/remoteManager.ts";
import { AgentAdmission, admissionLayer } from "../../agentMachines/admission.ts";
import { ServerEnvironment } from "../../environment/ServerEnvironment.ts";
import { ServerConfig } from "../../config.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const liveClock = Clock.Clock.defaultValue();
const wallTime = () => liveClock.currentTimeMillisUnsafe();
const asProjectId = (value: string): ProjectId => ProjectId.make(value);
const asMessageId = (value: string): MessageId => MessageId.make(value);
const asTurnId = (value: string): TurnId => TurnId.make(value);
const asCheckpointRef = (value: string): CheckpointRef => CheckpointRef.make(value);

function makeOrchestrationLayer(
  databasePath?: string,
  repositoryIdentityResolver?: RepositoryIdentityResolver.RepositoryIdentityResolver["Service"],
) {
  const persistence = databasePath
    ? makeSqlitePersistenceLive(databasePath)
    : SqlitePersistenceMemory;
  const ServerConfigLayer = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-orchestration-engine-test-",
  });
  return Layer.mergeAll(
    OrchestrationEngineLive.pipe(
      Layer.provide(OrchestrationProjectionSnapshotQueryLive),
      Layer.provide(OrchestrationProjectionPipelineLive),
    ),
    OrchestrationProjectionSnapshotQueryLive,
  ).pipe(
    Layer.provideMerge(ThreadBackgroundLiveness.layer),
    Layer.provide(ThreadPlanProgress.layer),
    Layer.provide(OrchestrationEventStoreLive),
    Layer.provideMerge(OrchestrationCommandReceiptRepositoryLive),
    Layer.provide(
      repositoryIdentityResolver
        ? Layer.succeed(
            RepositoryIdentityResolver.RepositoryIdentityResolver,
            repositoryIdentityResolver,
          )
        : RepositoryIdentityResolver.layer,
    ),
    Layer.provideMerge(
      admissionLayer.pipe(
        Layer.provide(
          Layer.mock(ServerEnvironment)({
            getEnvironmentId: Effect.succeed("test-host" as never),
          }),
        ),
      ),
    ),
    Layer.provideMerge(persistence),
    Layer.provideMerge(ServerConfigLayer),
    Layer.provideMerge(NodeServices.layer),
  );
}

async function createOrchestrationSystem(
  databasePath?: string,
  repositoryIdentityResolver?: RepositoryIdentityResolver.RepositoryIdentityResolver["Service"],
) {
  const runtime = ManagedRuntime.make(
    makeOrchestrationLayer(databasePath, repositoryIdentityResolver),
  );
  const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
  const snapshotQuery = await runtime.runPromise(Effect.service(ProjectionSnapshotQuery));
  return {
    engine,
    admission: await runtime.runPromise(Effect.service(AgentAdmission)),
    stateDir: (await runtime.runPromise(Effect.service(ServerConfig))).stateDir,
    readModel: () => runtime.runPromise(snapshotQuery.getSnapshot()),
    readThread: (threadId: ThreadId) =>
      runtime.runPromise(snapshotQuery.getThreadDetailById(threadId)),
    run: <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) => runtime.runPromise(effect),
    dispose: () => runtime.dispose(),
  };
}

function now() {
  return "2026-01-01T00:00:00.000Z";
}

const hasMetricSnapshot = (
  snapshots: ReadonlyArray<Metric.Metric.Snapshot>,
  id: string,
  attributes: Readonly<Record<string, string>>,
) =>
  snapshots.some(
    (snapshot) =>
      snapshot.id === id &&
      Object.entries(attributes).every(([key, value]) => snapshot.attributes?.[key] === value),
  );

describe("OrchestrationEngine", () => {
  effectIt.effect("limits a verified absent manager to its own live one-off children", () =>
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const store = yield* RemoteAgentStore;
      const projectId = peerProject.id;
      const parent = makeRecord({
        manager: true,
        homeProjectId: projectId,
        peerProjectId: "destination",
        creatorThreadId: "peer-coordinator",
      });
      yield* store.put(parent);
      const caller = makePeerThread(parent.threadId, {
        projectId,
        createdAt: parent.createdAt,
        pinnedAt: parent.createdAt,
      });
      const authority = {
        validate: Effect.succeed({
          machineId: parent.machineId,
          peerProjectId: parent.peerProjectId,
          project: peerProject,
          environmentId: EnvironmentId.make("home"),
          invocation: null,
          role: "standing" as const,
          caller,
          revalidate: Effect.void,
        }),
      };
      const asManager = (command: OrchestrationCommand) =>
        engine.dispatch(command).pipe(Effect.provideService(PlacedManagerAuthority, authority));
      yield* engine.dispatch({
        type: "project.create",
        projectId,
        commandId: CommandId.make("home-project"),
        title: peerProject.title,
        workspaceRoot: peerProject.workspaceRoot,
        createdAt: now(),
      });
      const create = (id: string) => ({
        type: "thread.create" as const,
        projectId,
        threadId: ThreadId.make(id),
        commandId: CommandId.make("create-" + id),
        title: id,
        createdAt: now(),
        modelSelection: caller.modelSelection,
        runtimeMode: caller.runtimeMode,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
      });
      yield* engine.dispatch(create(parent.creatorThreadId));
      yield* engine.dispatch({
        type: "project.meta.update",
        projectId,
        commandId: CommandId.make("home-coordinator"),
        assistant: { coordinatorThreadId: ThreadId.make(parent.creatorThreadId) },
      });
      yield* engine.dispatch(create("other"));
      yield* asManager({ ...create("child"), createdByThreadId: caller.id });
      const settle = (id: string, key: string) => ({
        type: "thread.settle" as const,
        commandId: CommandId.make(key),
        threadId: ThreadId.make(id),
        agentLifecycle: {
          projectId,
          createdAt: now(),
          oneOffOnly: true,
          localCaller: { id: caller.id, createdAt: caller.createdAt },
        },
      });
      yield* Effect.flip(engine.dispatch(settle("child", "no-authority")));
      yield* Effect.flip(asManager(settle("other", "unrelated")));
      yield* asManager(settle("child", "owned"));
      yield* store.put({ ...parent, manager: false });
      yield* Effect.flip(
        asManager({ ...create("after-revocation"), createdByThreadId: caller.id }),
      );
    }).pipe(
      Effect.provide(makeOrchestrationLayer().pipe(Layer.provideMerge(MemoryRemoteAgentStore))),
    ),
  );

  it("persists only a verified linked manager, preserves settlement and revokes on unpin", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "manager-identity-"));
    const db = NodePath.join(dir, "state.sqlite");
    let system = await createOrchestrationSystem(db);
    const projectId = ProjectId.make("workspace");
    const manager = {
      machineId: "home",
      projectId: ProjectId.make("home-project"),
      creatorThreadId: ThreadId.make("coordinator"),
    };
    const create = (id: string) => ({
      type: "thread.create" as const,
      projectId,
      threadId: ThreadId.make(id),
      commandId: CommandId.make(`cp-agent-create:coordinator:${id}`),
      title: "manager: review",
      createdAt: now(),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "synthetic" },
      runtimeMode: "approval-required" as const,
      interactionMode: "default" as const,
      branch: null,
      worktreePath: null,
    });
    const dispatch = (command: OrchestrationCommand) => system.run(system.engine.dispatch(command));
    const grant = (id: string) =>
      system.run(system.engine.dispatch(create(id), { remoteManager: manager }));
    const verify = (id: string) =>
      system.run(
        Effect.flatMap(SqlClient.SqlClient, (sql) => verifiedRemoteManager(sql, ThreadId.make(id))),
      );
    const assign = (id: string, machineId = manager.machineId) =>
      dispatch({
        type: "thread.message.user.append",
        threadId: ThreadId.make(id),
        commandId: CommandId.make(`assign:${id}`),
        message: {
          messageId: MessageId.make(`cp-agent-message:coordinator:${id}`),
          text: "Review",
          attachments: [],
          source: {
            kind: "agent",
            threadId: manager.creatorThreadId,
            threadTitle: "Coordinator",
            placementHome: { machineId, projectId: manager.projectId },
          },
        },
        createdAt: now(),
      });
    try {
      await dispatch({
        type: "project.create",
        projectId,
        commandId: CommandId.make("project"),
        title: "Workspace",
        workspaceRoot: dir,
        createdAt: now(),
      });
      const original = await dispatch(create("ordinary"));
      await dispatch({
        type: "thread.pin",
        threadId: ThreadId.make("ordinary"),
        commandId: CommandId.make("manual-pin"),
      });
      await assign("ordinary");
      expect(await verify("ordinary")).toBeNull();
      await expect(grant("ordinary")).rejects.toThrow(/placement/);
      expect(await dispatch(create("ordinary"))).toEqual(original);
      await grant("mismatch");
      await assign("mismatch", "another-home");
      expect(await verify("mismatch")).toBeNull();

      const threadId = ThreadId.make("linked");
      const receipt = await grant("linked");
      expect(await grant("linked")).toEqual(receipt);
      expect(await verify("linked")).toBeNull();
      await assign("linked");
      expect(await verify("linked")).toEqual(manager);
      await expect(
        dispatch({
          type: "project.meta.update",
          commandId: CommandId.make("promote"),
          projectId,
          assistant: { coordinatorThreadId: threadId, scope: "global" },
        }),
      ).rejects.toThrow(/Unpin linked managers/);
      await dispatch({ type: "thread.settle", threadId, commandId: CommandId.make("settle") });
      await system.dispose();
      system = await createOrchestrationSystem(db);
      const settled = Option.getOrThrow(await system.readThread(threadId));
      expect(settled.pinnedAt).toBe(now());
      expect(settled.settledAt).not.toBeNull();
      expect(await verify("linked")).toEqual(manager);
      await dispatch({ type: "thread.unpin", threadId, commandId: CommandId.make("revoke") });
      await dispatch({ type: "thread.pin", threadId, commandId: CommandId.make("repin") });
      expect(await verify("linked")).toBeNull();
      await expect(grant("linked")).rejects.toThrow(/placement/);
    } finally {
      await system.dispose();
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it.each(["Office-1", "Office-2", "Mac16,1"] as const)(
    "admits simultaneous local and linked launches across Projects once, recovers and refills on %s",
    async (machine) => {
      const target = { ...destination, machine };
      const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "agent-capacity-"));
      const db = NodePath.join(dir, "state.sqlite");
      let system = await createOrchestrationSystem(db);
      const dispatch = (command: OrchestrationCommand) =>
        system.run(system.engine.dispatch(command));
      const demand = { bytes: 1024, millicores: 250 };
      const publish = (state = "admit", age = 0) => {
        const sampledAt = wallTime() - age;
        return Promise.resolve().then(() =>
          replaceDecision(
            NodePath.join(system.stateDir, "agent-capacity.json"),
            encodeJson({
              boot: "fixture",
              generation: "test",
              machine: "fixture",
              execution: { worker: true, manager: true, standing: true },
              environmentId: "test-host",
              state,
              sampledAt,
              expiresAt: sampledAt + 15000,
              available: demand,
              projects: { alpha: demand, beta: demand },
              accounted: {},
            }),
          ),
        );
      };
      const start = (id: string): OrchestrationCommand => ({
        type: "thread.turn.start",
        threadId: ThreadId.make(id),
        commandId: CommandId.make((id === "alpha" ? "cp-agent-start:" : "cp-agent-message:") + id),
        message: {
          messageId: MessageId.make("cp-agent-message:" + id),
          role: "user",
          text: "Synthetic",
          attachments: [],
        },
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdAt: now(),
      });
      try {
        for (const id of ["alpha", "beta"]) {
          const projectId = ProjectId.make(id);
          await dispatch({
            type: "project.create",
            projectId,
            commandId: CommandId.make("project-" + id),
            title: id,
            workspaceRoot: NodePath.join(dir, id),
            createdAt: now(),
          });
          await dispatch({
            type: "thread.create",
            threadId: ThreadId.make(id),
            projectId,
            commandId: CommandId.make("create-" + id),
            title: id,
            createdAt: now(),
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "synthetic" },
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
        }
        await expect(dispatch(start("alpha"))).rejects.toThrow(/unavailable/);
        await publish("admit", 16000);
        await expect(dispatch(start("alpha"))).rejects.toThrow(/stale/);
        await publish("hold");
        await expect(dispatch(start("alpha"))).rejects.toThrow(/hold/);
        await publish();
        // Readiness is advisory. Revoke the destination after the claim
        // is inserted but before the transaction can release a provider turn.
        const reserve = system.admission.reserve;
        const gate = vi
          .spyOn(system.admission, "reserve")
          .mockImplementationOnce((...args) =>
            reserve(...args).pipe(Effect.tap(() => Effect.promise(() => publish("hold")))),
          );
        try {
          await expect(dispatch(start("beta"))).rejects.toThrow(/hold/);
          await system.run(
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              expect(yield* sql`SELECT thread_id FROM agent_admission`).toEqual([]);
              expect(
                yield* sql`SELECT command_id FROM orchestration_command_receipts WHERE command_id = 'cp-agent-message:beta'`,
              ).toEqual([]);
              expect(
                yield* sql`SELECT event_type FROM orchestration_events WHERE command_id = 'cp-agent-message:beta'`,
              ).toEqual([]);
            }),
          );
        } finally {
          gate.mockRestore();
        }
        await publish();
        // A linked shell has no local creation estimate. Enforce the forecast on the start itself.
        await expect(
          system.run(
            system.engine.dispatch(start("beta"), {
              agentEstimate: { workload: "review", bytes: 1, millicores: 501 },
            }),
          ),
        ).rejects.toThrow(/insufficient CPU/);
        const publishHost = () =>
          publishCapacity(
            system.stateDir,
            target,
            () => ({
              ...(machine === "Mac16,1"
                ? mac(wallTime())
                : office(wallTime(), machine === "Office-2")),
              envelope: { bytes: G / 2, millicores: 1000 },
            }),
            wallTime,
          );
        publishHost();
        const transition = {
          mode: "unavailable",
          error: "admission transition",
          cap: 0,
          boot: target.boot,
          mono: 0,
          limits: [],
        };
        const evidence = office(wallTime());
        expect(() =>
          publishCapacity(
            system.stateDir,
            target,
            () => ({
              ...evidence,
              source: { ...evidence.source, before: transition, after: transition },
            }),
            wallTime,
          ),
        ).toThrow();
        await expect(dispatch(start("alpha"))).rejects.toThrow(/unsafe/);
        publishHost();
        const results = await Promise.allSettled(
          ["alpha", "beta"].map((id) => dispatch(start(id))),
        );
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        const [winner, other] =
          results[0]?.status === "fulfilled"
            ? (["alpha", "beta"] as const)
            : (["beta", "alpha"] as const);
        const receipt = await dispatch(start(winner));
        await system.dispose();
        system = await createOrchestrationSystem(db);
        expect(await dispatch(start(winner))).toEqual(receipt);
        publishHost();
        await expect(dispatch(start(other))).rejects.toThrow(/insufficient memory/);
        const session = (status: "ready" | "running" | "stopped", id: string) => {
          const threadId = ThreadId.make(id);
          return dispatch({
            type: "thread.session.set",
            threadId,
            commandId: CommandId.make(status + id),
            createdAt: now(),
            session: {
              threadId,
              status,
              providerName: "codex",
              runtimeMode: "approval-required",
              activeTurnId: null,
              lastError: null,
              updatedAt: now(),
            },
          });
        };
        await session("ready", winner);
        await expect(dispatch(start(other))).rejects.toThrow(/insufficient memory/);
        await session("running", winner);
        await session("stopped", winner);
        // Abort after admission, before an accepted command receipt can commit.
        await system.run(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`CREATE TRIGGER reject_test_claim BEFORE INSERT ON orchestration_command_receipts
          BEGIN SELECT RAISE(ABORT,'synthetic rollback'); END`;
          }),
        );
        const queue = system.admission.refill.drain;
        if (!queue) throw new Error("Missing drain queue");
        const requestId = "cp-agent-message:" + other;
        const tickets = ["home-a", "home-b"].map((home) => {
          const ticket = queue.linked(home, other, requestId, wallTime());
          queue.check(
            ticket,
            undefined,
            demand,
            { available: demand, accounted: {} },
            [],
            "insufficient memory after pending demand",
          );
          return ticket;
        });
        const linkedStart = () =>
          system.run(system.engine.dispatch(start(other), { linkedStartHomeId: "home-a" }));
        await expect(linkedStart()).rejects.toThrow();
        expect(tickets.map(queue.has)).toEqual([true, true]);
        await system.run(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`DROP TRIGGER reject_test_claim`;
            expect((yield* sql`SELECT thread_id FROM agent_admission`).length).toBe(0);
          }),
        );
        expect(() =>
          publishCapacity(
            system.stateDir,
            target,
            () => {
              throw new Error("collector unavailable");
            },
            wallTime,
          ),
        ).toThrow();
        await expect(dispatch(start(other))).rejects.toThrow(/unsafe/);
        publishHost();
        await linkedStart();
        expect(tickets.map(queue.has)).toEqual([false, true]);
        await system.run(system.engine.dispatch(start(other), { linkedStartHomeId: "home-b" }));
        expect(tickets.map(queue.has)).toEqual([false, true]);
        tickets.forEach(queue.forget);
        await dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make("failed"),
          threadId: ThreadId.make(other),
          createdAt: now(),
          activity: {
            id: EventId.make("fail"),
            kind: "provider.turn.start.failed",
            tone: "error",
            summary: "failed",
            turnId: null,
            createdAt: now(),
            payload: { requestId: "cp-agent-message:" + other },
          },
        });
        await system.run(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            expect(yield* sql`SELECT thread_id FROM agent_admission`).toEqual([]);
          }),
        );
        expect(await dispatch(start(winner))).toEqual(receipt);
      } finally {
        await system.dispose();
        await NodeFSP.rm(dir, { recursive: true, force: true });
      }
    },
  );

  effectIt.effect("uses original manager and forecast evidence for restored admission", () =>
    Effect.gen(function* () {
      const admission = yield* AgentAdmission;
      const sql = yield* SqlClient.SqlClient;
      const { stateDir } = yield* ServerConfig;
      const sampledAt = Date.parse(now());
      yield* TestClock.setTime(sampledAt);
      const estimate = { workload: "review", bytes: 2048, millicores: 500 };
      const insert = (id: string, restored: boolean, role?: string) => {
        const payload = { threadId: id };
        const metadata = {
          remoteManager: {
            machineId: "home",
            projectId: "project",
            creatorThreadId: "coordinator",
          },
          agentEstimate: estimate,
          agentExecutionRole: role,
        };
        const event = { type: "thread.created", payload, metadata };
        return sql`INSERT INTO orchestration_events
          (event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json)
          VALUES (${id},'thread',${id},1,${restored ? "thread.history-restored" : "thread.created"},
            ${now()},'user',${encodeJson(restored ? { threadId: id, event } : payload)},
            ${encodeJson(restored ? { historyImport: true } : metadata)})`;
      };
      yield* insert("direct", false);
      yield* insert("restored", true);
      yield* insert("conflict", true, "standing");
      yield* insert("direct-conflict", false, "worker");
      replaceDecision(
        NodePath.join(stateDir, "agent-capacity.json"),
        encodeJson({
          boot: "fixture",
          generation: "test",
          machine: "fixture",
          execution: { worker: true, manager: true, standing: true },
          environmentId: "test-host",
          sampledAt,
          expiresAt: sampledAt + 15000,
          state: "admit",
          available: { bytes: 1024, millicores: 500 },
          projects: { project: { bytes: 512, millicores: 250 } },
          accounted: {},
        }),
      );
      for (const id of ["direct", "restored"]) {
        expect(yield* admission.creationRole(id)).toBe("manager");
        expect(yield* admission.creationEstimate(id)).toEqual(estimate);
        expect(yield* admission.reserve("project", id, "first")).toContain("insufficient memory");
        expect(
          yield* admission.reserve("project", id, "first", { ...estimate, bytes: 512 }),
        ).toContain("original workload estimate");
      }
      for (const id of ["conflict", "direct-conflict"]) {
        expect(yield* admission.reserve("project", id, "first")).toContain("Could not verify");
      }
      expect(yield* sql`SELECT * FROM agent_admission`).toEqual([]);
    }).pipe(Effect.provide(makeOrchestrationLayer())),
  );

  it("restores a deferred shell's forecast and reserves the higher demand per resource once", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "estimated-agent-"));
    const db = NodePath.join(dir, "state.sqlite");
    let system = await createOrchestrationSystem(db);
    const projectId = ProjectId.make("project");
    const threadId = ThreadId.make("worker");
    const estimate = { workload: "review", bytes: 2048, millicores: 100 };
    const publish = (
      bytes: number,
      execution = { worker: true, manager: true, standing: true },
    ) => {
      const sampledAt = wallTime();
      return Promise.resolve().then(() =>
        replaceDecision(
          NodePath.join(system.stateDir, "agent-capacity.json"),
          encodeJson({
            boot: "fixture",
            generation: "test",
            machine: "fixture",
            execution,
            environmentId: "test-host",
            sampledAt,
            expiresAt: sampledAt + 15000,
            state: "admit",
            available: { bytes, millicores: 500 },
            projects: { project: { bytes: 1024, millicores: 500 } },
            accounted: {},
          }),
        ),
      );
    };
    const start: OrchestrationCommand = {
      type: "thread.turn.start",
      threadId,
      commandId: CommandId.make("cp-agent-start:worker"),
      message: {
        messageId: MessageId.make("cp-agent-message:worker"),
        role: "user",
        text: "Synthetic",
        attachments: [],
      },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdAt: now(),
    };
    try {
      await system.run(
        system.engine.dispatch({
          type: "project.create",
          projectId,
          commandId: CommandId.make("project"),
          title: "Project",
          workspaceRoot: dir,
          createdAt: now(),
        }),
      );
      await system.run(
        system.engine.dispatch(
          {
            type: "thread.create",
            threadId,
            projectId,
            commandId: CommandId.make("cp-agent-create:worker"),
            title: "Worker",
            createdAt: now(),
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "synthetic" },
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          },
          { agentEstimate: estimate },
        ),
      );
      const managerId = ThreadId.make("manager");
      await system.run(
        system.engine.dispatch(
          {
            type: "thread.create",
            threadId: managerId,
            projectId,
            commandId: CommandId.make("cp-agent-create:manager"),
            title: "Manager",
            createdAt: now(),
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "synthetic" },
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          },
          { agentExecutionRole: "manager" },
        ),
      );
      await publish(1024);
      await expect(
        system.run(system.engine.dispatch(start, { agentEstimate: estimate })),
      ).rejects.toThrow(/insufficient memory/);
      await system.dispose();
      system = await createOrchestrationSystem(db);
      expect(await system.run(system.admission.creationRole(threadId))).toBeUndefined();
      expect(await system.run(system.admission.creationRole(managerId))).toBe("manager");
      await publish(2048, { worker: false, manager: true, standing: false });
      await expect(system.run(system.engine.dispatch(start))).rejects.toThrow(
        /verified development machine/,
      );
      await publish(2048, { worker: true, manager: false, standing: false });
      await expect(
        system.run(
          system.engine.dispatch({
            ...start,
            threadId: managerId,
            commandId: CommandId.make("cp-agent-start:manager"),
            message: { ...start.message, messageId: MessageId.make("cp-agent-message:manager") },
          }),
        ),
      ).rejects.toThrow(/verified development machine/);
      await publish(2048, { worker: false, manager: false, standing: true });
      await expect(system.run(system.engine.dispatch(start))).rejects.toThrow(
        /verified development machine/,
      );
      await expect(
        system.run(
          system.engine.dispatch({
            ...start,
            threadId: managerId,
            commandId: CommandId.make("cp-agent-start:manager"),
            message: { ...start.message, messageId: MessageId.make("cp-agent-message:manager") },
          }),
        ),
      ).rejects.toThrow(/verified development machine/);
      await publish(1024);
      await expect(system.run(system.engine.dispatch(start))).rejects.toThrow(
        /insufficient memory/,
      );
      await publish(2048);
      for (const id of ["cp-remote-send:worker", "cp-send:worker", "cp-agent-message:other"]) {
        await expect(
          system.run(
            system.engine.dispatch({
              ...start,
              commandId: CommandId.make(id),
              message: { ...start.message, messageId: MessageId.make(id) },
            }),
          ),
        ).rejects.toThrow(/original admitted first turn/);
      }
      // A mismatched JSON file cannot stand in for the owner's committed generation.
      const file = NodePath.join(system.stateDir, "agent-capacity.json");
      const raw = await NodeFSP.readFile(file, "utf8");
      await NodeFSP.writeFile(file, raw.replace('"generation":"test"', '"generation":"other"'));
      await expect(system.run(system.engine.dispatch(start))).rejects.toThrow(/authority changed/);
      await publish(2048);
      const reserve = system.admission.reserve;
      const change = vi
        .spyOn(system.admission, "reserve")
        .mockImplementationOnce((...args) =>
          reserve(...args).pipe(
            Effect.tap(() =>
              Effect.sync(() =>
                replaceDecision(file, raw.replace('"boot":"fixture"', '"boot":"reboot"')),
              ),
            ),
          ),
        );
      try {
        await expect(system.run(system.engine.dispatch(start))).rejects.toThrow(
          /authority changed/,
        );
      } finally {
        change.mockRestore();
      }
      const writer = new NodeSqlite.DatabaseSync(file + ".sqlite");
      await publish(2048);
      let held = false;
      const spy = vi.spyOn(system.admission, "reserve").mockImplementationOnce((...args) =>
        reserve(...args).pipe(
          Effect.map((check) => {
            if (typeof check === "string") return check;
            // The same publisher refreshes while the empty shell binds its first task.
            const current = NodeFS.readFileSync(file, "utf8");
            replaceDecision(file, current.replace('"generation":"test"', '"generation":"next"'));
            return (pin: Parameters<typeof check>[0]) =>
              check(pin).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    expect(() => writer.exec("BEGIN EXCLUSIVE")).toThrow(/locked/);
                    held = true;
                  }),
                ),
              );
          }),
        ),
      );
      const receipt = await system.run(system.engine.dispatch(start)).finally(() => {
        spy.mockRestore();
        try {
          writer.exec("BEGIN EXCLUSIVE; ROLLBACK");
        } finally {
          writer.close();
        }
      });
      expect(held).toBe(true);
      expect(await system.run(system.engine.dispatch(start))).toEqual(receipt);
      await system.run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          expect(yield* sql`SELECT peak_bytes, peak_millicores FROM agent_admission`).toEqual([
            { peak_bytes: 2048, peak_millicores: 500 },
          ]);
        }),
      );
    } finally {
      await system.dispose();
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  for (const { bytes, millicores, accepted, shortage } of [
    { bytes: G / 2, millicores: 1000, accepted: 0, shortage: "memory" },
    { bytes: G * 2, millicores: 250, accepted: 0, shortage: "CPU" },
    { bytes: (3 * G) / 4, millicores: 1000, accepted: 1, shortage: "memory" },
    { bytes: G * 2, millicores: 375, accepted: 1, shortage: "CPU" },
    { bytes: (7 * G) / 4, millicores: 875, accepted: 3, shortage: "none" },
  ]) {
    effectIt.effect(
      `one running to idle transition admits ${accepted} waiting Projects (binding resource: ${shortage})`,
      () =>
        Effect.gen(function* () {
          const sampledAt = Date.parse(now());
          yield* TestClock.setTime(sampledAt);
          const engine = yield* OrchestrationEngineService;
          const admission = yield* AgentAdmission;
          const sql = yield* SqlClient.SqlClient;
          const { stateDir } = yield* ServerConfig;
          const waiting = ["alpha", "beta", "gamma"];
          const projects = ["done", "resident", ...waiting];
          const sample = office(sampledAt);
          const peak = sample.forecasts.alpha;
          const request = (id: string) => MessageId.make("cp-agent-message:" + id);
          const publish = (memory: number, cpu: number, running = true) =>
            publishCapacity(
              stateDir,
              destination,
              () => ({
                ...sample,
                envelope: { bytes: memory, millicores: cpu },
                forecasts: Object.fromEntries(projects.map((id) => [id, peak])),
                attributed: running
                  ? {
                      resident: { requestId: request("resident"), bytes: G / 4, millicores: 125 },
                    }
                  : {},
              }),
              () => sampledAt,
            );
          const start = (id: string) =>
            engine.dispatch({
              type: "thread.turn.start",
              threadId: ThreadId.make(id),
              commandId: CommandId.make("cp-agent-start:" + id),
              message: { messageId: request(id), role: "user", text: "Synthetic", attachments: [] },
              runtimeMode: "approval-required",
              interactionMode: "default",
              createdAt: now(),
            });
          const session = (id: string, status: "running" | "idle") => {
            const threadId = ThreadId.make(id);
            return engine.dispatch({
              type: "thread.session.set",
              threadId,
              commandId: CommandId.make(status + id),
              createdAt: now(),
              session: {
                threadId,
                status,
                providerName: "codex",
                runtimeMode: "approval-required",
                activeTurnId: status === "running" ? TurnId.make("turn-" + id) : null,
                lastError: null,
                updatedAt: now(),
              },
            });
          };
          for (const id of projects) {
            const projectId = ProjectId.make(id);
            yield* engine.dispatch({
              type: "project.create",
              projectId,
              commandId: CommandId.make("project-" + id),
              title: id,
              workspaceRoot: NodePath.join(stateDir, id),
              createdAt: now(),
            });
            yield* engine.dispatch({
              type: "thread.create",
              projectId,
              threadId: ThreadId.make(id),
              commandId: CommandId.make("create-" + id),
              title: id,
              createdAt: now(),
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "synthetic" },
              runtimeMode: "approval-required",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
            });
          }

          const sequences = new Map<string, number>();
          const verify = Effect.gen(function* () {
            const ids = [...sequences.keys()].sort();
            for (const id of ids) {
              expect(yield* start(id)).toEqual({ sequence: sequences.get(id) });
            }
            expect(
              yield* sql`SELECT command_id, aggregate_id, result_sequence, status, error
              FROM orchestration_command_receipts WHERE command_id LIKE 'cp-agent-start:%'
              ORDER BY aggregate_id`,
            ).toEqual(
              ids.map((id) => ({
                command_id: "cp-agent-start:" + id,
                aggregate_id: id,
                result_sequence: sequences.get(id),
                status: "accepted",
                error: null,
              })),
            );
            expect(yield* sql`SELECT * FROM agent_admission ORDER BY thread_id`).toEqual(
              ids
                .filter((id) => id !== "done")
                .map((id) => ({
                  thread_id: id,
                  request_id: request(id),
                  peak_bytes: peak.bytes,
                  peak_millicores: peak.millicores,
                  running: id === "resident" ? 1 : 0,
                })),
            );
          });

          publish(G, 500, false);
          for (const id of ["done", "resident"]) {
            sequences.set(id, (yield* start(id)).sequence);
            yield* session(id, "running");
          }
          const attempts = yield* Queue.unbounded<{ id: string; result: number | string }>();
          for (const id of waiting) {
            yield* admission.refill
              .retry(
                start(id).pipe(
                  Effect.tap(({ sequence }) => Queue.offer(attempts, { id, result: sequence })),
                  Effect.tapError((error) => Queue.offer(attempts, { id, result: error.message })),
                ),
                (error) => error._tag === "AgentCapacityDeferred",
              )
              .pipe(Effect.forkChild);
          }
          const checkRound = (ids: string[], count: number, reason: string) =>
            Effect.gen(function* () {
              const round = yield* Effect.forEach(ids, () => Queue.take(attempts));
              expect(round.map(({ id }) => id).sort()).toEqual([...ids].sort());
              expect(round.filter(({ result }) => typeof result === "number")).toHaveLength(count);
              for (const { id, result } of round) {
                if (typeof result === "number") sequences.set(id, result);
                else expect(result).toContain("insufficient " + reason);
              }
            });
          yield* checkRound(waiting, 0, "memory");
          expect(yield* sql`SELECT running FROM agent_admission WHERE thread_id = 'done'`).toEqual([
            { running: 1 },
          ]);

          // The clock stays frozen. Only the committed release can wake these callers.
          publish(bytes, millicores);
          yield* session("done", "idle");
          yield* checkRound(waiting, accepted, shortage);
          yield* verify;

          const pending = waiting.filter((id) => !sequences.has(id));
          if (pending.length) {
            // The resident still needs half its peak. The new decision fits everyone exactly.
            publish((7 * G) / 4, 875);
            yield* TestClock.adjust("1 second");
            yield* checkRound(pending, pending.length, "none");
            yield* verify;
          }
        }).pipe(Effect.provide(makeOrchestrationLayer())),
    );
  }

  it("refills a different Project after an owned pending Stop and fences a stopped shell across restart", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "admission-stop-"));
    const db = NodePath.join(dir, "state.sqlite");
    let system = await createOrchestrationSystem(db);
    const dispatch = (command: OrchestrationCommand) => system.run(system.engine.dispatch(command));
    const manager = (id: string) => ThreadId.make("manager-" + id);
    const demand = { bytes: 1024, millicores: 250 };
    const publish = () => {
      const sampledAt = wallTime();
      return Promise.resolve().then(() =>
        replaceDecision(
          NodePath.join(system.stateDir, "agent-capacity.json"),
          encodeJson({
            boot: "fixture",
            generation: "test",
            machine: "fixture",
            execution: { worker: true, manager: true, standing: true },
            environmentId: "test-host",
            state: "admit",
            sampledAt,
            expiresAt: sampledAt + 15000,
            available: demand,
            projects: { a: demand, b: demand, c: demand },
            accounted: {},
          }),
        ),
      );
    };
    const start = (id: string): OrchestrationCommand => ({
      type: "thread.turn.start",
      threadId: ThreadId.make(id),
      commandId: CommandId.make("cp-agent-start:" + id),
      message: {
        messageId: MessageId.make("cp-agent-message:" + id),
        role: "user",
        text: "Synthetic",
        attachments: [],
        source: { kind: "agent", threadId: manager(id), replyTo: manager(id) },
      },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdAt: now(),
    });
    try {
      for (const id of ["a", "b", "c"]) {
        const projectId = ProjectId.make(id);
        await dispatch({
          type: "project.create",
          projectId,
          commandId: CommandId.make("project-" + id),
          title: id,
          workspaceRoot: NodePath.join(dir, id),
          createdAt: now(),
        });
        await dispatch({
          type: "thread.create",
          threadId: ThreadId.make(id),
          projectId,
          commandId: CommandId.make("create-" + id),
          title: id,
          createdAt: now(),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "synthetic" },
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        await dispatch({
          type: "thread.create",
          threadId: manager(id),
          projectId,
          commandId: CommandId.make("manager-create-" + id),
          title: id,
          createdAt: now(),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "synthetic" },
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        await dispatch({
          type: "project.meta.update",
          projectId,
          commandId: CommandId.make("assistant-" + id),
          assistant: { coordinatorThreadId: manager(id) },
        });
      }
      await publish();
      const first = await dispatch(start("a"));
      await expect(dispatch(start("c"))).rejects.toThrow(/insufficient/);
      await dispatch({
        type: "thread.session.stop",
        threadId: ThreadId.make("c"),
        commandId: CommandId.make("stop-c"),
        createdAt: now(),
      });
      await system.dispose();
      system = await createOrchestrationSystem(db);
      await publish();
      await expect(dispatch(start("c"))).rejects.toThrow(/stopped before/);
      const stop = (owner: string) =>
        dispatch({
          type: "thread.turn.interrupt",
          threadId: ThreadId.make("a"),
          commandId: CommandId.make(agentStopId(owner, "a", "cp-agent-message:a")),
          createdAt: now(),
        });
      await stop("other");
      await expect(dispatch(start("b"))).rejects.toThrow(/insufficient/);
      const refused = Promise.withResolvers<void>();
      const waiting = system.run(
        system.admission.refill.retry(
          system.engine
            .dispatch(start("b"))
            .pipe(Effect.tapError(() => Effect.sync(() => refused.resolve()))),
          (error) => error._tag === "AgentCapacityDeferred",
        ),
      );
      await refused.promise;
      await stop(manager("a"));
      const second = await waiting;
      expect(await dispatch(start("b"))).toEqual(second);
      expect(await dispatch(start("a"))).toEqual(first);
      const resume = {
        type: "thread.turn.start",
        threadId: ThreadId.make("a"),
        commandId: CommandId.make("resume-a"),
        message: {
          role: "user",
          messageId: MessageId.make("follow-up-a"),
          text: "Resume",
          attachments: [],
        },
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdAt: now(),
      } satisfies OrchestrationCommand;
      await expect(dispatch(resume)).rejects.toThrow(/insufficient/);
      await system.run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          expect(yield* sql`SELECT thread_id FROM agent_admission`).toEqual([{ thread_id: "b" }]);
          expect(
            yield* sql`SELECT * FROM orchestration_command_receipts WHERE command_id='resume-a'`,
          ).toEqual([]);
          expect(
            yield* sql`SELECT * FROM projection_thread_messages WHERE message_id='follow-up-a'`,
          ).toEqual([]);
        }),
      );
      await dispatch({
        type: "thread.turn.interrupt",
        threadId: ThreadId.make("b"),
        commandId: CommandId.make(agentStopId(manager("b"), "b", "cp-agent-message:b")),
        createdAt: now(),
      });
      const accepted = await dispatch(resume);
      expect(await dispatch(resume)).toEqual(accepted);
      await system.run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          expect(yield* sql`SELECT thread_id, request_id FROM agent_admission`).toEqual([
            { thread_id: "a", request_id: "follow-up-a" },
          ]);
        }),
      );
    } finally {
      await system.dispose();
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps a Project fenced across restart and retries the same command after rollback", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "coordinator-fence-"));
    const db = NodePath.join(dir, "state.sqlite");
    let system = await createOrchestrationSystem(db);
    const projectId = ProjectId.make("moving");
    const create = {
      type: "project.create" as const,
      commandId: CommandId.make("create"),
      projectId,
      title: "Moving Project",
      workspaceRoot: dir,
      createdAt: now(),
    };
    const update = {
      type: "project.meta.update" as const,
      commandId: CommandId.make("update"),
      projectId,
      title: "Updated Project",
      createdAt: now(),
    };
    try {
      await system.run(acquireProjectMoveFence(projectId, "move"));
      await expect(system.run(system.engine.dispatch(create))).rejects.toThrow(/paused/);
      await system.run(withProjectMovePermit(projectId, "move", system.engine.dispatch(create)));
      await system.dispose();
      system = await createOrchestrationSystem(db);
      await expect(system.run(system.engine.dispatch(update))).rejects.toThrow(/paused/);
      await expect(system.run(releaseProjectMoveFence(projectId, "other"))).rejects.toThrow(
        /Another move/,
      );
      await system.run(releaseProjectMoveFence(projectId, "move"));
      await system.run(system.engine.dispatch(update));
      expect((await system.readModel()).projects[0]?.title).toBe("Updated Project");
    } finally {
      await system.dispose();
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });
  it("replaces an abandoned held destination across restart and activates exactly once", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "handoff-held-"));
    const db = NodePath.join(dir, "state.sqlite");
    let system = await createOrchestrationSystem(db);
    const projectId = ProjectId.make("project");
    const threadId = ThreadId.make("held");
    const dispatch = (command: OrchestrationCommand) => system.run(system.engine.dispatch(command));
    try {
      await dispatch({
        type: "project.create",
        commandId: CommandId.make("project"),
        projectId,
        title: "Project",
        workspaceRoot: dir,
        createdAt: now(),
      });
      const create = {
        type: "thread.create" as const,
        commandId: CommandId.make("held"),
        threadId,
        projectId,
        title: "Held",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        createdAt: now(),
        handoffHold: {
          waitId: "wait",
          machineId: "home",
          projectId,
          replacementHash: NodeCrypto.createHash("sha256").update("replace-key").digest("hex"),
          releaseHash: NodeCrypto.createHash("sha256").update("release-key").digest("hex"),
        },
      };
      const initial = await dispatch(create);
      await system.dispose();
      system = await createOrchestrationSystem(db);
      expect(await dispatch(create)).toEqual(initial);
      const start = {
        type: "thread.turn.start" as const,
        threadId,
        commandId: CommandId.make("early"),
        message: {
          messageId: MessageId.make("work"),
          role: "user" as const,
          text: "Work",
          attachments: [],
        },
        runtimeMode: create.runtimeMode,
        interactionMode: create.interactionMode,
        createdAt: now(),
      };
      await expect(dispatch(start)).rejects.toThrow(/read-only/);
      await expect(
        dispatch({
          type: "thread.unarchive",
          commandId: CommandId.make("early-unarchive"),
          threadId,
        }),
      ).rejects.toThrow(/read-only/);
      const activate = {
        type: "thread.unarchive" as const,
        commandId: CommandId.make("activate"),
        threadId,
        handoffRelease: { role: "destination" as const, waitId: "wait", key: "release-key" },
      };
      const replacement = {
        ...create,
        commandId: CommandId.make("second-held"),
        replaceHolds: [{ waitId: "wait", key: "replace-key" }],
        handoffHold: {
          ...create.handoffHold,
          waitId: "second",
          releaseHash: NodeCrypto.createHash("sha256").update("second-key").digest("hex"),
        },
      };
      await expect(
        dispatch({
          ...replacement,
          commandId: CommandId.make("bad-proof"),
          replaceHolds: [{ waitId: "wait", key: "wrong" }],
        }),
      ).rejects.toThrow(/read-only/);
      await expect(
        dispatch({
          ...replacement,
          commandId: CommandId.make("wrong-home"),
          handoffHold: { ...replacement.handoffHold, machineId: "other" },
        }),
      ).rejects.toThrow(/read-only/);
      const held = await dispatch(replacement);
      await system.dispose();
      system = await createOrchestrationSystem(db);
      expect(await dispatch(create)).toEqual(initial);
      expect(await dispatch(replacement)).toEqual(held);
      await expect(dispatch(activate)).rejects.toThrow(/read-only/);
      await expect(dispatch({ ...start, commandId: CommandId.make("still-held") })).rejects.toThrow(
        /read-only/,
      );
      const release = {
        ...activate,
        commandId: CommandId.make("second-activate"),
        handoffRelease: { ...activate.handoffRelease, waitId: "second", key: "second-key" },
      };
      const receipt = await dispatch(release);
      expect(await dispatch(release)).toEqual(receipt);
      const work = { ...start, commandId: CommandId.make("after-release") };
      expect(await dispatch(work)).toEqual(await dispatch(work));
      expect(
        Option.getOrThrow(await system.readThread(threadId)).messages.map((m) => m.id),
      ).toEqual([start.message.messageId]);
    } finally {
      await system.dispose();
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });
  it.each(["running", "stopped"] as const)(
    "sends async answers with a %s session and rejects old duplicate replies",
    async (status) => {
      const directory = await NodeFSP.mkdtemp(
        NodePath.join(NodeOS.tmpdir(), "t3-async-questions-"),
      );
      const databasePath = NodePath.join(directory, "state.sqlite");
      let system = await createOrchestrationSystem(databasePath);
      const threadId = ThreadId.make("async-thread");
      const projectId = ProjectId.make("async-project");
      const requestId = ApprovalRequestId.make("codex-async:question-1");
      try {
        await system.run(
          system.engine.dispatch({
            type: "project.create",
            commandId: CommandId.make("async-project"),
            projectId,
            title: "Async questions",
            workspaceRoot: "/tmp/async-questions",
            createdAt: now(),
          }),
        );
        await system.run(
          system.engine.dispatch({
            type: "thread.create",
            commandId: CommandId.make("async-thread"),
            threadId,
            projectId,
            title: "Async questions",
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdAt: now(),
          }),
        );
        await system.run(
          system.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("async-session"),
            threadId,
            createdAt: now(),
            session: {
              threadId,
              status,
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: status === "running" ? TurnId.make("turn-1") : null,
              lastError: null,
              updatedAt: now(),
            },
          }),
        );
        await system.run(
          system.engine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make("async-question"),
            threadId,
            createdAt: now(),
            activity: {
              id: EventId.make("async-question"),
              kind: "user-input.requested",
              summary: "User input requested",
              tone: "info",
              turnId: TurnId.make("turn-1"),
              createdAt: now(),
              payload: {
                requestId,
                responseMode: "message",
                questions: [
                  {
                    id: "0",
                    header: "Question",
                    question: "Which package manager?",
                    options: [{ label: "pnpm", description: "" }],
                  },
                  {
                    id: "1",
                    header: "Question",
                    question: "What should it be named?",
                    options: [],
                  },
                ],
              },
            },
          }),
        );
        const appendWork = async (prefix: string, createdAt: string) => {
          for (let index = 0; index < 501; index += 1) {
            await system.run(
              system.engine.dispatch({
                type: "thread.activity.append",
                commandId: CommandId.make(`${prefix}-${index}`),
                threadId,
                createdAt,
                activity: {
                  id: EventId.make(`${prefix}-${index}`),
                  kind: "tool.completed",
                  summary: "Work continued",
                  payload: {},
                  tone: "info",
                  turnId: TurnId.make("turn-1"),
                  createdAt,
                },
              }),
            );
          }
        };
        await appendWork("work", "2026-01-01T00:00:01.000Z");
        const before = await system.readModel();
        expect(
          before.threads[0]?.activities.some((activity) => activity.id === "async-question"),
        ).toBe(true);
        if (status === "stopped") {
          await system.dispose();
          system = await createOrchestrationSystem(databasePath);
        }
        const response = {
          type: "thread.user-input.respond" as const,
          commandId: CommandId.make("async-response"),
          threadId,
          requestId,
          answers: { "0": "pnpm", "1": "Example" },
          attachmentsByQuestionId: {
            "1": [
              {
                type: "file" as const,
                id: "thread-1-00000000-0000-4000-8000-0000000000aa-txt",
                name: "spec.txt",
                mimeType: "text/plain",
                sizeBytes: 4,
              },
            ],
          },
          createdAt: "2026-01-01T00:00:02.000Z",
        };
        await expect(
          system.run(
            system.engine.dispatch({
              ...response,
              commandId: CommandId.make("incomplete-answer"),
              answers: { "0": "pnpm" },
            }),
          ),
        ).rejects.toThrow("Answer each question before sending.");
        await system.run(system.engine.dispatch(response));
        const after = await system.readModel();
        const userMessages = after.threads[0]?.messages.filter(
          (message) => message.role === "user",
        );
        expect(userMessages).toHaveLength(1);
        expect(userMessages?.[0]?.attachments).toEqual(response.attachmentsByQuestionId["1"]);
        expect(userMessages?.[0]?.text).toBe(
          "Which package manager?\npnpm\n\nWhat should it be named?\nExample\nAttached file: spec.txt (thread-1-00000000-0000-4000-8000-0000000000aa-txt)",
        );
        expect(
          after.threads[0]?.activities.find((activity) => activity.kind === "user-input.resolved")
            ?.payload,
        ).toMatchObject({ requestId, responseMode: "message", answers: response.answers });
        const events = await system.run(Stream.runCollect(system.engine.readEvents(0)));
        expect(
          Array.from(events)
            .filter((event) => event.commandId === response.commandId)
            .map((event) => event.type),
        ).toEqual([
          "thread.activity-appended",
          "thread.message-sent",
          "thread.turn-start-requested",
        ]);
        await expect(
          system.run(
            system.engine.dispatch({
              ...response,
              commandId: CommandId.make("second-client-reply"),
            }),
          ),
        ).rejects.toThrow("This question has already been answered.");
        await appendWork("later-work", "2026-01-01T00:00:03.000Z");
        const afterEviction = Option.getOrThrow(await system.readThread(threadId));
        expect(
          afterEviction.activities.some((activity) => activity.kind === "user-input.resolved"),
        ).toBe(false);
        if (status === "stopped") {
          await system.dispose();
          system = await createOrchestrationSystem(databasePath);
        }
        await expect(
          system.run(
            system.engine.dispatch({
              ...response,
              commandId: CommandId.make("reply-after-eviction"),
            }),
          ),
        ).rejects.toThrow("This question has already been answered.");
      } finally {
        await system.dispose();
        await NodeFSP.rm(directory, { recursive: true, force: true });
      }
    },
  );

  it("bootstraps command handling from persisted projections without reading the full snapshot", async () => {
    let nextSequence = 8;
    const eventStore: OrchestrationEventStoreShape = {
      append: (event) =>
        Effect.sync(() => {
          const savedEvent = {
            ...event,
            sequence: nextSequence,
          } as OrchestrationEvent;
          nextSequence += 1;
          return savedEvent;
        }),
      readFromSequence: () => Stream.empty,
      readAll: () =>
        Stream.fail(
          new PersistenceSqlError({
            operation: "test.readAll",
            detail: "historical replay should not be used during bootstrap",
          }),
        ),
      hasEventAfter: () => Effect.succeed(false),
      readAggregateRange: () => Stream.die("unused aggregate replay"),
      getAggregateReplayStats: () => Effect.die("unused aggregate replay stats"),
    };

    const projectionSnapshot = {
      snapshotSequence: 7,
      updatedAt: "2026-03-03T00:00:04.000Z",
      projects: [
        {
          id: asProjectId("project-bootstrap"),
          title: "Bootstrap Project",
          workspaceRoot: "/tmp/project-bootstrap",
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          scripts: [],
          createdAt: "2026-03-03T00:00:00.000Z",
          updatedAt: "2026-03-03T00:00:01.000Z",
          deletedAt: null,
        },
      ],
      threads: [
        {
          id: ThreadId.make("thread-bootstrap"),
          projectId: asProjectId("project-bootstrap"),
          title: "Bootstrap Thread",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access" as const,
          branch: null,
          worktreePath: null,
          pullRequests: [],
          latestTurn: null,
          createdAt: "2026-03-03T00:00:02.000Z",
          updatedAt: "2026-03-03T00:00:03.000Z",
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          deletedAt: null,
          messages: [],
          proposedPlans: [],
          activities: [],
          checkpoints: [],
          session: null,
        },
      ],
    };
    const commandReadModel = {
      ...projectionSnapshot,
      threads: projectionSnapshot.threads.map((thread) => ({
        ...thread,
        messages: [],
        proposedPlans: [],
        activities: [],
        checkpoints: [],
      })),
    };
    let fullSnapshotReadCount = 0;

    const layer = OrchestrationEngineLive.pipe(
      Layer.provide(
        Layer.succeed(ProjectionSnapshotQuery, {
          getHandoffActivities: () => Effect.die("unused"),
          getUserInputActivity: () => Effect.die("unused"),
          listActivitiesByKind: () => Effect.die("unused"),
          getCommandReadModel: () => Effect.succeed(commandReadModel),
          getSnapshot: () =>
            Effect.sync(() => {
              fullSnapshotReadCount += 1;
              return projectionSnapshot;
            }),
          getShellSnapshot: () =>
            Effect.succeed({
              snapshotSequence: projectionSnapshot.snapshotSequence,
              projects: [],
              threads: [],
              updatedAt: projectionSnapshot.updatedAt,
            }),
          getDeletedWorktreeThreads: () => Effect.die("unused"),
          getArchivedShellSnapshot: () =>
            Effect.succeed({
              snapshotSequence: projectionSnapshot.snapshotSequence,
              projects: [],
              threads: [],
              updatedAt: projectionSnapshot.updatedAt,
            }),
          getSnapshotSequence: () =>
            Effect.succeed({ snapshotSequence: projectionSnapshot.snapshotSequence }),
          getCounts: () => Effect.succeed({ projectCount: 1, threadCount: 1 }),
          getEventReplayStats: () => Effect.die("unused"),
          getActiveProjectByWorkspaceRoot: () => Effect.succeed(Option.none()),
          getProjectShellById: () => Effect.succeed(Option.none()),
          getProjectShells: () => Effect.succeed([]),
          getFirstActiveThreadIdByProjectId: () => Effect.succeed(Option.none()),
          getImportedAgentSessionSources: () => Effect.die("unused"),
          getThreadCheckpointContext: () => Effect.succeed(Option.none()),
          getFullThreadDiffContext: () => Effect.succeed(Option.none()),
          getThreadRuntimeContext: () => Effect.die("unused"),
          getTurnStartMessage: () => Effect.die("unused"),
          getThreadShellById: () => Effect.succeed(Option.none()),
          getThreadDetailById: () => Effect.succeed(Option.none()),
          getThreadDetailSnapshot: () => Effect.succeed(Option.none()),
          searchThreads: () => Effect.succeed({ matches: [] }),
        }),
      ),
      Layer.provide(
        Layer.succeed(OrchestrationProjectionPipeline, {
          bootstrap: Effect.void,
          projectEvent: () => Effect.void,
          projectEventDeferred: () => Effect.succeed(Effect.void),
        } satisfies OrchestrationProjectionPipelineShape),
      ),
      Layer.provide(Layer.succeed(OrchestrationEventStore, eventStore)),
      Layer.provide(ThreadBackgroundLiveness.layer),
      Layer.provide(OrchestrationCommandReceiptRepositoryLive),
      Layer.provide(SqlitePersistenceMemory),
      Layer.provideMerge(NodeServices.layer),
    );

    const runtime = ManagedRuntime.make(layer);

    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    expect(await runtime.runPromise(engine.latestSequence)).toBe(7);
    const result = await runtime.runPromise(
      engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-bootstrap-thread-update"),
        threadId: ThreadId.make("thread-bootstrap"),
        title: "Updated Bootstrap Thread",
      }),
    );

    expect(result.sequence).toBe(8);
    expect(await runtime.runPromise(engine.latestSequence)).toBe(8);
    expect(fullSnapshotReadCount).toBe(0);

    await runtime.dispose();
  });

  effectIt.effect(
    "rechecks agent settlement at dispatch and permits retry after approval clears",
    () =>
      Effect.gen(function* () {
        const engine = yield* OrchestrationEngineService;
        const receipts = yield* OrchestrationCommandReceipts.OrchestrationCommandReceiptRepository;
        const projectId = ProjectId.make("project-blocked-settle");
        const threadId = ThreadId.make("thread-blocked-settle");
        const sql = yield* SqlClient.SqlClient;
        const createdAt = now();

        yield* engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("cmd-blocked-settle-project-create"),
          projectId,
          title: "Project",
          workspaceRoot: "/tmp/project-blocked-settle",
          createdAt,
        });
        yield* engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-blocked-settle-thread-create"),
          threadId,
          projectId,
          title: "Thread",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          createdAt,
        });
        yield* sql`UPDATE projection_threads SET pending_approval_count = 1 WHERE thread_id = ${threadId}`;
        const sequence = yield* engine.latestSequence;
        for (const prefix of ["mcp-agent-settle:", "cp-remote-settle:"]) {
          const commandId = CommandId.make(prefix + "blocked");
          const error = yield* engine
            .dispatch({ type: "thread.settle", commandId, threadId })
            .pipe(Effect.flip);
          expect(error).toMatchObject({ _tag: "OrchestrationThreadSettleBlockedError", threadId });
          expect(Option.getOrNull(yield* receipts.getByCommandId({ commandId }))).toMatchObject({
            status: "rejected",
          });
          expect(yield* engine.latestSequence).toBe(sequence);
        }
        yield* sql`UPDATE projection_threads SET pending_approval_count = 0 WHERE thread_id = ${threadId}`;
        const guard = { projectId, createdAt, oneOffOnly: true };
        yield* engine.dispatch({
          type: "thread.pin",
          commandId: CommandId.make("pin-after-read"),
          threadId,
        });
        const dropId = CommandId.make("agent-delivery-start:preserved");
        yield* engine
          .dispatch({
            type: "thread.activity.append",
            threadId,
            commandId: dropId,
            agentLifecycle: guard,
            createdAt,
            activity: {
              id: EventId.make("drop"),
              kind: "agent-send.dropped",
              tone: "info",
              summary: "Dropped",
              payload: {},
              turnId: null,
              createdAt,
            },
          })
          .pipe(Effect.flip);
        expect(Option.isNone(yield* receipts.getByCommandId({ commandId: dropId }))).toBe(true);
        for (const type of ["thread.session.stop", "thread.settle", "thread.archive"] as const) {
          const error = yield* engine
            .dispatch({
              type,
              commandId: CommandId.make("stale-" + type),
              threadId,
              createdAt,
              agentLifecycle: guard,
            })
            .pipe(Effect.flip);
          expect(error).toMatchObject({ _tag: "OrchestrationCommandInvariantError" });
        }
        yield* engine.dispatch({
          type: "thread.unpin",
          commandId: CommandId.make("unpin-after-read"),
          threadId,
        });
        const stale = yield* engine
          .dispatch({
            type: "thread.settle",
            commandId: CommandId.make("former-coordinator"),
            threadId,
            agentLifecycle: {
              ...guard,
              oneOffOnly: false,
              localCaller: { id: ThreadId.make("former"), createdAt },
            },
          })
          .pipe(Effect.flip);
        expect(stale).toMatchObject({ _tag: "OrchestrationCommandInvariantError" });
        yield* engine.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("cp-remote-settle:cleared"),
          threadId,
        });
        expect(yield* engine.latestSequence).toBeGreaterThan(sequence);
        const archive = {
          type: "thread.archive" as const,
          commandId: CommandId.make("cp-remote-archive:worker:attempt"),
          threadId,
          agentLifecycle: guard,
        };
        const probe = { ...archive, archiveReceiptOnly: true as const };
        yield* Effect.flip(engine.dispatch(probe));
        expect(
          Option.isNone(yield* receipts.getByCommandId({ commandId: archive.commandId })),
        ).toBe(true);
        const accepted = yield* engine.dispatch(archive);
        expect(yield* engine.dispatch(probe)).toEqual(accepted);
        yield* Effect.flip(
          engine.dispatch({
            ...probe,
            agentLifecycle: { ...guard, createdAt: "2000-01-01T00:00:00.000Z" },
          }),
        );
        expect(yield* engine.latestSequence).toBe(accepted.sequence);
      }).pipe(Effect.provide(makeOrchestrationLayer())),
  );

  effectIt.effect(
    "lets the coordinator stop a worker after its manager settled, and refuses only a gone target",
    () =>
      Effect.gen(function* () {
        const engine = yield* OrchestrationEngineService;
        const projectId = ProjectId.make("project-orphan-stop");
        const createdAt = now();
        const create = (id: string, createdByThreadId?: ThreadId) =>
          engine.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-" + id),
            threadId: ThreadId.make(id),
            projectId,
            title: id,
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt,
            ...(createdByThreadId ? { createdByThreadId } : {}),
          });
        yield* engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("orphan-project"),
          projectId,
          title: "Project",
          workspaceRoot: "/tmp/project-orphan-stop",
          createdAt,
        });
        yield* create("coordinator");
        yield* engine.dispatch({
          type: "project.meta.update",
          projectId,
          commandId: CommandId.make("orphan-coordinator"),
          assistant: { coordinatorThreadId: ThreadId.make("coordinator") },
        });
        yield* create("manager");
        yield* engine.dispatch({
          type: "thread.pin",
          commandId: CommandId.make("orphan-pin"),
          threadId: ThreadId.make("manager"),
        });
        yield* create("worker", ThreadId.make("manager"));
        yield* create("archived-worker", ThreadId.make("manager"));
        yield* engine.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("orphan-archive-worker"),
          threadId: ThreadId.make("archived-worker"),
        });
        for (const type of ["thread.session.stop", "thread.archive"] as const)
          yield* engine.dispatch({
            type,
            commandId: CommandId.make("orphan-manager-" + type),
            threadId: ThreadId.make("manager"),
            createdAt,
          });
        const coordinator = {
          projectId,
          createdAt,
          oneOffOnly: false,
          localCaller: { id: ThreadId.make("coordinator"), createdAt },
        };
        yield* engine.dispatch({
          type: "thread.session.stop",
          commandId: CommandId.make("coordinator-stops-orphan"),
          threadId: ThreadId.make("worker"),
          createdAt,
          agentLifecycle: coordinator,
        });
        // A linked home sends no local caller. Only the target itself can refuse it:
        // archived there, or a different incarnation of the same thread id.
        const { localCaller: _caller, ...linked } = coordinator;
        yield* engine.dispatch({
          type: "thread.session.stop",
          commandId: CommandId.make("cp-remote-session-stop:worker"),
          threadId: ThreadId.make("worker"),
          createdAt,
          agentLifecycle: linked,
        });
        for (const [id, guard] of [
          ["archived-worker", linked],
          ["worker", { ...linked, createdAt: "2000-01-01T00:00:00.000Z" }],
        ] as const)
          expect(
            yield* engine
              .dispatch({
                type: "thread.session.stop",
                commandId: CommandId.make("cp-remote-session-stop:" + id + guard.createdAt),
                threadId: ThreadId.make(id),
                createdAt,
                agentLifecycle: guard,
              })
              .pipe(Effect.flip),
          ).toMatchObject({
            _tag: "OrchestrationCommandInvariantError",
            detail: "The agent or its management authority changed before dispatch.",
          });
      }).pipe(Effect.provide(makeOrchestrationLayer())),
  );

  effectIt.effect("preserves the blocked-settle error and persists its rejected receipt", () =>
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const receipts = yield* OrchestrationCommandReceipts.OrchestrationCommandReceiptRepository;
      const projectId = ProjectId.make("project-blocked-settle");
      const threadId = ThreadId.make("thread-blocked-settle");
      const commandId = CommandId.make("cmd-blocked-settle");
      const createdAt = now();

      yield* engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-blocked-settle-project-create"),
        projectId,
        title: "Project",
        workspaceRoot: "/tmp/project-blocked-settle",
        createdAt,
      });
      yield* engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-blocked-settle-thread-create"),
        threadId,
        projectId,
        title: "Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt,
      });
      yield* engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-blocked-settle-session-set"),
        threadId,
        createdAt,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
      });

      const sequence = yield* engine.latestSequence;
      const error = yield* engine
        .dispatch({ type: "thread.settle", commandId, threadId })
        .pipe(Effect.flip);
      const message =
        "This thread still needs attention. Resolve or interrupt it first, then try again.";
      expect(error).toMatchObject({
        _tag: "OrchestrationThreadSettleBlockedError",
        threadId,
        message,
      });
      expect(Option.getOrNull(yield* receipts.getByCommandId({ commandId }))).toMatchObject({
        commandId,
        aggregateKind: "thread",
        aggregateId: threadId,
        status: "rejected",
        error: message,
        resultSequence: sequence,
      });
      expect(yield* engine.latestSequence).toBe(sequence);
    }).pipe(Effect.provide(makeOrchestrationLayer())),
  );

  effectIt.effect(
    "rejects persisted changes and live background work without blocking unrelated threads",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(now()));
        const engine = yield* OrchestrationEngineService;
        const snapshots = yield* ProjectionSnapshotQuery;
        const backgroundLiveness = yield* ThreadBackgroundLiveness.ThreadBackgroundLivenessService;
        const projectId = ProjectId.make("project-auto-settle-guard");
        const guardedThreadId = ThreadId.make("thread-auto-settle-guarded");
        const unrelatedThreadId = ThreadId.make("thread-auto-settle-unrelated");
        const liveThreadId = ThreadId.make("thread-auto-settle-live");

        yield* engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("cmd-auto-settle-guard-project"),
          projectId,
          title: "Project",
          workspaceRoot: "/tmp/project-auto-settle-guard",
          createdAt: now(),
        });
        for (const threadId of [guardedThreadId, unrelatedThreadId, liveThreadId]) {
          yield* engine.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`cmd-create-${threadId}`),
            threadId,
            projectId,
            title: "Thread",
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5-codex",
            },
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt: now(),
          });
        }

        const beforeUpdate = yield* snapshots.getSnapshot();
        const snapshotSequence = beforeUpdate.snapshotSequence;
        const originalUpdatedAt = beforeUpdate.threads.find(
          (thread) => thread.id === guardedThreadId,
        )?.updatedAt;
        yield* engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make("cmd-auto-settle-guard-meta"),
          threadId: guardedThreadId,
          branch: "new-branch",
        });
        const afterUpdate = yield* snapshots.getSnapshot();
        expect(afterUpdate.threads.find((thread) => thread.id === guardedThreadId)?.updatedAt).toBe(
          originalUpdatedAt,
        );

        // Automatic settlement stamps the last activity, never the sweep time.
        const lastActivityAt = "2025-12-20T00:00:00.000Z";
        const staleError = yield* engine
          .dispatch({
            type: "thread.auto-settle",
            commandId: CommandId.make("cmd-auto-settle-stale-snapshot"),
            threadId: guardedThreadId,
            snapshotSequence,
            settledAt: lastActivityAt,
          })
          .pipe(Effect.flip);
        expect(staleError._tag).toBe("OrchestrationCommandInvariantError");

        const livenessSnapshotSequence = yield* engine.latestSequence;
        for (const [taskType, expectedLiveness] of [
          ["subagent", "working"],
          ["local_bash", "monitoring"],
        ] as const) {
          backgroundLiveness.recordTaskLiveness({
            threadId: liveThreadId,
            taskId: `task-${expectedLiveness}`,
            taskType,
            status: undefined,
            kind: "started",
          });
          expect(backgroundLiveness.getThreadBackgroundLiveness(liveThreadId)).toBe(
            expectedLiveness,
          );
          expect(yield* engine.latestSequence).toBe(livenessSnapshotSequence);

          const livenessError = yield* engine
            .dispatch({
              type: "thread.auto-settle",
              commandId: CommandId.make(`cmd-auto-settle-${expectedLiveness}`),
              threadId: liveThreadId,
              snapshotSequence: livenessSnapshotSequence,
              settledAt: lastActivityAt,
            })
            .pipe(Effect.flip);
          expect(livenessError._tag).toBe("OrchestrationCommandInvariantError");
          expect(yield* engine.latestSequence).toBe(livenessSnapshotSequence);
          backgroundLiveness.clearThreadLiveness(liveThreadId);
        }

        yield* engine.dispatch({
          type: "thread.auto-settle",
          commandId: CommandId.make("cmd-auto-settle-after-liveness-cleared"),
          threadId: liveThreadId,
          snapshotSequence: livenessSnapshotSequence,
          settledAt: lastActivityAt,
        });

        const freshSnapshotSequence = yield* engine.latestSequence;
        yield* engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make("cmd-auto-settle-unrelated-meta"),
          threadId: unrelatedThreadId,
          title: "Unrelated update",
        });
        yield* engine.dispatch({
          type: "thread.auto-settle",
          commandId: CommandId.make("cmd-auto-settle-after-unrelated-update"),
          threadId: guardedThreadId,
          snapshotSequence: freshSnapshotSequence,
          settledAt: lastActivityAt,
        });

        const settled = yield* snapshots.getSnapshot();
        for (const threadId of [guardedThreadId, liveThreadId]) {
          const thread = settled.threads.find((candidate) => candidate.id === threadId);
          expect(thread?.settledOverride).toBe("settled");
          expect(thread?.settledAt).toBe(lastActivityAt);
          expect(thread?.updatedAt).toBe(now());
        }
      }).pipe(Effect.provide(makeOrchestrationLayer())),
  );

  it("persists deterministic read models for repeated snapshot reads", async () => {
    const createdAt = now();
    const system = await createOrchestrationSystem();
    const { engine } = system;

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-1-create"),
        projectId: asProjectId("project-1"),
        title: "Project 1",
        workspaceRoot: "/tmp/project-1",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-1-create"),
        threadId: ThreadId.make("thread-1"),
        projectId: asProjectId("project-1"),
        title: "Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("msg-1"),
          role: "user",
          text: "hello",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt,
      }),
    );

    const readModelA = await system.readModel();
    const readModelB = await system.readModel();
    expect(readModelB).toEqual(readModelA);
    await system.dispose();
  });

  it("archives and unarchives threads through orchestration commands", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-archive-create"),
        projectId: asProjectId("project-archive"),
        title: "Project Archive",
        workspaceRoot: "/tmp/project-archive",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-archive-create"),
        threadId: ThreadId.make("thread-archive"),
        projectId: asProjectId("project-archive"),
        title: "Archive me",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    await system.run(
      engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-archive-title-regeneration"),
        threadId: ThreadId.make("thread-archive"),
        regenerateTitle: true,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("cmd-thread-archive"),
        threadId: ThreadId.make("thread-archive"),
      }),
    );
    expect(
      (await system.readModel()).threads.find((thread) => thread.id === "thread-archive")
        ?.archivedAt,
    ).not.toBeNull();
    expect(
      (await system.readModel()).threads.find((thread) => thread.id === "thread-archive")
        ?.titleRegeneration,
    ).toBeNull();

    await system.run(
      engine.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("cmd-thread-unarchive"),
        threadId: ThreadId.make("thread-archive"),
      }),
    );
    expect(
      (await system.readModel()).threads.find((thread) => thread.id === "thread-archive")
        ?.archivedAt,
    ).toBeNull();
    expect(
      (await system.readModel()).threads.find((thread) => thread.id === "thread-archive")
        ?.titleRegeneration,
    ).toBeNull();
    await system.run(
      engine.dispatch({
        type: "thread.title.regeneration.complete",
        commandId: CommandId.make("cmd-thread-archive-stale-title-completion"),
        threadId: ThreadId.make("thread-archive"),
        requestId: CommandId.make("cmd-thread-archive-title-regeneration"),
        title: "Stale generated title",
      }),
    );
    expect(
      (await system.readModel()).threads.find((thread) => thread.id === "thread-archive")?.title,
    ).toBe("Archive me");

    await system.dispose();
  });

  it("replays append-only events from sequence", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-replay-create"),
        projectId: asProjectId("project-replay"),
        title: "Replay Project",
        workspaceRoot: "/tmp/project-replay",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-replay-create"),
        threadId: ThreadId.make("thread-replay"),
        projectId: asProjectId("project-replay"),
        title: "replay",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("cmd-thread-replay-delete"),
        threadId: ThreadId.make("thread-replay"),
      }),
    );

    const events = await system.run(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(events.map((event) => event.type)).toEqual([
      "project.created",
      "thread.created",
      "thread.deleted",
    ]);
    await system.dispose();
  });

  it("streams persisted domain events in order", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-stream-create"),
        projectId: asProjectId("project-stream"),
        title: "Stream Project",
        workspaceRoot: "/tmp/project-stream",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );

    const eventTypes: string[] = [];
    await system.run(
      Effect.gen(function* () {
        const eventQueue = yield* Queue.unbounded<OrchestrationEvent>();
        yield* Effect.forkScoped(
          Stream.take(engine.streamDomainEvents, 2).pipe(
            Stream.runForEach((event) => Queue.offer(eventQueue, event).pipe(Effect.asVoid)),
          ),
        );
        yield* Effect.sleep("10 millis");
        yield* engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-stream-thread-create"),
          threadId: ThreadId.make("thread-stream"),
          projectId: asProjectId("project-stream"),
          title: "domain-stream",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt,
        });
        yield* engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make("cmd-stream-thread-update"),
          threadId: ThreadId.make("thread-stream"),
          title: "domain-stream-updated",
        });
        eventTypes.push((yield* Queue.take(eventQueue)).type);
        eventTypes.push((yield* Queue.take(eventQueue)).type);
      }).pipe(Effect.scoped),
    );

    expect(eventTypes).toEqual(["thread.created", "thread.meta-updated"]);
    await system.dispose();
  });

  it("does not regress a generated branch to a stale temporary worktree branch", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-branch-race-project-create"),
        projectId: asProjectId("project-branch-race"),
        title: "Branch Race Project",
        workspaceRoot: "/tmp/project-branch-race",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-branch-race-thread-create"),
        threadId: ThreadId.make("thread-branch-race"),
        projectId: asProjectId("project-branch-race"),
        title: "Branch Race Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: "t3code/generated-branch-name",
        worktreePath: "/tmp/project-branch-race-worktree",
        createdAt,
      }),
    );

    await system.run(
      engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-stale-temporary-branch-sync"),
        threadId: ThreadId.make("thread-branch-race"),
        branch: "t3code/1234abcd",
        expectedBranch: "t3code/1234abcd",
      }),
    );

    const snapshot = await system.readModel();
    expect(snapshot.threads[0]?.branch).toBe("t3code/generated-branch-name");
    await system.dispose();
  });

  it.each(["unlink", "relink", "branch", "worktree", "project", "delete"] as const)(
    "rejects PR discovery completed after a newer %s command",
    async (change) => {
      const system = await createOrchestrationSystem(undefined, {
        resolve: (workspaceRoot) =>
          Effect.succeed({
            canonicalKey: "example.test/owner/repository",
            provider: "github",
            displayName: "owner/repository",
            rootPath: workspaceRoot,
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "https://example.test/owner/repository.git",
            },
          }),
      });
      // Same-tick links must replace the old PR, not rely on timestamp ordering.
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(now()));
      try {
        const projectId = ProjectId.make("pr-race-project");
        const threadId = ThreadId.make("pr-race-thread");
        const previous = {
          projectId,
          repository: "owner/repository",
          number: 1,
          url: "https://example.test/owner/repository/pull/1",
        };
        const replacement = {
          ...previous,
          number: 2,
          url: "https://example.test/owner/repository/pull/2",
        };
        await system.run(
          system.engine.dispatch({
            type: "project.create",
            commandId: CommandId.make("pr-race-project-create"),
            projectId,
            title: "PR race project",
            workspaceRoot: "/tmp/pr-race-project",
            defaultModelSelection: null,
            createdAt: now(),
          }),
        );
        await system.run(
          system.engine.dispatch({
            type: "thread.create",
            commandId: CommandId.make("pr-race-thread-create"),
            threadId,
            projectId,
            title: "PR race thread",
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "feature",
            worktreePath: null,
            createdAt: now(),
          }),
        );
        const observed = await system.run(
          system.engine.dispatch({
            type: "thread.meta.update",
            commandId: CommandId.make("pr-race-link"),
            threadId,
            linkedPullRequest: previous,
          }),
        );
        expect((await system.readModel()).threads[0]?.linkedPullRequest).toEqual(previous);
        const metadataChanges = {
          unlink: { linkedPullRequest: null },
          relink: {
            linkedPullRequest: {
              ...previous,
              number: 3,
              url: "https://example.test/owner/repository/pull/3",
            },
          },
          branch: { branch: "another-feature" },
          worktree: { worktreePath: "/tmp/another-worktree" },
          project: {},
        };
        await system.run(
          system.engine.dispatch(
            change === "project"
              ? {
                  type: "project.meta.update",
                  commandId: CommandId.make("pr-race-project-move"),
                  projectId,
                  workspaceRoot: "/tmp/another-project-root",
                }
              : change === "delete"
                ? { type: "thread.delete", commandId: CommandId.make("pr-race-delete"), threadId }
                : {
                    type: "thread.meta.update",
                    commandId: CommandId.make(`pr-race-${change}`),
                    threadId,
                    ...metadataChanges[change],
                  },
          ),
        );
        const command = {
          type: "thread.pull-request.sync",
          commandId: CommandId.make("pr-race-stale-sync"),
          threadId,
          projectId,
          snapshotSequence: observed.sequence,
          expected: {
            workspaceRoot: "/tmp/pr-race-project",
            branch: "feature",
            worktreePath: null,
            linkedPullRequest: previous,
            branchPullRequest: null,
          },
          branchPullRequest: replacement,
          linkedPullRequest: replacement,
        } satisfies OrchestrationCommand;
        const error = await system.run(system.engine.dispatch(command).pipe(Effect.flip));
        expect(error._tag).toBe("OrchestrationCommandInvariantError");
        if (change === "delete") return;
        const current = (await system.readModel()).threads[0];
        expect(current?.branchPullRequest ?? null).toBeNull();
        expect(current?.pullRequests.map((link) => link.number)).toEqual(
          change === "unlink" ? [] : change === "relink" ? [3] : [1],
        );
        expect(current?.linkedPullRequest ?? null).toEqual(
          change === "unlink"
            ? null
            : change === "relink"
              ? metadataChanges.relink.linkedPullRequest
              : previous,
        );
      } finally {
        clock.mockRestore();
        await system.dispose();
      }
    },
  );

  it("saves PR associations through streaming and unrelated metadata edits", async () => {
    const system = await createOrchestrationSystem();
    try {
      const projectId = ProjectId.make("pr-sync-project");
      const threadId = ThreadId.make("pr-sync-thread");
      await system.run(
        system.engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("pr-sync-project-create"),
          projectId,
          title: "PR sync project",
          workspaceRoot: "/tmp/pr-sync-project",
          defaultModelSelection: null,
          createdAt: now(),
        }),
      );
      const created = await system.run(
        system.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("pr-sync-thread-create"),
          threadId,
          projectId,
          title: "PR sync thread",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "feature",
          worktreePath: null,
          createdAt: now(),
        }),
      );
      const reference = {
        projectId,
        repository: "owner/repository",
        number: 42,
        url: "https://example.test/owner/repository/pull/42",
      };
      const activityAt = "2026-01-01T01:00:00.000Z";
      await system.run(
        system.engine.dispatch({
          type: "thread.message.assistant.delta",
          commandId: CommandId.make("pr-sync-streaming-message"),
          threadId,
          messageId: MessageId.make("pr-sync-message"),
          delta: "The PR is ready.",
          createdAt: activityAt,
        }),
      );
      await system.run(
        system.engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make("pr-sync-title-and-model"),
          threadId,
          title: "Renamed thread",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        }),
      );
      await system.run(
        system.engine.dispatch({
          type: "project.meta.update",
          commandId: CommandId.make("pr-sync-project-title"),
          projectId,
          title: "Renamed project",
        }),
      );
      const beforeSync = (await system.readModel()).threads[0];
      await system.run(
        system.engine.dispatch({
          type: "thread.pull-request.sync",
          commandId: CommandId.make("pr-sync-discovery"),
          projectId,
          threadId,
          snapshotSequence: created.sequence,
          expected: {
            workspaceRoot: "/tmp/pr-sync-project",
            branch: "feature",
            worktreePath: null,
            linkedPullRequest: null,
            branchPullRequest: null,
          },
          branchPullRequest: reference,
        }),
      );
      const current = (await system.readModel()).threads[0];
      expect(current?.branchPullRequest).toEqual(reference);
      expect(current?.linkedPullRequest ?? null).toBeNull();
      expect(current?.updatedAt).toBe(beforeSync?.updatedAt);
    } finally {
      await system.dispose();
    }
  });

  it("allows authoritative worktree bootstrap to assign a temporary branch", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-worktree-bootstrap-project-create"),
        projectId: asProjectId("project-worktree-bootstrap"),
        title: "Worktree Bootstrap Project",
        workspaceRoot: "/tmp/project-worktree-bootstrap",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-worktree-bootstrap-thread-create"),
        threadId: ThreadId.make("thread-worktree-bootstrap"),
        projectId: asProjectId("project-worktree-bootstrap"),
        title: "Worktree Bootstrap Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: "main",
        worktreePath: null,
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-authoritative-worktree-bootstrap"),
        threadId: ThreadId.make("thread-worktree-bootstrap"),
        branch: "t3code/1234abcd",
        worktreePath: "/tmp/project-worktree-bootstrap-worktree",
      }),
    );

    const snapshot = await system.readModel();
    expect(snapshot.threads[0]?.branch).toBe("t3code/1234abcd");
    expect(snapshot.threads[0]?.worktreePath).toBe("/tmp/project-worktree-bootstrap-worktree");
    await system.dispose();
  });

  it("records command ack duration using the first committed event type", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-ack-create"),
        projectId: asProjectId("project-ack"),
        title: "Ack Project",
        workspaceRoot: "/tmp/project-ack",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );

    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-ack-create"),
        threadId: ThreadId.make("thread-ack"),
        projectId: asProjectId("project-ack"),
        title: "Ack Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    const snapshots = await system.run(Metric.snapshot);
    expect(
      hasMetricSnapshot(snapshots, "t3_orchestration_command_ack_duration", {
        commandType: "thread.create",
        aggregateKind: "thread",
        ackEventType: "thread.created",
      }),
    ).toBe(true);

    await system.dispose();
  });

  it("records failed command dispatches as metric failures", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await expect(
      system.run(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-thread-missing-project"),
          threadId: ThreadId.make("thread-missing-project"),
          projectId: asProjectId("project-missing"),
          title: "Missing Project Thread",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      ),
    ).rejects.toThrow("does not exist");

    const snapshots = await system.run(Metric.snapshot);
    expect(
      hasMetricSnapshot(snapshots, "t3_orchestration_commands_total", {
        commandType: "thread.create",
        aggregateKind: "thread",
        outcome: "failure",
      }),
    ).toBe(true);

    await system.dispose();
  });

  it("stores completed checkpoint summaries even when no files changed", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-turn-diff-create"),
        projectId: asProjectId("project-turn-diff"),
        title: "Turn Diff Project",
        workspaceRoot: "/tmp/project-turn-diff",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-turn-diff-create"),
        threadId: ThreadId.make("thread-turn-diff"),
        projectId: asProjectId("project-turn-diff"),
        title: "Turn diff thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-turn-diff-complete"),
        threadId: ThreadId.make("thread-turn-diff"),
        turnId: asTurnId("turn-1"),
        completedAt: createdAt,
        checkpointRef: asCheckpointRef("refs/t3/checkpoints/thread-turn-diff/turn/1"),
        status: "ready",
        files: [],
        checkpointTurnCount: 1,
        createdAt,
      }),
    );

    const thread = (await system.readModel()).threads.find(
      (entry) => entry.id === "thread-turn-diff",
    );
    expect(thread?.checkpoints).toEqual([
      {
        turnId: asTurnId("turn-1"),
        checkpointTurnCount: 1,
        checkpointRef: asCheckpointRef("refs/t3/checkpoints/thread-turn-diff/turn/1"),
        status: "ready",
        files: [],
        assistantMessageId: null,
        completedAt: createdAt,
      },
    ]);
    await system.dispose();
  });

  it("keeps processing queued commands after a storage failure", async () => {
    type StoredEvent =
      ReturnType<OrchestrationEventStoreShape["append"]> extends Effect.Effect<infer A, any, any>
        ? A
        : never;
    const events: StoredEvent[] = [];
    let nextSequence = 1;
    let shouldFailFirstAppend = true;

    const flakyStore: OrchestrationEventStoreShape = {
      append(event) {
        if (shouldFailFirstAppend && event.commandId === CommandId.make("cmd-flaky-1")) {
          shouldFailFirstAppend = false;
          return Effect.fail(
            new PersistenceSqlError({
              operation: "test.append",
              detail: "append failed",
            }),
          );
        }
        const savedEvent = {
          ...event,
          sequence: nextSequence,
        } as StoredEvent;
        nextSequence += 1;
        events.push(savedEvent);
        return Effect.succeed(savedEvent);
      },
      readFromSequence(sequenceExclusive) {
        return Stream.fromIterable(events.filter((event) => event.sequence > sequenceExclusive));
      },
      readAll() {
        return Stream.fromIterable(events);
      },
      hasEventAfter: () => Effect.succeed(false),
      readAggregateRange: () => Stream.die("unused aggregate replay"),
      getAggregateReplayStats: () => Effect.die("unused aggregate replay stats"),
    };

    const ServerConfigLayer = ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-orchestration-engine-test-",
    });

    const runtime = ManagedRuntime.make(
      OrchestrationEngineLive.pipe(
        Layer.provide(OrchestrationProjectionSnapshotQueryLive),
        Layer.provide(ThreadBackgroundLiveness.layer),
        Layer.provide(ThreadPlanProgress.layer),
        Layer.provide(OrchestrationProjectionPipelineLive),
        Layer.provide(Layer.succeed(OrchestrationEventStore, flakyStore)),
        Layer.provide(OrchestrationCommandReceiptRepositoryLive),
        Layer.provide(RepositoryIdentityResolver.layer),
        Layer.provide(SqlitePersistenceMemory),
        Layer.provideMerge(ServerConfigLayer),
        Layer.provideMerge(NodeServices.layer),
      ),
    );
    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const createdAt = now();

    await runtime.runPromise(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-flaky-create"),
        projectId: asProjectId("project-flaky"),
        title: "Flaky Project",
        workspaceRoot: "/tmp/project-flaky",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );

    await expect(
      runtime.runPromise(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-flaky-1"),
          threadId: ThreadId.make("thread-flaky-fail"),
          projectId: asProjectId("project-flaky"),
          title: "flaky-fail",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      ),
    ).rejects.toThrow("append failed");

    const result = await runtime.runPromise(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-flaky-2"),
        threadId: ThreadId.make("thread-flaky-ok"),
        projectId: asProjectId("project-flaky"),
        title: "flaky-ok",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    expect(result.sequence).toBe(2);
    const eventsAfterRetry = await runtime.runPromise(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(eventsAfterRetry.map((event) => event.type)).toEqual([
      "project.created",
      "thread.created",
    ]);
    await runtime.dispose();
  });

  it("rolls back all events for a multi-event command when projection fails mid-dispatch", async () => {
    let shouldFailRequestedProjection = true;
    const flakyProjectionPipeline: OrchestrationProjectionPipelineShape = {
      bootstrap: Effect.void,
      projectEvent: () => Effect.void,
      projectEventDeferred: (event) => {
        if (
          shouldFailRequestedProjection &&
          event.commandId === CommandId.make("cmd-turn-start-atomic") &&
          event.type === "thread.turn-start-requested"
        ) {
          shouldFailRequestedProjection = false;
          return Effect.fail(
            new PersistenceSqlError({
              operation: "test.projection",
              detail: "projection failed",
            }),
          );
        }
        return Effect.succeed(Effect.void);
      },
    };

    const runtime = ManagedRuntime.make(
      OrchestrationEngineLive.pipe(
        Layer.provide(OrchestrationProjectionSnapshotQueryLive),
        Layer.provide(ThreadBackgroundLiveness.layer),
        Layer.provide(ThreadPlanProgress.layer),
        Layer.provide(Layer.succeed(OrchestrationProjectionPipeline, flakyProjectionPipeline)),
        Layer.provide(OrchestrationEventStoreLive),
        Layer.provide(OrchestrationCommandReceiptRepositoryLive),
        Layer.provide(RepositoryIdentityResolver.layer),
        Layer.provide(SqlitePersistenceMemory),
        Layer.provide(NodeServices.layer),
      ),
    );
    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const createdAt = now();

    await runtime.runPromise(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-atomic-create"),
        projectId: asProjectId("project-atomic"),
        title: "Atomic Project",
        workspaceRoot: "/tmp/project-atomic",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await runtime.runPromise(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-atomic-create"),
        threadId: ThreadId.make("thread-atomic"),
        projectId: asProjectId("project-atomic"),
        title: "atomic",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    const turnStartCommand = {
      type: "thread.turn.start" as const,
      commandId: CommandId.make("cmd-turn-start-atomic"),
      threadId: ThreadId.make("thread-atomic"),
      message: {
        messageId: asMessageId("msg-atomic-1"),
        role: "user" as const,
        text: "hello",
        attachments: [],
      },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "approval-required" as const,
      createdAt,
    };

    await expect(runtime.runPromise(engine.dispatch(turnStartCommand))).rejects.toThrow(
      "projection failed",
    );

    const eventsAfterFailure = await runtime.runPromise(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(eventsAfterFailure.map((event) => event.type)).toEqual([
      "project.created",
      "thread.created",
    ]);

    const retryResult = await runtime.runPromise(engine.dispatch(turnStartCommand));
    expect(retryResult.sequence).toBe(4);

    const eventsAfterRetry = await runtime.runPromise(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(eventsAfterRetry.map((event) => event.type)).toEqual([
      "project.created",
      "thread.created",
      "thread.message-sent",
      "thread.turn-start-requested",
    ]);
    expect(
      eventsAfterRetry.filter((event) => event.commandId === turnStartCommand.commandId),
    ).toHaveLength(2);

    await runtime.dispose();
  });

  it("reconciles command state when append persists but projection fails", async () => {
    type StoredEvent =
      ReturnType<OrchestrationEventStoreShape["append"]> extends Effect.Effect<infer A, any, any>
        ? A
        : never;
    const events: StoredEvent[] = [];
    let nextSequence = 1;

    const nonTransactionalStore: OrchestrationEventStoreShape = {
      append(event) {
        const savedEvent = {
          ...event,
          sequence: nextSequence,
        } as StoredEvent;
        nextSequence += 1;
        events.push(savedEvent);
        return Effect.succeed(savedEvent);
      },
      readFromSequence(sequenceExclusive) {
        return Stream.fromIterable(events.filter((event) => event.sequence > sequenceExclusive));
      },
      readAll() {
        return Stream.fromIterable(events);
      },
      hasEventAfter: () => Effect.succeed(false),
      readAggregateRange: () => Stream.die("unused aggregate replay"),
      getAggregateReplayStats: () => Effect.die("unused aggregate replay stats"),
    };

    let shouldFailProjection = true;
    const flakyProjectionPipeline: OrchestrationProjectionPipelineShape = {
      bootstrap: Effect.void,
      projectEvent: () => Effect.void,
      projectEventDeferred: (event) => {
        if (
          shouldFailProjection &&
          event.commandId === CommandId.make("cmd-thread-archive-sync-fail")
        ) {
          shouldFailProjection = false;
          return Effect.fail(
            new PersistenceSqlError({
              operation: "test.projection",
              detail: "projection failed",
            }),
          );
        }
        return Effect.succeed(Effect.void);
      },
    };

    const runtime = ManagedRuntime.make(
      OrchestrationEngineLive.pipe(
        Layer.provide(OrchestrationProjectionSnapshotQueryLive),
        Layer.provide(ThreadBackgroundLiveness.layer),
        Layer.provide(ThreadPlanProgress.layer),
        Layer.provide(Layer.succeed(OrchestrationProjectionPipeline, flakyProjectionPipeline)),
        Layer.provide(Layer.succeed(OrchestrationEventStore, nonTransactionalStore)),
        Layer.provide(OrchestrationCommandReceiptRepositoryLive),
        Layer.provide(RepositoryIdentityResolver.layer),
        Layer.provide(SqlitePersistenceMemory),
        Layer.provide(NodeServices.layer),
      ),
    );
    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const createdAt = now();

    await runtime.runPromise(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-sync-create"),
        projectId: asProjectId("project-sync"),
        title: "Sync Project",
        workspaceRoot: "/tmp/project-sync",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await runtime.runPromise(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-sync-create"),
        threadId: ThreadId.make("thread-sync"),
        projectId: asProjectId("project-sync"),
        title: "sync-before",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    await expect(
      runtime.runPromise(
        engine.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("cmd-thread-archive-sync-fail"),
          threadId: ThreadId.make("thread-sync"),
        }),
      ),
    ).rejects.toThrow("projection failed");

    await expect(
      runtime.runPromise(
        engine.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("cmd-thread-archive-sync-retry"),
          threadId: ThreadId.make("thread-sync"),
        }),
      ),
    ).rejects.toThrow("already archived");

    await runtime.dispose();
  });

  it("does not republish another server's turn when a local dispatch fails", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-shared-db-"));
    const databasePath = NodePath.join(directory, "state.sqlite");
    const serverA = await createOrchestrationSystem(databasePath);
    const serverB = await createOrchestrationSystem(databasePath);
    const threadId = ThreadId.make("thread-shared");
    const createdAt = now();
    const sentinelCommandId = CommandId.make("cmd-shared-rename");
    try {
      await serverA.run(
        serverA.engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("cmd-shared-project-create"),
          projectId: asProjectId("project-shared"),
          title: "Shared Project",
          workspaceRoot: "/tmp/project-shared",
          createdAt,
        }),
      );
      await serverA.run(
        serverA.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-shared-thread-create"),
          threadId,
          projectId: asProjectId("project-shared"),
          title: "shared",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      );
      await serverA.run(
        serverA.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-shared-turn-start"),
          threadId,
          message: {
            messageId: asMessageId("msg-shared"),
            role: "user",
            text: "hello",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt,
        }),
      );

      const published = await serverB.run(
        Effect.gen(function* () {
          const events = yield* serverB.engine.subscribeDomainEvents;
          // B's command model is still empty, so this fails and reconciles.
          yield* serverB.engine
            .dispatch({
              type: "thread.meta.update",
              commandId: CommandId.make("cmd-shared-stale-rename"),
              threadId,
              title: "stale",
            })
            .pipe(Effect.flip);
          yield* serverB.engine.dispatch({
            type: "thread.meta.update",
            commandId: sentinelCommandId,
            threadId,
            title: "renamed on B",
          });
          return yield* Stream.runCollect(
            Stream.takeUntil(events, (event) => event.commandId === sentinelCommandId),
          );
        }).pipe(Effect.scoped),
      );

      expect(Array.from(published).map((event) => event.type)).toEqual(["thread.meta-updated"]);
    } finally {
      await serverA.dispose();
      await serverB.dispose();
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });

  it("fails command dispatch when command invariants are violated", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;

    await expect(
      system.run(
        engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-invariant-missing-thread"),
          threadId: ThreadId.make("thread-missing"),
          message: {
            messageId: asMessageId("msg-missing"),
            role: "user",
            text: "hello",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: now(),
        }),
      ),
    ).rejects.toThrow("Thread 'thread-missing' does not exist");

    await system.dispose();
  });

  it("rejects duplicate thread creation", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-duplicate-create"),
        projectId: asProjectId("project-duplicate"),
        title: "Duplicate Project",
        workspaceRoot: "/tmp/project-duplicate",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );

    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-duplicate-1"),
        threadId: ThreadId.make("thread-duplicate"),
        projectId: asProjectId("project-duplicate"),
        title: "duplicate",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    await expect(
      system.run(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-thread-duplicate-2"),
          threadId: ThreadId.make("thread-duplicate"),
          projectId: asProjectId("project-duplicate"),
          title: "duplicate",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      ),
    ).rejects.toThrow("already exists");

    await system.dispose();
  });

  it("replays the accepted receipt for a genuine retry of the same command", async () => {
    const createdAt = now();
    const system = await createOrchestrationSystem();
    const { engine } = system;

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-retry-project-create"),
        projectId: asProjectId("project-retry"),
        title: "Retry Project",
        workspaceRoot: "/tmp/project-retry",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-retry-thread-create"),
        threadId: ThreadId.make("thread-retry"),
        projectId: asProjectId("project-retry"),
        title: "retry",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    const turnStart = {
      type: "thread.turn.start",
      commandId: CommandId.make("cmd-retry-turn-start"),
      threadId: ThreadId.make("thread-retry"),
      message: {
        messageId: asMessageId("msg-retry"),
        role: "user",
        text: "hello",
        attachments: [],
      },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "approval-required",
      createdAt,
    } as const;

    const first = await system.run(engine.dispatch(turnStart));
    const second = await system.run(engine.dispatch(turnStart));
    expect(second.sequence).toBe(first.sequence);

    const readModel = await system.readModel();
    const thread = readModel.threads.find((candidate) => candidate.id === "thread-retry");
    expect(thread?.messages.filter((message) => message.role === "user")).toHaveLength(1);

    await system.dispose();
  });

  it("rejects reusing an accepted command id for a different aggregate", async () => {
    const createdAt = now();
    const system = await createOrchestrationSystem();
    const { engine } = system;

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-conflict-project-create"),
        projectId: asProjectId("project-conflict"),
        title: "Conflict Project",
        workspaceRoot: "/tmp/project-conflict",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    for (const threadId of ["thread-conflict-a", "thread-conflict-b"]) {
      await system.run(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`cmd-${threadId}-create`),
          threadId: ThreadId.make(threadId),
          projectId: asProjectId("project-conflict"),
          title: threadId,
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      );
    }

    await system.run(
      engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-conflict-turn-start"),
        threadId: ThreadId.make("thread-conflict-a"),
        message: {
          messageId: asMessageId("msg-conflict-a"),
          role: "user",
          text: "hello",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt,
      }),
    );

    await expect(
      system.run(
        engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-conflict-turn-start"),
          threadId: ThreadId.make("thread-conflict-b"),
          message: {
            messageId: asMessageId("msg-conflict-b"),
            role: "user",
            text: "hello again",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt,
        }),
      ),
    ).rejects.toThrow("already used for thread 'thread-conflict-a'");

    const readModel = await system.readModel();
    const targetThread = readModel.threads.find(
      (candidate) => candidate.id === "thread-conflict-b",
    );
    expect(targetThread?.messages.filter((message) => message.role === "user")).toHaveLength(0);

    await system.dispose();
  });

  it("stamps the dispatching client's origin onto persisted event metadata", async () => {
    const createdAt = now();
    const system = await createOrchestrationSystem();
    const { engine } = system;

    await system.run(
      engine.dispatch(
        {
          type: "project.create",
          commandId: CommandId.make("cmd-origin-project-create"),
          projectId: asProjectId("project-origin"),
          title: "Origin Project",
          workspaceRoot: "/tmp/project-origin",
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          createdAt,
        },
        { origin: { surface: "mobile", appVersion: "1.2.3" } },
      ),
    );
    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-no-origin-project-create"),
        projectId: asProjectId("project-no-origin"),
        title: "No Origin Project",
        workspaceRoot: "/tmp/project-no-origin",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );

    const events = await system.run(
      Stream.runCollect(engine.readEvents(0)).pipe(Effect.map((chunk) => Array.from(chunk))),
    );
    const withOrigin = events.find((event) => event.commandId === "cmd-origin-project-create");
    const withoutOrigin = events.find(
      (event) => event.commandId === "cmd-no-origin-project-create",
    );

    expect(withOrigin?.metadata.origin).toEqual({ surface: "mobile", appVersion: "1.2.3" });
    expect(withoutOrigin?.metadata.origin).toBeUndefined();

    await system.dispose();
  });
});
