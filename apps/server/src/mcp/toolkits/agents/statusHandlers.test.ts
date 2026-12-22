import { readStatusUpdates } from "../../../orchestration/statusUpdates.ts";
import packageJson from "../../../../package.json" with { type: "json" };
import * as Deferred from "effect/Deferred";
import { quietStatus } from "../../../orchestration/quietStatus.ts";
import { overviewProjectsOf } from "../assistant/handlers.ts";
import { AssistantNeedsYou } from "../../../reach/AssistantNeedsYou.ts";
import { ServerEnvironment } from "../../../environment/ServerEnvironment.ts";
import * as Fiber from "effect/Fiber";
import * as Quiet from "../../../orchestration/QuietThreadReactor.ts";
import * as FileSystem from "effect/FileSystem";
import { AgentMachines } from "../../../agentMachines/AgentMachines.ts";
import { makeRemoteAgentBridge } from "../../../agentMachines/RemoteAgentBridge.ts";
import { RemoteAgentsLive } from "../../../agentMachines/RemoteAgents.ts";
import { AgentCompletionReactor } from "../../../orchestration/AgentCompletionReactor.ts";
import { agentDeliveryStartId } from "../../../orchestration/agentProtocol.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import { RemoteAgentStore } from "../../../agentMachines/RemoteAgentStore.ts";
import {
  MemoryRemoteAgentStore,
  makeFakePeer,
  makeRecord,
  RemoteAgentsLocalOnly,
} from "../../../agentMachines/testFixtures.ts";
import {
  quietRetryCommand,
  CheckpointRef,
  CommandId,
  countStatusesNeedingUser,
  visibleProjectStatuses,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProjectStatus,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  statusReminderMessageId,
  statusAnswerMessageId,
  statusReplyText,
  type ExecutionEnvironmentDescriptor,
  type OrchestrationCommand,
  type OrchestrationReadModel,
  TaskId,
  type ProjectAssistant,
} from "@cp/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { TestClock } from "effect/testing";

import { Reach } from "../../../reach/Reach.ts";
import { makeScriptedReach } from "../../../reach/testReach.ts";
import { ServerConfig } from "../../../config.ts";
import { makeAgentPushQueries } from "../../../orchestration/agentPushes.ts";
import { OrchestrationEngineLive } from "../../../orchestration/Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "../../../orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../../../orchestration/Layers/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as StatusDeadlineReactor from "../../../orchestration/StatusDeadlineReactor.ts";
import { decideStatusDismiss, statusReplyEvents } from "../../../orchestration/statusDecider.ts";
import * as ThreadBackgroundLiveness from "../../../orchestration/ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../../../orchestration/ThreadPlanProgress.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../../../persistence/Layers/OrchestrationEventStore.ts";
import { ProjectionProjectRepositoryLive } from "../../../persistence/Layers/ProjectionProjects.ts";
import { ProjectionThreadMessageRepositoryLive } from "../../../persistence/Layers/ProjectionThreadMessages.ts";
import { ProjectionThreadMessageRepository } from "../../../persistence/Services/ProjectionThreadMessages.ts";
import {
  acquireProjectMoveFence,
  releaseProjectMoveFence,
} from "../../../reach/projectMoveFence.ts";
import { SqlitePersistenceMemory } from "../../../persistence/Layers/Sqlite.ts";
import * as RepositoryIdentityResolver from "../../../project/RepositoryIdentityResolver.ts";
import { makeProviderRegistryLayer } from "../../../provider/testUtils/providerRegistryMock.ts";
import { HostTimeZoneSource } from "../../../schedules/hostZone.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { AgentsToolkitHandlersLive } from "./handlers.ts";
import { AgentCreateLockLive } from "../../../reach/placedManagerHost.ts";
import {
  AgentSettleResult,
  AgentCreateResult,
  AgentsToolkit,
  StatusListResult,
  StatusSetInput,
  StatusSetResult,
} from "./tools.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const PROJECT_ID = ProjectId.make("project-acme");
const OTHER_PROJECT_ID = ProjectId.make("project-other");
const COORDINATOR = ThreadId.make("thread-coordinator");
const SALES = ThreadId.make("thread-sales");
const PDF = ThreadId.make("thread-pdf");
const OTHER_COORDINATOR = ThreadId.make("thread-other-coordinator");
const CODEX = ProviderInstanceId.make("codex");
const SEEDED_AT = "2026-01-01T00:00:00.000Z";
const NOW = "2026-10-28T12:00:00.000Z";
const THURSDAY = "2026-10-29T17:00:00.000Z";

/** The real engine, projections and SQLite, so writes go through the decider as they do live. */
const TestHandlers = Layer.mergeAll(
  AgentsToolkitHandlersLive,
  StatusDeadlineReactor.layer.pipe(Layer.provide(ProjectionProjectRepositoryLive)),
  ProjectionThreadMessageRepositoryLive,
).pipe(
  Layer.provideMerge(AgentCreateLockLive),
  Layer.provideMerge(makeProviderRegistryLayer()),
  Layer.provideMerge(ServerSettings.layerTest()),
);
const TestEngine = OrchestrationEngineLive.pipe(
  Layer.provideMerge(OrchestrationProjectionSnapshotQueryLive),
  Layer.provide(ThreadBackgroundLiveness.layer),
  Layer.provide(ThreadPlanProgress.layer),
  Layer.provideMerge(OrchestrationProjectionPipelineLive),
  Layer.provide(OrchestrationEventStoreLive),
  Layer.provide(OrchestrationCommandReceiptRepositoryLive),
  Layer.provide(RepositoryIdentityResolver.layer),
  Layer.provideMerge(SqlitePersistenceMemory),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "cp-status-tools-" })),
  Layer.provideMerge(NodeServices.layer),
);
const TestLayer = TestHandlers.pipe(
  Layer.provideMerge(RemoteAgentsLocalOnly),
  Layer.provideMerge(TestEngine),
  Layer.provideMerge(MemoryRemoteAgentStore),
);

let commandCounter = 0;
const nextCommandId = () => CommandId.make(`test-command-${(commandCounter += 1)}`);

const dispatch = (command: OrchestrationCommand) =>
  Effect.flatMap(OrchestrationEngineService, (engine) => engine.dispatch(command));

const createThread = (
  threadId: ThreadId,
  projectId: ProjectId,
  title: string,
  createdByThreadId?: ThreadId,
) =>
  dispatch({
    type: "thread.create",
    ...(createdByThreadId ? { createdByThreadId } : {}),
    commandId: nextCommandId(),
    threadId,
    projectId,
    title,
    modelSelection: { instanceId: CODEX, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdAt: SEEDED_AT,
  });

/** Project Acme: coordinator, standing agent Sales, one-off agent PDF. Project Other: its own coordinator. */
const seed = Effect.gen(function* () {
  for (const [projectId, title, coordinator] of [
    [PROJECT_ID, "Acme", COORDINATOR],
    [OTHER_PROJECT_ID, "Other", OTHER_COORDINATOR],
  ] as const) {
    yield* dispatch({
      type: "project.create",
      commandId: nextCommandId(),
      projectId,
      title,
      workspaceRoot: `/tmp/${title.toLowerCase()}`,
      createdAt: SEEDED_AT,
    });
    yield* createThread(coordinator, projectId, title);
  }
  yield* createThread(SALES, PROJECT_ID, "Sales");
  yield* createThread(PDF, PROJECT_ID, "PDF agent");
  yield* dispatch({ type: "thread.pin", commandId: nextCommandId(), threadId: SALES });
  for (const [projectId, coordinatorThreadId] of [
    [PROJECT_ID, COORDINATOR],
    [OTHER_PROJECT_ID, OTHER_COORDINATOR],
  ] as const) {
    yield* dispatch({
      type: "project.meta.update",
      commandId: nextCommandId(),
      projectId,
      assistant: { coordinatorThreadId },
    });
  }
});

const readMarker = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const readModel = yield* (yield* ProjectionSnapshotQuery).getCommandReadModel();
    const assistant = readModel.projects.find((project) => project.id === projectId)?.assistant;
    if (assistant == null) throw new Error(`Project ${projectId} has no marker.`);
    return assistant;
  });

const statusOf = (marker: ProjectAssistant, id: string) => {
  const status = marker.statuses?.find((entry) => entry.id === id);
  if (status === undefined) throw new Error(`No status ${id}.`);
  return status;
};

const messagesOf = (threadId: ThreadId) =>
  Effect.flatMap(ProjectionThreadMessageRepository, (messages) =>
    messages.listByThreadId({ threadId }),
  );

const statusTools = Effect.gen(function* () {
  const toolkit = yield* AgentsToolkit;
  const run = <S extends Schema.ConstraintDecoder<unknown>, E, R>(
    handled: Effect.Effect<Stream.Stream<{ readonly result: unknown }, E, R>, E, R>,
    success: S,
    caller: ThreadId,
    capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
  ) =>
    handled.pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((chunk) => Schema.decodeUnknownSync(success)(chunk.at(-1)!.result)),
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("environment-1"),
        threadId: caller,
        providerSessionId: "provider-session-1",
        providerInstanceId: CODEX,
        capabilities: new Set(capabilities),
        issuedAt: 1,
      }),
    );
  return {
    list: (
      caller: ThreadId,
      capabilities: ReadonlyArray<McpInvocationContext.McpCapability> = ["agents"],
      params: Parameters<typeof toolkit.handle<"cp_status_list">>[1] = {},
    ) => run(toolkit.handle("cp_status_list", params), StatusListResult, caller, capabilities),
    set: (caller: ThreadId, params: Parameters<typeof toolkit.handle<"cp_status_set">>[1]) =>
      run(toolkit.handle("cp_status_set", params), StatusSetResult, caller, ["agents"]),
    create: (caller: ThreadId, params: Parameters<typeof toolkit.handle<"cp_agent_create">>[1]) =>
      run(toolkit.handle("cp_agent_create", params), AgentCreateResult, caller, ["agents"]),
    settle: (caller: ThreadId, params: Parameters<typeof toolkit.handle<"cp_agent_settle">>[1]) =>
      run(toolkit.handle("cp_agent_settle", params), AgentSettleResult, caller, ["agents"]),
  };
});

const withSeededEngine = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  TestClock.setTime(Date.parse(NOW)).pipe(
    Effect.andThen(seed),
    Effect.andThen(effect),
    Effect.provide(TestLayer),
    Effect.provideService(HostTimeZoneSource, () => ({ zone: "UTC", processZone: "UTC" })),
  );

const ASSISTANT_HOME = ProjectId.make("project-assistant");
const ASSISTANT = ThreadId.make("thread-assistant");
const ASSISTANT_CHANNEL = ThreadId.make("thread-assistant-channel");

/** The global Assistant Project: its coordinator ("Today") and one pinned channel. */
const seedAssistant = Effect.gen(function* () {
  yield* dispatch({
    type: "project.create",
    commandId: nextCommandId(),
    projectId: ASSISTANT_HOME,
    title: "Assistant",
    workspaceRoot: "/tmp/assistant",
    createdAt: SEEDED_AT,
  });
  yield* createThread(ASSISTANT, ASSISTANT_HOME, "Today");
  yield* createThread(ASSISTANT_CHANNEL, ASSISTANT_HOME, "Channel");
  yield* dispatch({ type: "thread.pin", commandId: nextCommandId(), threadId: ASSISTANT_CHANNEL });
  yield* dispatch({
    type: "project.meta.update",
    commandId: nextCommandId(),
    projectId: ASSISTANT_HOME,
    assistant: { coordinatorThreadId: ASSISTANT, scope: "global" },
  });
});

const setAssistantSettings = (patch: {
  readonly projects?: ReadonlyArray<string> | null;
  readonly messageCoordinators?: boolean;
}) =>
  Effect.flatMap(ServerSettings.ServerSettingsService, (service) =>
    service.updateSettings({ assistant: patch }),
  );

const assistantTest = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  withSeededEngine(Effect.andThen(seedAssistant, effect));

const PAYOUTS = {
  kind: "decide",
  id: "payouts",
  title: "Payouts",
  summary: "Connect onboarding and the payout webhook pass in sandbox.",
  detail: "The 1099 step has not run against a live account yet.",
  question: "Pilot or release to every inspector?",
  recommendation: "Pilot with 5 inspectors behind a flag",
  answer: "Pilot with 5",
  deadline: THURSDAY,
} as const;

describe("status tool access", () => {
  it.effect("refuses a caller without the agents capability", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const error = yield* tools.list(COORDINATOR, []).pipe(Effect.flip);
        expect(error._tag).toBe("McpCapabilityUnavailableError");
      }),
    ),
  );

  it.effect("refuses a standing agent even though it holds the agents capability", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const error = yield* tools
          .set(SALES, {
            kind: "in-progress",
            id: "pipeline",
            title: "Pipeline",
            summary: "Mine now.",
          })
          .pipe(Effect.flip);
        expect(error._tag).toBe("StatusCoordinatorOnlyError");
        expect((yield* readMarker(PROJECT_ID)).statuses).toBeUndefined();
      }),
    ),
  );

  it.effect(
    "uses the MCP invocation identity even when a payload claims a coordinator or model",
    () =>
      withSeededEngine(
        Effect.gen(function* () {
          const tools = yield* statusTools;
          const before = yield* readMarker(PROJECT_ID);
          const input = {
            kind: "in-progress",
            id: "identity",
            title: "Identity",
            summary: "Ready",
            actor: "status-model",
            actorThreadId: COORDINATOR,
            expectedRevision: null,
          } as const;
          const denied = yield* tools.set(SALES, input).pipe(Effect.flip);
          expect(denied._tag).toBe("StatusCoordinatorOnlyError");
          expect(yield* readMarker(PROJECT_ID)).toEqual(before);
          yield* tools.set(COORDINATOR, input);
          expect(statusOf(yield* readMarker(PROJECT_ID), "identity").summary).toBe("Ready");
        }),
      ),
  );

  it.effect("keeps each coordinator to its own Project's board", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        yield* tools.set(OTHER_COORDINATOR, {
          kind: "in-progress",
          id: "launch",
          title: "Launch",
          summary: "Soon.",
        });
        expect((yield* tools.list(COORDINATOR)).statuses).toEqual([]);
        // An agent of another Project is not a thread this board can list.
        const error = yield* tools
          .set(OTHER_COORDINATOR, { kind: "in-progress", id: "launch", agents: [PDF] })
          .pipe(Effect.flip);
        expect(error.message).toContain("is not a thread in this Project");
      }),
    ),
  );
});

