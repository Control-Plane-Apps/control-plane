import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationAgentMessageSource,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { RemoteAgentStore } from "../../agentMachines/RemoteAgentStore.ts";
import { makeRecord, MemoryRemoteAgentStore } from "../../agentMachines/testFixtures.ts";
import { AgentAdmission } from "../../agentMachines/admission.ts";
import { ServerConfig } from "../../config.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import * as ThreadBackgroundLiveness from "../ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../ThreadPlanProgress.ts";
import { OrchestrationEngineLive } from "./OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";

const engineLayer = it.layer(
  OrchestrationEngineLive.pipe(
    Layer.provide(
      Layer.mock(AgentAdmission)({
        refill: { notify: Effect.void, retry: (attempt) => attempt },
        reserve: () => Effect.succeed(() => Effect.succeed(null)),
        reconcile: () => Effect.succeed(false),
      }),
    ),
    Layer.provideMerge(OrchestrationProjectionSnapshotQueryLive),
    Layer.provideMerge(MemoryRemoteAgentStore),
    Layer.provide(ThreadBackgroundLiveness.layer),
    Layer.provide(ThreadPlanProgress.layer),
    Layer.provideMerge(OrchestrationProjectionPipelineLive),
    Layer.provide(OrchestrationEventStoreLive),
    Layer.provide(OrchestrationCommandReceiptRepositoryLive),
    Layer.provide(RepositoryIdentityResolver.layer),
    Layer.provideMerge(SqlitePersistenceMemory),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-projection-snapshot-agents-" }),
    ),
    Layer.provideMerge(NodeServices.layer),
  ),
);

const createdAt = "2026-01-01T00:00:00.000Z";
const PROJECT = ProjectId.make("project-agents");
const COORDINATOR = ThreadId.make("thread-agents-coordinator");
const AGENT = ThreadId.make("thread-agents-agent");
const REQUEST = MessageId.make("message-agents-request");

let commandCount = 0;
const nextCommandId = (label: string) => CommandId.make(`cmd-agents-${label}-${++commandCount}`);

const createThread = (threadId: ThreadId, title: string, projectId = PROJECT) =>
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngineService;
    yield* engine.dispatch({
      type: "thread.create",
      commandId: nextCommandId("create"),
      threadId,
      projectId,
      title,
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdAt,
    });
  });

/** Sends a message and lets a session adopt it as a finished turn. */
const runTurn = (input: {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly turnId: TurnId;
  readonly source?: OrchestrationAgentMessageSource;
}) =>
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngineService;
    yield* engine.dispatch({
      type: "thread.turn.start",
      commandId: nextCommandId("turn"),
      threadId: input.threadId,
      message: {
        messageId: input.messageId,
        role: "user",
        text: "Compare the options",
        attachments: [],
        ...(input.source !== undefined ? { source: input.source } : {}),
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      createdAt,
    });
    const session = (status: "running" | "ready", activeTurnId: TurnId | null) => ({
      threadId: input.threadId,
      status,
      providerName: "codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      runtimeMode: "full-access" as const,
      activeTurnId,
      lastError: null,
      updatedAt: createdAt,
    });
    yield* engine.dispatch({
      type: "thread.session.set",
      commandId: nextCommandId("running"),
      threadId: input.threadId,
      session: session("running", input.turnId),
      createdAt,
    });
    const finalMessageId = MessageId.make(`final-${input.turnId}`);
    yield* engine.dispatch({
      type: "thread.message.assistant.delta",
      commandId: nextCommandId("delta"),
      threadId: input.threadId,
      turnId: input.turnId,
      messageId: finalMessageId,
      delta: "## Summary\n\n**The report is ready.**",
      createdAt,
    });
    yield* engine.dispatch({
      type: "thread.message.assistant.complete",
      commandId: nextCommandId("final"),
      threadId: input.threadId,
      turnId: input.turnId,
      messageId: finalMessageId,
      createdAt,
    });
    yield* engine.dispatch({
      type: "thread.session.set",
      commandId: nextCommandId("ready"),
      threadId: input.threadId,
      session: session("ready", null),
      createdAt,
    });
  });

