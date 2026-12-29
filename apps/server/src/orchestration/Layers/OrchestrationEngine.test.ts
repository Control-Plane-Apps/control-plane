// @effect-diagnostics nodeBuiltinImport:off
import { reconcileProviderSessions } from "../../serverRuntimeStartup.ts";
import * as ServerSettings from "../../serverSettings.ts";
import {
  ProviderSessionDirectory,
  type ProviderRuntimeBinding,
} from "../../provider/Services/ProviderSessionDirectory.ts";
import { ProviderService } from "../../provider/Services/ProviderService.ts";
import * as Deferred from "effect/Deferred";
import { registerDrain, serviceDrain } from "../../serviceDrain.ts";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  ClientThreadTurnStartCommand,
  ThreadTurnStartCommand,
  pulseReplyId,
  quoteReplyText,
  ApprovalRequestId,
  EnvironmentId,
  EventId,
  CheckpointRef,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MessageId,
  OrchestrationProposedPlanId,
  ProjectId,
  ThreadId,
  TurnId,
  type OrchestrationCommand,
  type OrchestrationEvent,
  ProviderInstanceId,
  ProviderDriverKind,
} from "@cp/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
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
import { PlacedManagerAuthority } from "../../mcp/toolkits/agents/placedManagerAuthority.ts";
import { RemoteAgentStore } from "../../agentMachines/RemoteAgentStore.ts";
import {
  fixtureHost,
  makePeerThread,
  makeRecord,
  MemoryRemoteAgentStore,
  peerProject,
  pressuredHost,
  roomyHost,
} from "../../agentMachines/testFixtures.ts";
import { verifiedRemoteManager } from "../../agentMachines/remoteManager.ts";
import { AgentAdmission, admissionLayer } from "../../agentMachines/admission.ts";
import { ServerEnvironment } from "../../environment/ServerEnvironment.ts";
import { ServerConfig } from "../../config.ts";