describe("cp_status_set", () => {
  it.effect("rejects pure external waits but keeps a specific internal review blocker", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const base = {
          id: "export",
          title: "Report export",
          kind: "waiting",
          summary: "The export needs review.",
        } as const;
        for (const waitingOn of [
          "App Review",
          "Waiting on Apple approval.",
          "Apple App Review",
          "Apple’s App Store review",
          "Apple to approve the app",
          "the next release",
          "Google Play review",
        ]) {
          const error = yield* tools.set(COORDINATOR, { ...base, waitingOn }).pipe(Effect.flip);
          expect(error.message).toContain("external waits");
        }
        expect((yield* tools.list(COORDINATOR)).statuses).toEqual([]);
        const waitingOn =
          "Apple App Review rejected the export because the file is empty. The team is rebuilding it.";
        expect(
          (yield* tools.set(COORDINATOR, { ...base, waitingOn, signal: "hold" })).status,
        ).toMatchObject({ kind: "waiting", waitingOn, signal: "hold" });
      }),
    ),
  );
  it.effect("requires a specific obstacle before recording a hold", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        for (const waitingOn of ["Investigation", "Blocker resolution"]) {
          const error = yield* tools
            .set(COORDINATOR, {
              kind: "waiting",
              id: "export",
              title: "Export",
              summary: "Work is blocked.",
              waitingOn,
              signal: "hold",
            })
            .pipe(Effect.flip);
          expect(error).toMatchObject({ detail: expect.stringContaining("specific obstacle") });
        }
      }),
    ),
  );
  it.effect("keeps state and readable copy when a coordinator posts internal diagnostics", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const summary = "Phone checks passed. Desktop checks are next.";
        yield* tools.set(COORDINATOR, {
          kind: "queued",
          id: "phone",
          title: "Phone support",
          summary,
        });
        const result = yield* tools.set(COORDINATOR, {
          kind: "in-progress",
          id: "phone",
          summary: "PR #123",
          update: "Receipt abcdef0123",
          detail: "scope v2",
        });
        expect(result).toMatchObject({
          boardWarning: expect.stringContaining("State saved"),
          status: { kind: "in-progress", summary },
        });
        expect(result.status?.detail).toBeFalsy();
      }),
    ),
  );
  it.effect("keeps a plain reason on a question and warns when a reason is hidden", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const plain = "This blocks the 0.0.142 release.";
        const shown = yield* tools.set(COORDINATOR, { ...PAYOUTS, detail: plain, why: plain });
        expect(shown).not.toHaveProperty("boardWarning");
        expect(shown.status).toMatchObject({ detail: plain, decision: { why: plain } });
        const why = "Receipt abcdef0123 was accepted.";
        const hidden = yield* tools.set(COORDINATOR, { ...PAYOUTS, detail: plain, why });
        expect(hidden.boardWarning).toContain("reason");
      }),
    ),
  );
  it.effect("writes a workstream with a decision as needs-you, and lists those first", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        yield* tools.set(COORDINATOR, {
          kind: "in-progress",
          id: "pdf",
          title: "Report PDF export",
          summary: "Photo grids still break across pages.",
          agents: [PDF],
        });
        const result = yield* tools.set(COORDINATOR, { ...PAYOUTS, state: "working" });

        expect(result.needsYou).toBe(1);
        expect(result.status).toMatchObject({
          state: "needs-you",
          decision: {
            question: PAYOUTS.question,
            recommendation: PAYOUTS.recommendation,
            deadline: THURSDAY,
            openedAt: NOW,
          },
          updatedAt: NOW,
        });
        const listed = yield* tools.list(COORDINATOR);
        expect(listed.statuses.map((status) => status.id)).toEqual(["payouts", "pdf"]);
        expect(statusOf(yield* readMarker(PROJECT_ID), "pdf").agents).toEqual([PDF]);
      }),
    ),
  );

  it.effect("keeps a decision's version for an unchanged write and restamps any change", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        yield* tools.set(COORDINATOR, PAYOUTS);
        yield* TestClock.adjust("1 hour");
        const same = yield* tools.set(COORDINATOR, {
          ...PAYOUTS,
          summary: "Webhook retries fixed.",
        });
        expect(same.status?.decision?.openedAt).toBe(NOW);
        expect(same.status?.updatedAt).not.toBe(NOW);

        const tweaked = yield* tools.set(COORDINATOR, {
          kind: "decide",
          id: "payouts",
          recommendation: "Pilot with 3 inspectors",
          answer: "Pilot with 3",
        });
        expect(tweaked.status?.decision?.openedAt).toBe(tweaked.status?.updatedAt);
        expect(tweaked.status?.decision?.question).toBe(PAYOUTS.question);
      }),
    ),
  );

  it.effect("clears an answered decision back to working, keeping the lines", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        yield* tools.set(COORDINATOR, PAYOUTS);
        const cleared = yield* tools.set(COORDINATOR, {
          kind: "in-progress",
          id: "payouts",
          clearDecision: true,
          summary: "Flag going on for three pilots.",
          detail: "",
        });
        expect(cleared.needsYou).toBe(0);
        expect(cleared.status).toEqual({
          kind: "in-progress",
          kindSince: "2026-10-28T12:00:00.001Z",
          id: "payouts",
          title: "Payouts",
          state: "working",
          summary: "Flag going on for three pilots.",
          updatedAt: "2026-10-28T12:00:00.001Z",
        });
      }),
    ),
  );

  it.effect("refuses what would make the board wrong", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        yield* tools.set(COORDINATOR, PAYOUTS);
        const refusals = yield* Effect.forEach(
          [
            { kind: "in-progress" as const, id: "new-one", title: "No summary" },
            {
              kind: "in-progress" as const,
              id: "payouts-2",
              title: "payouts",
              summary: "Same title, other case.",
            },
            { kind: "decide" as const, id: "payouts", deadline: "2026-10-01T00:00:00.000Z" },
            { kind: "decide" as const, id: "payouts", deadline: "next thursday" },
            {
              kind: "decide" as const,
              id: "payouts",
              clearDecision: true,
              question: "Both at once?",
            },
            {
              kind: "decide" as const,
              id: "nav",
              title: "Nav",
              summary: "Copy.",
              question: "Rename it?",
            },
            { kind: "decide" as const, id: "nav", title: "Nav", summary: "x".repeat(61) },
            { kind: "done" as const, id: "missing", remove: true },
          ],
          (params) =>
            tools.set(COORDINATOR, params).pipe(
              Effect.flip,
              Effect.map((error) => error.message),
            ),
        );
        expect(refusals).toEqual([
          "A new workstream needs a title and a summary.",
          "Another workstream is already titled 'payouts'.",
          "The deadline must be in the future.",
          "Deadline 'next thursday' is not an ISO date-time.",
          "Pass clearDecision alone, or a new question without clearDecision.",
          "A decision needs both a question and your recommendation.",
          "The summary is at most 60 characters.",
          "There is no workstream 'missing'.",
        ]);
        expect((yield* readMarker(PROJECT_ID)).statuses).toHaveLength(1);
      }),
    ),
  );

  it.effect("removes a workstream", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        yield* tools.set(COORDINATOR, PAYOUTS);
        const removed = yield* tools.set(COORDINATOR, {
          kind: "decide",
          id: "payouts",
          remove: true,
        });
        expect(removed).toEqual({ id: "payouts", status: null, needsYou: 0, stale: [] });
        expect((yield* readMarker(PROJECT_ID)).statuses).toBeUndefined();
      }),
    ),
  );

  it.effect("survives the user's own Project edits, such as archive and unarchive", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        yield* tools.set(COORDINATOR, PAYOUTS);
        for (const archived of [true, false]) {
          yield* dispatch({
            type: "project.meta.update",
            commandId: nextCommandId(),
            projectId: PROJECT_ID,
            assistant: { archived },
          });
        }
        expect(statusOf(yield* readMarker(PROJECT_ID), "payouts").decision?.question).toBe(
          PAYOUTS.question,
        );
      }),
    ),
  );
});

describe("the Assistant's access to every Project's board", () => {
  it.effect("allows ordinary edits but protects whole decision rows even without notes", () =>
    assistantTest(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        yield* setAssistantSettings({ messageCoordinators: false });
        yield* tools.set(COORDINATOR, PAYOUTS);
        const before = yield* readMarker(PROJECT_ID);
        expect(
          (yield* tools.list(ASSISTANT, ["agents"], { projectId: PROJECT_ID })).statuses,
        ).toHaveLength(1);
        for (const caller of [ASSISTANT, ASSISTANT_CHANNEL]) {
          for (const change of [
            { ...PAYOUTS, id: "other", title: "Other" },
            { kind: "decide", summary: "Edited" },
            { ...PAYOUTS, question: "Replace?" },
            { kind: "queued", clearDecision: true },
            { kind: "done" },
            { kind: "in-progress", agents: [] },
            { kind: "your-move", action: "Ship" },
            { kind: "queued", remove: true },
          ] as const) {
            const error = yield* tools
              .set(caller, {
                projectId: PROJECT_ID,
                ...change,
                id: "id" in change ? change.id : PAYOUTS.id,
              })
              .pipe(Effect.flip);
            expect(error.message).toContain("owning Project");
          }
        }
        expect(yield* readMarker(PROJECT_ID)).toEqual(before);
        yield* tools.set(COORDINATOR, { id: PAYOUTS.id, kind: "queued" });
        const action = {
          id: PAYOUTS.id,
          kind: "your-move",
          action: "Sign in",
          agents: [PDF],
        } as const;
        yield* tools.set(ASSISTANT, { projectId: PROJECT_ID, ...action }).pipe(Effect.flip);
        const moved = yield* tools.set(COORDINATOR, action);
        expect(moved.status).toMatchObject({ kind: "your-move", agents: [PDF] });
        const removal = { id: PAYOUTS.id, kind: "done", remove: true } as const;
        yield* tools
          .set(ASSISTANT_CHANNEL, { projectId: PROJECT_ID, ...removal })
          .pipe(Effect.flip);
        yield* tools.set(COORDINATOR, removal);
        expect((yield* readMarker(PROJECT_ID)).statuses).toBeUndefined();
      }),
    ),
  );

  it.effect("never falls back to an unrestricted linked write on an older host", () => {
    const remote = makeScriptedReach([
      {
        id: "old",
        label: "Older host",
        online: true,
        answer(op) {
          if (op === "overview") return { projects: [{ projectId: "remote" }] };
          throw new Error("The linked machine refused the request (400: Bad Request).");
        },
      },
    ]);
    return assistantTest(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        yield* setAssistantSettings({ messageCoordinators: false });
        const decision = yield* tools
          .set(ASSISTANT_CHANNEL, { ...PAYOUTS, projectId: "remote" })
          .pipe(Effect.flip);
        expect(decision.message).toContain("owning Project");
        expect(remote.calls).toHaveLength(0);
        for (const waitingOn of [
          "Apple App Review",
          "Apple’s App Store review",
          "Apple to approve the app",
        ]) {
          const error = yield* tools
            .set(ASSISTANT, {
              id: "review",
              projectId: "remote",
              kind: "waiting",
              waitingOn,
            })
            .pipe(Effect.flip);
          expect(error.message).toContain("external waits");
        }
        expect(remote.calls).toHaveLength(0);
        const update = yield* tools
          .set(ASSISTANT, { kind: "done", id: PAYOUTS.id, projectId: "remote" })
          .pipe(Effect.flip);
        expect(update.message).toContain("Update Control Plane on Older host");
        expect(remote.calls.map((call) => call.op)).toEqual(["status.setNonDecision"]);
      }),
    ).pipe(Effect.provideService(Reach, remote.service));
  });

  it.effect("prevents Assistant tools from setting deploy membership and outcomes", () =>
    assistantTest(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        for (const fields of [
          { nextDeploy: false },
          {
            outcomes: ["Started", "Tested", "In the build"].map((label) => ({
              label,
              complete: false,
            })),
          },
        ]) {
          const denied = yield* tools
            .set(ASSISTANT, {
              kind: "in-progress",
              projectId: PROJECT_ID,
              id: "release",
              title: "Release",
              summary: "Ready",
              ...fields,
            })
            .pipe(Effect.flip);
          expect(denied.message).toContain("deployment membership or outcomes");
        }
      }),
    ),
  );

  it.effect("reserves the global board's decisions for its own coordinator", () =>
    assistantTest(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const denied = yield* tools.set(ASSISTANT_CHANNEL, PAYOUTS).pipe(Effect.flip);
        expect(denied.message).toContain("owning Project");
        yield* tools.set(ASSISTANT, PAYOUTS);
        const remove = yield* tools
          .set(ASSISTANT_CHANNEL, { id: PAYOUTS.id, kind: "done", remove: true })
          .pipe(Effect.flip);
        expect(remove.message).toContain("owning Project");
        yield* tools.set(ASSISTANT, { id: PAYOUTS.id, kind: "done", remove: true });
      }),
    ),
  );

  it.effect("checks legacy commands and coordinator replacement at dispatch", () =>
    assistantTest(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const legacy = (actorThreadId: ThreadId) =>
          dispatch({
            type: "project.status.set",
            commandId: nextCommandId(),
            projectId: PROJECT_ID,
            actorThreadId,
            createdAt: NOW,
            change: {
              kind: "upsert",
              id: "legacy",
              title: "Legacy",
              summary: "Ready",
              question: "Ship?",
              recommendation: "Ship now",
              answer: "Ship",
            },
          });
        for (const actor of [SALES, PDF, ASSISTANT, ASSISTANT_CHANNEL, OTHER_COORDINATOR]) {
          expect(String(yield* legacy(actor).pipe(Effect.flip))).toContain("owning Project");
        }
        yield* legacy(COORDINATOR);
        yield* dispatch({
          type: "project.meta.update",
          commandId: nextCommandId(),
          projectId: PROJECT_ID,
          assistant: { coordinatorThreadId: PDF },
        });
        expect(String(yield* legacy(COORDINATOR).pipe(Effect.flip))).toContain("owning Project");
        expect((yield* tools.set(COORDINATOR, PAYOUTS).pipe(Effect.flip))._tag).toBe(
          "StatusCoordinatorOnlyError",
        );
        yield* tools.set(PDF, { kind: "done", id: "legacy" });
        expect(statusOf(yield* readMarker(PROJECT_ID), "legacy").decision).toBeUndefined();
      }),
    ),
  );

  it.effect("removes a stale In progress row whose agents are still linked", () =>
    assistantTest(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        yield* tools.set(OTHER_COORDINATOR, {
          kind: "in-progress",
          id: "launch",
          title: "Launch",
          summary: "Shipping.",
          state: "working",
        });
        yield* tools.set(ASSISTANT, {
          kind: "in-progress",
          projectId: OTHER_PROJECT_ID,
          id: "launch",
          remove: true,
        });
        expect((yield* tools.list(OTHER_COORDINATOR)).statuses).toEqual([]);
      }),
    ),
  );

  it.effect("checks limits, decision ownership, deadlines and unknown rows", () =>
    assistantTest(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const refuse = (params: Parameters<typeof tools.set>[1]) =>
          tools.set(ASSISTANT, { projectId: PROJECT_ID, ...params }).pipe(Effect.flip);
        expect(
          (yield* refuse({ kind: "in-progress", id: "x", title: "X", summary: "s".repeat(200) }))
            .message,
        ).toContain("at most");
        expect(
          (yield* refuse({
            kind: "decide",
            id: "x",
            title: "X",
            summary: "ok",
            question: "Q?",
            recommendation: "Do it.",
          })).message,
        ).toContain("owning Project");
        expect(
          (yield* refuse({ kind: "in-progress", id: "ghost", remove: true })).message,
        ).toContain("no workstream");
        expect(
          (yield* refuse({ kind: "decide", id: "x", title: "X", summary: "ok", deadline: "nope" }))
            .message,
        ).toContain("ISO");
      }),
    ),
  );

  it.effect("never checks off a row or opts in to a recommendation for the user", () =>
    assistantTest(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const saved = yield* tools.set(ASSISTANT, {
          kind: "done",
          projectId: PROJECT_ID,
          id: "ordinary",
          title: "Ordinary",
          summary: "Done",
        });
        expect(saved.status?.dismissedAt).toBeUndefined();
        // Only the user's own client sends these commands, which the tool cannot reach.
        const input = Object.keys(StatusSetInput.fields);
        expect(input).not.toContain("dismissed");
        expect(input).not.toContain("automate");
      }),
    ),
  );

  it.effect("refuses Projects outside its reach, other Assistants, and unknown ids", () =>
    assistantTest(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        yield* setAssistantSettings({ projects: [OTHER_PROJECT_ID] });
        const denied = yield* tools
          .set(ASSISTANT, {
            kind: "in-progress",
            projectId: PROJECT_ID,
            id: "a",
            title: "A",
            summary: "s",
          })
          .pipe(Effect.flip);
        expect(denied.message).toContain("not a Project in your reach");
        expect((yield* readMarker(PROJECT_ID)).statuses).toBeUndefined();
        const listDenied = yield* tools
          .list(ASSISTANT, ["agents"], { projectId: PROJECT_ID })
          .pipe(Effect.flip);
        expect(listDenied.message).toContain("not a Project in your reach");
        yield* tools.set(ASSISTANT, {
          kind: "in-progress",
          projectId: OTHER_PROJECT_ID,
          id: "a",
          title: "A",
          summary: "s",
        });
        const unknown = yield* tools
          .list(ASSISTANT, ["agents"], { projectId: "project-nope" })
          .pipe(Effect.flip);
        expect(unknown.message).toContain("not a Project in your reach");
      }),
    ),
  );

  it.effect(
    "uses its own board when projectId is omitted or its own, from a pinned channel too",
    () =>
      assistantTest(
        Effect.gen(function* () {
          const tools = yield* statusTools;
          yield* tools.set(ASSISTANT, {
            kind: "in-progress",
            id: "brief",
            title: "Brief",
            summary: "Mine.",
          });
          yield* tools.set(ASSISTANT_CHANNEL, {
            kind: "in-progress",
            projectId: ASSISTANT_HOME,
            id: "chan",
            title: "Chan",
            summary: "Mine too.",
          });
          expect(
            (yield* tools.list(ASSISTANT)).statuses.map((status) => status.id).toSorted(),
          ).toEqual(["brief", "chan"]);
          expect((yield* readMarker(PROJECT_ID)).statuses).toBeUndefined();
          // A pinned channel reaches other Projects like the coordinator does.
          yield* tools.set(ASSISTANT_CHANNEL, {
            kind: "in-progress",
            projectId: PROJECT_ID,
            id: "x",
            title: "X",
            summary: "s",
          });
          expect(statusOf(yield* readMarker(PROJECT_ID), "x").title).toBe("X");
        }),
      ),
  );
});