engineLayer("ProjectionSnapshotQuery agent requests", (it) => {
  it.effect("projects retained workers on their home shell without a Status item", () =>
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const snapshots = yield* ProjectionSnapshotQuery;
      const store = yield* RemoteAgentStore;
      const projectId = ProjectId.make("project-with-workers");
      const coordinator = ThreadId.make("worker-coordinator");
      yield* engine.dispatch({
        type: "project.create",
        commandId: nextCommandId("project"),
        projectId,
        title: "Workers",
        workspaceRoot: "/tmp/project-with-workers",
        createdAt,
      });
      yield* createThread(coordinator, "Workers", projectId);
      yield* engine.dispatch({
        type: "project.meta.update",
        commandId: nextCommandId("marker"),
        projectId,
        assistant: { coordinatorThreadId: coordinator },
      });
      const record = makeRecord({ homeProjectId: projectId, creatorThreadId: coordinator });
      yield* store.put(record);
      yield* store.put(makeRecord({ homeProjectId: "another-project", threadId: "other" }));
      const expected = [
        {
          threadId: ThreadId.make(record.threadId),
          machineId: EnvironmentId.make(record.machineId),
          machineLabel: record.machineLabel,
          title: record.title,
          phase: record.lastPhase,
          state: record.state,
          createdAt: record.createdAt,
          lastActivityAt: null,
          endedAt: null,
          createdByThreadId: coordinator,
        },
      ];
      const initial = (yield* snapshots.getShellSnapshot()).projects.find(
        (p) => p.id === projectId,
      );
      assert.deepEqual(initial?.remoteAgents, expected);
      const refresh = Option.getOrThrow(yield* snapshots.getProjectShellById(projectId));
      assert.deepEqual(refresh.remoteAgents, expected);
      yield* store.remove(record.threadId);
      const removed = yield* snapshots.getProjectShells([projectId]);
      assert.isUndefined(removed[0]?.remoteAgents);
    }),
  );

  it.effect("carries the creating manager on every thread shell path", () =>
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const snapshots = yield* ProjectionSnapshotQuery;
      const projectId = ProjectId.make("project-created-by");
      const coordinator = ThreadId.make("created-by-coordinator");
      const manager = ThreadId.make("created-by-manager");
      const worker = ThreadId.make("created-by-worker");
      yield* engine.dispatch({
        type: "project.create",
        commandId: nextCommandId("project"),
        projectId,
        title: "Created by",
        workspaceRoot: "/tmp/project-created-by",
        createdAt,
      });
      yield* createThread(coordinator, "Created by", projectId);
      yield* engine.dispatch({
        type: "project.meta.update",
        commandId: nextCommandId("marker"),
        projectId,
        assistant: { coordinatorThreadId: coordinator },
      });
      yield* createThread(manager, "Manager", projectId);
      yield* engine.dispatch({
        type: "thread.create",
        commandId: nextCommandId("create"),
        threadId: worker,
        projectId,
        title: "Worker",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdAt,
        createdByThreadId: manager,
      });

      const shells = (yield* snapshots.getShellSnapshot()).threads;
      assert.strictEqual(shells.find((t) => t.id === worker)?.createdByThreadId, manager);
      // A thread nobody created omits the field, so older clients see no change.
      assert.notProperty(
        shells.find((t) => t.id === manager),
        "createdByThreadId",
      );
      const single = Option.getOrThrow(yield* snapshots.getThreadShellById(worker));
      assert.strictEqual(single.createdByThreadId, manager);

      yield* engine.dispatch({
        type: "thread.archive",
        commandId: nextCommandId("archive"),
        threadId: worker,
      });
      const archived = (yield* snapshots.getArchivedShellSnapshot()).threads;
      assert.strictEqual(archived.find((t) => t.id === worker)?.createdByThreadId, manager);
    }),
  );

  it.effect("exposes a manager's request on the turn it started", () =>
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const snapshots = yield* ProjectionSnapshotQuery;

      yield* engine.dispatch({
        type: "project.create",
        commandId: nextCommandId("project"),
        projectId: PROJECT,
        title: "Personal",
        workspaceRoot: "/tmp/project-agents",
        createdAt,
      });
      yield* createThread(COORDINATOR, "Personal");
      yield* createThread(AGENT, "Compare");
      yield* engine.dispatch({
        type: "project.meta.update",
        commandId: nextCommandId("marker"),
        projectId: PROJECT,
        assistant: { coordinatorThreadId: COORDINATOR },
      });

      const source = {
        kind: "agent",
        threadId: COORDINATOR,
        threadTitle: "Personal",
        replyTo: COORDINATOR,
      } as const;
      yield* runTurn({
        threadId: AGENT,
        messageId: REQUEST,
        turnId: TurnId.make("turn-agents-request"),
        source,
      });
      yield* runTurn({
        threadId: COORDINATOR,
        messageId: MessageId.make("message-agents-user"),
        turnId: TurnId.make("turn-agents-user"),
      });

      const agentShell = Option.getOrThrow(yield* snapshots.getThreadShellById(AGENT));
      assert.strictEqual(agentShell.latestTurn?.state, "completed");
      assert.strictEqual(agentShell.latestTurn?.replyTo, COORDINATOR);
      const coordinatorShell = Option.getOrThrow(yield* snapshots.getThreadShellById(COORDINATOR));
      assert.notProperty(agentShell, "noticePreview");
      assert.deepEqual(coordinatorShell.noticePreview, {
        turnId: TurnId.make("turn-agents-user"),
        kind: "completion",
        text: "The report is ready.",
      });
      assert.isNotNull(coordinatorShell.latestTurn);
      assert.notProperty(coordinatorShell.latestTurn, "replyTo");

      const shell = yield* snapshots.getShellSnapshot();
      assert.deepEqual(
        shell.threads.find((thread) => thread.id === COORDINATOR)?.noticePreview,
        coordinatorShell.noticePreview,
      );
      assert.notProperty(
        shell.threads.find((thread) => thread.id === AGENT),
        "noticePreview",
      );
      const latestTurnOf = (threadId: ThreadId) =>
        shell.threads.find((thread) => thread.id === threadId)?.latestTurn;
      assert.strictEqual(latestTurnOf(AGENT)?.replyTo, COORDINATOR);
      assert.isDefined(latestTurnOf(COORDINATOR));
      assert.notProperty(latestTurnOf(COORDINATOR), "replyTo");

      const detail = Option.getOrThrow(yield* snapshots.getThreadDetailSnapshot(AGENT));
      const request = detail.thread.messages.find((message) => message.id === REQUEST);
      assert.deepStrictEqual(request?.source, source);

      const readModel = yield* snapshots.getCommandReadModel();
      const commandTurnOf = (threadId: ThreadId) =>
        readModel.threads.find((thread) => thread.id === threadId)?.latestTurn;
      assert.strictEqual(commandTurnOf(AGENT)?.replyTo, COORDINATOR);
      assert.notProperty(commandTurnOf(COORDINATOR), "replyTo");

      yield* engine.dispatch({
        type: "thread.archive",
        commandId: nextCommandId("archive"),
        threadId: AGENT,
      });
      const archived = yield* snapshots.getArchivedShellSnapshot();
      const archivedAgent = archived.threads.find((thread) => thread.id === AGENT);
      assert.strictEqual(archivedAgent?.latestTurn?.replyTo, COORDINATOR);
    }),
  );

  it.effect("projects only open requests from the notice turn, with approval taking priority", () =>
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const snapshots = yield* ProjectionSnapshotQuery;
      const projectId = ProjectId.make("question-project");
      const threadId = ThreadId.make("question-coordinator");
      const turnId = TurnId.make("question-turn");
      yield* engine.dispatch({
        type: "project.create",
        commandId: nextCommandId("project"),
        projectId,
        title: "Project",
        workspaceRoot: "/tmp/project-questions",
        createdAt,
      });
      yield* createThread(threadId, "Renamed coordinator", projectId);
      yield* engine.dispatch({
        type: "project.meta.update",
        commandId: nextCommandId("coordinator"),
        projectId,
        assistant: { coordinatorThreadId: threadId },
      });
      yield* runTurn({ threadId, messageId: MessageId.make("question-start"), turnId });

      let sequence = 0;
      const activity = (kind: string, payload: object, requestTurn: TurnId | null) => {
        const time = `2026-01-01T00:00:${String(++sequence).padStart(2, "0")}.000Z`;
        return engine.dispatch({
          type: "thread.activity.append",
          commandId: nextCommandId(kind),
          threadId,
          activity: {
            id: EventId.make(`activity-${sequence}`),
            tone: "info",
            kind,
            summary: kind,
            payload,
            turnId: requestTurn,
            createdAt: time,
          },
          createdAt: time,
        });
      };
      const notice = () =>
        Effect.gen(function* () {
          const thread = Option.getOrThrow(yield* snapshots.getThreadShellById(threadId));
          const bulk = (yield* snapshots.getShellSnapshot()).threads.find((t) => t.id === threadId);
          assert.deepEqual(thread.noticePreview, bulk?.noticePreview);
          return thread.noticePreview;
        });
      const ask = (question: string, requestId: string, turn: TurnId) =>
        activity(
          "user-input.requested",
          { requestId, questions: [{ question, header: "Design", id: "1", options: [] }] },
          turn,
        );
      yield* ask("Older question?", "q-old", TurnId.make("prior-turn"));
      assert.isUndefined(yield* notice());
      yield* ask("**Ship on Friday?**", "q-current", turnId);
      assert.deepEqual(yield* notice(), { turnId, kind: "input", text: "Ship on Friday?" });
      yield* activity(
        "approval.requested",
        { requestId: "approval", requestKind: "command", detail: "Run `pnpm test`" },
        turnId,
      );
      assert.deepEqual(yield* notice(), { turnId, kind: "approval", text: "Run pnpm test" });
      yield* activity("approval.resolved", { requestId: "approval", decision: "accept" }, null);
      assert.deepEqual(yield* notice(), { turnId, kind: "input", text: "Ship on Friday?" });
      yield* activity("user-input.resolved", { requestId: "q-current" }, null);
      assert.isUndefined(yield* notice());
      yield* activity(
        "user-input.requested",
        { requestId: "malformed", questions: ["bad", { question: 3 }] },
        turnId,
      );
      assert.isUndefined(yield* notice());
      yield* activity(
        "approval.requested",
        { requestId: "bad-approval", detail: { summary: "unexpected object" } },
        turnId,
      );
      assert.isUndefined(yield* notice());
    }),
  );
});