const decodeClientStart = Schema.decodeUnknownSync(ClientThreadTurnStartCommand);
const decodeStart = Schema.decodeUnknownSync(ThreadTurnStartCommand);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const host = fixtureHost();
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
    prefix: "cp-orchestration-engine-test-",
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
        Layer.provide(host.layer),
        Layer.provide(
          Layer.mock(ServerEnvironment)({
            getEnvironmentId: Effect.succeed("test-host" as never),
            getDescriptor: Effect.succeed({ label: "Test host" } as never),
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
    runWithServices: runtime.runPromise,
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

  effectIt.effect("reads the original role and estimate and refuses a launch under pressure", () =>
    Effect.gen(function* () {
      const admission = yield* AgentAdmission;
      const sql = yield* SqlClient.SqlClient;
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
      for (const id of ["direct", "restored"]) {
        expect(yield* admission.creationRole(id)).toBe("manager");
        expect(yield* admission.creationEstimate(id)).toEqual(estimate);
        expect(yield* admission.launch(id)).toBeNull();
      }
      for (const id of ["conflict", "direct-conflict"]) {
        expect(yield* admission.launch(id)).toContain("Could not verify");
      }
      yield* host.set(pressuredHost);
      expect(yield* admission.launch("direct")).toBe("Memory pressure on Test host is critical");
      yield* host.set(roomyHost);
    }).pipe(Effect.provide(makeOrchestrationLayer())),
  );

  effectIt.effect("starts an admitted first turn on the launch route's one reading", () =>
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const admission = yield* AgentAdmission;
      const projectId = asProjectId("measured-project");
      yield* engine.dispatch({
        type: "project.create",
        projectId,
        commandId: CommandId.make("measured-project"),
        title: "Workspace",
        workspaceRoot: process.cwd(),
        createdAt: now(),
      });
      const launch = (id: string, launchMeasured?: true) =>
        Effect.gen(function* () {
          yield* engine.dispatch({
            type: "thread.create",
            threadId: ThreadId.make(id),
            projectId,
            commandId: CommandId.make(`cp-agent-create:coordinator:${id}`),
            title: id,
            createdAt: now(),
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "synthetic" },
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          return yield* engine.dispatch(
            {
              type: "thread.turn.start",
              threadId: ThreadId.make(id),
              commandId: CommandId.make(`cp-agent-start:coordinator:${id}`),
              message: {
                messageId: asMessageId(`cp-agent-message:coordinator:${id}`),
                role: "user",
                text: "go",
                attachments: [],
              },
              runtimeMode: "approval-required",
              interactionMode: "default",
              createdAt: now(),
            },
            launchMeasured ? { launchMeasured } : undefined,
          );
        });
      yield* host.set(pressuredHost);
      // The ordinary first turn takes its own reading and is refused.
      const plain = yield* Effect.flip(launch("plain"));
      expect(plain._tag).toBe("AgentCapacityDeferred");
      // The admitted one already took this launch's reading: no second one.
      yield* launch("measured", true);
      // The role is still verified on the measured path.
      const sql = yield* SqlClient.SqlClient;
      const metadata = {
        remoteManager: { machineId: "home", projectId: "project", creatorThreadId: "coordinator" },
        agentExecutionRole: "worker",
      };
      yield* sql`INSERT INTO orchestration_events
        (event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json)
        VALUES ('role-conflict','thread','role-conflict',1,'thread.created',${now()},'user',
          ${encodeJson({ threadId: "role-conflict" })},${encodeJson(metadata)})`;
      expect(yield* admission.launch("role-conflict", true)).toContain("Could not verify");
      yield* host.set(roomyHost);
    }).pipe(Effect.provide(makeOrchestrationLayer())),
  );

  it("service drain refuses a turn without consuming the receipt, then admits one replay", async () => {
    const system = await createOrchestrationSystem();
    const close = registerDrain(async () => true);
    try {
      const gate = serviceDrain()!;
      const projectId = asProjectId("drain");
      const threadId = ThreadId.make("thread-drain");
      const createdAt = now();
      await system.run(
        system.engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("project-drain"),
          projectId,
          title: "Synthetic",
          workspaceRoot: "/tmp/drain",
          createdAt,
        }),
      );
      await system.run(
        system.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("thread-drain"),
          threadId,
          projectId,
          title: "Synthetic",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "fake" },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      );
      const turn = system.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("turn-drain"),
        threadId,
        message: { messageId: asMessageId("m"), role: "user", text: "synthetic", attachments: [] },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt,
      });
      expect(await gate.drain()).toBe("drained");
      await expect(system.run(turn)).rejects.toThrow(/draining/);
      expect(Option.getOrThrow(await system.readThread(threadId)).messages).toHaveLength(0);
      await gate.resume();
      const accepted = await system.run(turn);
      expect(await system.run(turn)).toEqual(accepted);
      expect(Option.getOrThrow(await system.readThread(threadId)).messages).toHaveLength(1);
      // No reactor is attached, so the committed turn is still outstanding.
      expect(await gate.drain()).toBe("blocked");
    } finally {
      close();
      await system.dispose();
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
        NodePath.join(NodeOS.tmpdir(), "cp-async-questions-"),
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
          getActiveThreadTitles: () => Effect.die("unused"),
          getActiveThreadShells: () => Effect.die("unused"),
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
          getProjectRepositories: () => Effect.succeed([]),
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
        // Its manager's Stop relies on these refusals too: it does not read the thread list first.
        yield* create("pinned-worker", ThreadId.make("coordinator"));
        yield* engine.dispatch({
          type: "thread.pin",
          commandId: CommandId.make("orphan-pin-worker"),
          threadId: ThreadId.make("pinned-worker"),
        });
        const managed = { ...linked, oneOffOnly: true };
        for (const [id, guard] of [
          ["archived-worker", linked],
          ["worker", { ...linked, createdAt: "2000-01-01T00:00:00.000Z" }],
          ["pinned-worker", managed],
          ["coordinator", managed],
          ["archived-worker", managed],
          ["worker", { ...managed, createdAt: "2000-01-01T00:00:00.000Z" }],
          ["worker", { ...managed, projectId: ProjectId.make("another-project") }],
          ["never-created", managed],
        ] as const)
          for (const type of ["thread.turn.interrupt", "thread.session.stop"] as const) {
            const command = {
              type,
              commandId: CommandId.make(
                ["cp-remote", type, id, guard.oneOffOnly, guard.createdAt, guard.projectId].join(
                  ":",
                ),
              ),
              threadId: ThreadId.make(id),
              createdAt,
              agentLifecycle: guard,
            };
            expect(yield* engine.dispatch(command).pipe(Effect.flip)).toMatchObject({
              _tag: "OrchestrationCommandInvariantError",
              detail:
                id === "never-created"
                  ? expect.stringContaining("does not exist")
                  : "The agent or its management authority changed before dispatch.",
            });
            // It is on record, which is how the linked home learns that it was refused.
            expect(yield* engine.dispatch(command).pipe(Effect.flip)).toMatchObject({
              _tag: "OrchestrationCommandPreviouslyRejectedError",
            });
          }
      }).pipe(Effect.provide(makeOrchestrationLayer())),
  );

  it("deduplicates a repeated send, also after reopening the destination", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "decision-receipt-"));
    const db = NodePath.join(dir, "state.sqlite");
    let system = await createOrchestrationSystem(db);
    try {
      const projectId = asProjectId("retry");
      const threadId = ThreadId.make("thread-retry");
      const createdAt = now();
      await system.run(
        system.engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("project-retry"),
          projectId,
          title: "Synthetic",
          workspaceRoot: "/tmp/retry",
          createdAt,
        }),
      );
      await system.run(
        system.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("thread-retry"),
          threadId,
          projectId,
          title: "Synthetic",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "fake" },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      );
      const turn: OrchestrationCommand = {
        type: "thread.turn.start",
        commandId: CommandId.make("cp-remote-send:thread-retry:decision"),
        threadId,
        message: {
          messageId: asMessageId("cp-remote-send:thread-retry:decision"),
          source: {
            kind: "agent",
            threadId: ThreadId.make("coordinator"),
            threadTitle: "Coordinator",
          },
          role: "user",
          text: "synthetic",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt,
      };
      const accepted = await system.run(system.engine.dispatch(turn));
      await system.dispose();
      system = await createOrchestrationSystem(db);
      expect(await system.run(system.engine.dispatch(turn))).toEqual(accepted);
      expect(Option.getOrThrow(await system.readThread(threadId)).messages).toHaveLength(1);

      // A client whose connection drops mid-send repeats the user's own message,
      // possibly while the first copy is still being handled.
      const typed: OrchestrationCommand = {
        ...turn,
        commandId: CommandId.make("typed"),
        message: { messageId: asMessageId("typed"), role: "user", text: "typed", attachments: [] },
      };
      const [first, repeat] = await Promise.all([
        system.run(system.engine.dispatch(typed)),
        system.run(system.engine.dispatch(typed)),
      ]);
      expect(repeat).toEqual(first);
      await system.dispose();
      system = await createOrchestrationSystem(db);
      expect(await system.run(system.engine.dispatch(typed))).toEqual(first);
      expect(
        Option.getOrThrow(await system.readThread(threadId)).messages.map(({ id }) => id),
      ).toEqual([turn.message.messageId, "typed"]);
    } finally {
      await system.dispose();
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it.each([
    "authorized",
    "intervening stop",
    "interrupted ancestor",
    "missing attempt",
    "missing proof",
    "wrong incarnation",
    "unrelated turn",
    "ambiguous start",
    "accepted steer",
    "rebuild accepted steer",
    "legacy rebuild accepted steer",
    "accepted steer then Stop",
    "legacy accepted steer",
    "legacy accepted steer then Stop",
    "pending steer",
    "wrong steer request",
    "wrong steer turn",
    "newer pending steer",
  ] as const)("committed Stop across SQLite restarts: %s", async (scenario) => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "restart-stop-"));
    const db = NodePath.join(dir, "state.sqlite");
    let system = await createOrchestrationSystem(db);
    try {
      const projectId = asProjectId("restart");
      const threadId = ThreadId.make("restart");
      const createdAt = now();
      const instance = ProviderInstanceId.make("codex");
      await system.run(
        system.engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("project-retry"),
          projectId,
          title: "Synthetic",
          workspaceRoot: "/tmp/retry",
          createdAt,
        }),
      );
      await system.run(
        system.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("thread-retry"),
          threadId,
          projectId,
          title: "Synthetic",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "fake" },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      );
      const session = (name: string, activeTurnId: TurnId | null) =>
        system.run(
          system.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make(name),
            threadId,
            createdAt,
            session: {
              threadId,
              status: activeTurnId ? "running" : "stopped",
              activeTurnId,
              providerName: "codex",
              providerInstanceId: instance,
              runtimeMode: "approval-required",
              lastError: null,
              updatedAt: createdAt,
            },
          }),
        );
      const start = async (id: string) => {
        await system.run(
          system.engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make("start-" + id),
            threadId,
            createdAt,
            message: {
              role: "user",
              messageId: asMessageId(id),
              text: "Run " + id,
              attachments: [],
            },
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            runtimeMode: "approval-required",
          }),
        );
        await session(id, asTurnId(id));
      };
      await start("first");
      const stop = await system.run(
        system.engine.dispatch({
          type: "thread.session.stop",
          commandId: CommandId.make("stop"),
          threadId,
          createdAt,
        }),
      );
      await system.dispose();
      system = await createOrchestrationSystem(db);
      const snapshot = await system.runWithServices(
        Effect.flatMap(ProjectionSnapshotQuery, (q) => q.getCommandReadModel()),
      );
      expect(snapshot.snapshotSequence).toBeGreaterThanOrEqual(stop.sequence);
      expect(snapshot.threads[0]?.session?.status).toBe("running");
      const sends: string[] = [];
      const preparations: string[] = [];
      const recover = (id: string) =>
        system.runWithServices(
          Effect.scoped(
            Effect.gen(function* () {
              const cleared = yield* Deferred.make<void>();
              let binding: ProviderRuntimeBinding = {
                threadId,
                provider: ProviderDriverKind.make("codex"),
                providerInstanceId: instance,
                status: "running",
                resumeCursor: { threadId },
                runtimePayload: { activeTurnId: id },
              };
              yield* reconcileProviderSessions.pipe(
                Effect.provide(
                  Layer.mergeAll(
                    ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
                    Layer.mock(ProviderSessionDirectory)({
                      listBindings: () => Effect.succeed([]),
                      getBinding: () => Effect.sync(() => Option.some(binding)),
                      upsert: (next) =>
                        Effect.gen(function* () {
                          binding = next;
                          if (next.status === "starting" && !sends.includes(id))
                            preparations.push(id);
                          if (sends.includes(id)) yield* Deferred.succeed(cleared, undefined);
                        }),
                    }),
                    Layer.mock(ProviderService)({
                      listSessions: () => Effect.succeed([]),
                      getCapabilities: () =>
                        Effect.succeed({
                          sessionModelSwitch: "in-session" as const,
                          promptlessTurnContinuation: true,
                        }),
                      sendTurn: () =>
                        Effect.sync(() => {
                          sends.push(id);
                          return { threadId, turnId: asTurnId("resumed-" + id) };
                        }),
                    }),
                  ),
                ),
              );
              if (preparations.includes(id)) yield* Deferred.await(cleared);
            }),
          ),
        );
      await recover("first");
      expect(sends).toEqual([]);
      expect(preparations).toEqual([]);
      const settled = Option.getOrThrow(await system.readThread(threadId));
      expect(settled.session?.status).toBe("stopped");
      expect(settled.session?.activeTurnId).toBeNull();
      expect(settled.latestTurn?.state).toBe("interrupted");
      await start("second");
      await recover("second");
      expect(sends).toEqual(["second"]);
      if (scenario === "unrelated turn") await start("other");
      if (scenario === "interrupted ancestor")
        await system.run(
          system.engine.dispatch({
            type: "thread.turn.interrupt",
            commandId: CommandId.make("interrupt-second"),
            threadId,
            turnId: asTurnId("second"),
            createdAt,
          }),
        );
      await session("continued", asTurnId("resumed-second"));
      if (scenario.includes("steer")) {
        const steer = (id: string) =>
          system.run(
            system.engine.dispatch({
              type: "thread.turn.start",
              commandId: CommandId.make("start-" + id),
              threadId,
              createdAt,
              message: {
                role: "user",
                messageId: asMessageId(id),
                text: "Clarify " + id,
                attachments: [],
              },
              interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
              runtimeMode: "approval-required",
            }),
          );
        await steer("steer");
        if (scenario !== "pending steer")
          await system.run(
            system.engine.dispatch({
              type: "thread.activity.append",
              commandId: CommandId.make("server:user-steer:receipt"),
              threadId,
              createdAt,
              activity: {
                id: EventId.make("ack"),
                kind: "provider.user-steer.accepted",
                tone: "info",
                summary: "User message delivered to the active turn",
                createdAt,
                turnId: asTurnId(scenario === "wrong steer turn" ? "second" : "resumed-second"),
                payload: { requestId: scenario === "wrong steer request" ? "other" : "steer" },
              },
            }),
          );
        if (scenario === "newer pending steer") await steer("newer");
        // Only a steer that may have reached the provider blocks the turn.
        await system.run(
          Effect.flatMap(
            SqlClient.SqlClient,
            (sql) => sql`UPDATE waiting_turn_starts SET handed_over_at=${createdAt}`,
          ),
        );
      }
      if (scenario === "intervening stop" || scenario.endsWith("then Stop"))
        await system.run(
          system.engine.dispatch({
            type: "thread.session.stop",
            commandId: CommandId.make("stop-again"),
            threadId,
            createdAt,
          }),
        );
      await system.run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          expect(
            yield* sql`SELECT pending_message_id FROM projection_turns
          WHERE thread_id=${threadId} AND turn_id='resumed-second'`,
          ).toEqual([{ pending_message_id: null }]);
          if (scenario.includes("accepted steer")) {
            expect(
              yield* sql`SELECT 1 FROM projection_turns WHERE thread_id=${threadId}
              AND turn_id IS NULL AND state='pending'`,
            ).toEqual([]);
            // Simulate an already projected receipt from a version that did not consume it.
            if (scenario.startsWith("legacy"))
              yield* sql`INSERT INTO projection_turns
              (thread_id,pending_message_id,state,requested_at,checkpoint_files_json)
              VALUES (${threadId},'steer','pending',${createdAt},'[]')`;
          }
          if (scenario === "missing attempt") yield* sql`DELETE FROM provider_restart_attempts`;
          if (scenario === "missing proof") yield* sql`DELETE FROM provider_restart_lineage`;
          if (scenario === "wrong incarnation")
            yield* sql`UPDATE provider_restart_lineage SET thread_created_at='other'`;
          if (scenario === "ambiguous start")
            yield* sql`INSERT INTO orchestration_events
            (event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json)
            SELECT 'duplicate',aggregate_kind,stream_id,999,event_type,occurred_at,actor_kind,payload_json,metadata_json
            FROM orchestration_events WHERE command_id='start-second' AND event_type='thread.turn-start-requested'`;
        }),
      );
      await system.dispose();
      system = await createOrchestrationSystem(db);
      await recover("resumed-second");
      const expected =
        scenario === "authorized" || scenario.endsWith("accepted steer")
          ? ["second", "resumed-second"]
          : ["second"];
      expect(sends).toEqual(expected);
      expect(preparations).toEqual(expected);
      if (!scenario.includes("rebuild")) await recover("resumed-second");
      expect(sends).toEqual(expected);
      if (scenario.includes("steer")) {
        const accepted = scenario.includes("accepted steer");
        const pending = await system.run(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* sql`SELECT pending_message_id FROM projection_turns
            WHERE thread_id=${threadId} AND turn_id IS NULL AND state='pending'`;
          }),
        );
        expect(pending).toEqual([]);
        const current = Option.getOrThrow(await system.readThread(threadId));
        if (scenario.endsWith("then Stop")) expect(current.session?.status).toBe("stopped");
        // Not continued, so it is ended: no provider runs that turn any more.
        if (!accepted)
          expect(current.session).toMatchObject({ status: "error", activeTurnId: null });
        expect(current.messages.filter((m) => m.id === "steer")).toHaveLength(1);
        // Rebuild only turns. The sessions projector already points at the
        // continuation, not the turn that received the historical steer.
        if (scenario.includes("rebuild")) {
          await session("continued-again", asTurnId("resumed-resumed-second"));
        }
        await system.run(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`DELETE FROM projection_turns`;
            yield* sql`DELETE FROM projection_state WHERE projector='projection.thread-turns'`;
          }),
        );
        await system.dispose();
        system = await createOrchestrationSystem(db);
        await system.run(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            expect(
              yield* sql`SELECT pending_message_id FROM projection_turns
            WHERE thread_id=${threadId} AND turn_id='resumed-second'`,
            ).toEqual([{ pending_message_id: null }]);
            if (scenario.includes("rebuild")) {
              expect(
                yield* sql`SELECT pending_message_id FROM projection_turns
              WHERE thread_id=${threadId} AND turn_id='resumed-resumed-second'`,
              ).toEqual([{ pending_message_id: null }]);
            }
            expect(
              yield* sql`SELECT pending_message_id FROM projection_turns
            WHERE thread_id=${threadId} AND turn_id IS NULL AND state='pending'`,
            ).toEqual(pending);
          }),
        );
        expect(sends).toEqual(expected);
      }
    } finally {
      await system.dispose();
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  effectIt.effect("rejects restart preparation when Stop commits after the snapshot", () =>
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project-restart-race");
      const threadId = ThreadId.make("thread-restart-race");

      const createdAt = now();

      yield* engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-restart-race-project-create"),
        projectId,
        title: "Project",
        workspaceRoot: "/tmp/project-restart-race",
        createdAt,
      });
      yield* engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-restart-race-thread-create"),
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
        commandId: CommandId.make("cmd-restart-race-session-set"),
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

      let snapshotSequence = yield* engine.latestSequence;
      let writes = 0;
      const prepare = (id: string, status: "starting" | "stopped" = "starting") =>
        engine.dispatch(
          {
            type: "thread.session.set",
            commandId: CommandId.make(id),
            threadId,
            createdAt,
            session: {
              threadId,
              status,
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: createdAt,
            },
          },
          {
            restartPreparation: {
              snapshotSequence,
              status: "running",
              activeTurnId: null,
              updatedAt: createdAt,
              createdAt,
              persist: Effect.sync(() => {
                writes++;
              }),
            },
          },
        );
      yield* prepare("initial-start");
      expect(writes).toBe(1);
      yield* engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("running-again"),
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
      snapshotSequence = yield* engine.latestSequence;
      yield* engine.dispatch({
        type: "thread.session.stop",
        commandId: CommandId.make("request-stop"),
        threadId,
        createdAt,
      });
      const requested = yield* engine.latestSequence;
      yield* prepare("after-stop-request");
      expect(writes).toBe(1);
      expect(yield* engine.latestSequence).toBe(requested);
      snapshotSequence = requested;
      // A new session can reuse the same status and timestamp. The event
      // fence must still prevent settlement using the earlier Stop.
      yield* engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("newer-session"),
        threadId,
        createdAt,
        session: {
          threadId,
          status: "running",
          activeTurnId: null,
          providerName: "codex",
          runtimeMode: "full-access",
          lastError: null,
          updatedAt: createdAt,
        },
      });
      const newer = yield* engine.latestSequence;
      yield* prepare("stale-settlement", "stopped");
      expect(writes).toBe(1);
      expect(yield* engine.latestSequence).toBe(newer);
      yield* engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("new-stop"),
        threadId,
        createdAt,
        session: {
          threadId,
          status: "stopped",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
      });
      const stopped = yield* engine.latestSequence;
      yield* prepare("stale-start");
      expect(writes).toBe(1);
      expect(yield* engine.latestSequence).toBe(stopped);
      expect(
        (yield* sql`SELECT status FROM projection_thread_sessions WHERE thread_id=${threadId}`)[0]
          ?.status,
      ).toBe("stopped");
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
        branch: "cp/generated-branch-name",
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
    expect(snapshot.threads[0]?.branch).toBe("cp/generated-branch-name");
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
      prefix: "cp-orchestration-engine-test-",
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
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cp-shared-db-"));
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

  it("binds a wire clarification to the original coordinator publication and replays only its receipt", async () => {
    const system = await createOrchestrationSystem();
    const dispatch = (command: OrchestrationCommand) => system.run(system.engine.dispatch(command));
    const createdAt = now();
    const projectId = asProjectId("pulse-project");
    const threadId = ThreadId.make("pulse-owner/".repeat(20));
    const other = ThreadId.make("other-thread");
    try {
      await dispatch({
        type: "project.create",
        commandId: CommandId.make("pulse-project"),
        projectId,
        title: "Updates",
        workspaceRoot: "/tmp/pulse-project",
        createdAt,
      });
      for (const id of [threadId, other])
        await dispatch({
          type: "thread.create",
          threadId: id,
          projectId,
          commandId: CommandId.make("create-" + id),
          title: "Updates",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt,
        });
      await dispatch({
        type: "project.meta.update",
        commandId: CommandId.make("pulse-owner-set"),
        projectId,
        assistant: { coordinatorThreadId: threadId },
      });
      const item = {
        id: "agent:pulse",
        statusId: "agent:pulse",
        projectId,
        kind: "progress",
        text: "Checking the release.",
        updatedAt: createdAt,
      };
      const prior = { revision: 1, updatedAt: createdAt, items: [item], decisions: [] };
      await dispatch({
        type: "thread.quiet.publish",
        threadId,
        createdAt,
        commandId: CommandId.make("pulse-publish"),
        quietThread: {
          ...prior,
          revision: 2,
          items: [{ ...item, text: "Checks passed." }],
          history: [prior],
          activity: [],
          alertIds: [],
          readRevision: 0,
          activeCount: 0,
        },
      });
      const text = quoteReplyText(
        {
          messageId: pulseReplyId(1, createdAt, threadId),
          label: "coordinator update 1 (clarification only, no approval or replay)",
          text: item.text,
        },
        "yes 1",
      );
      const wire = {
        type: "thread.turn.start",
        threadId,
        createdAt,
        commandId: "pulse-send",
        runtimeMode: "approval-required",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        message: { role: "user", messageId: "pulse-question", text, attachments: [] },
      };
      const send = (input: unknown) => dispatch(decodeStart(decodeClientStart(input)));
      await expect(send({ ...wire, threadId: other, commandId: "wrong-target" })).rejects.toThrow(
        /update is no longer available/,
      );
      const receipt = await send(wire);
      expect(await send(wire)).toEqual(receipt);
      await expect(send({ ...wire, commandId: "second-turn" })).rejects.toThrow(
        /already been submitted/,
      );
      const owner = Option.getOrThrow(await system.readThread(threadId));
      expect(owner.messages.filter((m) => m.role === "user").map((m) => m.text)).toEqual([text]);
      expect(owner.quietThread?.revision).toBe(2);
      expect(owner.messages.filter((m) => m.role === "assistant").map((m) => m.text)).toEqual([]);
      await expect(
        send({
          ...wire,
          commandId: "replay-as-approval",
          message: { ...wire.message, text: "yes 1" },
        }),
      ).rejects.toThrow(/already been submitted/);
      const events = await system.run(
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) =>
            sql<{ event_type: string }>`SELECT event_type FROM orchestration_events
          WHERE stream_id=${threadId} AND command_id='pulse-send' ORDER BY sequence`,
        ),
      );
      expect(events.map((row) => row.event_type)).toEqual(["thread.message-sent"]);
      expect(owner.latestTurn).toBeNull();
    } finally {
      await system.dispose();
    }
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

  it("enforces approval settle-blocking, proposed-plan validation across archive/unarchive, and SQLite projection fidelity with lean command read model", async () => {
    const createdAt = now();
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const projectId = asProjectId("project-lean-invariants");
    const threadId = ThreadId.make("thread-lean-invariants");
    const planId = OrchestrationProposedPlanId.make("plan-lean-1");
    const fullPlanMarkdown = ("# Implementation Plan\n\n" + "- Step details\n".repeat(200)).trim();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-lean-project"),
        projectId,
        title: "Lean Project",
        workspaceRoot: "/tmp/project-lean",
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
        commandId: CommandId.make("cmd-lean-thread"),
        threadId,
        projectId,
        title: "Lean Thread",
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

    // 1. Open approval request blocks thread.settle; resolving unblocks it.
    await system.run(
      engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("cmd-lean-approval-open"),
        threadId,
        activity: {
          id: EventId.make("act-approval-open"),
          tone: "approval",
          kind: "approval.requested",
          summary: "Run shell command",
          payload: { requestId: ApprovalRequestId.make("req-lean-1"), command: "rm -rf /tmp/x" },
          turnId: TurnId.make("turn-lean-1"),
          createdAt,
        },
        createdAt,
      }),
    );
    await expect(
      system.run(
        engine.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("cmd-lean-settle-blocked"),
          threadId,
        }),
      ),
    ).rejects.toThrow();

    await system.run(
      engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("cmd-lean-approval-resolved"),
        threadId,
        activity: {
          id: EventId.make("act-approval-resolved"),
          tone: "info",
          kind: "approval.resolved",
          summary: "Approved",
          payload: { requestId: ApprovalRequestId.make("req-lean-1"), decision: "accept" },
          turnId: TurnId.make("turn-lean-1"),
          createdAt,
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("cmd-lean-settle-ok"),
        threadId,
      }),
    );

    // 2. Large assistant stream, raw tool activity, checkpoint with files, and proposed plan.
    await system.run(
      engine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make("cmd-lean-assistant-delta"),
        threadId,
        messageId: asMessageId("msg-lean-assistant"),
        delta: "Full assistant response text preserved in SQLite.",
        turnId: TurnId.make("turn-lean-1"),
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make("cmd-lean-assistant-complete"),
        threadId,
        messageId: asMessageId("msg-lean-assistant"),
        turnId: TurnId.make("turn-lean-1"),
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("cmd-lean-tool-activity"),
        threadId,
        activity: {
          id: EventId.make("act-tool-1"),
          tone: "tool",
          kind: "tool.completed",
          summary: "Ran tests",
          payload: { stdout: "all green" },
          turnId: TurnId.make("turn-lean-1"),
          createdAt,
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-lean-checkpoint"),
        threadId,
        turnId: TurnId.make("turn-lean-1"),
        completedAt: createdAt,
        checkpointRef: CheckpointRef.make("refs/t3/checkpoints/thread-lean-invariants/turn/1"),
        status: "ready",
        files: [{ path: "src/app.ts", kind: "modified", additions: 12, deletions: 3 }],
        checkpointTurnCount: 1,
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.proposed-plan.upsert",
        commandId: CommandId.make("cmd-lean-plan-upsert"),
        threadId,
        proposedPlan: {
          id: planId,
          turnId: TurnId.make("turn-lean-1"),
          planMarkdown: fullPlanMarkdown,
          implementedAt: null,
          implementationThreadId: null,
          createdAt,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );

    // 3. Archive -> unarchive still preserves proposedPlan id so implementing the plan succeeds.
    await system.run(
      engine.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("cmd-lean-archive"),
        threadId,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("cmd-lean-unarchive"),
        threadId,
      }),
    );
    await expect(
      system.run(
        engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-lean-bad-plan"),
          threadId,
          message: {
            messageId: asMessageId("msg-lean-bad-plan"),
            role: "user",
            text: "Implement missing plan",
            attachments: [],
          },
          sourceProposedPlan: {
            threadId,
            planId: OrchestrationProposedPlanId.make("plan-does-not-exist"),
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt,
        }),
      ),
    ).rejects.toThrow();

    await system.run(
      engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-lean-good-plan"),
        threadId,
        message: {
          messageId: asMessageId("msg-lean-good-plan"),
          role: "user",
          text: "Implement plan",
          attachments: [],
        },
        sourceProposedPlan: {
          threadId,
          planId,
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt,
      }),
    );

    // 4. SQLite read model (UI snapshot) still retains full data untouched.
    const fullSnapshot = await system.readModel();
    const thread = fullSnapshot.threads.find((t) => t.id === threadId);
    expect(thread?.messages.find((m) => m.id === "msg-lean-assistant")?.text).toBe(
      "Full assistant response text preserved in SQLite.",
    );
    expect(thread?.activities.some((a) => a.id === "act-tool-1")).toBe(true);
    expect(thread?.checkpoints[0]?.files).toEqual([
      { path: "src/app.ts", kind: "modified", additions: 12, deletions: 3 },
    ]);
    expect(thread?.proposedPlans[0]?.planMarkdown).toBe(fullPlanMarkdown);

    await system.dispose();
  });
});