describe("who else can touch a board", () => {
  it.effect("lets a coordinator remove and change state on its own board only", () =>
    assistantTest(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        yield* tools.set(COORDINATOR, {
          kind: "in-progress",
          id: "payouts",
          title: "Payouts",
          summary: "Running.",
          state: "working",
          agents: [PDF],
        });
        const done = yield* tools.set(COORDINATOR, { kind: "done", id: "payouts", state: "done" });
        expect(done.status?.state).toBe("done");
        // Removing a row whose agent is still linked (and running) is allowed.
        yield* tools.set(COORDINATOR, { kind: "in-progress", id: "payouts", state: "working" });
        const removed = yield* tools.set(COORDINATOR, {
          kind: "in-progress",
          id: "payouts",
          remove: true,
        });
        expect(removed.status).toBeNull();
        expect((yield* readMarker(PROJECT_ID)).statuses).toBeUndefined();

        yield* tools.set(OTHER_COORDINATOR, {
          kind: "in-progress",
          id: "launch",
          title: "Launch",
          summary: "s",
        });
        const write = yield* tools
          .set(COORDINATOR, {
            kind: "in-progress",
            projectId: OTHER_PROJECT_ID,
            id: "launch",
            remove: true,
          })
          .pipe(Effect.flip);
        expect(write._tag).toBe("StatusOtherProjectError");
        const read = yield* tools
          .list(COORDINATOR, ["agents"], { projectId: OTHER_PROJECT_ID })
          .pipe(Effect.flip);
        expect(read._tag).toBe("StatusOtherProjectError");
        expect(statusOf(yield* readMarker(OTHER_PROJECT_ID), "launch").title).toBe("Launch");
        // Naming its own Project is fine.
        expect(
          (yield* tools.list(COORDINATOR, ["agents"], { projectId: PROJECT_ID })).statuses,
        ).toEqual([]);
      }),
    ),
  );

  it.effect(
    "gives agents nothing: a standing agent in any Project, a thread without the capability",
    () =>
      assistantTest(
        Effect.gen(function* () {
          const tools = yield* statusTools;
          yield* tools.set(OTHER_COORDINATOR, {
            kind: "in-progress",
            id: "launch",
            title: "Launch",
            summary: "s",
          });
          for (const params of [{}, { projectId: OTHER_PROJECT_ID }]) {
            const set = yield* tools
              .set(SALES, { kind: "in-progress", ...params, id: "launch", remove: true })
              .pipe(Effect.flip);
            expect(set._tag).toBe("StatusCoordinatorOnlyError");
            const list = yield* tools.list(SALES, ["agents"], params).pipe(Effect.flip);
            expect(list._tag).toBe("StatusCoordinatorOnlyError");
          }
          const noCapability = yield* tools
            .list(ASSISTANT, [], { projectId: OTHER_PROJECT_ID })
            .pipe(Effect.flip);
          expect(noCapability._tag).toBe("McpCapabilityUnavailableError");
          expect(statusOf(yield* readMarker(OTHER_PROJECT_ID), "launch").title).toBe("Launch");
        }),
      ),
  );

  it.effect("keeps the decider closed to a plain thread of another Project", () =>
    assistantTest(
      Effect.gen(function* () {
        const error = yield* dispatch({
          type: "project.status.set",
          commandId: nextCommandId(),
          projectId: PROJECT_ID,
          actorThreadId: OTHER_COORDINATOR,
          change: { kind: "remove", id: "payouts" },
          createdAt: NOW,
        }).pipe(Effect.flip);
        expect(String(error)).toContain("coordinator or the user's Assistant");
      }),
    ),
  );
});

describe("the coordinator note", () => {
  const notesFor = (threadId: ThreadId) =>
    Effect.map(messagesOf(threadId), (messages) =>
      messages.filter((message) => message.text.includes("Assistant just edited your Status")),
    );

  it.effect("tells the owning coordinator once per window, however many rows change", () =>
    assistantTest(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        yield* tools.set(COORDINATOR, { kind: "in-progress", id: "a", title: "A", summary: "s" });
        yield* tools.set(COORDINATOR, { kind: "in-progress", id: "b", title: "B", summary: "s" });
        yield* tools.set(ASSISTANT, {
          kind: "in-progress",
          projectId: PROJECT_ID,
          id: "a",
          remove: true,
        });
        yield* tools.set(ASSISTANT, {
          kind: "done",
          projectId: PROJECT_ID,
          id: "b",
          state: "done",
        });
        const notes = yield* notesFor(COORDINATOR);
        expect(notes).toHaveLength(1);
        expect(notes[0]?.text).toContain("[status:a]");
        expect(notes[0]?.text).toContain("No reply needed");
        expect(notes[0]?.source).toMatchObject({ kind: "agent", threadId: ASSISTANT });
        // Only the owning coordinator hears it.
        expect(yield* notesFor(OTHER_COORDINATOR)).toHaveLength(0);
        expect(yield* notesFor(ASSISTANT)).toHaveLength(0);
      }),
    ),
  );

  it.effect("notes again in a later window, and separately per Project", () =>
    assistantTest(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        yield* tools.set(COORDINATOR, { kind: "in-progress", id: "a", title: "A", summary: "s" });
        yield* tools.set(OTHER_COORDINATOR, {
          kind: "in-progress",
          id: "b",
          title: "B",
          summary: "s",
        });
        yield* tools.set(ASSISTANT, {
          kind: "done",
          projectId: PROJECT_ID,
          id: "a",
          state: "done",
        });
        yield* tools.set(ASSISTANT, {
          kind: "done",
          projectId: OTHER_PROJECT_ID,
          id: "b",
          state: "done",
        });
        yield* TestClock.adjust(Duration.minutes(11));
        yield* tools.set(ASSISTANT, {
          kind: "queued",
          projectId: PROJECT_ID,
          id: "a",
          state: "queued",
        });
        expect(yield* notesFor(COORDINATOR)).toHaveLength(2);
        expect(yield* notesFor(OTHER_COORDINATOR)).toHaveLength(1);
      }),
    ),
  );

  it.effect("stays quiet for the Assistant's own board, a refused edit, and messaging off", () =>
    assistantTest(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        yield* tools.set(ASSISTANT, {
          kind: "in-progress",
          id: "mine",
          title: "Mine",
          summary: "s",
        });
        yield* tools
          .set(ASSISTANT, { kind: "in-progress", projectId: PROJECT_ID, id: "ghost", remove: true })
          .pipe(Effect.flip);
        yield* setAssistantSettings({ messageCoordinators: false });
        yield* tools.set(ASSISTANT, {
          kind: "in-progress",
          projectId: PROJECT_ID,
          id: "quiet",
          title: "Quiet",
          summary: "s",
        });
        expect(yield* notesFor(COORDINATOR)).toHaveLength(0);
        expect(yield* notesFor(ASSISTANT)).toHaveLength(0);
        // A coordinator's own edits never note anyone.
        yield* tools.set(COORDINATOR, {
          kind: "in-progress",
          id: "own",
          title: "Own",
          summary: "s",
        });
        expect(yield* notesFor(COORDINATOR)).toHaveLength(0);
      }),
    ),
  );
});

const userMessage = (text: string) =>
  dispatch({
    type: "thread.turn.start",
    commandId: nextCommandId(),
    threadId: COORDINATOR,
    message: {
      messageId: MessageId.make(`user-${commandCounter}`),
      role: "user",
      text,
      attachments: [],
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdAt: NOW,
  });

describe("StatusDeadlineReactor", () => {
  const reminders = Effect.map(messagesOf(COORDINATOR), (messages) =>
    messages.filter((message) => message.messageId.startsWith("cp-status:")),
  );

  /** Starts a sent notice as the completion reactor does, in its own coordinator turn. */
  const startNotice = (messageId: MessageId) =>
    Effect.gen(function* () {
      yield* dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make(agentDeliveryStartId(messageId)),
        threadId: COORDINATOR,
        message: { messageId, role: "user", text: "Notice", attachments: [] },
        runtimeMode: "full-access",
        interactionMode: "default",
        createdAt: NOW,
      });
      yield* dispatch({
        type: "thread.session.set",
        commandId: nextCommandId(),
        threadId: COORDINATOR,
        session: {
          threadId: COORDINATOR,
          status: "running",
          providerName: "codex",
          providerInstanceId: CODEX,
          runtimeMode: "full-access",
          activeTurnId: TurnId.make("notice-turn"),
          lastError: null,
          updatedAt: NOW,
        },
        createdAt: NOW,
      });
    });

  it.effect("wakes home once for a linked start failure without replaying the assignment", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const store = yield* RemoteAgentStore;
        const requestId = "cp-agent-message:" + COORDINATOR + ":lost";
        const record = makeRecord({
          homeProjectId: PROJECT_ID,
          creatorThreadId: COORDINATOR,
          firstMessageId: requestId,
          firstMessageAccepted: true,
          inFlight: null,
          state: "open",
          failedStartRequestId: requestId,
          assignment: { requestId, action: "Review", since: NOW, outcome: "failed" },
        });
        yield* store.put(record);
        const tools = yield* statusTools;
        const lost = {
          kind: "in-progress",
          id: "lost",
          title: "Lost",
          summary: "Starting.",
          agents: [ThreadId.make(record.threadId)],
        } as const;
        yield* tools.set(COORDINATOR, lost);
        const reactor = yield* StatusDeadlineReactor.StatusDeadlineReactor;
        yield* reactor.sweep;
        yield* reactor.sweep;
        const restarted = yield* StatusDeadlineReactor.make.pipe(
          Effect.provide(ProjectionProjectRepositoryLive),
        );
        yield* restarted.sweep;
        const notices = yield* reminders;
        expect(notices).toHaveLength(1);
        expect(notices[0]?.text).toContain("Provider failed to start");
        expect(notices[0]?.text).toContain(requestId);
        expect(yield* store.list).toEqual([record]);
        yield* startNotice(notices[0]!.messageId);
        const elsewhere = { kind: "in-progress", id: "new", title: "New", summary: "New" } as const;
        const question = {
          ...elsewhere,
          kind: "decide",
          question: "Retry it?",
          recommendation: "Start it again.",
          answer: "Retry",
        } as const;
        expect((yield* tools.set(COORDINATOR, question).pipe(Effect.flip)).message).toContain(
          "can only update the row for its own request",
        );
        yield* tools.set(COORDINATOR, elsewhere);
        yield* tools.set(COORDINATOR, { ...lost, summary: "It never started." });
      }),
    ),
  );

  it.effect("does not nudge for a question without a deadline", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const reactor = yield* StatusDeadlineReactor.StatusDeadlineReactor;
        yield* tools.set(COORDINATOR, { ...PAYOUTS, deadline: "" });
        const threeDays = 3 * 24 * 60 * 60 * 1000;
        const firstDue = Date.parse(NOW) + threeDays;
        yield* TestClock.setTime(firstDue - 1);
        yield* reactor.sweep;
        expect(yield* reminders).toHaveLength(0);
        yield* TestClock.setTime(firstDue);
        yield* reactor.sweep;
        yield* tools.set(COORDINATOR, { kind: "decide", id: "payouts", summary: "Still waiting" });
        yield* reactor.sweep;
        const restarted = yield* StatusDeadlineReactor.make.pipe(
          Effect.provide(ProjectionProjectRepositoryLive),
        );
        yield* restarted.sweep;
        expect(yield* reminders).toHaveLength(0);
        yield* tools.set(COORDINATOR, {
          kind: "decide",
          id: "payouts",
          question: "Release to everyone?",
          answer: "Release",
        });
        yield* reactor.sweep;
        expect(yield* reminders).toHaveLength(0);
        yield* TestClock.setTime(firstDue + threeDays);
        yield* reactor.sweep;
        yield* reactor.sweep;
        expect(yield* reminders).toHaveLength(0);
      }),
    ),
  );

  it.effect("reminds the coordinator once when a deadline passes, never as approval", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const reactor = yield* StatusDeadlineReactor.StatusDeadlineReactor;
        yield* tools.set(COORDINATOR, PAYOUTS);

        yield* reactor.sweep;
        expect(yield* reminders).toHaveLength(0);

        yield* acquireProjectMoveFence(PROJECT_ID, "deadline-move");
        yield* TestClock.setTime(Date.parse(THURSDAY) + 1);
        yield* reactor.sweep;
        expect(yield* reminders).toHaveLength(0);
        expect(
          statusOf(yield* readMarker(PROJECT_ID), "payouts").decision?.deadlineHandled,
        ).toBeUndefined();
        yield* releaseProjectMoveFence(PROJECT_ID, "deadline-move");
        yield* reactor.sweep;
        yield* reactor.sweep;
        const sent = yield* reminders;
        expect(sent.map((message) => message.messageId)).toEqual([
          statusReminderMessageId(PROJECT_ID, "payouts", NOW),
        ]);
        expect(sent[0]?.source).toEqual({
          kind: "agent",
          threadTitle: "Status",
          quietOrigin: true,
        });
        // Delivered like a schedule run: the coordinator's next idle moment starts a turn on it.
        const deliveries = yield* makeAgentPushQueries(yield* SqlClient.SqlClient).listDeliveries(
          PROJECT_ID,
        );
        expect(deliveries.map((delivery) => delivery.messageId)).toEqual([sent[0]?.messageId]);
        expect(sent[0]?.text).toContain("Silence never authorizes acting for the user");
        const decision = statusOf(yield* readMarker(PROJECT_ID), "payouts").decision;
        expect(decision?.deadlineHandled?.outcome).toBe("reminded");
        // Still waiting on the user: a reminder never answers the question.
        expect(statusOf(yield* readMarker(PROJECT_ID), "payouts").state).toBe("needs-you");
        // The turn may update the row but cannot record an answer for the user.
        yield* startNotice(sent[0]!.messageId);
        const confirm = {
          kind: "decide",
          id: "payouts",
          confirmAnswer: { messageId: sent[0]!.messageId, openedAt: decision!.openedAt },
        } as const;
        expect((yield* tools.set(COORDINATOR, confirm).pipe(Effect.flip)).message).toContain(
          "Review the current answer before confirming receipt.",
        );
        yield* tools.set(COORDINATOR, { kind: "decide", id: "payouts", summary: "Still waiting." });
        const open = statusOf(yield* readMarker(PROJECT_ID), "payouts");
        expect(open).toMatchObject({ state: "needs-you", summary: "Still waiting." });
        expect(open.decision?.answeredAt).toBeUndefined();
        expect(open.decision?.answeredWith).toBeUndefined();
        expect(open.decision?.answerMessageId).toBeUndefined();
      }),
    ),
  );

  it.effect("reminds again only for a new version of the question", () =>
    withSeededEngine(
      Effect.gen(function* () {
        yield* userMessage("Review the payout deadline");
        const tools = yield* statusTools;
        const reactor = yield* StatusDeadlineReactor.StatusDeadlineReactor;
        yield* tools.set(COORDINATOR, PAYOUTS);
        yield* TestClock.setTime(Date.parse(THURSDAY) + 1);
        yield* reactor.sweep;

        const later = "2026-11-02T17:00:00.000Z";
        const moved = yield* tools.set(COORDINATOR, {
          kind: "decide",
          id: "payouts",
          deadline: later,
        });
        expect(moved.status?.decision?.deadlineHandled).toBeUndefined();
        yield* reactor.sweep;
        expect(yield* reminders).toHaveLength(1);

        yield* TestClock.setTime(Date.parse(later) + 1);
        yield* reactor.sweep;
        expect(
          (yield* reminders).filter((message) => !message.messageId.endsWith(":age")),
        ).toHaveLength(2);
      }),
    ),
  );

  it.effect("sends the message for a deadline recorded just before a crash, once", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const reactor = yield* StatusDeadlineReactor.StatusDeadlineReactor;
        yield* tools.set(COORDINATOR, PAYOUTS);
        yield* TestClock.setTime(Date.parse(THURSDAY) + 1);
        // A sweep that recorded the deadline and crashed before its message.
        yield* dispatch({
          type: "project.status.deadline",
          commandId: nextCommandId(),
          projectId: PROJECT_ID,
          statusId: "payouts",
          openedAt: NOW,
          outcome: "reminded",
          createdAt: THURSDAY,
        });
        yield* reactor.sweep;
        yield* reactor.sweep;
        expect(yield* reminders).toHaveLength(1);
      }),
    ),
  );

  it.effect("holds reminders while the Project is archived", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const reactor = yield* StatusDeadlineReactor.StatusDeadlineReactor;
        yield* tools.set(COORDINATOR, PAYOUTS);
        yield* dispatch({
          type: "project.meta.update",
          commandId: nextCommandId(),
          projectId: PROJECT_ID,
          assistant: { archived: true },
        });
        yield* TestClock.setTime(Date.parse(THURSDAY) + 1);
        yield* reactor.sweep;
        expect(yield* reminders).toHaveLength(0);
      }),
    ),
  );

  const automate = (enabled: boolean, openedAt = NOW) =>
    Effect.flatMap(DateTime.now, (now) =>
      dispatch({
        type: "project.status.automate",
        commandId: nextCommandId(),
        projectId: PROJECT_ID,
        statusId: "payouts",
        openedAt,
        enabled,
        createdAt: DateTime.formatIso(now),
      }),
    );

  it.effect("sends the recommendation as the answer only when the user opted in", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const reactor = yield* StatusDeadlineReactor.StatusDeadlineReactor;
        yield* tools.set(COORDINATOR, PAYOUTS);
        yield* automate(true);
        expect(statusOf(yield* readMarker(PROJECT_ID), "payouts").decision?.autoAccept).toEqual({
          openedAt: NOW,
          enabledAt: NOW,
        });

        yield* TestClock.setTime(Date.parse(THURSDAY) + 1);
        yield* reactor.sweep;
        const [sent] = yield* reminders;
        expect(sent?.text).toMatch(
          /^Re: Payouts \[status:payouts@\d+\]\n\nGo with your recommendation: Pilot with 5/,
        );
        expect(sent?.text).toContain("the user opted in to this recommendation");
        expect(sent?.text).toContain("anything that needs the user's approval still needs it");
        expect(
          statusOf(yield* readMarker(PROJECT_ID), "payouts").decision?.deadlineHandled,
        ).toMatchObject({ outcome: "accepted" });
        yield* startNotice(sent!.messageId);
        const acted = yield* tools.set(COORDINATOR, {
          kind: "in-progress",
          id: "payouts",
          summary: "Piloting with 5 inspectors.",
        });
        expect(acted.status?.state).toBe("working");
      }),
    ),
  );

  it.effect("drops the opt-in when the coordinator changes the recommendation", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const reactor = yield* StatusDeadlineReactor.StatusDeadlineReactor;
        yield* tools.set(COORDINATOR, PAYOUTS);
        yield* automate(true);
        yield* TestClock.adjust("1 hour");
        yield* tools.set(COORDINATOR, {
          kind: "decide",
          id: "payouts",
          recommendation: "Release to everyone",
          answer: "Release",
        });
        // The opt-in named the old version; re-arming it from a stale read is refused.
        const stale = yield* automate(true).pipe(Effect.flip);
        expect(stale.message).toContain("changed this decision");

        yield* TestClock.setTime(Date.parse(THURSDAY) + 1);
        yield* reactor.sweep;
        const [sent] = yield* reminders;
        expect(sent?.text).toContain("This is a reminder, not an answer.");
        expect(
          statusOf(yield* readMarker(PROJECT_ID), "payouts").decision?.deadlineHandled,
        ).toMatchObject({ outcome: "reminded" });
      }),
    ),
  );

  it.effect("refuses an opt-in on a decision without a deadline, and lets the user opt out", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        yield* tools.set(COORDINATOR, { ...PAYOUTS, deadline: "" });
        const refused = yield* automate(true).pipe(Effect.flip);
        expect(refused.message).toContain("no deadline");

        yield* tools.set(COORDINATOR, { kind: "decide", id: "payouts", deadline: THURSDAY });
        const openedAt = statusOf(yield* readMarker(PROJECT_ID), "payouts").decision!.openedAt;
        yield* automate(true, openedAt);
        yield* automate(false, openedAt);
        expect(
          statusOf(yield* readMarker(PROJECT_ID), "payouts").decision?.autoAccept,
        ).toBeUndefined();
      }),
    ),
  );

  it.effect("withdraws a queued answer without replacing it or consuming another question", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        yield* tools.set(COORDINATOR, PAYOUTS);
        yield* tools.set(COORDINATOR, { ...PAYOUTS, id: "terms", title: "Terms" });
        const before = yield* readMarker(PROJECT_ID);
        const openedAt = statusOf(before, PAYOUTS.id).decision!.openedAt;
        const id = statusAnswerMessageId(PROJECT_ID, PAYOUTS.id, openedAt);
        yield* dispatch({
          type: "thread.message.user.append",
          commandId: CommandId.make(id),
          threadId: COORDINATOR,
          message: {
            messageId: MessageId.make(id),
            text: statusReplyText(PAYOUTS.title, PAYOUTS.answer, {
              statusId: PAYOUTS.id,
              openedAt,
            }),
            attachments: [],
          },
          createdAt: NOW,
        });
        const deliveries = makeAgentPushQueries(yield* SqlClient.SqlClient).listDeliveries(
          PROJECT_ID,
        );
        expect((yield* deliveries).map((d) => d.messageId)).toContain(id);
        yield* userMessage("Correction: don't proceed with the payouts pilot.");
        expect((yield* deliveries).map((d) => d.messageId)).not.toContain(id);
        const after = yield* readMarker(PROJECT_ID);
        expect(statusOf(after, "terms").decision).toEqual(statusOf(before, "terms").decision);
        expect(statusOf(after, PAYOUTS.id).decision?.answerMessageId).toBe(id);
      }),
    ),
  );

  it.effect("records a Re: reply with the message itself, so the deadline stops", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const reactor = yield* StatusDeadlineReactor.StatusDeadlineReactor;
        yield* tools.set(COORDINATOR, PAYOUTS);
        yield* automate(true);
        const answeredAt = Effect.map(
          readMarker(PROJECT_ID),
          (marker) => statusOf(marker, "payouts").decision?.answeredAt,
        );
        // Untagged chat does not answer; the tag matches the title in any case.
        yield* userMessage("Thanks, looking now.");
        expect(yield* answeredAt).toBeUndefined();
        yield* userMessage("Re: payouts\n\nPilot, but only three inspectors.");
        expect(yield* answeredAt).toBe(NOW);

        yield* TestClock.setTime(Date.parse(THURSDAY) + 1);
        yield* reactor.sweep;
        expect(yield* reminders).toHaveLength(0);

        // A tagged message from an agent never answers for the user.
        yield* tools.set(COORDINATOR, {
          kind: "decide",
          id: "payouts",
          question: "Which three?",
          answer: "These three",
          deadline: "2026-11-02T17:00:00.000Z",
        });
        yield* dispatch({
          type: "thread.message.user.append",
          commandId: nextCommandId(),
          threadId: COORDINATOR,
          message: {
            messageId: MessageId.make("agent-says"),
            text: "Re: Payouts\n\nGo with it.",
            attachments: [],
            source: { kind: "agent", threadId: SALES, threadTitle: "Sales" },
          },
          createdAt: THURSDAY,
        });
        expect(yield* answeredAt).toBeUndefined();

        // A tagged user append replays idempotently.
        yield* tools.set(COORDINATOR, {
          kind: "decide",
          id: "payouts",
          question: "Which four?",
          answer: "These four",
        });
        const append = dispatch({
          type: "thread.message.user.append",
          commandId: CommandId.make("tagged-append"),
          threadId: COORDINATOR,
          message: {
            messageId: MessageId.make("tagged-append"),
            text: "Re: Payouts\n\nThe four on Stripe.",
            attachments: [],
          },
          createdAt: THURSDAY,
        });
        const first = yield* append;
        expect(yield* append).toEqual(first);
        expect(yield* answeredAt).toBeDefined();
      }),
    ),
  );

  it.effect("matches a reply by workstream id and question version, not just title", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        yield* tools.set(COORDINATOR, PAYOUTS);
        const answeredAt = Effect.map(
          readMarker(PROJECT_ID),
          (marker) => statusOf(marker, "payouts").decision?.answeredAt,
        );
        // Renamed since the user started replying: the id still finds it.
        yield* tools.set(COORDINATOR, { kind: "decide", id: "payouts", title: "Payouts rollout" });
        // A reply to an older version of the question does not answer the new one.
        yield* TestClock.adjust("1 hour");
        yield* tools.set(COORDINATOR, {
          kind: "decide",
          id: "payouts",
          recommendation: "Pilot with 3",
          answer: "Pilot with 3",
        });
        yield* userMessage(
          statusReplyText("Payouts", "Yes, pilot.", { statusId: "payouts", openedAt: NOW }),
        );
        expect(yield* answeredAt).toBeUndefined();
        const current = statusOf(yield* readMarker(PROJECT_ID), "payouts").decision!.openedAt;
        yield* userMessage(
          statusReplyText("Payouts", "Yes, three.", { statusId: "payouts", openedAt: current }),
        );
        expect(yield* answeredAt).toBeDefined();
      }),
    ),
  );

  it.effect("records nothing for a reply to a row without an open question", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const rows = [
          {
            kind: "in-progress",
            id: "pdf",
            title: "PDF export",
            summary: "Grids break.",
            state: "working",
          },
          {
            kind: "queued",
            id: "pricing",
            title: "Pricing page",
            summary: "After payouts.",
            state: "queued",
          },
          { kind: "done", id: "isn", title: "ISN integration", summary: "Merged.", state: "done" },
        ] as const;
        for (const row of rows) yield* tools.set(COORDINATOR, row);
        const before = (yield* readMarker(PROJECT_ID)).statuses;
        for (const row of rows) {
          yield* userMessage(statusReplyText(row.title, "Quick note.", { statusId: row.id }));
        }
        // The workstream is named in the message, and no record is touched.
        expect((yield* readMarker(PROJECT_ID)).statuses).toEqual(before);
        const texts = (yield* messagesOf(COORDINATOR)).map((message) => message.text);
        expect(texts).toContain("Re: Pricing page [status:pricing]\n\nQuick note.");
      }),
    ),
  );

  it.effect("answers only a question that is waiting on the user", () =>
    Effect.gen(function* () {
      const openedAt = "2026-11-11T11:00:00.000Z";
      const row = {
        id: "pdf",
        title: "PDF export",
        summary: "Grids break.",
        state: "working" as const,
        decision: { question: "Ship?", recommendation: "Ship", answer: "Ship", openedAt },
        updatedAt: openedAt,
      };
      const readModel = (state: "working" | "needs-you") =>
        ({
          projects: [
            {
              id: PROJECT_ID,
              deletedAt: null,
              assistant: { coordinatorThreadId: COORDINATOR, statuses: [{ ...row, state }] },
            },
          ],
          threads: [],
        }) as unknown as OrchestrationReadModel;
      const reply = (state: "working" | "needs-you") =>
        statusReplyEvents(readModel(state), {
          messageId: MessageId.make("status-model-answer"),
          threadId: COORDINATOR,
          text: statusReplyText("PDF export", "Ship it.", { statusId: "pdf", openedAt }),
          commandId: nextCommandId(),
          createdAt: openedAt,
        });
      // A decision held outside needs-you shows no question, so nothing is answered.
      expect(yield* reply("working")).toEqual([]);
      expect(yield* reply("needs-you")).toHaveLength(1);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("never lets a reply started before the question answer it", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        yield* tools.set(COORDINATOR, {
          kind: "in-progress",
          id: "pdf",
          title: "PDF export",
          summary: "Grids break.",
        });
        yield* tools.set(COORDINATOR, {
          kind: "decide",
          id: "pdf",
          question: "Ship without grids?",
          answer: "Ship it",
          recommendation: "yes",
        });
        // "Ask for update" was clicked while the row had no question: id, no version.
        yield* userMessage(statusReplyText("PDF export", "Any update?", { statusId: "pdf" }));
        expect(statusOf(yield* readMarker(PROJECT_ID), "pdf").decision?.answeredAt).toBeUndefined();
        const refused = yield* tools
          .set(COORDINATOR, { kind: "in-progress", id: "pdf", title: "PDF [status:x]" })
          .pipe(Effect.flip);
        expect(refused.message).toContain("cannot contain");
      }),
    ),
  );

  it.effect("turns an opt-in withdrawn mid-sweep into a reminder, and keeps others moving", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const reactor = yield* StatusDeadlineReactor.StatusDeadlineReactor;
        yield* tools.set(COORDINATOR, PAYOUTS);
        yield* tools.set(OTHER_COORDINATOR, { ...PAYOUTS, id: "launch", title: "Launch" });
        yield* TestClock.setTime(Date.parse(THURSDAY) + 1);
        // A sweep that read an opt-in the user withdrew before it dispatched.
        yield* dispatch({
          type: "project.status.deadline",
          commandId: CommandId.make(
            `${statusReminderMessageId(PROJECT_ID, "payouts", NOW)}:handled:accepted`,
          ),
          projectId: PROJECT_ID,
          statusId: "payouts",
          openedAt: NOW,
          outcome: "accepted",
          createdAt: THURSDAY,
        });
        // Opting back in once the deadline was handled is refused.
        const late = yield* automate(true).pipe(Effect.flip);
        expect(late.message).toContain("no deadline still ahead");

        yield* reactor.sweep;
        const [sent] = yield* reminders;
        expect(sent?.text).toContain("This is a reminder, not an answer.");
        for (const [projectId, id] of [
          [PROJECT_ID, "payouts"],
          [OTHER_PROJECT_ID, "launch"],
        ] as const) {
          expect(
            statusOf(yield* readMarker(projectId), id).decision?.deadlineHandled,
          ).toMatchObject({ outcome: "reminded" });
        }
      }),
    ),
  );

  it.effect("never carries a passed deadline into a new version of the question", () =>
    withSeededEngine(
      Effect.gen(function* () {
        yield* userMessage("Review the payout question");
        const tools = yield* statusTools;
        const reactor = yield* StatusDeadlineReactor.StatusDeadlineReactor;
        yield* tools.set(COORDINATOR, PAYOUTS);
        yield* TestClock.setTime(Date.parse(THURSDAY) + 1);
        yield* reactor.sweep;
        const asked = yield* tools.set(COORDINATOR, {
          kind: "decide",
          id: "payouts",
          question: "Pilot with three?",
          answer: "Pilot with 3",
        });
        expect(asked.status?.decision?.deadline).toBeUndefined();
        yield* reactor.sweep;
        expect(yield* reminders).toHaveLength(1);
      }),
    ),
  );

  it.effect("drops an opt-in whose deadline lapsed while the Project was archived", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const reactor = yield* StatusDeadlineReactor.StatusDeadlineReactor;
        yield* tools.set(COORDINATOR, PAYOUTS);
        yield* automate(true);
        const archive = (archived: boolean) =>
          dispatch({
            type: "project.meta.update",
            commandId: nextCommandId(),
            projectId: PROJECT_ID,
            assistant: { archived },
          });
        yield* archive(true);
        yield* TestClock.setTime(Date.parse(THURSDAY) + 7 * 86_400_000);
        yield* archive(false);
        yield* reactor.sweep;
        const [sent] = yield* reminders;
        expect(sent?.text).toContain("This is a reminder, not an answer.");
      }),
    ),
  );
});

const encodeRows = Schema.encodeEffect(Schema.Array(ProjectStatus));
/** How a client released before `closed` existed reads the board. */
const { closed: _closed, ...olderFields } = ProjectStatus.fields;
const readRowsAsOlderClient = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct(olderFields)));

describe("checking off finished workstreams", () => {
  it.effect("never clears finished Next deploy work by this app's own version", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const sql = yield* SqlClient.SqlClient;
        const line = {
          id: "export",
          title: "Report export",
          summary: "The export is ready.",
          kind: "done",
          nextDeploy: true,
          outcomes: ["Exported", "Tested", "In the build"].map((label) => ({
            label,
            complete: true,
          })),
        } as const;
        yield* tools.set(COORDINATOR, line);
        const row = Effect.map(readMarker(PROJECT_ID), (marker) => statusOf(marker, "export"));
        expect((yield* row).deployVersion).toBeUndefined();
        // An older server stored its own version as the target.
        yield* sql`UPDATE projection_projects SET assistant_json=
          json_set(assistant_json,'$.statuses[0].deployVersion',${packageJson.version})
          WHERE project_id=${PROJECT_ID}`;
        expect((yield* row).deployVersion).toBe(packageJson.version);
        const sweep = StatusDeadlineReactor.make.pipe(
          Effect.provide(ProjectionProjectRepositoryLive),
          Effect.flatMap((reactor) => reactor.sweep),
        );
        yield* TestClock.adjust("2 days");
        yield* sweep;
        expect((yield* row).dismissedAt).toBeUndefined();
        yield* tools.set(COORDINATOR, { ...line, deployVersion: packageJson.version });
        yield* sweep;
        expect((yield* row).dismissedAt).toBeUndefined();
        expect((yield* row).deployVersion).toBe(packageJson.version);
      }),
    ),
  );

  const payouts = Effect.map(readMarker(PROJECT_ID), (marker) => statusOf(marker, "payouts"));
  const historyOf = Effect.gen(function* () {
    const { updates } = yield* readStatusUpdates(yield* SqlClient.SqlClient, {
      projectId: PROJECT_ID,
      statusId: "payouts",
    });
    return updates.map((update) => update.text);
  });
  const closeByRelease = (updatedAt: string) =>
    Effect.flatMap(DateTime.now, (now) =>
      dispatch({
        type: "project.status.close",
        commandId: nextCommandId(),
        projectId: PROJECT_ID,
        statusId: "payouts",
        updatedAt,
        as: "shipped",
        text: "Shipped in the release now running everywhere.",
        createdAt: DateTime.formatIso(now),
      }),
    );

  it.effect("keeps finished work listed until it is shipped, and can undo that", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const reactor = yield* StatusDeadlineReactor.StatusDeadlineReactor;
        yield* tools.set(COORDINATOR, DONE);
        yield* TestClock.adjust("4 days");
        yield* reactor.sweep;
        const listed = Effect.map(tools.list(COORDINATOR), ({ statuses }) => statuses.length);
        expect((yield* payouts).dismissedAt).toBeUndefined();
        expect(yield* listed).toBe(1);

        for (const as of ["shipped", "closed"] as const) {
          yield* TestClock.adjust("1 minute");
          const at = DateTime.formatIso(yield* DateTime.now);
          yield* tools.set(COORDINATOR, { id: "payouts", kind: "done", close: as });
          expect(yield* listed).toBe(0);
          const hidden = yield* tools.list(COORDINATOR, ["agents"], { includeHidden: true });
          expect(hidden.statuses[0]).toMatchObject({
            kind: "done",
            dismissedAt: at,
            closed: { at, as, by: "coordinator" },
          });
          // A later write that does not close or reopen leaves the record alone.
          yield* TestClock.adjust("1 minute");
          yield* tools.set(COORDINATOR, { id: "payouts", kind: "done", summary: "Paid " + as });
          expect(yield* payouts).toMatchObject({ dismissedAt: at, closed: { at, as } });
          yield* tools.set(COORDINATOR, { id: "payouts", kind: "done", close: "reopen" });
          expect((yield* payouts).closed).toBeUndefined();
          expect(yield* listed).toBe(1);
        }
        expect((yield* historyOf).toReversed()).toEqual([
          DONE.summary,
          "Shipped.",
          "Paid shipped",
          "Back on the board.",
          "Closed.",
          "Paid closed",
          "Back on the board.",
        ]);

        yield* tools.set(COORDINATOR, { id: "payouts", kind: "done", close: "shipped" });
        yield* tools.set(COORDINATOR, { id: "payouts", kind: "in-progress", summary: "Resumed" });
        expect((yield* payouts).closed).toBeUndefined();
        expect((yield* payouts).dismissedAt).toBeUndefined();
      }),
    ),
  );

  it.effect("closes only finished work, and only for its coordinator or a confirmed release", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        yield* tools.set(COORDINATOR, { ...DONE, kind: "in-progress" });
        const early = tools.set(COORDINATOR, {
          id: "payouts",
          kind: "in-progress",
          close: "shipped",
        });
        expect((yield* early.pipe(Effect.flip)).message).toContain(
          "Only work already saved as done",
        );
        expect(
          (yield* closeByRelease((yield* payouts).updatedAt).pipe(Effect.flip)).message,
        ).toContain("cannot be closed by a release");
        yield* TestClock.adjust("1 minute");
        yield* tools.set(COORDINATOR, DONE);
        const done = yield* payouts;
        const model = dispatch({
          type: "project.status.set",
          commandId: nextCommandId(),
          projectId: PROJECT_ID,
          actor: "status-model",
          expectedRevision: done.updatedAt,
          change: { kind: "upsert", id: "payouts", close: "shipped" },
          createdAt: done.updatedAt,
        });
        expect((yield* model.pipe(Effect.flip)).message).toContain("status model cannot change");
        yield* closeByRelease(NOW).pipe(Effect.flip);
        expect(yield* payouts).toEqual(done);

        yield* closeByRelease(done.updatedAt);
        const closed = yield* payouts;
        expect(closed.closed).toMatchObject({ as: "shipped", by: "release" });
        expect(Date.parse(closed.updatedAt)).toBeGreaterThan(Date.parse(done.updatedAt));
        expect((yield* historyOf)[0]).toBe("Shipped in the release now running everywhere.");
        yield* closeByRelease(closed.updatedAt).pipe(Effect.flip);
        // The user's Undo puts the row back without the release's record.
        yield* dismiss(false, closed.updatedAt);
        expect((yield* payouts).closed).toBeUndefined();
        expect((yield* payouts).dismissedAt).toBeUndefined();
      }),
    ),
  );

  it.effect("lets only the coordinator change closed work, while the user can still undo", () =>
    assistantTest(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        yield* tools.set(COORDINATOR, DONE);
        yield* tools.set(COORDINATOR, { id: "payouts", kind: "done", close: "shipped" });
        const closed = yield* payouts;
        for (const change of [
          { kind: "in-progress", summary: "Resumed" },
          { kind: "done", summary: "Paid" },
          { kind: "done", remove: true },
        ] as const) {
          const refused = yield* tools
            .set(ASSISTANT, { projectId: PROJECT_ID, id: "payouts", ...change })
            .pipe(Effect.flip);
          expect(refused.message).toContain("can change shipped or closed work");
        }
        const model = yield* dispatch({
          type: "project.status.set",
          commandId: nextCommandId(),
          projectId: PROJECT_ID,
          actor: "status-model",
          expectedRevision: closed.updatedAt,
          change: { kind: "upsert", id: "payouts", statusKind: "in-progress", summary: "Resumed" },
          createdAt: NOW,
        }).pipe(Effect.flip);
        expect(model.message).toContain("can change shipped or closed work");
        expect(yield* payouts).toEqual(closed);
        yield* dismiss(false, closed.updatedAt);
        expect((yield* payouts).closed).toBeUndefined();
        expect((yield* payouts).dismissedAt).toBeUndefined();
      }),
    ),
  );

  it.effect("never closes unfinished work or open questions in the save that finishes them", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const close = tools.set(COORDINATOR, { ...DONE, close: "shipped" }).pipe(Effect.flip);
        const refused = Effect.gen(function* () {
          expect((yield* close).message).toContain("Only work already saved as done");
        });
        yield* refused;
        for (const open of [
          { ...DONE, kind: "in-progress", state: "working" },
          { ...DONE, kind: "your-move", state: "needs-you", action: "Sign in" },
          {
            ...DONE,
            kind: "decide",
            state: "needs-you",
            question: "Ship it?",
            recommendation: "Yes",
            answer: "Ship it",
          },
        ] as const) {
          yield* tools.set(COORDINATOR, open);
          const before = yield* payouts;
          yield* refused;
          expect(yield* payouts).toEqual(before);
        }
      }),
    ),
  );

  it.effect("moves a line between releases in the turn the user asked for it", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const outcomes = ["Built", "Tested", "In the build"].map((label) => ({
          label,
          complete: false,
        }));
        yield* tools.set(COORDINATOR, {
          ...DONE,
          kind: "in-progress",
          outcomes,
          nextDeploy: false,
        });
        yield* userMessage("Put payouts in the next deploy");
        const move = (change: { nextDeploy?: boolean; deployVersion?: string }) =>
          tools
            .set(COORDINATOR, { id: "payouts", kind: "in-progress", ...change })
            .pipe(Effect.andThen(payouts));
        expect(yield* move({ nextDeploy: true, deployVersion: "1.2.3" })).toMatchObject({
          nextDeploy: true,
          deployVersion: "1.2.3",
        });
        expect((yield* move({ deployVersion: "1.3.0" })).deployVersion).toBe("1.3.0");
        const out = yield* move({ nextDeploy: false });
        expect(out.nextDeploy).toBe(false);
        expect(out).not.toHaveProperty("deployVersion");
      }),
    ),
  );

  it.effect("reopens only what was closed, never what the user checked off", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const close = (as: "shipped" | "closed" | "reopen") =>
          tools.set(COORDINATOR, { id: "payouts", kind: "done", close: as });
        const refused = Effect.gen(function* () {
          expect((yield* close("reopen").pipe(Effect.flip)).message).toContain("can be reopened");
        });
        yield* tools.set(COORDINATOR, DONE);
        yield* refused;
        yield* dismiss(true, (yield* payouts).updatedAt);
        const { dismissedAt } = yield* payouts;
        yield* refused;
        yield* TestClock.adjust("1 minute");
        yield* close("shipped");
        expect((yield* payouts).dismissedAt).toBe(dismissedAt);
        yield* refused;
        yield* dismiss(false, (yield* payouts).updatedAt);
        // Correcting how a row was closed leaves it possible to reopen.
        yield* close("shipped");
        yield* TestClock.adjust("1 minute");
        yield* close("closed");
        yield* close("reopen");
        expect((yield* payouts).dismissedAt).toBeUndefined();
      }),
    ),
  );

  it.effect("keeps the user's Undo of a finished action after the coordinator closes it", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const act = (action: "done" | "undo-done", version: string) =>
          Effect.flatMap(DateTime.now, (now) =>
            dispatch({
              type: "project.status.action",
              commandId: nextCommandId(),
              projectId: PROJECT_ID,
              coordinatorThreadId: COORDINATOR,
              statusId: "payouts",
              version,
              action,
              taskId: TaskId.make("undo-task"),
              createdAt: DateTime.formatIso(now),
            }),
          );
        const move = { action: "Sign in", url: "https://example.com/sign-in" };
        yield* tools.set(COORDINATOR, { ...DONE, kind: "your-move", state: "needs-you", ...move });
        const version = (yield* payouts).kindSince!;
        yield* TestClock.adjust("1 minute");
        yield* act("done", version);
        yield* closeByRelease((yield* payouts).updatedAt).pipe(Effect.flip);
        yield* tools.set(COORDINATOR, { id: "payouts", kind: "done", close: "shipped" });
        // An edit after closing keeps it too.
        yield* tools.set(COORDINATOR, { id: "payouts", kind: "done", detail: "Live everywhere." });
        expect((yield* payouts).closed?.as).toBe("shipped");
        yield* TestClock.adjust("1 minute");
        yield* act("undo-done", version);
        const restored = yield* payouts;
        expect(restored).toMatchObject({ kind: "your-move", state: "needs-you", ...move });
        for (const key of ["closed", "dismissedAt", "userDoneFrom", "doneAt"])
          expect(restored).not.toHaveProperty(key);
      }),
    ),
  );

  it.effect("keeps the task of an action the user added to Tasks after closing it", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const taskId = TaskId.make("added-task");
        yield* tools.set(COORDINATOR, {
          ...DONE,
          kind: "your-move",
          state: "needs-you",
          action: "Sign in",
        });
        const version = (yield* payouts).kindSince!;
        for (const action of ["prepare-task", "task-added"] as const)
          yield* dispatch({
            type: "project.status.action",
            commandId: nextCommandId(),
            projectId: PROJECT_ID,
            coordinatorThreadId: COORDINATOR,
            statusId: "payouts",
            version,
            action,
            taskId,
            createdAt: version,
          });
        yield* closeByRelease((yield* payouts).updatedAt).pipe(Effect.flip);
        yield* tools.set(COORDINATOR, { id: "payouts", kind: "done", close: "shipped" });
        yield* tools.set(COORDINATOR, { id: "payouts", kind: "done", detail: "Live everywhere." });
        const closed = yield* payouts;
        expect(closed).toMatchObject({ taskId, taskAddedFrom: version, closed: { as: "shipped" } });
        expect(closed).not.toHaveProperty("userDoneFrom");
      }),
    ),
  );

  it.effect("skips scheduled rows, retired boards and rows the user finished on a release", () =>
    Effect.gen(function* () {
      const row: ProjectStatus = {
        id: "payouts",
        title: "Payouts",
        summary: "Ready",
        state: "done",
        kind: "done",
        updatedAt: NOW,
      };
      const release = (status: ProjectStatus, retiredAt?: string) =>
        decideStatusDismiss(
          {
            projects: [
              {
                id: PROJECT_ID,
                deletedAt: null,
                assistant: {
                  coordinatorThreadId: COORDINATOR,
                  statuses: [status],
                  ...(retiredAt ? { retiredAt } : {}),
                },
              },
            ],
            threads: [],
          } as unknown as OrchestrationReadModel,
          {
            type: "project.status.close",
            commandId: nextCommandId(),
            projectId: PROJECT_ID,
            statusId: "payouts",
            updatedAt: NOW,
            as: "shipped",
            text: "Shipped.",
            createdAt: NOW,
          },
        );
      yield* release(row);
      for (const skipped of [
        release({ ...row, scheduleId: "daily" }),
        release({ ...row, userDoneFrom: NOW }),
        release({ ...row, taskId: TaskId.make("added"), taskAddedFrom: NOW }),
        release(row, NOW),
      ])
        expect((yield* skipped.pipe(Effect.flip)).message).toContain(
          "cannot be closed by a release",
        );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("hides closed work from older clients, whose writes keep the record", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        yield* tools.set(COORDINATOR, DONE);
        yield* tools.set(COORDINATOR, { id: "payouts", kind: "done", close: "shipped" });
        yield* tools.set(COORDINATOR, { ...PAYOUTS, id: "other", title: "Other" });
        const marker = yield* readMarker(PROJECT_ID);
        const encoded = yield* encodeRows(marker!.statuses!);
        const read = yield* readRowsAsOlderClient(encoded);
        expect(read.map((row) => row.id)).toEqual(["payouts", "other"]);
        expect(read[0]).not.toHaveProperty("closed");
        expect(read.filter((row) => !row.dismissedAt).map((row) => row.id)).toEqual(["other"]);
        const { closed } = yield* payouts;
        expect(closed).toBeDefined();
        // An older client acts through commands, never by sending the row back.
        yield* dismiss(true, read[0]!.updatedAt).pipe(Effect.flip);
        yield* tools.set(COORDINATOR, { id: "payouts", kind: "done", detail: "Checked again." });
        expect((yield* payouts).closed).toEqual(closed);
      }),
    ),
  );

  const DONE = {
    kind: "done",
    id: "payouts",
    title: "Payouts",
    summary: "Shipped to every inspector.",
    state: "done",
  } as const;

  const dismiss = (dismissed: boolean, updatedAt: string, statusId = "payouts") =>
    Effect.flatMap(DateTime.now, (now) =>
      dispatch({
        type: "project.status.dismiss",
        commandId: nextCommandId(),
        projectId: PROJECT_ID,
        statusId,
        updatedAt,
        dismissed,
        createdAt: DateTime.formatIso(now),
      }),
    );

  it.effect("hides a done row for the user and brings it back on undo, keeping the record", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        yield* tools.set(COORDINATOR, DONE);
        yield* TestClock.adjust("1 minute");
        yield* dismiss(true, NOW);
        const hidden = statusOf(yield* readMarker(PROJECT_ID), "payouts");
        expect(hidden.dismissedAt).toBe("2026-10-28T12:01:00.000Z");
        // A user action, not the coordinator checking in.
        expect(hidden.updatedAt).toBe(NOW);
        expect(visibleProjectStatuses((yield* readMarker(PROJECT_ID)).statuses ?? [])).toEqual([]);

        yield* dismiss(false, NOW);
        const shown = statusOf(yield* readMarker(PROJECT_ID), "payouts");
        expect(shown).toEqual({ ...hidden, dismissedAt: undefined });
        expect(shown.dismissedAt).toBeUndefined();
      }),
    ),
  );

  it.effect("refuses a stale check-off once the row is active again", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        yield* tools.set(COORDINATOR, DONE);
        yield* TestClock.adjust("1 minute");
        // The coordinator reopens it with a question after the user saw it done.
        yield* tools.set(COORDINATOR, { ...PAYOUTS, deadline: "" });
        const stale = yield* dismiss(true, NOW).pipe(Effect.flip);
        expect(stale.message).toContain("updated this workstream since you saw it");
        // Even at the current version, only a done row can be checked off.
        const current = statusOf(yield* readMarker(PROJECT_ID), "payouts").updatedAt;
        const active = yield* dismiss(true, current).pipe(Effect.flip);
        expect(active.message).toContain("updated this workstream since you saw it");
        const marker = yield* readMarker(PROJECT_ID);
        expect(statusOf(marker, "payouts").dismissedAt).toBeUndefined();
        expect(countStatusesNeedingUser(marker.statuses)).toBe(1);
      }),
    ),
  );

  it.effect("shows a checked-off row again when the coordinator moves it off done", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        yield* tools.set(COORDINATOR, DONE);
        yield* dismiss(true, NOW);
        // Staying done keeps it hidden.
        yield* tools.set(COORDINATOR, {
          kind: "done",
          id: "payouts",
          summary: "Shipped; 1099s filed.",
        });
        expect(statusOf(yield* readMarker(PROJECT_ID), "payouts").dismissedAt).toBeDefined();
        // A new question on it is never hidden.
        yield* tools.set(COORDINATOR, { ...PAYOUTS, deadline: "" });
        const marker = yield* readMarker(PROJECT_ID);
        expect(statusOf(marker, "payouts").dismissedAt).toBeUndefined();
        expect(countStatusesNeedingUser(marker.statuses)).toBe(1);
        // Undo after that is refused rather than rewriting anything.
        const undo = yield* dismiss(false, NOW).pipe(Effect.flip);
        expect(undo.message).toContain("already showing");
        expect(statusOf(yield* readMarker(PROJECT_ID), "payouts").decision?.question).toBe(
          PAYOUTS.question,
        );
      }),
    ),
  );

  it.effect("keeps the coordinator's newer edits when the user undoes", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        yield* tools.set(COORDINATOR, DONE);
        yield* dismiss(true, NOW);
        yield* TestClock.adjust("1 minute");
        yield* tools.set(COORDINATOR, {
          kind: "done",
          id: "payouts",
          summary: "Shipped; 1099s filed.",
        });
        yield* dismiss(false, NOW);
        const shown = statusOf(yield* readMarker(PROJECT_ID), "payouts");
        expect(shown.summary).toBe("Shipped; 1099s filed.");
        expect(shown.updatedAt).toBe("2026-10-28T12:01:00.000Z");
        expect(shown.dismissedAt).toBeUndefined();
      }),
    ),
  );

  it.effect("keeps checked-off history when adding a workstream", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        for (let index = 0; index < 4; index += 1) {
          yield* tools.set(COORDINATOR, {
            kind: "done",
            id: `w${index}`,
            title: `Workstream ${index}`,
            summary: "Done.",
            state: "done",
          });
        }
        yield* dismiss(true, NOW, "w3");
        yield* TestClock.adjust("1 minute");
        yield* dismiss(true, NOW, "w1");
        yield* tools.set(COORDINATOR, {
          kind: "in-progress",
          id: "next",
          title: "Next",
          summary: "Starting.",
        });
        const ids = ((yield* readMarker(PROJECT_ID)).statuses ?? []).map((status) => status.id);
        expect(ids).toHaveLength(5);
        expect(ids).toContain("w3");
        expect(ids).toContain("w1");
        expect(ids).toContain("next");
      }),
    ),
  );
});

describe("Stalled rows", () => {
  const MINUTE = 60_000;
  const at = (minutes: number) => TestClock.setTime(Date.parse(NOW) + minutes * MINUTE);
  const nudges = Effect.map(messagesOf(COORDINATOR), (messages) =>
    messages.filter((message) => message.messageId.includes(":stalled:")),
  );
  const PDF_ROW = {
    kind: "in-progress",
    id: "pdf",
    title: "Report PDF export",
    summary: "Photo grids still break across pages.",
    state: "working",
    agents: [PDF],
  } as const;

  it.effect(
    "rejects unrelated, cyclic, deleted and colliding placements on writes and refresh",
    () =>
      withSeededEngine(
        Effect.gen(function* () {
          const store = yield* RemoteAgentStore;
          const tools = yield* statusTools;
          const manager = ThreadId.make("lead");
          const cycle = ThreadId.make("loop");
          yield* createThread(manager, PROJECT_ID, "Lead", COORDINATOR);
          yield* createThread(cycle, PROJECT_ID, "manager: loop");
          const sql = yield* SqlClient.SqlClient;
          // Model imported history, including a cycle that local creation would reject.
          yield* sql`UPDATE orchestration_events
        SET event_type = 'thread.history-restored',
            payload_json = json_object('event', json_object('type', 'thread.created',
              'payload', json_set(payload_json, '$.createdByThreadId',
                CASE WHEN stream_id = ${cycle} THEN ${cycle} ELSE ${COORDINATOR} END)))
        WHERE event_type = 'thread.created' AND stream_id IN (${manager}, ${cycle})`;
          const snapshots = yield* ProjectionSnapshotQuery;
          const refresh = Effect.map(
            snapshots.getProjectShells([PROJECT_ID]),
            (projects) =>
              projects[0]?.assistant?.statuses?.find((status) => status.id === "pdf")?.remoteAgents,
          );
          const record = makeRecord({
            homeProjectId: PROJECT_ID,
            creatorThreadId: manager,
            lastPhase: "running",
            createdAt: NOW,
          });
          const row = { ...PDF_ROW, agents: [record.threadId] };
          yield* store.put(record);
          yield* tools.set(COORDINATOR, row);
          expect(yield* refresh).toHaveLength(1);
          yield* dispatch({ type: "thread.delete", threadId: manager, commandId: nextCommandId() });
          for (const creatorThreadId of [manager, OTHER_COORDINATOR, SALES, cycle, "missing"]) {
            yield* store.put({ ...record, creatorThreadId });
            expect((yield* tools.set(COORDINATOR, row).pipe(Effect.flip)).message).toContain(
              "is not a thread",
            );
            expect(yield* refresh).toBeUndefined();
          }
          yield* createThread(manager, PROJECT_ID, "manager: recreated");
          yield* store.put(record);
          expect((yield* tools.set(COORDINATOR, row).pipe(Effect.flip)).message).toContain(
            "is not a thread",
          );
          yield* store.put({ ...record, creatorThreadId: COORDINATOR, threadId: PDF });
          expect((yield* tools.set(COORDINATOR, PDF_ROW).pipe(Effect.flip)).message).toContain(
            "is not a thread",
          );
        }),
      ),
  );

  it.effect("keeps lost placement history but rejects linking it again", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const store = yield* RemoteAgentStore;
        const tools = yield* statusTools;
        const record = makeRecord({ homeProjectId: PROJECT_ID, creatorThreadId: COORDINATOR });
        const row = { ...PDF_ROW, agents: [record.threadId] };
        yield* store.put(record);
        yield* tools.set(COORDINATOR, row);
        yield* store.put({ ...record, state: "lost", endedAt: NOW });
        expect((yield* tools.set(COORDINATOR, row).pipe(Effect.flip)).message).toContain(
          "is not a thread",
        );
        const saved = yield* tools.set(COORDINATOR, {
          kind: "in-progress",
          id: row.id,
          summary: "Recovering the export.",
        });
        expect(saved.status?.agents).toEqual(row.agents);
        expect(saved.status?.remoteAgents).toMatchObject([{ state: "lost" }]);
      }),
    ),
  );

  for (const conflict of ["foreign", "deleted", "placement", "foreign placement"] as const) {
    it.effect(`ignores a ${conflict} shell collision for warnings and stall nudges`, () =>
      withSeededEngine(
        Effect.gen(function* () {
          const tools = yield* statusTools;
          const reactor = yield* StatusDeadlineReactor.StatusDeadlineReactor;
          const sql = yield* SqlClient.SqlClient;
          yield* tools.set(COORDINATOR, PDF_ROW);
          // A pending approval would keep a valid local agent live indefinitely.
          yield* sql`UPDATE projection_threads SET pending_approval_count = 1 WHERE thread_id = ${PDF}`;
          if (conflict === "placement" || conflict === "foreign placement") {
            const store = yield* RemoteAgentStore;
            yield* store.put(
              makeRecord({
                homeProjectId: conflict === "placement" ? PROJECT_ID : OTHER_PROJECT_ID,
                creatorThreadId: conflict === "placement" ? COORDINATOR : OTHER_COORDINATOR,
                threadId: PDF,
                lastPhase: "running",
              }),
            );
          } else if (conflict === "foreign") {
            yield* sql`UPDATE projection_threads SET project_id = ${OTHER_PROJECT_ID} WHERE thread_id = ${PDF}`;
          } else {
            yield* sql`UPDATE projection_threads SET deleted_at = ${NOW} WHERE thread_id = ${PDF}`;
          }
          const saved = yield* tools.set(COORDINATOR, {
            kind: "in-progress",
            id: PDF_ROW.id,
            summary: "Checking the export.",
          });
          expect(saved.warning).toContain("none of its agents is running");
          yield* at(16);
          expect((yield* tools.list(COORDINATOR)).stalled?.[0]?.id).toBe(PDF_ROW.id);
          yield* reactor.sweep;
          expect(yield* nudges).toHaveLength(0);
        }),
      ),
    );
  }

  it.effect("projects a manager-created linked worker through peer loss and recovery", () => {
    const now = Date.parse(NOW);
    const machineId = "test-host";
    const projectId = "peer-project";
    const label = "Office-1";
    const offer = {
      environmentId: machineId,
      machine: label,
      execution: { manager: true, worker: true, standing: true },
      managerCapable: true,
      headroom: 40,
      expiresAt: now + 10_000,
    };
    const peer = makeFakePeer({ machineId });
    const machines = Layer.succeed(AgentMachines, {
      ...peer.service,
      linked: Effect.succeed([{ id: machineId, label }]),
      placementInputs: () =>
        Effect.succeed({
          settings: {
            mode: "single",
            singleMachineId: machineId,
            localPreference: 50,
            allowLocalFallback: false,
            machines: {
              [machineId]: {
                label,
                baseUrl: "https://example.test",
                enabled: true,
                preference: 50,
              },
            },
          },
          localOnly: false,
          candidates: [
            { id: "local", label: "Local", capacity: null, ineligibleReason: "local unavailable" },
            { id: machineId, label, ineligibleReason: null, capacity: offer },
          ],
          peerProjectIds: new Map([[machineId, projectId]]),
        }),
    });
    const linked = TestHandlers.pipe(
      Layer.provide(
        FileSystem.layerNoop({
          readDirectory: () => Effect.succeed([]),
          readFileString: () => Effect.succeed(""),
        }),
      ),
      Layer.provideMerge(RemoteAgentsLive),
      Layer.provideMerge(machines),
      Layer.provideMerge(Layer.mock(AgentCompletionReactor)({ enqueueProject: () => Effect.void })),
      Layer.provideMerge(TestEngine),
      Layer.provideMerge(MemoryRemoteAgentStore),
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(now);
      yield* seed;
      const manager = ThreadId.make("lead");
      yield* createThread(manager, PROJECT_ID, "Lead", COORDINATOR);
      yield* dispatch({ type: "thread.pin", commandId: nextCommandId(), threadId: manager });
      const tools = yield* statusTools;
      const worker = yield* tools.create(manager, {
        title: "Check export",
        message: "Verify the PDF.",
        machine: machineId,
      });
      expect(worker.machineLabel).toBe(label);
      const record = yield* (yield* RemoteAgentStore).list;
      expect(record).toMatchObject([
        { creatorThreadId: manager, threadId: worker.threadId, homeProjectId: PROJECT_ID },
      ]);
      const row = { ...PDF_ROW, agents: [worker.threadId] };
      const saved = yield* tools.set(COORDINATOR, row);
      expect(saved.status?.remoteAgents).toMatchObject([
        { threadId: worker.threadId, phase: "starting" },
      ]);
      expect((yield* tools.set(OTHER_COORDINATOR, row).pipe(Effect.flip)).message).toContain(
        "is not a thread in this Project",
      );
      const bridge = yield* makeRemoteAgentBridge;
      const snapshots = yield* ProjectionSnapshotQuery;
      const refresh = Effect.map(
        snapshots.getProjectShells([PROJECT_ID]),
        (projects) => projects[0]?.assistant?.statuses?.find((s) => s.id === row.id)?.remoteAgents,
      );
      const thread = peer.threads.get(worker.threadId);
      if (!thread) throw new Error("Missing linked thread");
      const turnId = TurnId.make("export-turn");
      peer.threads.set(worker.threadId, {
        ...thread,
        updatedAt: NOW,
        latestTurn: {
          turnId,
          state: "running",
          requestedAt: NOW,
          startedAt: NOW,
          completedAt: null,
          assistantMessageId: null,
        },
        session: {
          threadId: worker.threadId,
          status: "running",
          providerName: "codex",
          runtimeMode: worker.runtimeMode,
          activeTurnId: turnId,
          lastError: null,
          updatedAt: NOW,
        },
      });
      yield* bridge.pollOnce;
      expect(yield* refresh).toMatchObject([{ threadId: worker.threadId, phase: "running" }]);
      peer.state.reachable = false;
      yield* bridge.pollOnce;
      expect(yield* refresh).toMatchObject([{ threadId: worker.threadId, unreachableSince: NOW }]);
      peer.state.reachable = true;
      yield* TestClock.adjust("6 seconds");
      yield* bridge.pollOnce;
      const recovered = yield* refresh;
      expect(recovered).toMatchObject([{ threadId: worker.threadId, phase: "running" }]);
      expect(recovered?.[0]?.unreachableSince).toBeUndefined();
      expect(peer.commands.map((command) => command.type)).toEqual([
        "thread.create",
        "thread.turn.start",
      ]);
    }).pipe(
      Effect.provide(linked),
      Effect.provideService(HostTimeZoneSource, () => ({ zone: "UTC", processZone: "UTC" })),
    );
  });

  for (const managed of [false, true]) {
    it.effect(
      `follows a ${managed ? "managed" : "direct"} remote placement through work, disconnect and completion`,
      () =>
        withSeededEngine(
          Effect.gen(function* () {
            const store = yield* RemoteAgentStore;
            const tools = yield* statusTools;
            const reactor = yield* StatusDeadlineReactor.StatusDeadlineReactor;
            const manager = ThreadId.make("manager");
            if (managed) {
              const lead = ThreadId.make("lead");
              yield* createThread(lead, PROJECT_ID, "Lead", COORDINATOR);
              yield* createThread(manager, PROJECT_ID, "Research", lead);
            }
            const record = makeRecord({
              homeProjectId: PROJECT_ID,
              creatorThreadId: managed ? manager : COORDINATOR,
              lastPhase: "running",
              createdAt: NOW,
            });
            yield* store.put(record);
            const row = { ...PDF_ROW, agents: [record.threadId] };
            const saved = yield* tools.set(COORDINATOR, row);
            expect(saved.warning).toBeUndefined();
            expect(saved.status?.remoteAgents).toMatchObject([
              { title: "Pricing", machineId: "mini", phase: "running" },
            ]);
            const foreign = yield* tools.set(OTHER_COORDINATOR, row).pipe(Effect.flip);
            expect(foreign.message).toContain("is not a thread in this Project");
            yield* at(30);
            yield* reactor.sweep;
            expect(yield* nudges).toHaveLength(0);
            const unreachableSince = DateTime.formatIso(yield* DateTime.now);
            yield* store.put({ ...record, lastPhase: "stale", unreachableSince });
            expect((yield* tools.list(COORDINATOR)).stalled).toBeUndefined();
            yield* at(44);
            yield* reactor.sweep;
            expect(yield* nudges).toHaveLength(0);
            yield* at(45);
            yield* reactor.sweep;
            yield* reactor.sweep;
            expect(yield* nudges).toHaveLength(0);
            expect((yield* tools.list(COORDINATOR)).stalled?.[0]?.id).toBe("pdf");
            yield* store.put({ ...record, lastPhase: "completed" });
            expect(
              (yield* tools.list(COORDINATOR, ["agents"], { stale: true })).statuses.map(
                (status) => status.id,
              ),
            ).toEqual(["pdf"]);
            expect((yield* tools.set(COORDINATOR, row)).warning).toContain(
              "none of its agents is running",
            );
          }),
        ),
    );
  }
  it.effect("does not nudge the coordinator when no linked agent has run for 15 minutes", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const reactor = yield* StatusDeadlineReactor.StatusDeadlineReactor;
        yield* tools.set(COORDINATOR, PDF_ROW);

        yield* at(14);
        yield* reactor.sweep;
        expect(yield* nudges).toHaveLength(0);

        yield* at(15);
        yield* reactor.sweep;
        yield* reactor.sweep;
        yield* at(90);
        yield* reactor.sweep;
        expect(yield* nudges).toHaveLength(0);
      }),
    ),
  );

  it.effect(
    "keeps a relinked row alive while the manager's workers run, then closes it for good",
    () =>
      withSeededEngine(
        Effect.gen(function* () {
          const tools = yield* statusTools;
          const reactor = yield* StatusDeadlineReactor.StatusDeadlineReactor;
          const manager = ThreadId.make("lead");
          const workers = [ThreadId.make("worker-a"), ThreadId.make("worker-b")];
          const session = (threadId: ThreadId, minutes: number, running: boolean) => {
            const at = DateTime.formatIso(
              DateTime.add(DateTime.makeUnsafe(NOW), { milliseconds: minutes * MINUTE }),
            );
            return dispatch({
              type: "thread.session.set",
              commandId: nextCommandId(),
              threadId,
              session: {
                threadId,
                status: running ? "running" : "ready",
                providerName: "codex",
                runtimeMode: "full-access",
                activeTurnId: running ? TurnId.make(`turn-${threadId}`) : null,
                lastError: null,
                updatedAt: at,
              },
              createdAt: at,
            });
          };
          yield* createThread(manager, PROJECT_ID, "manager: lead", COORDINATOR);
          for (const worker of workers) yield* createThread(worker, PROJECT_ID, worker, manager);
          yield* tools.set(COORDINATOR, { ...PDF_ROW, agents: [manager] });

          // Session updates stand in for the workers starting and the manager going idle.
          // They are not an accepted follow-up; delayedResultStatus.test.ts covers that path.
          yield* at(1);
          yield* session(manager, 1, true);
          for (const worker of workers) yield* session(worker, 1, true);
          yield* at(2);
          yield* session(manager, 2, false);
          yield* at(40);
          yield* reactor.sweep;
          expect(yield* nudges).toHaveLength(0);
          expect((yield* tools.list(COORDINATOR)).stalled ?? []).toEqual([]);

          // The coordinator links the workers that are actually running.
          const relinked = yield* tools.set(COORDINATOR, {
            kind: "in-progress",
            id: "pdf",
            summary: "Workers verify the export.",
            agents: [manager, ...workers],
          });
          expect(relinked.warning).toBeUndefined();
          expect(statusOf(yield* readMarker(PROJECT_ID), "pdf").agents).toEqual([
            manager,
            ...workers,
          ]);
          yield* at(90);
          yield* reactor.sweep;
          expect(yield* nudges).toHaveLength(0);

          // Workers finish and the coordinator records the completion.
          yield* at(95);
          for (const worker of workers) yield* session(worker, 95, false);
          const done = yield* tools.set(COORDINATOR, {
            kind: "done",
            id: "pdf",
            state: "done",
            summary: "Export verified.",
          });
          expect(done.warning).toBeUndefined();
          yield* at(600);
          yield* reactor.sweep;
          expect(yield* nudges).toHaveLength(0);
          expect(statusOf(yield* readMarker(PROJECT_ID), "pdf").state).toBe("done");
        }),
      ),
  );

  it.effect("keeps stall checks silent across row updates", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const reactor = yield* StatusDeadlineReactor.StatusDeadlineReactor;
        yield* tools.set(COORDINATOR, PDF_ROW);
        yield* at(20);
        yield* reactor.sweep;
        expect(yield* nudges).toHaveLength(0);

        yield* at(30);
        yield* tools.set(COORDINATOR, {
          kind: "in-progress",
          id: "pdf",
          summary: "Waiting on a font fix upstream.",
        });
        yield* at(44);
        yield* reactor.sweep;
        expect(yield* nudges).toHaveLength(0);
        yield* at(45);
        yield* reactor.sweep;
        expect(yield* nudges).toHaveLength(0);

        // Closing the row ends it: done rows never stall.
        yield* tools.set(COORDINATOR, {
          kind: "done",
          id: "pdf",
          state: "done",
          summary: "Shipped.",
        });
        yield* at(600);
        yield* reactor.sweep;
        expect(yield* nudges).toHaveLength(0);
      }),
    ),
  );

  it.effect("uses time since the last update for a working row with no agents", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const reactor = yield* StatusDeadlineReactor.StatusDeadlineReactor;
        yield* tools.set(COORDINATOR, {
          kind: "in-progress",
          id: "copy",
          title: "Copy",
          summary: "Drafting.",
        });
        yield* tools.set(COORDINATOR, {
          kind: "queued",
          id: "later",
          title: "Later",
          summary: "After copy.",
          state: "queued",
        });
        yield* at(45);
        yield* reactor.sweep;
        expect(yield* nudges).toHaveLength(0);
        const listed = yield* tools.list(COORDINATOR);
        expect(listed.stalled).toEqual([{ id: "copy", reason: "No update for 45m" }]);
      }),
    ),
  );

  it.effect("warns on a write that claims work no agent is running", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const linked = yield* tools.set(COORDINATOR, PDF_ROW);
        expect(linked.warning).toContain("none of its agents is running");
        const bare = yield* tools.set(COORDINATOR, {
          kind: "in-progress",
          id: "copy",
          title: "Copy",
          summary: "Drafting.",
        });
        expect(bare.warning).toContain("no agent linked");
        const done = yield* tools.set(COORDINATOR, {
          kind: "done",
          id: "pdf",
          state: "done",
          summary: "Done.",
        });
        expect(done.warning).toBeUndefined();
        const queued = yield* tools.set(COORDINATOR, {
          kind: "queued",
          id: "copy",
          state: "queued",
        });
        expect(queued.warning).toBeUndefined();
      }),
    ),
  );

  it.effect("settles an agent without prompting for board upkeep", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        yield* tools.set(COORDINATOR, PDF_ROW);
        const settled = yield* tools.settle(COORDINATOR, { agent: PDF });
        expect(settled.statusReminder).toBeUndefined();
        const saved = yield* tools.set(COORDINATOR, {
          kind: "in-progress",
          id: "pdf",
          summary: "Awaiting review.",
        });
        expect(saved.stale).toEqual([
          {
            id: "pdf",
            title: "Report PDF export",
            reason: "All linked agents settled or completed",
          },
        ]);
      }),
    ),
  );

  it.effect("records whether the user answered with the recommendation or a reply", () =>
    withSeededEngine(
      Effect.gen(function* () {
        yield* userMessage("Ask about the payout pilot");
        const tools = yield* statusTools;
        const saved = yield* tools.set(COORDINATOR, PAYOUTS);
        const decision = saved.status!.decision!;
        const send = (text: string) =>
          dispatch({
            type: "thread.message.user.append",
            commandId: nextCommandId(),
            threadId: COORDINATOR,
            message: { messageId: MessageId.make(`m-${commandCounter}`), text, attachments: [] },
            createdAt: NOW,
          });
        yield* send(
          `Re: Payouts [status:payouts@${Date.parse(decision.openedAt)}]\n\nPilot with 5`,
        );
        expect(statusOf(yield* readMarker(PROJECT_ID), "payouts").decision?.answeredWith).toBe(
          "recommendation",
        );

        const asked = yield* tools.set(COORDINATOR, {
          kind: "decide",
          id: "payouts",
          question: "Which three?",
          answer: "These three",
        });
        yield* send(
          statusReplyText("Payouts", "Pick the Austin ones.", {
            statusId: "payouts",
            openedAt: asked.status!.decision!.openedAt,
          }),
        );
        expect(statusOf(yield* readMarker(PROJECT_ID), "payouts").decision?.answeredWith).toBe(
          "reply",
        );
      }),
    ),
  );
});

describe("board hygiene on tool calls", () => {
  it.effect("retains thirty closed rows when admitting a new workstream", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        for (let index = 0; index < 30; index++) {
          yield* tools.set(COORDINATOR, {
            kind: "done",
            id: `d${index}`,
            title: `Done ${index}`,
            summary: "Shipped",
            state: "done",
          });
          yield* tools.set(COORDINATOR, { kind: "done", id: `d${index}`, close: "shipped" });
        }
        yield* TestClock.adjust("24 hours");
        yield* tools.set(COORDINATOR, {
          kind: "queued",
          id: "next",
          title: "Next",
          summary: "Starting",
          state: "queued",
        });
        expect((yield* tools.list(COORDINATOR)).statuses.map((row) => row.id)).toEqual(["next"]);
        expect(
          (yield* tools.list(COORDINATOR, ["agents"], { includeHidden: true })).statuses,
        ).toHaveLength(31);
      }),
    ),
  );

  it.effect("reports an old open decision even when its summary was just updated", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        yield* tools.set(COORDINATOR, PAYOUTS);
        yield* TestClock.adjust("3 days");
        const saved = yield* tools.set(COORDINATOR, {
          kind: "decide",
          id: "payouts",
          summary: "Waiting for the pilot decision.",
        });
        expect(saved.stale).toEqual([
          { id: "payouts", title: "Payouts", reason: "Decision open for 3+ days" },
        ]);
      }),
    ),
  );
  it.effect("includes the whole visible board on writes and filters reads", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        for (let index = 0; index < 16; index++) {
          const saved = yield* tools.set(COORDINATOR, {
            kind: "queued",
            id: `q${index}`,
            title: `Queued ${index}`,
            summary: "Waiting",
            state: "queued",
          });
          expect(saved).not.toHaveProperty("boardWarning");
          expect(saved.stale).toEqual([]);
        }
        yield* TestClock.adjust("3 days");
        const removed = yield* tools.set(COORDINATOR, { kind: "queued", id: "q15", remove: true });
        expect(removed.stale).toHaveLength(8);
        expect(removed.staleRemaining).toBe(7);
        yield* tools.set(COORDINATOR, { kind: "queued", id: "q0", summary: "Next" });
        const listed = yield* tools.list(COORDINATOR, ["agents"], { stale: true });
        expect(listed.statuses).toHaveLength(14);
        expect(listed.statuses.every((s) => s.stale === "No update for 3+ days")).toBe(true);
      }),
    ),
  );

  it.effect(
    "preserves the completion time, retrieves closed work and supports pinning and reopening",
    () =>
      withSeededEngine(
        Effect.gen(function* () {
          const tools = yield* statusTools;
          yield* tools.set(COORDINATOR, {
            kind: "done",
            id: "pdf",
            title: "PDF",
            state: "done",
            summary: "Shipped",
          });
          yield* TestClock.adjust("23 hours");
          const edited = yield* tools.set(COORDINATOR, {
            kind: "done",
            id: "pdf",
            summary: "Published",
          });
          expect(edited.status?.doneAt).toBe(NOW);
          expect((yield* tools.list(COORDINATOR)).statuses).toHaveLength(1);
          yield* tools.set(COORDINATOR, { kind: "done", id: "pdf", close: "shipped" });
          expect((yield* tools.list(COORDINATOR)).statuses).toEqual([]);
          expect(
            (yield* tools.list(COORDINATOR, ["agents"], { includeHidden: true })).statuses[0]?.id,
          ).toBe("pdf");
          const pinned = yield* tools.set(COORDINATOR, { kind: "done", id: "pdf", pinned: true });
          expect(pinned.stale).toEqual([]);
          expect((yield* tools.list(COORDINATOR)).statuses).toEqual([]);
          expect(
            (yield* tools.list(COORDINATOR, ["agents"], { includeHidden: true })).statuses[0]
              ?.pinned,
          ).toBe(true);
          const reopened = yield* tools.set(COORDINATOR, {
            kind: "in-progress",
            id: "pdf",
            state: "working",
            pinned: false,
          });
          expect(reopened.status?.doneAt).toBeUndefined();
          expect(reopened.warning).toContain("no agent linked");
          expect(reopened.stale).toEqual([]);
        }),
      ),
  );
});

describe("typed board rows", () => {
  it.effect(
    "validates schedule ownership and excludes linked rows from lists, counts and nudges",
    () =>
      withSeededEngine(
        Effect.gen(function* () {
          const tools = yield* statusTools;
          const setSchedule = (projectId: ProjectId, id: string) =>
            dispatch({
              type: "project.meta.update",
              commandId: nextCommandId(),
              projectId,
              assistant: {
                schedules: [
                  {
                    id,
                    name: "Review",
                    cron: "0 9 * * *",
                    target: "coordinator",
                    enabled: false,
                    prompt: "Review the queue",
                  },
                ],
              },
            });
          yield* setSchedule(OTHER_PROJECT_ID, "other");
          yield* setSchedule(PROJECT_ID, "review");
          const base = {
            id: "review",
            title: "Review",
            summary: "Call the team",
            kind: "your-move",
            action: "Call Anna",
          } as const;
          const unlinked = yield* tools.set(COORDINATOR, base);
          expect(unlinked.needsYou).toBe(1); // Matching a schedule's name/id is insufficient.
          const denied = yield* tools
            .set(COORDINATOR, { ...base, scheduleId: "other" })
            .pipe(Effect.flip);
          expect(denied.message).toContain("in this Project");
          const linked = yield* tools.set(COORDINATOR, { ...base, scheduleId: "review" });
          expect(linked.status?.scheduleId).toBe("review");
          expect(linked.needsYou).toBe(0);
          expect((yield* tools.list(COORDINATOR)).statuses).toEqual([]);
          expect(
            (yield* tools.list(COORDINATOR, ["agents"], { includeHidden: true })).statuses.map(
              (row) => row.id,
            ),
          ).toEqual(["review"]);
          yield* TestClock.adjust("3 days");
          yield* (yield* StatusDeadlineReactor.StatusDeadlineReactor).sweep;
          expect(
            (yield* messagesOf(COORDINATOR)).filter((m) => m.messageId.endsWith(":age")),
          ).toEqual([]);
          const shown = yield* tools.set(COORDINATOR, { ...base, scheduleId: null });
          expect(shown.status?.scheduleId).toBeUndefined();
          expect(shown.needsYou).toBe(1);
        }),
      ),
  );

  it.effect("requires a kind on every write and the values that make each kind actionable", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const base = { id: "call", title: "Pilot", summary: "Follow up" };
        const refused = (input: StatusSetInput) =>
          tools.set(COORDINATOR, input).pipe(
            Effect.flip,
            Effect.map((e) => e.message),
          );
        expect(yield* refused({ ...base, state: "needs-you" })).toContain("requires kind");
        expect(yield* refused({ id: "call", remove: true })).toContain("requires kind");
        expect(yield* refused({ ...base, kind: "decide" })).toContain("recommended answer");
        expect(yield* refused({ ...base, kind: "your-move" })).toContain("needs an action");
        expect(yield* refused({ ...base, kind: "waiting" })).toContain("needs waitingOn");
        expect(
          yield* refused({
            ...base,
            kind: "your-move",
            action: "Call Anna",
            url: "javascript:alert(1)",
          }),
        ).toContain("http or https");
        const saved = yield* tools.set(COORDINATOR, {
          ...base,
          kind: "your-move",
          action: "Call Anna",
          url: "https://example.com/contact",
        });
        expect(saved.status).toMatchObject({
          state: "needs-you",
          kind: "your-move",
          action: "Call Anna",
          kindSince: NOW,
        });
        yield* TestClock.adjust("1 hour");
        const waiting = yield* tools.set(COORDINATOR, {
          id: "call",
          kind: "waiting",
          waitingOn: "Anna's reply",
          agents: [PDF],
        });
        expect(waiting.status).toMatchObject({
          state: "queued",
          kind: "waiting",
          waitingOn: "Anna's reply",
        });
        expect(waiting.status?.action).toBeUndefined();
        expect(waiting.status?.url).toBeUndefined();
        expect(waiting.warning).toBeUndefined();
        yield* TestClock.adjust("1 hour");
        const updated = yield* tools.set(COORDINATOR, {
          id: "call",
          kind: "waiting",
          summary: "Still pending",
        });
        expect(updated.status?.kindSince).toBe(waiting.status?.kindSince);
        expect((yield* tools.list(COORDINATOR)).stalled).toBeUndefined();
      }),
    ),
  );

  it.effect("keeps user action age warnings out of coordinator turns", () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        const reactor = yield* StatusDeadlineReactor.StatusDeadlineReactor;
        const messages = messagesOf(COORDINATOR).pipe(
          Effect.map((rows) => rows.filter((m) => m.messageId.endsWith(":action:age"))),
        );
        const initial = yield* tools.set(COORDINATOR, {
          id: "call",
          title: "Pilot",
          summary: "Check in",
          kind: "your-move",
          action: "Call Anna",
        });
        yield* TestClock.adjust("3 days");
        const same = yield* tools.set(COORDINATOR, {
          id: "call",
          kind: "your-move",
          summary: "Pending",
        });
        expect(same.status?.kindSince).toBe(initial.status?.kindSince);
        expect(same.stale?.[0]?.reason).toBe("User action open for 3+ days");
        yield* reactor.sweep;
        yield* reactor.sweep;
        expect(yield* messages).toHaveLength(0);
        const changed = yield* tools.set(COORDINATOR, {
          id: "call",
          kind: "your-move",
          action: "Email Anna",
        });
        expect(changed.status?.kindSince).not.toBe(initial.status?.kindSince);
        yield* TestClock.adjust("3 days");
        yield* reactor.sweep;
        expect(yield* messages).toHaveLength(0);
        yield* tools.set(COORDINATOR, { id: "call", kind: "waiting", waitingOn: "Pilot team" });
        yield* TestClock.adjust("3 days");
        yield* reactor.sweep;
        expect(yield* messages).toHaveLength(0);
      }),
    ),
  );
});

it.effect(
  "publishes one quiet decision to its owner and Assistant and accepts reads only on those threads",
  () =>
    assistantTest(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        yield* tools.set(COORDINATOR, { ...PAYOUTS, blocking: true });
        const engine = yield* OrchestrationEngineService;
        const receipts = yield* engine.streamDomainEvents.pipe(
          Stream.filter(
            (e) =>
              e.type === "thread.meta-updated" && e.payload.quietThread?.decisions.length === 1,
          ),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkScoped({ startImmediately: true }),
        );
        const environmentId = EnvironmentId.make("local");
        const start = yield* Quiet.QuietThreadReactor.pipe(
          Effect.provide(Quiet.layer),
          Effect.provideService(ServerEnvironment, {
            getEnvironmentId: Effect.succeed(environmentId),
            getDescriptor: Effect.succeed({
              environmentId,
              label: "Local",
            } as ExecutionEnvironmentDescriptor),
          }),
        );
        yield* start;
        const published = yield* Fiber.join(receipts);
        expect(published.map((e) => e.aggregateId)).toEqual([COORDINATOR, ASSISTANT]);
        const snapshots = yield* ProjectionSnapshotQuery;
        const shell = yield* snapshots.getShellSnapshot();
        const owner = shell.threads.find((t) => t.id === COORDINATOR)?.quietThread;
        const assistant = shell.threads.find((t) => t.id === ASSISTANT)?.quietThread;
        expect(owner?.decisions[0]?.question).toBe(PAYOUTS.question);
        expect(assistant?.decisions).toEqual([
          {
            ...owner!.decisions[0],
            id: encodeJson([environmentId, PROJECT_ID, COORDINATOR, PAYOUTS.id]),
            environmentId,
            coordinatorThreadId: COORDINATOR,
            projectTitle: shell.projects.find((p) => p.id === PROJECT_ID)!.title,
          },
        ]);
        expect(assistant?.alertIds).toEqual([]);
        const revoked = yield* engine.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "thread.meta-updated" &&
              event.aggregateId === ASSISTANT &&
              event.payload.quietThread?.decisions.length === 0,
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* setAssistantSettings({ projects: [OTHER_PROJECT_ID] });
        // The test settings service has no change stream. A Project refresh
        // reads the same access settings as a reconnect.
        yield* dispatch({
          type: "project.meta.update",
          commandId: nextCommandId(),
          projectId: PROJECT_ID,
          title: "Renamed",
        });
        yield* Fiber.join(revoked);
        const afterRevocation = yield* snapshots.getShellSnapshot();
        expect(afterRevocation.threads.find((t) => t.id === ASSISTANT)?.quietThread).toMatchObject({
          decisions: [],
          history: [],
          alertIds: [],
        });
        expect(shell.threads.find((t) => t.id === SALES)?.quietThread).toBeUndefined();
        const read = (threadId: ThreadId, revision: number) =>
          dispatch({
            type: "thread.quiet.read",
            threadId,
            revision,
            commandId: nextCommandId(),
            createdAt: NOW,
          });
        yield* read(SALES, 1).pipe(Effect.flip);
        yield* read(COORDINATOR, 2).pipe(Effect.flip);
        yield* read(COORDINATOR, 1);
        expect(
          (yield* snapshots.getShellSnapshot()).threads.find((t) => t.id === COORDINATOR)
            ?.quietThread?.readRevision,
        ).toBe(1);
        const answer = () =>
          dispatch({
            type: "thread.turn.start",
            commandId: nextCommandId(),
            threadId: COORDINATOR,
            message: {
              messageId: MessageId.make("quiet-reply-" + commandCounter),
              role: "user",
              text: statusReplyText(PAYOUTS.title, "Pilot with five", {
                statusId: PAYOUTS.id,
                openedAt: owner!.decisions[0]!.openedAt,
              }),
              attachments: [],
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            createdAt: NOW,
          });
        yield* answer();
        const stale = yield* answer().pipe(Effect.flip);
        expect(stale.message).toContain("changed or was answered");
      }),
    ),
);

it.effect(
  "binds numbered replies to the original order and records a hold without authorizing an alternative",
  () =>
    withSeededEngine(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        for (const id of ["terms", "pilot", "site"])
          yield* tools.set(COORDINATOR, { ...PAYOUTS, id, title: id, question: "Use " + id + "?" });
        const board = yield* readMarker(PROJECT_ID);
        const decisions = ["pilot", "terms", "site"].map((statusId) => {
          const d = statusOf(board, statusId).decision!;
          expect(d.answer).toBe(PAYOUTS.answer);
          return {
            question: d.question,
            recommendation: d.recommendation,
            openedAt: d.openedAt,
            ...(d.why !== undefined ? { why: d.why } : {}),
            ...(d.deadline !== undefined ? { deadline: d.deadline } : {}),
            answer: PAYOUTS.answer,
            id: encodeJson([PROJECT_ID, statusId]),
            statusId,
            projectId: PROJECT_ID,
            version: d.openedAt,
          };
        });
        const seen = { revision: 1, items: [], updatedAt: NOW, decisions };
        yield* dispatch({
          type: "thread.quiet.publish",
          commandId: nextCommandId(),
          threadId: COORDINATOR,
          quietThread: {
            ...seen,
            revision: 2,
            decisions: decisions.toReversed(),
            readRevision: 1,
            activeCount: 0,
            alertIds: [],
            activity: [],
            history: [seen],
          },
          createdAt: NOW,
        });
        const reply = (text: string) =>
          dispatch({
            type: "thread.turn.start",
            threadId: COORDINATOR,
            quietRevision: 1,
            commandId: nextCommandId(),
            message: {
              messageId: MessageId.make("numbered-" + commandCounter),
              role: "user",
              text,
              attachments: [],
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            createdAt: NOW,
          });
        yield* dispatch({
          type: "project.status.automate",
          commandId: nextCommandId(),
          projectId: PROJECT_ID,
          statusId: "terms",
          openedAt: decisions[1]!.openedAt,
          enabled: true,
          createdAt: NOW,
        });
        expect(statusOf(yield* readMarker(PROJECT_ID), "terms").decision?.autoAccept).toBeDefined();
        yield* reply("Yes to 1 and 3, hold off on 2");
        const after = yield* readMarker(PROJECT_ID);
        expect(statusOf(after, "pilot").decision?.answeredWith).toBe("recommendation");
        expect(statusOf(after, "terms").decision?.answeredAt).toBeUndefined();
        expect(statusOf(after, "terms").decision?.heldAt).toBe(NOW);
        expect(statusOf(after, "terms").decision?.autoAccept).toBeUndefined();
        yield* reply("yes to 2");
        const accepted = statusOf(yield* readMarker(PROJECT_ID), "terms").decision!;
        expect(accepted.answeredWith).toBe("recommendation");
        expect(accepted.heldAt).toBeUndefined();
        const messageId = accepted.answerMessageId!;
        const retry = quietRetryCommand(COORDINATOR, messageId, NOW);
        yield* dispatch(quietRetryCommand(COORDINATOR, MessageId.make("missing"), NOW)).pipe(
          Effect.flip,
        );
        const failed = {
          projectId: PROJECT_ID,
          coordinatorThreadId: COORDINATOR,
          messageId,
          statusId: "terms",
          version: accepted.openedAt,
          answeredAt: NOW,
          stage: "failed" as const,
          retryable: true,
        };
        yield* dispatch({
          type: "thread.quiet.publish",
          commandId: nextCommandId(),
          threadId: COORDINATOR,
          createdAt: NOW,
          quietThread: {
            ...seen,
            revision: 3,
            readRevision: 1,
            activeCount: 0,
            alertIds: [],
            activity: [],
            history: [seen],
            answerReceipts: [failed],
          },
        });
        yield* dispatch({ ...retry, commandId: nextCommandId() }).pipe(Effect.flip);
        const result = yield* dispatch(retry);
        expect(yield* dispatch(retry)).toEqual(result);
        yield* tools.set(COORDINATOR, {
          kind: "decide",
          id: "terms",
          confirmAnswer: { messageId, openedAt: accepted.openedAt },
        });
        expect(
          statusOf(yield* readMarker(PROJECT_ID), "terms").decision?.confirmedAt,
        ).toBeDefined();
        expect(statusOf(after, "site").decision?.answeredWith).toBe("recommendation");
        yield* reply("yes to 1").pipe(Effect.flip);
        expect(statusOf(yield* readMarker(PROJECT_ID), "site").decision?.answeredWith).toBe(
          "recommendation",
        );
      }),
    ),
);

it.effect("refuses numbered answers without a verified owner or snapshot", () =>
  assistantTest(
    Effect.gen(function* () {
      const tools = yield* statusTools;
      yield* tools.set(COORDINATOR, PAYOUTS);
      for (const threadId of [ASSISTANT, SALES, COORDINATOR]) {
        const failure = yield* dispatch({
          type: "thread.turn.start",
          threadId,
          commandId: nextCommandId(),
          quietRevision: 1,
          message: {
            messageId: MessageId.make("unbound-" + commandCounter),
            role: "user",
            text: "yes to 1",
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          createdAt: NOW,
        }).pipe(Effect.flip);
        expect(failure._tag).toBe("OrchestrationCommandInvariantError");
      }
      expect(
        statusOf(yield* readMarker(PROJECT_ID), PAYOUTS.id).decision?.answeredAt,
      ).toBeUndefined();
    }),
  ),
);

it.effect(
  "recovers a projected revision after a failed owner read without delaying the Assistant",
  () =>
    assistantTest(
      Effect.gen(function* () {
        const tools = yield* statusTools;
        yield* tools.set(COORDINATOR, { ...PAYOUTS, blocking: true });
        yield* dispatch({
          type: "thread.quiet.publish",
          threadId: COORDINATOR,
          commandId: nextCommandId(),
          createdAt: NOW,
          quietThread: {
            revision: 9,
            readRevision: 8,
            activeCount: 0,
            updatedAt: NOW,
            items: [],
            decisions: [],
            activity: [],
            history: [],
            alertIds: [],
          },
        });
        const snapshots = yield* ProjectionSnapshotQuery;
        const engine = yield* OrchestrationEngineService;
        const published = (id: ThreadId) =>
          engine.streamDomainEvents.pipe(
            Stream.filter(
              (e) =>
                e.type === "thread.meta-updated" &&
                e.aggregateId === id &&
                e.payload.quietThread?.decisions.length === 1,
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
        const assistant = yield* published(ASSISTANT);
        const owner = yield* published(COORDINATOR);
        let failed = false;
        const environmentId = EnvironmentId.make("local");
        const start = yield* Quiet.QuietThreadReactor.pipe(
          Effect.provide(Quiet.layer),
          Effect.provideService(ProjectionSnapshotQuery, {
            ...snapshots,
            getThreadShellById: (id) => {
              if (id === COORDINATOR && !failed) {
                failed = true;
                return Effect.die("synthetic projection failure");
              }
              return snapshots.getThreadShellById(id);
            },
          }),
          Effect.provideService(ServerEnvironment, {
            getEnvironmentId: Effect.succeed(environmentId),
            getDescriptor: Effect.succeed({
              environmentId,
              label: "Local",
            } as ExecutionEnvironmentDescriptor),
          }),
        );
        yield* start;
        yield* Fiber.join(assistant);
        const current = Effect.map(
          snapshots.getShellSnapshot(),
          (snapshot) => snapshot.threads.find((t) => t.id === COORDINATOR)?.quietThread,
        );
        expect((yield* current)?.revision).toBe(9);
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(owner);
        expect(yield* current).toMatchObject({
          revision: 10,
          readRevision: 8,
          history: [{ revision: 9 }],
        });
      }),
    ),
);

const quietEnvironment = {
  getEnvironmentId: Effect.succeed(EnvironmentId.make("local")),
  getDescriptor: Effect.succeed({
    environmentId: EnvironmentId.make("local"),
    label: "Local",
  } as ExecutionEnvironmentDescriptor),
};

it.effect("reports the terminal state of steered answers locally and in linked overviews", () =>
  assistantTest(
    Effect.gen(function* () {
      yield* userMessage("Track the payout decisions");
      const tools = yield* statusTools;
      const sql = yield* SqlClient.SqlClient;
      const failed: string[] = [];
      for (const state of ["interrupted", "error", "completed", "running"]) {
        yield* tools.set(COORDINATOR, { ...PAYOUTS, id: state, title: state });
        const openedAt = statusOf(yield* readMarker(PROJECT_ID), state).decision!.openedAt;
        const id = statusAnswerMessageId(PROJECT_ID, state, openedAt);
        if (state === "interrupted" || state === "error") failed.push(id);
        yield* dispatch({
          type: "thread.message.user.append",
          commandId: CommandId.make(id),
          threadId: COORDINATOR,
          message: {
            messageId: MessageId.make(id),
            text: statusReplyText(state, PAYOUTS.answer, { statusId: state, openedAt }),
            attachments: [],
          },
          createdAt: NOW,
        });
        yield* sql`INSERT INTO projection_turns(thread_id,turn_id,state,requested_at,checkpoint_files_json)
        VALUES (${COORDINATOR},${state},${state},${NOW},'[]')`;
        yield* sql`INSERT INTO projection_thread_activities(activity_id,thread_id,turn_id,tone,kind,summary,payload_json,created_at)
        VALUES (${id},${COORDINATOR},${state},'info','provider.user-steer.accepted','Accepted',${encodeJson({ requestId: id })},${NOW})`;
      }
      const engine = yield* OrchestrationEngineService;
      const publication = () =>
        engine.streamDomainEvents.pipe(
          Stream.filter(
            (e) =>
              e.type === "thread.meta-updated" &&
              e.aggregateId === ASSISTANT &&
              !!e.payload.quietThread,
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
      const published = yield* publication();
      const start = yield* Quiet.QuietThreadReactor.pipe(
        Effect.provide(Quiet.layer),
        Effect.provideService(ServerEnvironment, quietEnvironment),
      );
      yield* start;
      yield* Fiber.join(published);
      const shell = yield* (yield* ProjectionSnapshotQuery).getShellSnapshot();
      const kinds = (id: ThreadId) =>
        Object.fromEntries(
          shell.threads
            .find((t) => t.id === id)!
            .quietThread!.items.map((i) => [i.statusId, i.kind]),
        );
      expect(kinds(COORDINATOR)).toEqual({ interrupted: "failed", error: "failed" });
      expect(
        Object.fromEntries(
          shell.threads
            .find((t) => t.id === COORDINATOR)!
            .quietThread!.answerReceipts!.map((r) => [r.statusId, r.stage]),
        ),
      ).toEqual({
        interrupted: "failed",
        error: "failed",
        completed: "delivered",
        running: "delivered",
      });
      expect(kinds(ASSISTANT)).toEqual({ interrupted: "failed", error: "failed" });
      expect(
        overviewProjectsOf(shell)
          .find((p) => p.projectId === PROJECT_ID)
          ?.failedAnswerIds?.toSorted(),
      ).toEqual(failed.toSorted());
      const interrupted = yield* publication();
      yield* dispatch({
        type: "thread.turn.interrupt",
        threadId: COORDINATOR,
        commandId: nextCommandId(),
        createdAt: NOW,
        turnId: TurnId.make("running"),
      });
      yield* Fiber.join(interrupted);
      const after = yield* (yield* ProjectionSnapshotQuery).getShellSnapshot();
      for (const id of [COORDINATOR, ASSISTANT])
        expect(
          after.threads
            .find((t) => t.id === id)
            ?.quietThread?.items.find((i) => i.statusId === "running")?.kind,
        ).toBe("failed");
      expect(
        overviewProjectsOf(after).find((p) => p.projectId === PROJECT_ID)?.failedAnswerIds,
      ).toHaveLength(3);
      const checkpoint = yield* publication();
      yield* dispatch({
        type: "thread.turn.diff.complete",
        threadId: COORDINATOR,
        commandId: nextCommandId(),
        createdAt: NOW,
        turnId: TurnId.make("completed"),
        completedAt: NOW,
        checkpointRef: CheckpointRef.make("refs/t3/checkpoints/owner/turn/1"),
        checkpointTurnCount: 1,
        status: "error",
        files: [],
      });
      yield* Fiber.join(checkpoint);
      const final = yield* (yield* ProjectionSnapshotQuery).getShellSnapshot();
      expect(
        overviewProjectsOf(final).find((p) => p.projectId === PROJECT_ID)?.failedAnswerIds,
      ).toHaveLength(4);
    }),
  ),
);

it.effect(
  "hides linked revisions during startup and failed reads, restores them on return and purges revoked access",
  () =>
    assistantTest(
      Effect.gen(function* () {
        const environmentId = EnvironmentId.make("remote");
        const machine = { id: environmentId, label: "Remote" };
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* settings.updateSettings({
          agentPlacement: {
            machines: {
              remote: {
                label: machine.label,
                baseUrl: "http://127.0.0.1",
                enabled: true,
                preference: 50,
              },
            },
          },
        });
        const tools = yield* statusTools;
        yield* tools.set(COORDINATOR, { ...PAYOUTS, blocking: true });
        const board = {
          environmentId,
          machineLabel: machine.label,
          projectId: ProjectId.make("remote-project"),
          projectTitle: "Remote",
          coordinatorThreadId: ThreadId.make("remote-owner"),
          stale: false,
          statuses: [statusOf(yield* readMarker(PROJECT_ID), PAYOUTS.id)],
        };
        const { decisions } = quietStatus([board], true, new Set(), new Set());
        yield* dispatch({
          type: "thread.quiet.publish",
          threadId: ASSISTANT,
          commandId: nextCommandId(),
          createdAt: NOW,
          quietThread: {
            revision: 7,
            readRevision: 0,
            updatedAt: NOW,
            decisions,
            items: [],
            activity: [],
            activeCount: 0,
            alertIds: [],
            history: [],
          },
        });
        const engine = yield* OrchestrationEngineService;
        const snapshots = yield* ProjectionSnapshotQuery;
        const receipt = () =>
          engine.streamDomainEvents.pipe(
            Stream.filter(
              (e) =>
                e.type === "thread.meta-updated" &&
                e.aggregateId === ASSISTANT &&
                !!e.payload.quietThread,
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
        const state = Effect.map(
          snapshots.getShellSnapshot(),
          (s) => s.threads.find((t) => t.id === ASSISTANT)!.quietThread!,
        );
        const ready = yield* Deferred.make<void>();
        const fallback = yield* AssistantNeedsYou;
        let mode: string = "online";
        const read = Effect.gen(function* () {
          yield* Deferred.await(ready);
          if (mode === "failed") return yield* fallback.read;
          return {
            items: [],
            machines: [
              {
                environmentId,
                label: machine.label,
                state: mode === "offline" ? ("offline" as const) : ("online" as const),
              },
            ],
            boards: mode === "revoked" ? [] : [board],
          };
        });
        const first = yield* receipt();
        const start = yield* Quiet.QuietThreadReactor.pipe(
          Effect.provide(Quiet.layer),
          Effect.provideService(Reach, { ...(yield* Reach), machines: Effect.succeed([machine]) }),
          Effect.provideService(AssistantNeedsYou, { ...fallback, read }),
          Effect.provideService(ServerEnvironment, quietEnvironment),
        );
        yield* start;
        yield* Fiber.join(first);
        const hidden = (current: Readonly<typeof decisions>) =>
          expect(current.some((d) => d.environmentId === environmentId)).toBe(false);
        hidden((yield* state).decisions);
        expect((yield* state).history).toEqual([]);
        const initial = yield* receipt();
        yield* Deferred.succeed(ready, undefined);
        yield* Fiber.join(initial);
        expect((yield* state).history.find((h) => h.revision === 7)?.decisions).toEqual(decisions);
        const refresh = (next: string) =>
          Effect.gen(function* () {
            mode = next;
            const notified = yield* receipt();
            yield* TestClock.adjust("10 seconds");
            yield* Fiber.join(notified);
            return yield* state;
          });
        const offline = yield* refresh("failed");
        hidden(offline.decisions);
        offline.history.forEach((h) => hidden(h.decisions));
        expect((yield* refresh("online")).history.find((h) => h.revision === 7)?.decisions).toEqual(
          decisions,
        );
        const stale = yield* refresh("offline");
        hidden(stale.decisions);
        stale.history.forEach((h) => hidden(h.decisions));
        expect((yield* refresh("online")).history.find((h) => h.revision === 7)?.decisions).toEqual(
          decisions,
        );
        const revoked = yield* refresh("revoked");
        hidden(revoked.decisions);
        revoked.history.forEach((h) => hidden(h.decisions));
        expect((yield* refresh("online")).history.some((h) => h.revision === 7)).toBe(false);
      }),
    ),
);
