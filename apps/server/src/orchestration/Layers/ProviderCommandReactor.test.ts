import { registerPhaseLogoutCases } from "../phaseLogoutCases.testHelper.ts";
import { ProviderAuthServiceLive } from "../../provider/Layers/ProviderAuthService.ts";
import { allowAllAdmission } from "../../agentMachines/admission.testHelper.ts";
import { ProviderInstanceRegistry } from "../../provider/Services/ProviderInstanceRegistry.ts";
import { registerFinalStopCases } from "../finalStopCases.testHelper.ts";
import { makeProviderServiceLive } from "../../provider/Layers/ProviderService.ts";
import * as ProviderEventLoggers from "../../provider/Layers/ProviderEventLoggers.ts";
import * as AnalyticsService from "../../telemetry/AnalyticsService.ts";
import { ProviderAdapterRegistry } from "../../provider/Services/ProviderAdapterRegistry.ts";
import { makeAdapterRegistryMock } from "../../provider/testUtils/providerAdapterRegistryMock.ts";
import { AgentAdmission } from "../../agentMachines/admission.ts";
import { managerPhases } from "../managerPhases.ts";
import * as AgentCompletionReactor from "../AgentCompletionReactor.ts";
import { reconcileProviderSessions } from "../../serverRuntimeStartup.ts";
import {
  CLAUDE_CONVERSATION_MISSING_DETAIL,
  recoveredClaudeCursor,
} from "../../provider/claudeResume.ts";
import { rotationSourcePayload } from "../sessionRotation.ts";
import { ledgerMemoryDirs } from "../../provider/projectMemory.ts";
import { RemoteAgentStore, RemoteAgentStoreError } from "../../agentMachines/RemoteAgentStore.ts";
import {
  agentStopId,
  agentPushId,
  agentDeliveryStartId,
  agentDeliveryRetryId,
} from "../agentProtocol.ts";
import { formatAgentResult, isDeliveryIdle } from "../agentPushes.ts";
import { makeRecord } from "../../agentMachines/testFixtures.ts";
import { CheckpointStore } from "../../checkpointing/CheckpointStore.ts";
import { ProviderRuntimeIngestionLive } from "./ProviderRuntimeIngestion.ts";
import { ProviderRuntimeIngestionService } from "../Services/ProviderRuntimeIngestion.ts";
import { ClaudePlanChoiceStore } from "../../claudePlans/choiceStore.ts";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  pulseReplyId,
  quoteReplyText,
  ModelSelection,
  ProviderRuntimeEvent,
  ProviderSession,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSetupError,
} from "@cp/contracts";
import { createModelSelection } from "@cp/shared/model";
import {
  ApprovalRequestId,
  CommandId,
  ComposerContextId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnId,
} from "@cp/contracts";
import { serializeAssistantCitation } from "@cp/shared/assistantCitations";
import * as Effect from "effect/Effect";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { it as effectIt } from "@effect/vitest";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { deriveServerPaths, ServerConfig } from "../../config.ts";
import { TextGenerationError } from "@cp/contracts";
import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderValidationError,
  ProviderWorkspaceMissingError,
  type ProviderServiceError,
} from "../../provider/Errors.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import {
  makeSqlitePersistenceLive,
  SqlitePersistenceMemory,
} from "../../persistence/Layers/Sqlite.ts";
import * as ProviderSessionRuntime from "../../persistence/ProviderSessionRuntime.ts";
import { ProviderSessionDirectoryLive } from "../../provider/Layers/ProviderSessionDirectory.ts";
import { ProviderSessionDirectory } from "../../provider/Services/ProviderSessionDirectory.ts";
import {
  ProviderService,
  type ProviderServiceShape,
} from "../../provider/Services/ProviderService.ts";
import { ProviderAuthService } from "../../provider/Services/ProviderAuthService.ts";
import {
  clearAssistantRuntime,
  prepareAssistantRuntime,
  readAssistantRuntime,
  setAssistantRuntime,
} from "../../provider/assistantRuntime.ts";
import { buildTurnStartParams } from "../../provider/Layers/CodexSessionRuntime.ts";
import { makeProviderRegistryLayer } from "../../provider/testUtils/providerRegistryMock.ts";
import { TextGeneration } from "../../textGeneration/TextGeneration.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { OrchestrationEngineLive } from "./OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";
import * as ThreadBackgroundLiveness from "../ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../ThreadPlanProgress.ts";
import {
  providerErrorLabelFromInstanceHint,
  ProviderCommandReactorLive,
} from "./ProviderCommandReactor.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProviderCommandReactor } from "../Services/ProviderCommandReactor.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ServerActivation } from "../../serverActivation.ts";
import { VcsStatusBroadcaster } from "../../vcs/VcsStatusBroadcaster.ts";
import * as GitWorkflowService from "../../git/GitWorkflowService.ts";

const leases = vi.hoisted(() => ({ onWait: undefined as ((key: string) => void) | undefined }));
// The real lease, which also says when something has to wait for it.
vi.mock("../../workspace/workspaceLease.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../workspace/workspaceLease.ts")>();
  return {
    ...actual,
    makeKeyedLease: (): ReturnType<typeof actual.makeKeyedLease> => {
      const lease = actual.makeKeyedLease();
      const users = new Map<string, number>();
      return (key, effect) =>
        Effect.suspend(() => {
          const ahead = users.get(key) ?? 0;
          users.set(key, ahead + 1);
          if (ahead > 0) leases.onWait?.(key);
          return lease(key, effect).pipe(
            Effect.ensuring(Effect.sync(() => users.set(key, users.get(key)! - 1))),
          );
        });
    },
  };
});

const asProjectId = (value: string): ProjectId => ProjectId.make(value);
const asApprovalRequestId = (value: string): ApprovalRequestId => ApprovalRequestId.make(value);
const asMessageId = (value: string): MessageId => MessageId.make(value);
const asTurnId = (value: string): TurnId => TurnId.make(value);

const assistantQuoteText = "Retain the reconnect backoff.";
const assistantCitation = {
  version: 1 as const,
  environmentId: EnvironmentId.make("source-environment"),
  threadId: ThreadId.make("source-thread"),
  messageId: asMessageId("source-message"),
  text: assistantQuoteText,
  start: 0,
  end: assistantQuoteText.length,
  prefix: "",
  suffix: "",
};

const deriveServerPathsSync = (baseDir: string, devUrl: URL | undefined) =>
  Effect.runSync(deriveServerPaths(baseDir, devUrl).pipe(Effect.provide(NodeServices.layer)));

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = (await Effect.runPromise(Clock.currentTimeMillis)) + timeoutMs;
  const poll = async (): Promise<void> => {
    if (await predicate()) {
      return;
    }
    if ((await Effect.runPromise(Clock.currentTimeMillis)) >= deadline) {
      throw new Error("Timed out waiting for expectation.");
    }
    await Effect.runPromise(Effect.yieldNow);
    return poll();
  };

  return poll();
}

describe("ProviderCommandReactor", () => {
  let runtime: ManagedRuntime.ManagedRuntime<
    | OrchestrationEngineService
    | ProviderCommandReactor
    | ProviderRuntimeIngestionService
    | ServerSettingsService
    | ProjectionSnapshotQuery
    | ProviderSessionDirectory
    | ProviderService
    | Crypto.Crypto
    | SqlClient.SqlClient,
    unknown
  > | null = null;
  let scope: Scope.Closeable | null = null;
  const createdStateDirs = new Set<string>();
  const createdBaseDirs = new Set<string>();

  const closeHarness = async () => {
    if (scope) {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
    scope = null;
    if (runtime) {
      await runtime.dispose();
    }
    runtime = null;
  };

  afterEach(async () => {
    await closeHarness();
    for (const stateDir of createdStateDirs) {
      NodeFS.rmSync(stateDir, { recursive: true, force: true });
    }
    createdStateDirs.clear();
    for (const baseDir of createdBaseDirs) {
      NodeFS.rmSync(baseDir, { recursive: true, force: true });
    }
    createdBaseDirs.clear();
  });

  describe("provider error attribution", () => {
    it("uses the current provider instance slug when current instance lookup fails", () => {
      expect(
        providerErrorLabelFromInstanceHint({
          instanceId: "codex_personal",
          modelSelectionInstanceId: "codex",
          sessionProvider: "codex",
        }),
      ).toBe("codex_personal");
    });

    it("uses the desired provider instance slug when desired instance lookup fails", () => {
      expect(
        providerErrorLabelFromInstanceHint({
          instanceId: "claude_openrouter",
        }),
      ).toBe("claude_openrouter");
    });
  });

  // These scenarios exercise provider cancellation and rotation after admission.
  const admittedStart = allowAllAdmission();

  async function createHarness(input?: {
    readonly loseSessionBeforeRouting?: boolean;
    readonly logoutStop?: (
      check?: Effect.Effect<boolean>,
    ) => Effect.Effect<void, ProviderAdapterRequestError>;
    readonly afterLogout?: Effect.Effect<void>;
    readonly phaseCommand?: "native" | "fallback" | "logout";
    readonly commandEvents?: Stream.Stream<ProviderRuntimeEvent>;
    readonly duringRouting?: Effect.Effect<void>;
    readonly admission?: Layer.Layer<AgentAdmission>;
    readonly planFolders?: { old: string; next: string };
    readonly baseDir?: string;
    /** Opens this database file, so a second harness can stand in for a restarted server. */
    readonly database?: string;
    readonly initialTitle?: string;
    readonly deferReactorStart?: boolean;
    readonly threadModelSelection?: ModelSelection;
    readonly sessionModelSwitch?: "unsupported" | "in-session";
    readonly requiresNewThreadForModelChange?: boolean;
    readonly unreadableHistory?: boolean;
    readonly secondThread?: boolean;
    readonly ingest?: boolean;
    readonly placements?: RemoteAgentStore["Service"]["listForStatus"];
    readonly titleRegenerationCompletionDispatchFailures?: number;
    readonly titleRegenerationBeforeStart?: "one" | "two";
    readonly serverActivation?: Effect.Effect<void>;
    readonly beforeReadySessionDispatch?: () => Effect.Effect<void>;
    readonly beforeStoppedSessionDispatch?: () => Effect.Effect<void>;
    readonly afterReadySessionDispatch?: () => Effect.Effect<void>;
    readonly beforeTurnStartDispatch?: () => Effect.Effect<void>;
    readonly afterTurnStartDispatch?: () => Effect.Effect<void>;
    readonly afterStartFailure?: () => Effect.Effect<void>;
    readonly compactThreadEffect?: () => Effect.Effect<void, ProviderAdapterRequestError>;
    readonly interruptTurnEffect?: () => Effect.Effect<void, ProviderAdapterRequestError>;
    readonly stopSessionEffect?: () => Effect.Effect<void, ProviderAdapterRequestError>;
    readonly startSessionEffect?: (
      session: ProviderSession,
    ) => Effect.Effect<ProviderSession, ProviderServiceError>;
    readonly tryHandlePromptCommandEffect?: ProviderAuthService["Service"]["tryHandlePromptCommand"];
  }) {
    const now = "2026-01-01T00:00:00.000Z";
    const baseDir =
      input?.baseDir ?? NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-reactor-"));
    createdBaseDirs.add(baseDir);
    const { stateDir } = deriveServerPathsSync(baseDir, undefined);
    createdStateDirs.add(stateDir);
    const runtimeEventPubSub = Effect.runSync(
      PubSub.unbounded<{ event: ProviderRuntimeEvent; enqueued: Deferred.Deferred<void> }>(),
    );
    const tryHandlePromptCommand = vi.fn<ProviderAuthService["Service"]["tryHandlePromptCommand"]>(
      input?.tryHandlePromptCommandEffect ?? (() => Effect.succeed(false)),
    );
    let nextSessionIndex = 1;
    const runtimeSessions: Array<ProviderSession> = [];
    const busyThreads = new Set<ThreadId>();
    const modelSelection = input?.threadModelSelection ?? {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-codex",
    };
    const startSessionEffect = input?.startSessionEffect;
    const startSession = vi.fn((_: unknown, input: unknown) => {
      const sessionIndex = nextSessionIndex++;
      const resumeCursor =
        typeof input === "object" && input !== null && "resumeCursor" in input
          ? input.resumeCursor
          : undefined;
      const threadId =
        typeof input === "object" &&
        input !== null &&
        "threadId" in input &&
        typeof input.threadId === "string"
          ? ThreadId.make(input.threadId)
          : ThreadId.make(`thread-${sessionIndex}`);
      const inputModelSelection =
        typeof input === "object" && input !== null && "modelSelection" in input
          ? (input.modelSelection as ModelSelection | undefined)
          : undefined;
      const providerInstanceId =
        typeof input === "object" && input !== null && "providerInstanceId" in input
          ? (input.providerInstanceId as ProviderInstanceId | undefined)
          : inputModelSelection?.instanceId;
      const provider =
        typeof input === "object" &&
        input !== null &&
        "provider" in input &&
        typeof input.provider === "string"
          ? (input.provider as ProviderSession["provider"])
          : ProviderDriverKind.make(inputModelSelection?.instanceId ?? modelSelection.instanceId);
      const session: ProviderSession = {
        provider,
        ...(providerInstanceId ? { providerInstanceId } : {}),
        status: "ready" as const,
        runtimeMode:
          typeof input === "object" &&
          input !== null &&
          "runtimeMode" in input &&
          (input.runtimeMode === "approval-required" || input.runtimeMode === "full-access")
            ? input.runtimeMode
            : "full-access",
        ...(typeof input === "object" &&
        input !== null &&
        "cwd" in input &&
        typeof input.cwd === "string"
          ? { cwd: input.cwd }
          : {}),
        ...((inputModelSelection?.model ?? modelSelection.model)
          ? { model: inputModelSelection?.model ?? modelSelection.model }
          : {}),
        threadId,
        resumeCursor: resumeCursor ?? { opaque: `resume-${sessionIndex}` },
        createdAt: now,
        updatedAt: now,
      };
      return (startSessionEffect?.(session) ?? Effect.succeed(session)).pipe(
        Effect.tap((startedSession) =>
          Effect.sync(() => {
            runtimeSessions.push(startedSession);
          }),
        ),
      );
    });
    const sendTurn = vi.fn((_: unknown) =>
      Effect.succeed({
        threadId: ThreadId.make("thread-1"),
        turnId: asTurnId("turn-1"),
      }),
    );
    const compactThread = vi.fn((_: ThreadId) => input?.compactThreadEffect?.() ?? Effect.void);
    const interruptTurn = vi.fn((_: unknown) => input?.interruptTurnEffect?.() ?? Effect.void);
    const respondToRequest = vi.fn<ProviderServiceShape["respondToRequest"]>(() => Effect.void);
    const respondToUserInput = vi.fn<ProviderServiceShape["respondToUserInput"]>(() => Effect.void);
    const stopSession = vi.fn<ProviderServiceShape["stopSession"]>((stopInput) =>
      (input?.stopSessionEffect?.() ?? Effect.void).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            const { threadId } = stopInput;
            const index = runtimeSessions.findIndex((session) => session.threadId === threadId);
            if (index >= 0) {
              runtimeSessions.splice(index, 1);
            }
          }),
        ),
      ),
    );
    const renameBranch = vi.fn((input: unknown) =>
      Effect.succeed({
        branch:
          typeof input === "object" &&
          input !== null &&
          "newBranch" in input &&
          typeof input.newBranch === "string"
            ? input.newBranch
            : "renamed-branch",
      }),
    );
    const pruneWorktrees = vi.fn((_: { readonly cwd: string }) => Effect.void);
    const createWorktree = vi.fn(
      (input: { readonly refName: string; readonly path: string | null }) =>
        Effect.succeed({ worktree: { path: input.path ?? "", refName: input.refName } }),
    );
    const refreshStatus = vi.fn((_: string) =>
      Effect.succeed({
        isRepo: true,
        hasPrimaryRemote: true,
        isDefaultRef: false,
        refName: "renamed-branch",
        hasWorkingTreeChanges: false,
        workingTree: {
          files: [],
          insertions: 0,
          deletions: 0,
        },
        hasUpstream: true,
        aheadCount: 0,
        behindCount: 0,
        pr: null,
      }),
    );
    const generateBranchName = vi.fn<TextGeneration["Service"]["generateBranchName"]>((_) =>
      Effect.fail(
        new TextGenerationError({
          operation: "generateBranchName",
          detail: "disabled in test harness",
        }),
      ),
    );
    const generateCoordinatorAnswer = vi.fn<
      NonNullable<TextGeneration["Service"]["generateCoordinatorAnswer"]>
    >(() => Effect.succeed("The checks are running."));
    const generateThreadTitle = vi.fn<TextGeneration["Service"]["generateThreadTitle"]>((_) =>
      Effect.fail(
        new TextGenerationError({
          operation: "generateThreadTitle",
          detail: "disabled in test harness",
        }),
      ),
    );
    const providerSnapshots = [
      {
        instanceId: modelSelection.instanceId,
        ...(input?.requiresNewThreadForModelChange === true
          ? { requiresNewThreadForModelChange: true }
          : {}),
      },
    ];

    const unsupported = () => Effect.die(new Error("Unsupported provider call in test")) as never;
    const service: ProviderServiceShape = {
      startSession: startSession as ProviderServiceShape["startSession"],
      sendTurn: sendTurn as ProviderServiceShape["sendTurn"],
      compactThread,
      interruptTurn: interruptTurn as ProviderServiceShape["interruptTurn"],
      respondToRequest: respondToRequest as ProviderServiceShape["respondToRequest"],
      respondToUserInput: respondToUserInput as ProviderServiceShape["respondToUserInput"],
      stopSession,
      listSessions: () => Effect.succeed(runtimeSessions),
      getCapabilities: (_provider) =>
        Effect.succeed({
          sessionModelSwitch: input?.sessionModelSwitch ?? "in-session",
        }),
      assertConversationRollbackSupported: () => unsupported(),
      getInstanceInfo: (instanceId) => {
        const raw = String(instanceId);
        const driverKind = ProviderDriverKind.make(
          raw.startsWith("claude")
            ? "claudeAgent"
            : raw.startsWith("codex")
              ? "codex"
              : raw.startsWith("antigravity")
                ? "antigravity"
                : raw,
        );
        return Effect.succeed({
          instanceId,
          driverKind,
          displayName: undefined,
          enabled: true,
          continuationIdentity: {
            driverKind,
            continuationKey:
              driverKind === ProviderDriverKind.make("codex")
                ? "codex:home:/shared-codex"
                : raw === "claudeAgent" || raw === "claude_shared"
                  ? "claude:home:/shared"
                  : `${driverKind}:instance:${instanceId}`,
          },
        });
      },
      isSessionBusy: (threadId) => Effect.sync(() => busyThreads.has(threadId)),
      stopIdleSession: () => unsupported(),
      rollbackConversation: () => unsupported(),
      uploadFeedback: () => unsupported(),
      get streamEvents() {
        return Stream.fromPubSub(runtimeEventPubSub).pipe(
          Stream.flatMap(({ event, enqueued }) =>
            Stream.concat(
              Stream.succeed(event),
              Stream.fromEffect(Deferred.succeed(enqueued, undefined)).pipe(Stream.drain),
            ),
          ),
        );
      },
    };

    const persistence = input?.database
      ? makeSqlitePersistenceLive(input.database).pipe(Layer.provide(NodeServices.layer))
      : SqlitePersistenceMemory;
    const orchestrationLayer = OrchestrationEngineLive.pipe(
      Layer.provide(input?.admission ?? Layer.empty),
      Layer.provide(OrchestrationProjectionSnapshotQueryLive),
      Layer.provide(ThreadBackgroundLiveness.layer),
      Layer.provide(ThreadPlanProgress.layer),
      Layer.provide(OrchestrationProjectionPipelineLive),
      Layer.provide(OrchestrationEventStoreLive),
      Layer.provide(OrchestrationCommandReceiptRepositoryLive),
      Layer.provide(RepositoryIdentityResolver.layer),
      Layer.provide(persistence),
    );
    const projectionSnapshotLayer = OrchestrationProjectionSnapshotQueryLive.pipe(
      Layer.provide(ThreadBackgroundLiveness.layer),
      Layer.provide(ThreadPlanProgress.layer),
      Layer.provide(RepositoryIdentityResolver.layer),
      Layer.provide(persistence),
    );
    let titleRegenerationCompletionDispatchAttempts = 0;
    const reactorOrchestrationLayer = Layer.effect(
      OrchestrationEngineService,
      Effect.gen(function* () {
        const engine = yield* OrchestrationEngineService;
        return {
          readEvents: engine.readEvents,
          readThreadEvents: engine.readThreadEvents,
          getThreadReplayStats: engine.getThreadReplayStats,
          dispatch: (command, options) => {
            if (command.type === "thread.title.regeneration.complete") {
              titleRegenerationCompletionDispatchAttempts += 1;
              if (
                titleRegenerationCompletionDispatchAttempts <=
                (input?.titleRegenerationCompletionDispatchFailures ?? 0)
              ) {
                return Effect.die(new Error("Injected title regeneration completion failure"));
              }
            }
            const isReplay =
              command.type === "thread.turn.start" &&
              command.commandId.startsWith("server:after-compaction:");
            const before =
              command.type === "thread.session.set" && command.session.status === "ready"
                ? input?.beforeReadySessionDispatch
                : command.type === "thread.session.set" && command.session.status === "stopped"
                  ? input?.beforeStoppedSessionDispatch
                  : isReplay
                    ? input?.beforeTurnStartDispatch
                    : undefined;
            return (before?.() ?? Effect.void).pipe(
              Effect.andThen(engine.dispatch(command, options)),
              Effect.tap(() =>
                command.type === "thread.session.set" && command.session.status === "ready"
                  ? (input?.afterReadySessionDispatch?.() ?? Effect.void)
                  : Effect.void,
              ),
              Effect.tap(() =>
                command.type === "thread.activity.append" &&
                command.activity.kind === "provider.turn.start.failed"
                  ? (input?.afterStartFailure?.() ?? Effect.void)
                  : command.type === "thread.activity.append" &&
                      command.activity.kind === "provider.auth.signed-out"
                    ? (input?.afterLogout ?? Effect.void)
                    : isReplay
                      ? (input?.afterTurnStartDispatch?.() ?? Effect.void)
                      : Effect.void,
              ),
            );
          },
          get streamDomainEvents() {
            return engine.streamDomainEvents;
          },
          subscribeDomainEvents: engine.subscribeDomainEvents,
          latestSequence: engine.latestSequence,
        } satisfies OrchestrationEngineService["Service"];
      }),
    ).pipe(Layer.provide(orchestrationLayer));
    const duringRouting = input?.duringRouting;
    const logout = vi.fn((instanceId: ProviderInstanceId) =>
      Effect.succeed({
        instanceId,
        phase: "idle" as const,
        flowId: null,
        authorizationUrl: null,
        expiresAt: null,
        message: null,
      }),
    );
    const authLayer =
      input?.phaseCommand === "logout"
        ? ProviderAuthServiceLive.pipe(
            Layer.provide(
              Layer.mock(ProviderInstanceRegistry)({
                getInstance: (instanceId) =>
                  Effect.gen(function* () {
                    if (duringRouting) yield* duringRouting;
                    const driverKind = ProviderDriverKind.make("codex");
                    return {
                      instanceId,
                      driverKind,
                      enabled: true,
                      displayName: undefined,
                      continuationIdentity: { driverKind, continuationKey: instanceId },
                      get snapshot(): never {
                        return unsupported();
                      },
                      get adapter(): never {
                        return unsupported();
                      },
                      get textGeneration(): never {
                        return unsupported();
                      },
                      auth: {
                        start: unsupported,
                        complete: unsupported,
                        cancel: unsupported,
                        subscribe: () => Stream.empty,
                        isLogoutPrompt: (text: string, attachments: boolean) =>
                          !attachments && text.trim() === "/logout",
                        logout: (stopSessions) =>
                          stopSessions.pipe(Effect.andThen(() => logout(instanceId))),
                      },
                    };
                  }),
              }),
            ),
          )
        : Layer.mock(ProviderAuthService, { tryHandlePromptCommand });
    const providerLayer = duringRouting
      ? makeProviderServiceLive().pipe(
          Layer.provide(AnalyticsService.layerTest),
          Layer.provide(
            Layer.succeed(
              ProviderEventLoggers.ProviderEventLoggers,
              ProviderEventLoggers.NoOpProviderEventLoggers,
            ),
          ),
          Layer.provide(
            Layer.succeed(
              ProviderAdapterRegistry,
              makeAdapterRegistryMock({
                [ProviderDriverKind.make("codex")]: {
                  provider: ProviderDriverKind.make("codex"),
                  capabilities: { sessionModelSwitch: "in-session" },
                  ...(input?.phaseCommand === "native"
                    ? {
                        compaction: {
                          type: "native" as const,
                          start: (id: ThreadId) => compactThread(id).pipe(Effect.orDie),
                        },
                      }
                    : input?.phaseCommand === "fallback"
                      ? { compaction: { type: "slash-command" as const, command: "/compact" } }
                      : {}),
                  startSession: (request) =>
                    startSession(request.threadId, request).pipe(Effect.orDie),
                  sendTurn,
                  interruptTurn,
                  respondToRequest: unsupported,
                  respondToUserInput: unsupported,
                  stopSession: (id, _reason, check) =>
                    (input?.logoutStop?.(check) ?? Effect.void).pipe(
                      Effect.andThen(() => stopSession({ threadId: id }).pipe(Effect.orDie)),
                    ),
                  listSessions: () => Effect.succeed(runtimeSessions),
                  hasSession: (id) =>
                    Effect.gen(function* () {
                      if (
                        input?.loseSessionBeforeRouting &&
                        id === "worker" &&
                        startSession.mock.calls.length === 1
                      )
                        runtimeSessions.splice(0);
                      const active = runtimeSessions.some((session) => session.threadId === id);
                      if (id === "worker" && active) yield* duringRouting;
                      return active;
                    }),
                  readThread: unsupported,
                  rollbackThread: unsupported,
                  stopAll: () => Effect.void,
                  streamEvents: input?.commandEvents ?? Stream.never,
                },
              }),
            ),
          ),
        )
      : Layer.succeed(ProviderService, service);
    const layer = Layer.merge(ProviderCommandReactorLive, ProviderRuntimeIngestionLive).pipe(
      Layer.provide(
        Layer.mock(RemoteAgentStore, { listForStatus: input?.placements ?? Effect.succeed([]) }),
      ),
      Layer.provide(Layer.mock(CheckpointStore, { isGitRepository: () => Effect.succeed(false) })),
      Layer.provide(ThreadBackgroundLiveness.layer),
      Layer.provide(ThreadPlanProgress.layer),
      Layer.provideMerge(reactorOrchestrationLayer),
      Layer.provideMerge(projectionSnapshotLayer),
      Layer.provide(authLayer),
      Layer.provideMerge(providerLayer),
      Layer.provideMerge(makeProviderRegistryLayer(providerSnapshots as never)),
      Layer.provideMerge(
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          renameBranch,
          pruneWorktrees,
          createWorktree,
        } satisfies Partial<GitWorkflowService.GitWorkflowService["Service"]>),
      ),
      Layer.provideMerge(
        Layer.succeed(VcsStatusBroadcaster, {
          getStatus: () => Effect.die("getStatus should not be called in this test"),
          refreshLocalStatus: () =>
            Effect.die("refreshLocalStatus should not be called in this test"),
          refreshStatus,
          refreshPullRequestStatus: () =>
            Effect.die("refreshPullRequestStatus should not be called in this test"),
          streamStatus: () => Stream.die("streamStatus should not be called in this test"),
        }),
      ),
      Layer.provideMerge(
        Layer.mock(TextGeneration, {
          generateBranchName,
          generateThreadTitle,
          generateCoordinatorAnswer,
        }),
      ),
      Layer.provideMerge(
        ServerSettingsService.layerTest(
          input?.planFolders
            ? {
                providers: {
                  claudeAgent: {
                    homePath: input.planFolders.old,
                    accounts: [{ id: "next", label: "Next", configDir: input.planFolders.next }],
                  },
                },
              }
            : {},
        ),
      ),
      Layer.provideMerge(
        ProviderSessionDirectoryLive.pipe(Layer.provide(ProviderSessionRuntime.layer)),
      ),
      Layer.provideMerge(persistence),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
      Layer.provideMerge(NodeServices.layer),
    );
    runtime = ManagedRuntime.make(layer);

    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const snapshotQuery = await runtime.runPromise(Effect.service(ProjectionSnapshotQuery));
    const reactor = await runtime.runPromise(Effect.service(ProviderCommandReactor));
    const settings = await runtime.runPromise(Effect.service(ServerSettingsService));
    const sessionDirectory = await runtime.runPromise(Effect.service(ProviderSessionDirectory));
    const runEffect = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
      runtime!.runPromise(effect);

    await Effect.runPromise(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-create"),
        projectId: asProjectId("project-1"),
        title: "Provider Project",
        workspaceRoot: input?.duringRouting ? baseDir : "/tmp/provider-project",
        defaultModelSelection: modelSelection,
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-create"),
        threadId: ThreadId.make("thread-1"),
        projectId: asProjectId("project-1"),
        title: input?.initialTitle ?? "Thread",
        modelSelection: modelSelection,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt: now,
      }),
    );
    if (input?.unreadableHistory === true) {
      // Metadata commands must not decode this unrelated message body.
      await runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            INSERT INTO projection_thread_messages (
              message_id, thread_id, turn_id, role, text, attachments_json,
              is_streaming, created_at, updated_at
            ) VALUES (
              'old-unreadable-message', 'thread-1', NULL, 'assistant',
              'Old assistant output', 'invalid json', 0, ${now}, ${now}
            )
          `;
        }),
      );
    }
    if (input?.titleRegenerationBeforeStart === "two" || input?.secondThread) {
      await Effect.runPromise(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-thread-create-2"),
          threadId: ThreadId.make("thread-2"),
          projectId: asProjectId("project-1"),
          title: "Thread 2",
          modelSelection: modelSelection,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt: now,
        }),
      );
    }
    const titleRegenerationThreadIds =
      input?.titleRegenerationBeforeStart === "two"
        ? [ThreadId.make("thread-1"), ThreadId.make("thread-2")]
        : input?.titleRegenerationBeforeStart === "one"
          ? [ThreadId.make("thread-1")]
          : [];
    for (const [index, threadId] of titleRegenerationThreadIds.entries()) {
      await Effect.runPromise(
        engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make(
            `cmd-thread-title-regeneration-before-reactor-start-${index + 1}`,
          ),
          threadId,
          regenerateTitle: true,
        }),
      );
    }

    scope = await Effect.runPromise(Scope.make("sequential"));
    const reactorScope = scope;
    const ingestion = await runtime.runPromise(Effect.service(ProviderRuntimeIngestionService));
    if (input?.ingest)
      await runtime.runPromise(ingestion.start().pipe(Scope.provide(reactorScope)));
    const emitAndDrain = Effect.fnUntraced(function* (event: ProviderRuntimeEvent) {
      const enqueued = yield* Deferred.make<void>();
      yield* PubSub.publish(runtimeEventPubSub, { event, enqueued });
      yield* Deferred.await(enqueued);
      yield* ingestion.drain;
    });
    const startReactor = () =>
      Effect.runPromise(
        reactor
          .start()
          .pipe(
            Scope.provide(reactorScope),
            Effect.provideService(ServerActivation, input?.serverActivation),
          ),
      );
    if (!input?.deferReactorStart) await startReactor();
    const drain = () => Effect.runPromise(reactor.drain);

    return {
      engine,
      settings,
      snapshotQuery,
      readModel: () => Effect.runPromise(snapshotQuery.getSnapshot()),
      readPendingTurnStarts: () =>
        runtime!.runPromise(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* sql<{ readonly threadId: string }>`
              SELECT thread_id AS "threadId"
              FROM projection_turns
              WHERE turn_id IS NULL AND state = 'pending'
            `;
          }),
        ),
      tryHandlePromptCommand,
      logout,
      startSession,
      sendTurn,
      compactThread,
      interruptTurn,
      respondToRequest,
      respondToUserInput,
      stopSession,
      renameBranch,
      pruneWorktrees,
      createWorktree,
      refreshStatus,
      generateBranchName,
      generateCoordinatorAnswer,
      generateThreadTitle,
      runtimeSessions,
      busyThreads,
      sessionDirectory,
      stateDir,
      drain,
      startReactor,
      runEffect,
      emitAndDrain,
      get titleRegenerationCompletionDispatchAttempts() {
        return titleRegenerationCompletionDispatchAttempts;
      },
    };
  }

  const runPhase = (
    timing:
      | "scope mismatch"
      | "before claim"
      | "during startup"
      | "during recovery"
      | "during routing"
      | "global"
      | "unchanged"
      | "coordinator"
      | "manager"
      | "worker"
      | "pinned"
      | "unpinned"
      | "promotion"
      | "human",
    command?: "native" | "fallback" | "logout",
    sessionStop?: "late Stop" | "ordinary error" | "human",
  ) =>
    Effect.gen(function* () {
      const starting = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const outcome = yield* Deferred.make<string>();
      const independent = yield* Deferred.make<void>();
      const events = yield* PubSub.unbounded<ProviderRuntimeEvent>();
      const compact = command === "native" || command === "fallback";
      const threadId = ThreadId.make("worker");
      const event = {
        threadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:01.000Z",
        eventId: EventId.make("compacted"),
      };
      let routes = 0;
      const pause = Deferred.succeed(starting, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      let starts = 0;
      const harness = yield* Effect.promise(() =>
        createHarness({
          deferReactorStart: true,
          admission: Layer.mock(AgentAdmission)({
            environmentId: EnvironmentId.make("local"),
            inspect: () =>
              Effect.succeed({
                offer: { environmentId: "local", expiresAt: 9999999999999, headroom: 1 },
              }),
            launch: () => Effect.succeed(null),
          }),
          ...(sessionStop
            ? {
                logoutStop: (check?: Effect.Effect<boolean>) =>
                  Effect.gen(function* () {
                    if (sessionStop === "human") {
                      expect(check).toBeUndefined();
                      return;
                    }
                    yield* pause;
                    const allowed = check ? yield* check : true;
                    if (allowed && sessionStop !== "ordinary error") return;
                    return yield* new ProviderAdapterRequestError({
                      provider: event.provider,
                      method: "stopSession",
                      detail: "Session stop failed",
                    });
                  }),
              }
            : {}),
          afterLogout: Deferred.succeed(outcome, "logout").pipe(Effect.asVoid),
          ...(command ? { phaseCommand: command, commandEvents: Stream.fromPubSub(events) } : {}),
          ...(compact
            ? {
                compactThreadEffect: () =>
                  PubSub.publish(events, {
                    ...event,
                    type: "thread.state.changed",
                    payload: { state: "compacted" },
                  }).pipe(Effect.asVoid),
                afterReadySessionDispatch: () =>
                  Deferred.succeed(outcome, "compacted").pipe(Effect.asVoid),
              }
            : {}),
          loseSessionBeforeRouting: timing === "during recovery",
          duringRouting:
            sessionStop ||
            timing === "human" ||
            timing === "during startup" ||
            timing === "during recovery"
              ? Effect.void
              : Effect.suspend(() =>
                  command === "fallback" && ++routes === 1 ? Effect.void : pause,
                ),
          startSessionEffect: (session) =>
            timing === "during startup" || (timing === "during recovery" && ++starts === 2)
              ? Deferred.succeed(starting, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as(session),
                )
              : Effect.succeed(session),
          afterStartFailure: () => Deferred.succeed(outcome, "failed").pipe(Effect.asVoid),
        }),
      );
      const projectId = asProjectId("project-1");
      const coordinator = ThreadId.make("thread-1");
      const replacement = ThreadId.make("replacement");
      const managerId = ThreadId.make("manager");

      const createdAt = "2026-01-01T00:00:00.000Z";
      const { dispatch } = harness.engine;
      harness.sendTurn.mockImplementation((input) => {
        if (command === "fallback") {
          const turnId = asTurnId("fallback");
          return PubSub.publish(events, {
            ...event,
            turnId,
            type: "turn.completed",
            payload: { state: "completed" },
          }).pipe(Effect.as({ threadId, turnId }));
        }
        if (
          typeof input === "object" &&
          input &&
          "threadId" in input &&
          input.threadId === replacement
        )
          return Deferred.succeed(independent, undefined).pipe(
            Effect.as({ threadId: replacement, turnId: asTurnId("independent") }),
          );
        return Deferred.succeed(outcome, "sent").pipe(
          Effect.as({ threadId, turnId: asTurnId("verified") }),
        );
      });
      const promote = (coordinatorThreadId: ThreadId) =>
        dispatch({
          type: "project.meta.update",
          commandId: CommandId.make("promote-" + coordinatorThreadId),
          projectId,
          assistant: { coordinatorThreadId },
        });
      yield* promote(coordinator);
      for (const id of [replacement, managerId, threadId]) {
        yield* dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-" + id),
          threadId: id,
          projectId,
          title: id,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
          interactionMode: "default",
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdByThreadId: id === threadId ? managerId : coordinator,
          createdAt,
        });
      }
      yield* dispatch({
        type: "thread.pin",
        commandId: CommandId.make("pin"),
        threadId: managerId,
      });
      if (sessionStop) {
        const active = {
          threadId: replacement,
          provider: event.provider,
          providerInstanceId: event.providerInstanceId,
          runtimeMode: "approval-required" as const,
          status: "ready" as const,
          createdAt,
          updatedAt: createdAt,
        };
        harness.runtimeSessions.push(active);
        yield* harness.sessionDirectory.upsert({ ...active, status: "running" });
      }
      const action = compact ? "/compact" : command === "logout" ? "/logout" : "Verify";
      if (compact)
        yield* dispatch({
          type: "thread.message.user.append",
          commandId: CommandId.make("history"),
          threadId,
          message: { messageId: asMessageId("history"), text: "Earlier work", attachments: [] },
          createdAt,
        });
      const sql = yield* Effect.promise(() =>
        harness.runEffect(Effect.service(SqlClient.SqlClient)),
      );
      const pinWorker = Effect.gen(function* () {
        const commandId = CommandId.make("pin-worker");
        yield* dispatch({ type: "thread.pin", commandId, threadId });
        expect(
          yield* sql`SELECT stream_id FROM orchestration_events WHERE command_id=${commandId}
            AND event_type='thread.pinned'`,
        ).toEqual([{ stream_id: threadId }]);
      });
      if (timing === "human") {
        if (!command) yield* pinWorker;
        yield* Effect.promise(harness.startReactor);
        yield* dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("human"),
          threadId,
          message: { messageId: asMessageId("human"), role: "user", text: action, attachments: [] },
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdAt,
        });
        expect(yield* Deferred.await(outcome)).toBe(
          compact ? "compacted" : command === "logout" ? "logout" : "sent",
        );
        yield* Effect.promise(harness.drain);
        if (sessionStop) expect(harness.stopSession).toHaveBeenCalledTimes(1);
        expect(harness.logout).toHaveBeenCalledTimes(command === "logout" ? 1 : 0);
        expect(harness.compactThread).toHaveBeenCalledTimes(command === "native" ? 1 : 0);
        expect(harness.sendTurn).toHaveBeenCalledTimes(!command || command === "fallback" ? 1 : 0);
        if (command === "fallback")
          expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
            threadId,
            input: "/compact",
          });
        const pending =
          yield* sql`SELECT 1 FROM projection_turns WHERE pending_message_id='human' AND state='pending'`;
        if (command) expect(pending).toEqual([]);
        else expect(yield* sql`SELECT 1 FROM manager_phase_claims`).toEqual([]);
        return {
          adapterCalls: harness.sendTurn.mock.calls.length,
          pendingTurns: pending.length,
          attempt: 0,
          claimCount: 0,
          logoutCalls: harness.logout.mock.calls.length,
        };
      }
      const grant = {
        projectId,
        managerId,
        nextWorkerId: threadId,
        destinationId: "local",
        assignmentId: "audit",
        phaseId: "verify",
        action,
        results: [],
      };
      yield* dispatch(
        {
          type: "thread.turn.start",
          commandId: CommandId.make("decision"),
          threadId: coordinator,
          message: {
            messageId: asMessageId("approval"),
            role: "user",
            text: "Approve",
            attachments: [],
          },
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdAt,
        },
        { managerPhaseApproval: grant },
      );
      const phases = managerPhases(sql);
      const [entry] = yield* phases.evidence(projectId, coordinator);
      if (!entry) throw new Error("Missing phase");
      const messageId = asMessageId(entry.requestId);
      expect(messageId).toBe('cp-manager-phase:["project-1","audit","verify"]');
      const source = {
        kind: "agent",
        threadId: managerId,
        threadTitle: "manager",
        replyPath: [managerId],
        replyTo: managerId,
      } as const;
      expect(yield* phases.bind(messageId, projectId, threadId, grant.action, source)).toBe(true);
      expect(yield* phases.reason(messageId)).toBeNull();
      if (timing === "scope mismatch")
        yield* sql`UPDATE manager_phases SET scope_json='{"requestedModel":"claude-opus-5-6"}'
          WHERE request_id=${messageId}`;
      yield* Effect.promise(harness.startReactor);
      if (timing === "before claim") yield* promote(replacement);
      const start = dispatch(
        {
          type: "thread.turn.start",
          commandId: CommandId.make(messageId),
          threadId,
          message: { messageId, role: "user", text: grant.action, source, attachments: [] },
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdAt,
        },
        { managerPhaseStart: true },
      );
      const claims = sql`SELECT attempt FROM manager_phase_claims WHERE request_id=${messageId}`;
      if (timing === "before claim") {
        expect(yield* Effect.flip(start)).toMatchObject({
          _tag: "AgentCapacityDeferred",
          detail: "Project ownership changed or archived",
        });
        expect(yield* claims).toEqual([]);
        return { adapterCalls: 0, pendingTurns: 0, attempt: 0, claimCount: 0 };
      }
      yield* start;
      if (timing === "scope mismatch") {
        expect(yield* Deferred.await(outcome)).toBe("failed");
        expect(
          yield* sql`SELECT kind FROM projection_thread_activities
          WHERE json_extract(payload_json,'$.requestId')=${messageId}
            AND json_extract(payload_json,'$.refusedBeforeSend')=1`,
        ).toEqual([{ kind: "provider.turn.start.failed" }]);
        expect(harness.sendTurn).not.toHaveBeenCalled();
        return { adapterCalls: 0, pendingTurns: 0, attempt: 1, claimCount: 1 };
      }
      yield* Effect.raceFirst(
        Deferred.await(starting),
        Deferred.await(outcome).pipe(
          Effect.andThen(Effect.die("Delivery finished before the pause")),
        ),
      );
      // The fallback must reach sendTurn's second lookup before authority changes.
      if (command === "fallback") expect(routes).toBe(2);
      expect(yield* claims).toEqual([{ attempt: 1 }]);
      if (timing === "pinned" || timing === "unpinned") yield* pinWorker;
      if (timing === "unpinned")
        yield* dispatch({
          type: "thread.unpin",
          commandId: CommandId.make("unpin-worker"),
          threadId,
        });
      if (timing === "during recovery") {
        expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
          threadId,
          resumeCursor: { opaque: "resume-1" },
        });
        yield* promote(replacement);
      }
      if (timing === "promotion" || timing === "during startup" || timing === "during routing")
        yield* promote(replacement);
      if (timing === "during routing") {
        yield* dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("independent"),
          threadId: replacement,
          message: {
            messageId: asMessageId("independent"),
            role: "user",
            text: "Independent work",
            attachments: [],
          },
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdAt,
        });
        yield* Deferred.await(independent);
        expect(harness.sendTurn.mock.calls).toEqual([
          [expect.objectContaining({ threadId: replacement })],
        ]);
      }
      if (timing === "global") {
        // Scope is set only when creating the marker.
        yield* dispatch({
          type: "project.meta.update",
          commandId: CommandId.make("clear"),
          projectId,
          assistant: null,
        });
        yield* dispatch({
          type: "project.meta.update",
          commandId: CommandId.make("global"),
          projectId,
          assistant: { coordinatorThreadId: coordinator, scope: "global" },
        });
        expect(
          yield* sql`SELECT json_extract(assistant_json,'$.scope') AS scope FROM projection_projects WHERE project_id=${projectId}`,
        ).toEqual([{ scope: "global" }]);
      }
      if (timing === "coordinator" || timing === "manager" || timing === "worker") {
        const target = { coordinator, manager: managerId, worker: threadId }[timing];
        const commandId = CommandId.make("stop-" + timing);
        yield* dispatch({ type: "thread.session.stop", commandId, threadId: target, createdAt });
        expect(
          yield* sql`SELECT stream_id FROM orchestration_events WHERE command_id=${commandId}
            AND event_type='thread.session-stop-requested'`,
        ).toEqual([{ stream_id: target }]);
      }
      yield* Deferred.succeed(release, undefined);
      const result = yield* Deferred.await(outcome);
      yield* Effect.promise(harness.drain);
      const eligible = !sessionStop && (timing === "unchanged" || timing === "unpinned");
      expect(result).toBe(eligible ? "sent" : "failed");
      expect(harness.logout).not.toHaveBeenCalled();
      expect(harness.compactThread).not.toHaveBeenCalled();
      if (timing === "worker") {
        expect(
          yield* sql`SELECT status FROM projection_thread_sessions WHERE thread_id=${threadId}`,
        ).toEqual([{ status: "stopped" }]);
      }
      if (!eligible) {
        expect(
          yield* sql`SELECT thread_id FROM projection_thread_activities
          WHERE kind='provider.turn.start.failed' AND json_extract(payload_json,'$.requestId')=${messageId}`,
        ).toEqual([{ thread_id: threadId }]);
      }
      if (sessionStop) {
        expect(harness.stopSession).not.toHaveBeenCalled();
        const refused = sessionStop === "late Stop";
        expect(
          yield* sql`SELECT status FROM projection_thread_sessions WHERE thread_id=${threadId}`,
        ).toEqual(refused ? [] : [{ status: "error" }]);
        expect(
          yield* sql`SELECT summary FROM projection_thread_activities
          WHERE kind='provider.turn.start.failed' AND json_extract(payload_json,'$.requestId')=${messageId}`,
        ).toEqual([
          { summary: refused ? "Provider sign-out withheld" : "Provider turn start failed" },
        ]);
      }
      const saved = yield* sql<{
        attempt: number;
      }>`SELECT request_id,attempt,project_id,assignment_id,phase_id,manager_id,decision_id,destination_id,target_id,not_delivered FROM manager_phase_claims WHERE request_id=${messageId}`;
      expect(saved).toEqual([
        {
          request_id: messageId,
          attempt: 1,
          project_id: projectId,
          assignment_id: "audit",
          phase_id: "verify",
          manager_id: managerId,
          decision_id: "decision",
          destination_id: "local",
          target_id: threadId,
          not_delivered: null,
        },
      ]);
      const pending =
        yield* sql`SELECT 1 FROM projection_turns WHERE pending_message_id=${messageId} AND state='pending'`;
      expect(harness.sendTurn).toHaveBeenCalledTimes(
        eligible || timing === "during routing" ? 1 : 0,
      );
      if (!eligible) expect(pending).toEqual([]);
      return {
        adapterCalls: harness.sendTurn.mock.calls.length,
        pendingTurns: pending.length,
        attempt: saved[0]?.attempt ?? 0,
        claimCount: saved.length,
        ...(command ? { logoutCalls: harness.logout.mock.calls.length } : {}),
      };
    });
  effectIt.effect.each(["pinned", "unpinned", "human"] as const)(
    "checks worker pin eligibility at delivery (%s)",
    (change) => runPhase(change).pipe(Effect.asVoid),
  );
  registerFinalStopCases((role) => runPhase(role));
  effectIt.effect.each(["late Stop", "ordinary error", "human"] as const)(
    "logout session dispatch (%s)",
    (scenario) =>
      runPhase(
        scenario === "human" ? "human" : scenario === "late Stop" ? "manager" : "unchanged",
        "logout",
        scenario,
      ).pipe(Effect.asVoid),
  );
  registerPhaseLogoutCases((change) =>
    runPhase(change, "logout").pipe(
      Effect.map((result) => ({
        adapterTurns: result.adapterCalls,
        pendingTurns: result.pendingTurns,
        logoutCalls: "logoutCalls" in result ? (result.logoutCalls ?? 0) : 0,
      })),
    ),
  );
  for (const command of ["native", "fallback"] as const) {
    effectIt.effect.each(["promotion", "coordinator", "manager", "worker", "human"] as const)(
      `phase command ${command} at delivery (%s)`,
      (change) => runPhase(change, command).pipe(Effect.asVoid),
    );
  }
  effectIt.effect.each([
    "scope mismatch",
    "before claim",
    "during startup",
    "during routing",
    "during recovery",
    "global",
    "unchanged",
  ] as const)("checks approved phase ownership at provider delivery (%s)", (timing) =>
    runPhase(timing).pipe(Effect.asVoid),
  );

  effectIt.effect.each(["new", "ready", "stopped"] as const)(
    "handles sign-out for a %s thread before worktree repair, text helpers, or startup",
    (sessionStatus) =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("antigravity-personal");
        const handled = yield* Deferred.make<void>();
        const harness = yield* Effect.promise(() =>
          createHarness({
            ...(sessionStatus === "new"
              ? {}
              : {
                  threadModelSelection: { instanceId, model: "gemini-3.1-pro" },
                }),
            tryHandlePromptCommandEffect: () =>
              Deferred.succeed(handled, undefined).pipe(Effect.as(true)),
          }),
        );
        const threadId = ThreadId.make("thread-1");
        const createdAt = "2026-01-01T00:00:00.000Z";
        if (sessionStatus !== "new") {
          yield* harness.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("cmd-sign-out-bound-session"),
            threadId,
            session: {
              threadId,
              providerInstanceId: instanceId,
              providerName: "antigravity",
              status: sessionStatus,
              runtimeMode: "approval-required",
              activeTurnId: null,
              lastError: null,
              updatedAt: createdAt,
            },
            createdAt,
          });
        }
        yield* harness.engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make("cmd-sign-out-worktree"),
          threadId,
          title: "New thread",
          branch: "t3code/1234abcd",
          worktreePath: NodePath.join(harness.stateDir, "missing-worktree"),
        });

        yield* harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-provider-sign-out"),
          threadId,
          message: {
            messageId: MessageId.make("message-provider-sign-out"),
            role: "user",
            text: "/logout",
            attachments: [],
          },
          modelSelection: {
            instanceId:
              sessionStatus === "new" ? instanceId : ProviderInstanceId.make("antigravity-other"),
            model: "gemini-3.1-pro",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt,
        });
        yield* Deferred.await(handled);
        yield* Effect.promise(() => harness.drain());

        const thread = (yield* Effect.promise(() => harness.readModel())).threads.find(
          (entry) => entry.id === threadId,
        );
        expect(thread?.session).toMatchObject({
          status: "stopped",
          providerName: "antigravity",
          providerInstanceId: instanceId,
          activeTurnId: null,
          lastError: null,
        });
        expect(thread?.messages.map((message) => message.text)).toEqual(["/logout"]);
        expect(thread?.activities).toContainEqual(
          expect.objectContaining({ kind: "provider.auth.signed-out", tone: "info", turnId: null }),
        );
        expect(yield* Effect.promise(() => harness.readPendingTurnStarts())).toEqual([]);
        expect(harness.tryHandlePromptCommand).toHaveBeenCalledWith({
          beforeHandover: expect.anything(),
          instanceId,
          text: "/logout",
          hasAttachments: false,
        });
        expect(harness.pruneWorktrees).not.toHaveBeenCalled();
        expect(harness.createWorktree).not.toHaveBeenCalled();
        expect(harness.generateThreadTitle).not.toHaveBeenCalled();
        expect(harness.generateBranchName).not.toHaveBeenCalled();
        expect(harness.startSession).not.toHaveBeenCalled();
        expect(harness.sendTurn).not.toHaveBeenCalled();
      }),
  );

  effectIt.effect("clears a failed sign-out request without sending it as a prompt", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("antigravity-personal");
      const handled = yield* Deferred.make<void>();
      const harness = yield* Effect.promise(() =>
        createHarness({
          threadModelSelection: { instanceId, model: "gemini-3.1-pro" },
          tryHandlePromptCommandEffect: () =>
            Deferred.succeed(handled, undefined).pipe(
              Effect.andThen(
                Effect.fail(
                  new ProviderSetupError({
                    instanceId,
                    operation: "logout",
                    detail: "The provider could not sign out. Try again.",
                  }),
                ),
              ),
            ),
        }),
      );
      const threadId = ThreadId.make("thread-1");

      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-provider-sign-out-failed"),
        threadId,
        message: {
          messageId: MessageId.make("message-provider-sign-out-failed"),
          role: "user",
          text: "/logout",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      yield* Deferred.await(handled);
      yield* Effect.promise(() => harness.drain());

      const thread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === threadId,
      );
      expect(thread?.session).toMatchObject({
        status: "error",
        activeTurnId: null,
        lastError: expect.stringContaining("The provider could not sign out. Try again."),
      });
      expect(thread?.activities).toContainEqual(
        expect.objectContaining({ kind: "provider.turn.start.failed", tone: "error" }),
      );
      expect(
        thread?.activities.some((activity) => activity.kind === "provider.auth.signed-out"),
      ).toBe(false);
      expect(yield* Effect.promise(() => harness.readPendingTurnStarts())).toEqual([]);
      expect(harness.startSession).not.toHaveBeenCalled();
      expect(harness.sendTurn).not.toHaveBeenCalled();
    }),
  );

  effectIt.effect.each([
    { label: "a command mention", text: "What does /logout do?", attachments: [] },
    {
      label: "a command with an attachment",
      text: "/logout",
      attachments: [
        {
          type: "file" as const,
          id: "attached-notes",
          name: "notes.txt",
          mimeType: "text/plain",
          sizeBytes: 8,
        },
      ],
    },
    { label: "another provider's command", text: "/logout", attachments: [] },
  ])("sends $label when the provider auth handler leaves it unhandled", ({ text, attachments }) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const harness = yield* Effect.promise(() =>
        createHarness({
          startSessionEffect: (session) =>
            Deferred.succeed(started, undefined).pipe(Effect.as(session)),
        }),
      );

      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-provider-command-unhandled"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: MessageId.make("message-provider-command-unhandled"),
          role: "user",
          text,
          attachments,
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      yield* Deferred.await(started);
      yield* Effect.promise(() => harness.drain());

      expect(harness.tryHandlePromptCommand).toHaveBeenCalledWith({
        beforeHandover: expect.anything(),
        instanceId: ProviderInstanceId.make("codex"),
        text,
        hasAttachments: attachments.length > 0,
      });
      expect(harness.sendTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          input: text,
          ...(attachments.length > 0 ? { attachments } : {}),
        }),
      );
    }),
  );

  it("reacts to thread.turn.start by ensuring session and sending provider turn", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-1"),
          role: "user",
          text: "hello reactor",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls[0]?.[0]).toEqual(ThreadId.make("thread-1"));
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      cwd: "/tmp/provider-project",
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      },
      runtimeMode: "approval-required",
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.threadId).toBe("thread-1");
    expect(thread?.session?.status).toBe("starting");
    expect(thread?.session?.runtimeMode).toBe("approval-required");
  });

  it("prefixes a coordinator's turn with the heads-ups about peer messages since its last turn", async () => {
    const harness = await createHarness();
    const fyi = (id: string, summary: string, createdAt: string) =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(id),
          threadId: ThreadId.make("thread-1"),
          activity: {
            id: EventId.make(id),
            tone: "info",
            kind: "agent-peer.fyi",
            summary,
            payload: { detail: `${summary} said hi` },
            turnId: null,
            createdAt,
          },
          createdAt,
        }),
      );
    const startTurn = (messageId: string, text: string, createdAt: string) =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`cmd-${messageId}`),
          threadId: ThreadId.make("thread-1"),
          message: { messageId: asMessageId(messageId), role: "user", text, attachments: [] },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt,
        }),
      );

    // Not a coordinator yet: the heads-up is never read into its turns.
    await fyi("fyi-0", "A to B", "2026-01-01T00:00:00.500Z");
    await startTurn("plain-1", "hello", "2026-01-01T00:00:01.000Z");
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({ input: "hello" });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "project.meta.update",
        commandId: CommandId.make("cmd-marker"),
        projectId: asProjectId("project-1"),
        assistant: { coordinatorThreadId: ThreadId.make("thread-1") },
      }),
    );
    await fyi("fyi-1", "Docs to Tests", "2026-01-01T00:00:02.000Z");
    await startTurn("coordinator-1", "status?", "2026-01-01T00:00:03.000Z");
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.sendTurn.mock.calls[1]?.[0]).toMatchObject({
      input: [
        "Heads-up from Control Plane: your agents messaged each other since your last turn. No reply is needed; use cp_agent_read for more.",
        "- Docs to Tests: Docs to Tests said hi",
        "",
        "status?",
      ].join("\n"),
    });
  });

  for (const bridged of [false, true]) {
    effectIt.effect(
      `bootstraps the first ${bridged ? "bridged" : "direct"} destination prompt from its held transcript`,
      () =>
        Effect.gen(function* () {
          const harness = yield* Effect.promise(() => createHarness());
          const threadId = ThreadId.make("moved");
          const projectId = ProjectId.make("project-1");
          const createdAt = "2026-01-01T00:00:05.000Z";
          const waitId = "context-wait";
          const key = "context-release-key";
          const transcript = "user: inspect checkout\nassistant: verified the dirty file";
          yield* harness.engine.dispatch({
            type: "thread.create",
            commandId: CommandId.make("move-create"),
            threadId,
            projectId,
            title: "Moved agent",
            runtimeMode: "approval-required",
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
            branch: null,
            worktreePath: null,
            createdAt,
            handoffHold: {
              waitId,
              projectId,
              machineId: "home",
              releaseHash: NodeCrypto.createHash("sha256").update(key).digest("hex"),
              transcript,
            },
          });
          expect(
            (yield* harness.snapshotQuery.getHandoffActivities(threadId))[0]?.payload,
          ).toMatchObject({ transcript });
          expect(harness.sendTurn).not.toHaveBeenCalled();
          yield* harness.engine.dispatch({
            type: "thread.unarchive",
            commandId: CommandId.make("move-activate"),
            threadId,
            handoffRelease: { waitId, key, role: "destination" },
          });
          const send = (id: string, text: string) =>
            harness.engine.dispatch({
              type: "thread.turn.start",
              commandId: CommandId.make(id),
              threadId,
              message: {
                messageId: MessageId.make(id),
                role: "user",
                text,
                attachments: [],
                ...(bridged
                  ? {
                      source: {
                        kind: "agent" as const,
                        threadId: ThreadId.make("manager"),
                        threadTitle: "Manager",
                        placementHome: { machineId: "home", projectId },
                      },
                    }
                  : {}),
              },
              runtimeMode: "approval-required",
              interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
              createdAt,
            });
          yield* send("first-after-move", "continue");
          yield* Effect.promise(() => waitFor(() => harness.sendTurn.mock.calls.length === 1));
          expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
            input: `Recent conversation on the original machine:\n${transcript}\n\ncontinue`,
          });
          const thread = (yield* Effect.promise(() => harness.readModel())).threads.find(
            (t) => t.id === threadId,
          );
          expect(thread?.messages.find((m) => m.id === "first-after-move")?.text).toBe("continue");
          if (!thread?.session) throw new Error("missing destination session");
          yield* harness.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("running-first"),
            threadId,
            createdAt,
            session: {
              ...thread.session,
              status: "running",
              activeTurnId: asTurnId("first-provider-turn"),
              updatedAt: createdAt,
            },
          });
          yield* harness.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("finished-first"),
            threadId,
            createdAt,
            session: {
              ...thread.session,
              status: "ready",
              activeTurnId: null,
              updatedAt: createdAt,
            },
          });
          yield* send("second-after-move", "next");
          yield* Effect.promise(() => waitFor(() => harness.sendTurn.mock.calls.length === 2));
          expect(harness.sendTurn.mock.calls[1]?.[0]).toMatchObject({ input: "next" });
        }),
    );
  }

  effectIt.effect("projects inline context before sending the provider turn", () =>
    Effect.gen(function* () {
      const harness = yield* Effect.promise(() => createHarness());

      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-with-context"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-with-context"),
          role: "user",
          text: "Inspect [build](t3-context://v1/terminal/terminal-1)",
          attachments: [],
          context: {
            version: 1,
            records: [
              {
                version: 1,
                kind: "terminal",
                contextId: ComposerContextId.make("terminal-1"),
                label: "build",
                terminalId: "terminal-1",
                terminalLabel: "Build",
                lineStart: 7,
                lineEnd: 7,
                text: "compiled successfully",
              },
            ],
          },
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      });

      yield* Effect.promise(() => waitFor(() => harness.sendTurn.mock.calls.length === 1));
      expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
        input: expect.stringContaining("[Terminal: build; ref=terminal-1]"),
      });
      expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
        input: expect.stringContaining('<context kind="terminal" id="terminal-1">'),
      });
    }),
  );

  effectIt.effect("retains a turn dispatched immediately after start until activation", () =>
    Effect.gen(function* () {
      const activation = yield* Deferred.make<void>();
      const started = yield* Deferred.make<ProviderSession>();
      const harness = yield* Effect.promise(() =>
        createHarness({
          serverActivation: Deferred.await(activation),
          startSessionEffect: (session) =>
            Deferred.succeed(started, session).pipe(Effect.as(session)),
        }),
      );

      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-activation"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: MessageId.make("message-before-activation"),
          role: "user",
          text: "Start after activation",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      expect(yield* Deferred.isDone(started)).toBe(false);

      yield* Deferred.succeed(activation, undefined);
      const session = yield* Deferred.await(started);
      yield* Effect.promise(() => harness.drain());
      expect(session.threadId).toBe(ThreadId.make("thread-1"));
      expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
        threadId: ThreadId.make("thread-1"),
        input: "Start after activation",
      });
    }),
  );

  effectIt.effect("starts a turn and generates its title without loading old message bodies", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const titleGenerated = yield* Deferred.make<void>();
      const harness = yield* Effect.promise(() =>
        createHarness({
          unreadableHistory: true,
          startSessionEffect: (session) =>
            Deferred.succeed(started, undefined).pipe(Effect.as(session)),
        }),
      );
      harness.generateThreadTitle.mockReturnValue(
        Deferred.succeed(titleGenerated, undefined).pipe(Effect.as({ title: "Generated title" })),
      );
      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-with-old-history"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: MessageId.make("message-turn-start-with-old-history"),
          role: "user",
          text: "Use the current message",
          attachments: [],
        },
        titleSeed: "Thread",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:01.000Z",
      });
      yield* Deferred.await(started);
      yield* Deferred.await(titleGenerated);
      yield* Effect.promise(() => harness.drain());

      expect(harness.sendTurn).toHaveBeenCalledWith(
        expect.objectContaining({ input: "Use the current message" }),
      );
      expect(harness.generateThreadTitle).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Use the current message" }),
      );
    }),
  );

  effectIt.effect("rejects /compact without conversation context", () =>
    Effect.gen(function* () {
      const harness = yield* Effect.promise(() => createHarness());
      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-empty-compact"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-empty-compact"),
          role: "user",
          text: "/compact",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      yield* Effect.promise(() => harness.drain());
      expect(harness.compactThread).not.toHaveBeenCalled();
    }),
  );

  effectIt.effect.each(["resume", "stop before resume", "stop after send"])(
    "queues messages until compaction restores the session (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const stopBeforeResume = scenario === "stop before resume";
        const readyDispatchStarted = yield* Deferred.make<void>();
        const releaseReadyDispatch = yield* Deferred.make<void>();
        const firstSent = yield* Deferred.make<void>();
        const queuedSent = yield* Deferred.make<void>();
        const resumeStarted = yield* Deferred.make<void>();
        const releaseResume = yield* Deferred.make<void>();
        const resumeDispatched = yield* Deferred.make<void>();
        const queuedSendStarted = yield* Deferred.make<void>();
        const releaseQueuedSend = yield* Deferred.make<void>();
        let blockReadyDispatch = false;
        const harness = yield* Effect.promise(() =>
          createHarness({
            beforeTurnStartDispatch: () =>
              stopBeforeResume
                ? Deferred.succeed(resumeStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseResume)),
                  )
                : Effect.void,
            afterTurnStartDispatch: () => Deferred.succeed(resumeDispatched, undefined),
            beforeReadySessionDispatch: () =>
              blockReadyDispatch
                ? Deferred.succeed(readyDispatchStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseReadyDispatch)),
                  )
                : Effect.void,
          }),
        );
        const threadId = ThreadId.make("thread-1");
        let sentCount = 0;
        harness.sendTurn.mockImplementation(() =>
          Effect.succeed({ threadId, turnId: asTurnId("turn-1") }).pipe(
            Effect.tap(() => {
              sentCount++;
              return sentCount === 1
                ? Deferred.succeed(firstSent, undefined)
                : sentCount === 2 && scenario === "stop after send"
                  ? Deferred.succeed(queuedSendStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseQueuedSend)),
                    )
                  : sentCount === 3
                    ? Deferred.succeed(queuedSent, undefined)
                    : Effect.void;
            }),
          ),
        );
        const now = "2026-01-01T00:00:00.000Z";
        const dispatchTurn = (id: string, text: string, createdAt: string) =>
          harness.engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make(`cmd-${id}`),
            threadId,
            message: {
              messageId: asMessageId(`user-message-${id}`),
              role: "user",
              text,
              attachments: [],
            },
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            runtimeMode: "approval-required",
            createdAt,
          });

        yield* dispatchTurn("before-blocked-compact", "hello", now);
        yield* Deferred.await(firstSent);
        yield* harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-session-ready-before-blocked-compact"),
          threadId,
          session: {
            threadId,
            status: "ready",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
          createdAt: now,
        });

        blockReadyDispatch = true;
        yield* dispatchTurn("blocked-compact", "/compact", "2026-01-01T00:00:01.000Z");
        yield* Deferred.await(readyDispatchStarted);

        yield* harness.engine.dispatch({
          type: "thread.interaction-mode.set",
          commandId: CommandId.make("cmd-queued-mode-plan"),
          threadId,
          interactionMode: "plan",
          createdAt: now,
        });
        yield* dispatchTurn("during-compact-recovery", "first queued", "2026-01-01T00:00:02.000Z");
        yield* harness.engine.dispatch({
          type: "thread.interaction-mode.set",
          commandId: CommandId.make("cmd-queued-mode-default"),
          threadId,
          interactionMode: "default",
          createdAt: now,
        });
        yield* dispatchTurn(
          "during-compact-recovery-2",
          "second queued",
          "2026-01-01T00:00:03.000Z",
        );
        yield* Effect.promise(() => harness.drain());
        expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        const beforeRestore = (yield* Effect.promise(() => harness.readModel())).threads.find(
          (entry) => entry.id === threadId,
        );
        expect(
          beforeRestore?.activities.filter(
            (activity) => activity.kind === "provider.turn.start.failed",
          ),
        ).toEqual([]);
        expect(yield* Effect.promise(() => harness.readPendingTurnStarts())).toEqual([
          { threadId: "thread-1" },
        ]);

        yield* Deferred.succeed(releaseReadyDispatch, undefined);
        if (scenario === "stop after send") {
          yield* Deferred.await(queuedSendStarted);
          yield* harness.engine.dispatch({
            type: "thread.session.stop",
            commandId: CommandId.make("cmd-stop-after-queued-send"),
            threadId,
            createdAt: "2026-01-01T00:00:04.000Z",
          });
          yield* Effect.promise(() => harness.drain());
          const stoppedThread = (yield* Effect.promise(() => harness.readModel())).threads.find(
            (entry) => entry.id === threadId,
          );
          expect(stoppedThread?.session?.status).toBe("stopped");
          expect(
            stoppedThread?.activities.filter(
              (activity) => activity.summary === "Queued message was not sent",
            ),
          ).toEqual([
            expect.objectContaining({
              payload: {
                requestId: "user-message-during-compact-recovery-2",
                detail: expect.any(String),
              },
            }),
          ]);
          expect(harness.sendTurn).toHaveBeenCalledTimes(2);
          yield* Deferred.succeed(releaseQueuedSend, undefined);
          return;
        }
        if (stopBeforeResume) {
          yield* Deferred.await(resumeStarted);
          yield* dispatchTurn("compact-during-resume", "/compact", "2026-01-01T00:00:04.000Z");
          yield* Effect.promise(() => harness.drain());
          expect(harness.compactThread).toHaveBeenCalledTimes(1);
          yield* harness.engine.dispatch({
            type: "thread.session.stop",
            commandId: CommandId.make("cmd-stop-before-queued-resume"),
            threadId,
            createdAt: "2026-01-01T00:00:04.000Z",
          });
          yield* Effect.promise(() => harness.drain());
          yield* Deferred.succeed(releaseResume, undefined);
          yield* Deferred.await(resumeDispatched);
          yield* Effect.promise(() => harness.drain());
          expect(harness.sendTurn).toHaveBeenCalledTimes(1);
          const stoppedThread = (yield* Effect.promise(() => harness.readModel())).threads.find(
            (entry) => entry.id === threadId,
          );
          expect(stoppedThread?.session?.status).toBe("stopped");
          expect(yield* Effect.promise(() => harness.readPendingTurnStarts())).toEqual([]);
          expect(
            stoppedThread?.activities.filter(
              (activity) => activity.summary === "Queued message was not sent",
            ),
          ).toHaveLength(2);
          return;
        }
        yield* Deferred.await(queuedSent);
        expect(harness.sendTurn.mock.calls.slice(1).map(([request]) => request)).toEqual([
          expect.objectContaining({ input: "first queued", interactionMode: "plan" }),
          expect.objectContaining({ input: "second queued", interactionMode: "default" }),
        ]);
        const afterRestore = (yield* Effect.promise(() => harness.readModel())).threads.find(
          (entry) => entry.id === threadId,
        );
        expect(
          afterRestore?.messages.filter((message) => message.text === "first queued"),
        ).toHaveLength(1);
        expect(
          afterRestore?.messages.filter((message) => message.text === "second queued"),
        ).toHaveLength(1);
      }),
  );

  effectIt.effect("does not overwrite concurrent session state after compaction failure", () =>
    Effect.gen(function* () {
      const releaseCompaction = yield* Deferred.make<void>();
      const releaseRunningCompaction = yield* Deferred.make<void>();
      const releaseFailedStop = yield* Deferred.make<void>();
      let compactionCount = 0;
      const harness = yield* Effect.promise(() =>
        createHarness({
          compactThreadEffect: () =>
            Deferred.await(
              compactionCount++ === 0 ? releaseCompaction : releaseRunningCompaction,
            ).pipe(Effect.andThen(Effect.die("Compaction stopped"))),
          stopSessionEffect: () =>
            Deferred.await(releaseFailedStop).pipe(
              Effect.andThen(
                Effect.fail(
                  new ProviderAdapterRequestError({
                    provider: "codex",
                    method: "session.stop",
                    detail: "provider stop failed",
                  }),
                ),
              ),
            ),
        }),
      );
      const threadId = ThreadId.make("thread-1");
      const now = "2026-01-01T00:00:00.000Z";
      const dispatchCompact = (suffix: string, createdAt: string) =>
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`cmd-compact-${suffix}`),
          threadId,
          message: {
            messageId: asMessageId(`user-message-compact-${suffix}`),
            role: "user",
            text: "/compact",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt,
        });

      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-message-before-compact"),
        threadId,
        message: {
          messageId: asMessageId("user-message-before-compact"),
          role: "user",
          text: "hello",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      });
      yield* Effect.promise(() => waitFor(() => harness.sendTurn.mock.calls.length === 1));
      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-ready-before-compact"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      });
      yield* dispatchCompact("before-stop", now);
      yield* Effect.promise(() => waitFor(() => harness.compactThread.mock.calls.length === 1));
      const compactingThread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === threadId,
      );
      expect(compactingThread?.session?.status).toBe("starting");
      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-queued-before-stop"),
        threadId,
        message: {
          messageId: asMessageId("user-message-queued-before-stop"),
          role: "user",
          text: "do not restart after stopping",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      });
      yield* Effect.promise(() => harness.drain());
      yield* harness.engine.dispatch({
        type: "thread.session.stop",
        commandId: CommandId.make("cmd-stop-during-compact"),
        threadId,
        createdAt: "2026-01-01T00:00:01.000Z",
      });
      yield* Effect.promise(() => waitFor(() => harness.stopSession.mock.calls.length === 1));
      yield* Deferred.succeed(releaseCompaction, undefined);
      yield* Effect.promise(() =>
        waitFor(async () => {
          const compactingThread = (await harness.readModel()).threads.find(
            (entry) => entry.id === threadId,
          );
          return (
            compactingThread?.activities.some(
              (activity) => activity.summary === "Context compaction failed",
            ) === true
          );
        }),
      );
      const stoppingThread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === threadId,
      );
      expect(stoppingThread?.session?.status).toBe("starting");
      yield* Deferred.succeed(releaseFailedStop, undefined);
      yield* Effect.promise(() => harness.drain());

      const recoveredThread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === threadId,
      );
      expect(recoveredThread?.session?.status).toBe("ready");
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      expect(
        recoveredThread?.activities.find(
          (activity) => activity.summary === "Queued message was not sent",
        ),
      ).toMatchObject({
        payload: { requestId: "user-message-queued-before-stop" },
      });
      expect(
        recoveredThread?.activities.find(
          (activity) => activity.kind === "provider.session.stop.failed",
        ),
      ).toMatchObject({
        summary: "Provider session stop failed",
        payload: { detail: "provider stop failed" },
      });

      yield* dispatchCompact("before-running", "2026-01-01T00:00:02.000Z");
      yield* Effect.promise(() => waitFor(() => harness.compactThread.mock.calls.length === 2));
      yield* harness.engine.dispatch({
        type: "thread.session.stop",
        commandId: CommandId.make("cmd-failed-stop-before-compaction-settles"),
        threadId,
        createdAt: "2026-01-01T00:00:02.500Z",
      });
      yield* Effect.promise(() =>
        waitFor(async () => {
          const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
          return (
            thread?.activities.filter(
              (activity) => activity.kind === "provider.session.stop.failed",
            ).length === 2
          );
        }),
      );
      const restartedThread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === threadId,
      );
      expect(restartedThread?.session?.status).toBe("starting");
      const restartedSession = restartedThread?.session;
      if (!restartedSession) return yield* Effect.die("Compaction session missing");
      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-running-during-compact"),
        threadId,
        session: {
          ...restartedSession,
          status: "running",
          activeTurnId: asTurnId("compaction-turn"),
          updatedAt: "2026-01-01T00:00:03.000Z",
        },
        createdAt: "2026-01-01T00:00:03.000Z",
      });
      yield* Deferred.succeed(releaseRunningCompaction, undefined);
      yield* Effect.promise(() => harness.drain());
      const runningThread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === threadId,
      );
      expect(runningThread?.session?.status).toBe("running");
    }),
  );
  effectIt.effect.each(["managed", "interrupt", "result", "unrelated", "human"] as const)(
    "checks ordinary %s starts for cancellation during provider spawn",
    (scenario) =>
      Effect.gen(function* () {
        const spawning = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const harness = yield* Effect.promise(() =>
          createHarness({
            admission: admittedStart,
            secondThread: true,
            startSessionEffect: (session) =>
              Deferred.succeed(spawning, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as(session),
              ),
          }),
        );
        const threadId = ThreadId.make("thread-1");
        const manager = ThreadId.make("thread-2");
        yield* harness.engine.dispatch({
          type: "project.meta.update",
          commandId: CommandId.make("manager"),
          projectId: asProjectId("project-1"),
          assistant: { coordinatorThreadId: manager },
        });
        const first = asMessageId(scenario === "result" ? agentPushId(manager, "job") : "first");
        const now = "2026-01-01T00:00:00.000Z";
        const start = (messageId: MessageId, human = scenario === "human") =>
          harness.engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make("starting-" + messageId),
            threadId,
            message: {
              messageId,
              role: "user",
              text: messageId,
              attachments: [],
              ...(human
                ? {}
                : {
                    source: {
                      kind: "agent" as const,
                      threadId: manager,
                      threadTitle: "Manager",
                      ...(scenario === "result" ? {} : { replyTo: manager }),
                    },
                  }),
            },
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            runtimeMode: "approval-required",
            createdAt: now,
          });
        yield* start(first);
        yield* Deferred.await(spawning);
        const canceled =
          scenario === "managed" || scenario === "interrupt" || scenario === "result";
        if (scenario !== "result")
          yield* harness.engine.dispatch({
            type: "thread.turn.interrupt",
            commandId: CommandId.make(
              agentStopId(manager, threadId, scenario === "unrelated" ? "other" : first),
            ),
            threadId,
            createdAt: now,
          });
        if (scenario === "managed")
          expect(yield* Effect.promise(harness.readPendingTurnStarts)).toEqual([]);
        if (canceled && scenario !== "interrupt")
          yield* harness.engine.dispatch({
            type: "thread.session.stop",
            commandId: CommandId.make("stop-during-start"),
            threadId,
            createdAt: now,
          });
        yield* Deferred.succeed(release, undefined);
        yield* Effect.promise(harness.drain);
        if (canceled) {
          expect(harness.sendTurn).not.toHaveBeenCalled();
          expect(harness.stopSession).toHaveBeenCalledTimes(1);
          // Only a person resumes a stopped agent.
          const refused = yield* start(asMessageId("agent-follow-up")).pipe(Effect.flip);
          expect(refused).toMatchObject({ _tag: "AgentCapacityDeferred" });
          yield* start(asMessageId("independent"), true);
          yield* Effect.promise(harness.drain);
        }
        expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        expect(harness.sendTurn).toHaveBeenCalledWith(
          expect.objectContaining({ input: canceled ? "independent" : first }),
          ...(scenario === "unrelated" ? [expect.anything()] : []),
        );
      }),
  );

  effectIt.effect.each(["untargeted", "older turn", "newer adoption"] as const)(
    "handles an interrupt during an ordinary result batch spawn (%s)",
    (target) =>
      Effect.gen(function* () {
        const spawning = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const released = yield* Deferred.make<void>();
        const sent = yield* Deferred.make<void>();
        let beforeRelease: Effect.Effect<void> = Effect.void;
        const harness = yield* Effect.promise(() =>
          createHarness({
            beforeStoppedSessionDispatch: () =>
              Effect.suspend(() => beforeRelease).pipe(
                Effect.andThen(Deferred.succeed(released, undefined)),
                Effect.asVoid,
              ),
            startSessionEffect: (session) =>
              Deferred.succeed(spawning, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as(session),
              ),
          }),
        );
        const threadId = ThreadId.make("thread-1");
        harness.sendTurn.mockImplementation(() =>
          Effect.succeed({ threadId, turnId: asTurnId("turn-1") }).pipe(
            Effect.tap(() => Deferred.succeed(sent, undefined)),
          ),
        );
        const worker = ThreadId.make("worker");
        const createdAt = "2026-01-01T00:00:00.000Z";
        const append = (id: string) => {
          const messageId = asMessageId(agentPushId(worker, id));
          return harness.engine.dispatch({
            type: "thread.message.user.append",
            commandId: CommandId.make(messageId),
            threadId,
            message: {
              messageId,
              text: "Result " + id,
              attachments: [],
              source: { kind: "agent", threadId: worker, replyPath: [threadId, worker] },
            },
            createdAt,
          });
        };
        const deliver = () =>
          harness.runEffect(
            Effect.gen(function* () {
              const reactor = yield* AgentCompletionReactor.AgentCompletionReactor;
              yield* reactor.start();
              yield* reactor.drain;
            }).pipe(
              Effect.scoped,
              Effect.provide(AgentCompletionReactor.layer),
              Effect.provideService(OrchestrationEngineService, harness.engine),
            ),
          );
        yield* append("one");
        yield* append("two");
        yield* Effect.promise(deliver);
        yield* Deferred.await(spawning);
        const newer = asTurnId("newer");
        if (target === "newer adoption") {
          // Adopt a different turn between the adapter check and the stopped write.
          beforeRelease = harness.engine
            .dispatch({
              type: "thread.session.set",
              commandId: CommandId.make("adopt-newer"),
              threadId,
              session: {
                threadId,
                status: "running",
                providerName: "codex",
                providerInstanceId: ProviderInstanceId.make("codex"),
                runtimeMode: "approval-required",
                activeTurnId: newer,
                lastError: null,
                updatedAt: createdAt,
              },
              createdAt,
            })
            .pipe(
              Effect.orDie,
              Effect.tap(() =>
                Effect.sync(() =>
                  harness.runtimeSessions.push({
                    threadId,
                    provider: ProviderDriverKind.make("codex"),
                    providerInstanceId: ProviderInstanceId.make("codex"),
                    status: "running",
                    runtimeMode: "approval-required",
                    activeTurnId: newer,
                    createdAt,
                    updatedAt: createdAt,
                  }),
                ),
              ),
              Effect.asVoid,
            );
        }
        yield* harness.engine.dispatch({
          type: "thread.turn.interrupt",
          commandId: CommandId.make("interrupt-in-spawn"),
          threadId,
          ...(target === "older turn" ? { turnId: asTurnId("old") } : {}),
          createdAt,
        });
        yield* Deferred.succeed(release, undefined);
        yield* Deferred.await(target === "older turn" ? sent : released);
        yield* Effect.promise(harness.drain);
        const pending = yield* Effect.promise(harness.readPendingTurnStarts);
        if (target === "older turn") {
          expect(pending).toEqual([{ threadId }]);
          expect(harness.interruptTurn).not.toHaveBeenCalled();
          expect(harness.sendTurn).toHaveBeenCalledTimes(1);
          expect(harness.sendTurn).toHaveBeenCalledWith(
            expect.objectContaining({ input: expect.stringContaining("Result two") }),
          );
          // The provider may also publish adoption before the queued
          // interrupt runs. The pending row no longer protects the batch.
          const adopted = asTurnId("adopted-batch");
          yield* harness.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("adopt-batch"),
            threadId,
            session: {
              threadId,
              status: "running",
              providerName: "codex",
              providerInstanceId: ProviderInstanceId.make("codex"),
              runtimeMode: "approval-required",
              activeTurnId: adopted,
              lastError: null,
              updatedAt: createdAt,
            },
            createdAt,
          });
          expect(yield* Effect.promise(harness.readPendingTurnStarts)).toEqual([]);
          for (const turnId of [asTurnId("stale"), adopted]) {
            yield* harness.engine.dispatch({
              type: "thread.turn.interrupt",
              commandId: CommandId.make("interrupt-" + turnId),
              threadId,
              turnId,
              createdAt,
            });
            yield* Effect.promise(harness.drain);
            expect(harness.interruptTurn).toHaveBeenCalledTimes(turnId === adopted ? 1 : 0);
          }
          return;
        }
        expect(pending).toEqual([]);
        expect(harness.sendTurn).not.toHaveBeenCalled();
        const current = yield* harness.snapshotQuery
          .getThreadShellById(threadId)
          .pipe(Effect.map(Option.getOrThrow));
        if (target === "newer adoption") {
          expect(current.session?.status).toBe("running");
          expect(current.session?.activeTurnId).toBe(newer);
          return;
        }
        expect(current.session?.status).toBe("stopped");
        // The next result waits until a person resumes the agent.
        yield* append("independent");
        yield* Effect.promise(deliver);
        expect(yield* Effect.promise(harness.readPendingTurnStarts)).toEqual([]);
        yield* harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("resume"),
          threadId,
          message: {
            messageId: asMessageId("resume"),
            role: "user",
            text: "Carry on",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt,
        });
        yield* Deferred.await(sent);
        yield* Effect.promise(harness.drain);
        expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        expect(harness.sendTurn).toHaveBeenCalledWith(
          expect.objectContaining({ input: expect.stringContaining("Carry on") }),
        );
      }),
  );

  effectIt.effect("projects starting before a slow provider session finishes", () =>
    Effect.gen(function* () {
      const releaseStart = yield* Deferred.make<void>();
      const harness = yield* Effect.promise(() =>
        createHarness({
          startSessionEffect: (session) => Deferred.await(releaseStart).pipe(Effect.as(session)),
        }),
      );
      const now = "2026-01-01T00:00:00.000Z";

      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-slow-provider"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-slow-provider"),
          role: "user",
          text: "start slowly",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      });

      yield* Effect.promise(() => waitFor(() => harness.startSession.mock.calls.length === 1));
      const duringStartup = yield* Effect.promise(() => harness.readModel());
      expect(
        duringStartup.threads.find((entry) => entry.id === ThreadId.make("thread-1"))?.session
          ?.status,
      ).toBe("starting");
      expect(harness.sendTurn).not.toHaveBeenCalled();

      yield* Deferred.succeed(releaseStart, undefined);
      yield* Effect.promise(() => waitFor(() => harness.sendTurn.mock.calls.length === 1));
    }),
  );

  effectIt.effect("shows the missing workspace message without a provider stack trace", () =>
    Effect.gen(function* () {
      const attempted = yield* Deferred.make<void>();
      const missingCwd = "/missing/project/worktree";
      const missingWorkspace = new ProviderWorkspaceMissingError({
        threadId: ThreadId.make("thread-1"),
        cwd: missingCwd,
      });
      const harness = yield* Effect.promise(() =>
        createHarness({
          startSessionEffect: () =>
            Deferred.succeed(attempted, undefined).pipe(
              Effect.andThen(Effect.fail(missingWorkspace)),
            ),
        }),
      );

      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-missing-workspace"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-missing-workspace"),
          role: "user",
          text: "continue",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      yield* Deferred.await(attempted);
      yield* Effect.promise(() => harness.drain());

      const thread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === ThreadId.make("thread-1"),
      );
      expect(thread?.session).toMatchObject({
        status: "error",
        activeTurnId: null,
        lastError: missingWorkspace.message,
      });
      const failure = thread?.activities.find(
        (activity) => activity.kind === "provider.turn.start.failed",
      );
      expect(failure?.payload).toMatchObject({ detail: missingWorkspace.message });
      expect(harness.runtimeSessions).toEqual([]);
      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(yield* Effect.promise(() => harness.readPendingTurnStarts())).toEqual([]);
    }),
  );

  effectIt.effect("settles a failed provider startup and allows a clean retry", () =>
    Effect.gen(function* () {
      let failStartup = true;
      const harness = yield* Effect.promise(() =>
        createHarness({
          startSessionEffect: (session) =>
            failStartup
              ? Effect.fail(
                  new ProviderAdapterRequestError({
                    provider: "codex",
                    method: "thread.start",
                    detail: "deterministic startup failure",
                  }),
                )
              : Effect.succeed(session),
        }),
      );
      const now = "2026-01-01T00:00:00.000Z";

      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-provider-failure"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-provider-failure"),
          role: "user",
          text: "fail once",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      });

      yield* Effect.promise(() =>
        waitFor(async () => {
          const readModel = await harness.readModel();
          return (
            readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"))?.session
              ?.status === "error"
          );
        }),
      );
      let readModel = yield* Effect.promise(() => harness.readModel());
      let thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      expect(thread?.session?.lastError).toContain("deterministic startup failure");
      expect(harness.sendTurn).not.toHaveBeenCalled();

      failStartup = false;
      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-provider-retry"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-provider-retry"),
          role: "user",
          text: "retry",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:01.000Z",
      });

      yield* Effect.promise(() => waitFor(() => harness.sendTurn.mock.calls.length === 1));
      readModel = yield* Effect.promise(() => harness.readModel());
      thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      expect(thread?.session?.status).toBe("starting");
      expect(thread?.session?.lastError).toBeNull();
    }),
  );

  effectIt.effect.each(["before completion", "after completion", "before startup"] as const)(
    "refines a vague title once when initial generation finishes %s",
    (timing) =>
      Effect.gen(function* () {
        const harness = yield* Effect.promise(() =>
          createHarness({ deferReactorStart: timing === "before startup" }),
        );
        const threadId = ThreadId.make("thread-1");
        const turnId = TurnId.make("title-first-turn");
        const createdAt = "2026-01-01T00:00:01.000Z";
        harness.generateThreadTitle.mockReturnValue(
          Effect.succeed({ title: "Fix QR pairing expiry" }),
        );
        yield* harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("title-turn"),
          threadId,
          message: {
            messageId: MessageId.make("title-user"),
            role: "user",
            text: "Fix this",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt,
        });
        yield* Effect.promise(() => harness.drain());
        const generate = harness.engine.dispatch({
          type: "thread.title.generate.complete",
          commandId: CommandId.make("initial-title"),
          threadId,
          expectedTitle: "Thread",
          expectedVersion: null,
          title: "Investigate issue",
          needsRefinement: true,
        });
        if (timing !== "after completion") yield* generate;
        yield* harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("title-running"),
          threadId,
          createdAt,
          session: {
            threadId,
            status: "running",
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId: turnId,
            lastError: null,
            updatedAt: createdAt,
          },
        });
        yield* harness.engine.dispatch({
          type: "thread.message.assistant.delta",
          commandId: CommandId.make("title-answer"),
          threadId,
          messageId: MessageId.make("title-assistant"),
          turnId,
          delta: "The QR pairing token expires before the phone redeems it.",
          createdAt,
        });
        const ready = (commandId: string) =>
          harness.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make(commandId),
            threadId,
            createdAt,
            session: {
              threadId,
              status: "ready",
              providerName: "codex",
              runtimeMode: "approval-required",
              activeTurnId: null,
              lastError: null,
              updatedAt: createdAt,
            },
          });
        yield* ready("title-ready");
        if (timing === "after completion") yield* generate;
        if (timing === "before startup") {
          // Restored history can include a coordinator exchange even when
          // this thread now has an automatically generated title.
          yield* harness.engine.dispatch({
            type: "thread.history.import",
            threadId,
            backfill: true,
            commandId: CommandId.make("restore-clarification"),
            messages: [
              {
                messageId: MessageId.make("progress-question"),
                role: "user",
                createdAt,
                text: quoteReplyText(
                  {
                    messageId: pulseReplyId(1, createdAt, threadId),
                    label: "update",
                    text: "Checking deployment.",
                  },
                  "Which region?",
                ),
              },
              {
                messageId: MessageId.make("clarification:progress-question"),
                role: "assistant",
                createdAt,
                text: "Western region.",
              },
            ],
          });
          yield* Effect.promise(harness.startReactor);
        }
        yield* Effect.promise(() => harness.drain());
        if (timing === "before startup") {
          expect(harness.generateThreadTitle).toHaveBeenCalledTimes(1);
        }
        yield* ready("title-ready-again");
        yield* Effect.promise(() => harness.drain());
        expect(harness.generateThreadTitle).toHaveBeenCalledTimes(1);
        expect(harness.generateThreadTitle.mock.calls[0]?.[0].message).toContain(
          "QR pairing token",
        );
        expect(harness.generateThreadTitle.mock.calls[0]?.[0].message).not.toMatch(
          /Checking deployment|Which region|Western region/,
        );
        const thread = (yield* Effect.promise(() => harness.readModel())).threads[0];
        expect(thread?.title).toBe("Fix QR pairing expiry");
        expect(thread?.titleState?.needsRefinement).toBe(false);
      }),
  );

  effectIt.effect("does not replace a manual title matching the first message seed", () =>
    Effect.gen(function* () {
      const harness = yield* Effect.promise(() => createHarness());
      const threadId = ThreadId.make("thread-1");
      yield* harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("manual-title"),
        threadId,
        title: "Thread",
      });
      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("manual-title-turn"),
        threadId,
        titleSeed: "Thread",
        message: {
          messageId: MessageId.make("manual-title-user"),
          role: "user",
          text: "Fix this",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:01.000Z",
      });
      yield* Effect.promise(() => harness.drain());
      expect(harness.generateThreadTitle).not.toHaveBeenCalled();
    }),
  );

  it("retries thread title generation after a transient failure", async () => {
    const now = "2026-01-01T00:00:00.000Z";
    const seededTitle = "Please investigate reconnect failures after restar...";
    const harness = await createHarness({ initialTitle: seededTitle });
    let attempts = 0;
    harness.generateThreadTitle.mockReturnValue(
      Effect.suspend(() => {
        attempts += 1;
        return attempts === 1
          ? Effect.fail(
              new TextGenerationError({
                operation: "generateThreadTitle",
                detail: "Claude CLI request timed out.",
              }),
            )
          : Effect.succeed({ title: "Generated title" });
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-title"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-title"),
          role: "user",
          text: "Please investigate reconnect failures after restarting the session.",
          attachments: [],
        },
        titleSeed: seededTitle,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.generateThreadTitle.mock.calls.length === 1);
    expect(harness.generateThreadTitle.mock.calls[0]?.[0]).toMatchObject({
      message: "Please investigate reconnect failures after restarting the session.",
    });

    await waitFor(async () => {
      const readModel = await harness.readModel();
      return (
        readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"))?.title ===
        "Generated title"
      );
    });
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Generated title");
    expect(attempts).toBe(2);
  });

  it("regenerates a thread title from the current conversation", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    harness.generateThreadTitle.mockReturnValue(
      Effect.succeed({ title: "Resolve stale reconnect state" }),
    );

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-existing"),
        threadId: ThreadId.make("thread-1"),
        title: "Investigate reconnect regressions",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-title-regeneration"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-before-title-regeneration"),
          role: "user",
          text: "Please investigate reconnect regressions after restarting the session.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make("cmd-assistant-before-title-regeneration"),
        threadId: ThreadId.make("thread-1"),
        messageId: asMessageId("assistant-message-before-title-regeneration"),
        delta: "The remaining issue is stale reconnect state.",
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make("cmd-assistant-complete-before-title-regeneration"),
        threadId: ThreadId.make("thread-1"),
        messageId: asMessageId("assistant-message-before-title-regeneration"),
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-regenerate"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );

    await harness.drain();

    expect(harness.generateThreadTitle).toHaveBeenCalledTimes(1);
    expect(harness.generateThreadTitle.mock.calls[0]?.[0]).toMatchObject({
      cwd: "/tmp/provider-project",
      previousTitle: "Investigate reconnect regressions",
      message: [
        "USER:",
        "Please investigate reconnect regressions after restarting the session.",
        "",
        "ASSISTANT:",
        "The remaining issue is stale reconnect state.",
      ].join("\n"),
    });
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Resolve stale reconnect state");
    expect(thread?.titleRegeneration).toBeNull();
  });

  it("pins the first user message when regeneration context is truncated", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const quoteText = "界".repeat(1_000);
    const citation = serializeAssistantCitation({
      ...assistantCitation,
      text: quoteText,
      end: quoteText.length,
    });
    const firstUserMessage = `Review subagent monitoring risks. ${citation} ${"Opening context. ".repeat(200)}`;
    const recentUserMessage = `LATEST FINDING: ${"implementation detail ".repeat(320)}`;
    harness.generateThreadTitle.mockReturnValue(
      Effect.succeed({ title: "Review subagent monitoring risks" }),
    );

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-existing-long"),
        threadId: ThreadId.make("thread-1"),
        title: "Generic PR review",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-long-title-regeneration"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-before-long-title-regeneration"),
          role: "user",
          text: firstUserMessage,
          attachments: [
            {
              type: "image",
              id: "opening-context-image",
              name: "image.png",
              mimeType: "image/png",
              sizeBytes: 5,
            },
          ],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-middle-turn-before-long-title-regeneration"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("middle-message-before-long-title-regeneration"),
          role: "user",
          text: "Temporary handoff details.",
          attachments: [
            {
              type: "image",
              id: "middle-context-image",
              name: "image.png",
              mimeType: "image/png",
              sizeBytes: 5,
            },
          ],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-recent-turn-before-long-title-regeneration"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("recent-message-before-long-title-regeneration"),
          role: "user",
          text: recentUserMessage,
          attachments: [
            {
              type: "image",
              id: "recent-context-image",
              name: "image.png",
              mimeType: "image/png",
              sizeBytes: 5,
            },
          ],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-regenerate-long"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );

    await harness.drain();

    expect(harness.generateThreadTitle).toHaveBeenCalledTimes(1);
    const input = harness.generateThreadTitle.mock.calls[0]?.[0];
    if (!input) {
      throw new Error("Expected a title generation input");
    }
    const message = input.message;
    expect(message).toContain(
      `USER:\nReview subagent monitoring risks. ${quoteText.slice(0, 100)}`,
    );
    expect(message).not.toContain("t3-citation://");
    expect(message).toContain("[Content truncated]");
    expect(message).toContain("[Earlier content truncated]");
    expect(message).toContain("image.png");
    expect(message.length).toBeLessThanOrEqual(8_000);
    expect(input.attachments?.map((attachment) => attachment.id)).toEqual([
      "opening-context-image",
      "middle-context-image",
      "recent-context-image",
    ]);
    const readModel = await harness.readModel();
    expect(
      readModel.threads
        .find((entry) => entry.id === ThreadId.make("thread-1"))
        ?.messages.find(
          (entry) => entry.id === asMessageId("user-message-before-long-title-regeneration"),
        )?.text,
    ).toBe(firstUserMessage);
  });

  it("clears title regeneration state left pending across reactor startup", async () => {
    const harness = await createHarness({
      titleRegenerationBeforeStart: "one",
    });

    expect(harness.generateThreadTitle).not.toHaveBeenCalled();
    expect(harness.titleRegenerationCompletionDispatchAttempts).toBe(1);
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Thread");
    expect(thread?.titleRegeneration).toBeNull();
  });

  it("continues clearing startup title regeneration state after one completion fails", async () => {
    const harness = await createHarness({
      titleRegenerationBeforeStart: "two",
      titleRegenerationCompletionDispatchFailures: 1,
    });

    expect(harness.generateThreadTitle).not.toHaveBeenCalled();
    expect(harness.titleRegenerationCompletionDispatchAttempts).toBe(2);
    const readModel = await harness.readModel();
    expect(
      readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"))?.titleRegeneration,
    ).not.toBeNull();
    expect(
      readModel.threads.find((entry) => entry.id === ThreadId.make("thread-2"))?.titleRegeneration,
    ).toBeNull();
  });

  it("keeps the current title when regeneration returns the fallback", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    harness.generateThreadTitle.mockReturnValue(Effect.succeed({ title: "New thread" }));

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-before-fallback-regeneration"),
        threadId: ThreadId.make("thread-1"),
        title: "Keep meaningful title",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-fallback-regeneration"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-before-fallback-regeneration"),
          role: "user",
          text: "Investigate the reconnect state.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-fallback-regeneration"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );

    await harness.drain();

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Keep meaningful title");
    expect(thread?.titleRegeneration).toBeNull();
  });

  it("clears title regeneration state when generation fails", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-before-failed-regeneration"),
        threadId: ThreadId.make("thread-1"),
        title: "Keep title after failure",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-failed-regeneration"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-before-failed-regeneration"),
          role: "user",
          text: "Investigate the reconnect state.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-failed-regeneration"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );

    await harness.drain();

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Keep title after failure");
    expect(thread?.titleRegeneration).toBeNull();
  });

  it("retries a failed completion and continues regenerating", async () => {
    const harness = await createHarness({
      titleRegenerationCompletionDispatchFailures: 1,
    });
    const now = "2026-01-01T00:00:00.000Z";
    harness.generateThreadTitle
      .mockReturnValueOnce(Effect.succeed({ title: "Title lost to completion failure" }))
      .mockReturnValueOnce(Effect.succeed({ title: "Recovered regeneration worker" }));

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-before-completion-failure"),
        threadId: ThreadId.make("thread-1"),
        title: "Existing title",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-completion-failure"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-before-completion-failure"),
          role: "user",
          text: "Investigate the reconnect state.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-regeneration-completion-failure"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );
    await harness.drain();

    let readModel = await harness.readModel();
    let thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Title lost to completion failure");
    expect(thread?.titleRegeneration).toBeNull();

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-regeneration-after-completion-failure"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );
    await harness.drain();

    expect(harness.generateThreadTitle).toHaveBeenCalledTimes(2);
    expect(harness.titleRegenerationCompletionDispatchAttempts).toBe(3);
    readModel = await harness.readModel();
    thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Recovered regeneration worker");
    expect(thread?.titleRegeneration).toBeNull();
  });

  it("pins the first user context and attachment before the retained tail", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const firstUserContext = "USER:\nOld visual issue\n[Attachments: old-issue.png]";

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-before-truncated-regeneration"),
        threadId: ThreadId.make("thread-1"),
        title: "Existing title",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-truncated-regeneration"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-before-truncated-regeneration"),
          role: "user",
          text: "Old visual issue",
          attachments: [
            {
              type: "image",
              id: "old-title-context-image",
              name: "old-issue.png",
              mimeType: "image/png",
              sizeBytes: 5,
            },
          ],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make("cmd-assistant-truncated-regeneration-context"),
        threadId: ThreadId.make("thread-1"),
        messageId: asMessageId("assistant-truncated-regeneration-context"),
        delta: `content before retained tail${"x".repeat(8_100)}`,
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make("cmd-assistant-truncated-regeneration-context-complete"),
        threadId: ThreadId.make("thread-1"),
        messageId: asMessageId("assistant-truncated-regeneration-context"),
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-regenerate-truncated-context"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );

    await harness.drain();

    const context = harness.generateThreadTitle.mock.calls[0]?.[0].message;
    expect(context).toContain(firstUserContext);
    expect(context).toContain("ASSISTANT:\ncontent before retained tail");
    expect(context?.length).toBeLessThanOrEqual(8_000);
    expect(harness.generateThreadTitle.mock.calls[0]?.[0].attachments).toEqual([
      expect.objectContaining({
        id: "old-title-context-image",
        name: "old-issue.png",
      }),
    ]);
  });

  it("does not overwrite a manual rename while title regeneration is running", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const generatedTitle = await harness.runEffect(
      Deferred.make<{ readonly title: string }, never>(),
    );
    harness.generateThreadTitle.mockReturnValue(Deferred.await(generatedTitle));

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-before-regeneration-race"),
        threadId: ThreadId.make("thread-1"),
        title: "Existing thread title",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-regeneration-race"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-before-regeneration-race"),
          role: "user",
          text: "Investigate the reconnect state.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-regeneration-race"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );
    await waitFor(() => harness.generateThreadTitle.mock.calls.length === 1);
    const pendingReadModel = await harness.readModel();
    expect(
      pendingReadModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"))
        ?.titleRegeneration?.requestId,
    ).toBe(CommandId.make("cmd-thread-title-regeneration-race"));

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-manual-rename-during-regeneration"),
        threadId: ThreadId.make("thread-1"),
        title: "Keep manual rename",
      }),
    );
    await harness.runEffect(
      Deferred.succeed(generatedTitle, { title: "Generated title should not win" }),
    );
    await harness.drain();

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Keep manual rename");
    expect(thread?.titleRegeneration).toBeNull();
  });

  it("does not overwrite a manual rename while title regeneration is queued", async () => {
    let releaseStart = () => {};
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const harness = await createHarness({
      startSessionEffect: (session) => Effect.promise(() => startGate).pipe(Effect.as(session)),
    });
    const now = "2026-01-01T00:00:00.000Z";
    harness.generateThreadTitle.mockReturnValue(
      Effect.succeed({ title: "Generated title should not win" }),
    );

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-before-queued-regeneration"),
        threadId: ThreadId.make("thread-1"),
        title: "Existing thread title",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-queued-regeneration"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-before-queued-regeneration"),
          role: "user",
          text: "Investigate the reconnect state.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.startSession.mock.calls.length === 1);

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-queued-regeneration"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-manual-rename-before-regeneration-starts"),
        threadId: ThreadId.make("thread-1"),
        title: "Keep queued manual rename",
      }),
    );
    releaseStart();
    await harness.drain();

    expect(harness.generateThreadTitle).not.toHaveBeenCalled();
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Keep queued manual rename");
  });

  it("skips superseded title regeneration before generation starts", async () => {
    let releaseStart = () => {};
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const harness = await createHarness({
      startSessionEffect: (session) => Effect.promise(() => startGate).pipe(Effect.as(session)),
    });
    const now = "2026-01-01T00:00:00.000Z";
    harness.generateThreadTitle.mockReturnValue(
      Effect.succeed({ title: "Latest regenerated title" }),
    );

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-superseded-regeneration"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-before-superseded-regeneration"),
          role: "user",
          text: "Investigate the reconnect state.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.startSession.mock.calls.length === 1);

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-superseded-regeneration"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-latest-regeneration"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );
    releaseStart();
    await harness.drain();

    expect(harness.generateThreadTitle).toHaveBeenCalledTimes(1);
    expect(harness.titleRegenerationCompletionDispatchAttempts).toBe(1);
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Latest regenerated title");
    expect(thread?.titleRegeneration).toBeNull();
  });

  it("does not overwrite an existing custom thread title on the first turn", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const seededTitle = "Please investigate reconnect failures after restar...";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-custom"),
        threadId: ThreadId.make("thread-1"),
        title: "Keep this custom title",
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-title-preserve"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-title-preserve"),
          role: "user",
          text: "Please investigate reconnect failures after restarting the session.",
          attachments: [],
        },
        titleSeed: seededTitle,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.generateThreadTitle).not.toHaveBeenCalled();

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Keep this custom title");
  });

  it("matches the client-seeded title even when the outgoing prompt is reformatted", async () => {
    const now = "2026-01-01T00:00:00.000Z";
    const seededTitle = "Fix reconnect spinner on resume";
    const harness = await createHarness({ initialTitle: seededTitle });
    const prompt = `[effort:high]\\n\\nFix reconnect spinner on resume ${serializeAssistantCitation(assistantCitation)}`;
    harness.generateThreadTitle.mockReturnValue(
      Effect.succeed({
        title: "Reconnect spinner resume bug",
      }),
    );

    const titleUpdated = await harness.runEffect(
      harness.engine.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "thread.meta-updated" &&
            event.payload.title === "Reconnect spinner resume bug",
        ),
        Stream.take(1),
        Stream.toPull,
        Scope.provide(scope!),
      ),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-title-formatted"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-title-formatted"),
          role: "user",
          text: prompt,
          attachments: [],
        },
        titleSeed: seededTitle,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await harness.runEffect(titleUpdated);
    await harness.drain();

    expect(harness.generateThreadTitle.mock.calls[0]?.[0].message).toBe(
      `[effort:high]\\n\\nFix reconnect spinner on resume ${assistantQuoteText}`,
    );
    expect(harness.generateThreadTitle.mock.calls[0]?.[0].message).not.toContain("t3-citation://");
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Reconnect spinner resume bug");
    expect(
      thread?.messages.find((entry) => entry.id === asMessageId("user-message-title-formatted"))
        ?.text,
    ).toBe(prompt);
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({ input: prompt });
  });

  it("generates a worktree branch name for the first turn", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const prompt = `Add a safer reconnect backoff. ${serializeAssistantCitation(assistantCitation)}`;
    const statusRefreshed = await harness.runEffect(Deferred.make<void>());
    const refreshStatus = harness.refreshStatus.getMockImplementation()!;
    harness.refreshStatus.mockImplementation((cwd) =>
      refreshStatus(cwd).pipe(Effect.tap(() => Deferred.succeed(statusRefreshed, undefined))),
    );

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-branch"),
        threadId: ThreadId.make("thread-1"),
        branch: "t3code/1234abcd",
        worktreePath: "/tmp/provider-project-worktree",
      }),
    );

    harness.generateBranchName.mockImplementation((input: unknown) =>
      Effect.succeed({
        branch:
          typeof input === "object" &&
          input !== null &&
          "modelSelection" in input &&
          typeof input.modelSelection === "object" &&
          input.modelSelection !== null &&
          "model" in input.modelSelection &&
          typeof input.modelSelection.model === "string"
            ? `feature/${input.modelSelection.model}`
            : "feature/generated",
      }),
    );

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-branch-model"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-branch-model"),
          role: "user",
          text: prompt,
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await harness.runEffect(Deferred.await(statusRefreshed));
    await harness.drain();
    expect(harness.generateBranchName.mock.calls[0]?.[0].message).toBe(
      `Add a safer reconnect backoff. ${assistantQuoteText}`,
    );
    expect(harness.generateBranchName.mock.calls[0]?.[0].message).not.toContain("t3-citation://");
    expect(harness.refreshStatus.mock.calls[0]?.[0]).toBe("/tmp/provider-project-worktree");
    const readModel = await harness.readModel();
    expect(
      readModel.threads
        .find((entry) => entry.id === ThreadId.make("thread-1"))
        ?.messages.find((entry) => entry.id === asMessageId("user-message-branch-model"))?.text,
    ).toBe(prompt);
  });

  it("recreates a missing worktree from the thread branch before starting a turn", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const worktreePath = NodePath.join(harness.stateDir, "missing-worktree");

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-missing-worktree"),
        threadId: ThreadId.make("thread-1"),
        branch: "feature/restore",
        worktreePath,
      }),
    );

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-missing-worktree"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-missing-worktree"),
          role: "user",
          text: "continue",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    expect(harness.pruneWorktrees).toHaveBeenCalledWith({ cwd: "/tmp/provider-project" });
    expect(harness.createWorktree).toHaveBeenCalledWith({
      cwd: "/tmp/provider-project",
      refName: "feature/restore",
      path: worktreePath,
    });
    expect(harness.createWorktree.mock.invocationCallOrder[0]).toBeLessThan(
      harness.startSession.mock.invocationCallOrder[0]!,
    );
  });

  it("forwards codex model options through session start and turn send", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-fast"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-fast"),
          role: "user",
          text: "hello fast mode",
          attachments: [],
        },
        modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.3-codex", [
          { id: "reasoningEffort", value: "high" },
          { id: "fastMode", value: true },
        ]),
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.3-codex", [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: true },
      ]),
    });
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.3-codex", [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: true },
      ]),
    });
  });

  it("forwards claude effort options through session start and turn send", async () => {
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      },
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-claude-effort"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-effort"),
          role: "user",
          text: "hello with effort",
          attachments: [],
        },
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-sonnet-4-6",
          [{ id: "effort", value: "max" }],
        ),
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      modelSelection: createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-sonnet-4-6",
        [{ id: "effort", value: "max" }],
      ),
    });
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      modelSelection: createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-sonnet-4-6",
        [{ id: "effort", value: "max" }],
      ),
    });
  });

  it("forwards claude fast mode options through session start and turn send", async () => {
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
      },
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-claude-fast-mode"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-fast-mode"),
          role: "user",
          text: "hello with fast mode",
          attachments: [],
        },
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-4-6",
          [{ id: "fastMode", value: true }],
        ),
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      modelSelection: createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-opus-4-6",
        [{ id: "fastMode", value: true }],
      ),
    });
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      modelSelection: createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-opus-4-6",
        [{ id: "fastMode", value: true }],
      ),
    });
  });

  it("forwards plan interaction mode to the provider turn request", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make("cmd-interaction-mode-set-plan"),
        threadId: ThreadId.make("thread-1"),
        interactionMode: "plan",
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-plan"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-plan"),
          role: "user",
          text: "plan this change",
          attachments: [],
        },
        interactionMode: "plan",
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      interactionMode: "plan",
    });
  });

  it("preserves the active session model when in-session model switching is unsupported", async () => {
    const harness = await createHarness({ sessionModelSwitch: "unsupported" });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-unsupported-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-unsupported-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-unsupported-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-unsupported-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);

    expect(harness.sendTurn.mock.calls[1]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      },
    });
  });

  effectIt.effect(
    "rejects changing models after start when the provider requires a new thread",
    () =>
      Effect.gen(function* () {
        const harness = yield* Effect.promise(() =>
          createHarness({ requiresNewThreadForModelChange: true }),
        );
        const now = "2026-01-01T00:00:00.000Z";

        yield* harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-turn-start-restricted-1"),
          threadId: ThreadId.make("thread-1"),
          message: {
            messageId: asMessageId("user-message-restricted-1"),
            role: "user",
            text: "first",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: now,
        });

        yield* Effect.promise(() => waitFor(() => harness.sendTurn.mock.calls.length === 1));

        yield* harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-turn-start-restricted-2"),
          threadId: ThreadId.make("thread-1"),
          message: {
            messageId: asMessageId("user-message-restricted-2"),
            role: "user",
            text: "second",
            attachments: [],
          },
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.1-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: now,
        });

        yield* Effect.promise(() =>
          waitFor(async () => {
            const readModel = await harness.readModel();
            const thread = readModel.threads.find(
              (entry) => entry.id === ThreadId.make("thread-1"),
            );
            return (
              thread?.activities.some(
                (activity) => activity.kind === "provider.turn.start.failed",
              ) ?? false
            );
          }),
        );

        expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        const readModel = yield* Effect.promise(() => harness.readModel());
        const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
        expect(
          thread?.activities.find((activity) => activity.kind === "provider.turn.start.failed"),
        ).toMatchObject({
          payload: {
            detail: expect.stringContaining(
              "cannot switch models after the conversation has started",
            ),
          },
        });
      }),
  );

  it("starts a first turn on the requested provider instance even when it differs from the thread model", async () => {
    const harness = await createHarness({
      threadModelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-provider-first"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-provider-first"),
          role: "user",
          text: "hello claude",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    expect(harness.startSession).toHaveBeenCalledTimes(1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
      },
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.providerName).toBe("claudeAgent");
    expect(thread?.session?.providerInstanceId).toBe(ProviderInstanceId.make("claudeAgent"));
    expect(
      thread?.activities.find((activity) => activity.kind === "provider.turn.start.failed"),
    ).toBeUndefined();
  });

  it("reuses the same provider session when runtime mode is unchanged", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-unchanged-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-unchanged-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-unchanged-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-unchanged-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.startSession.mock.calls.length).toBe(1);
    expect(harness.stopSession.mock.calls.length).toBe(0);
  });

  it("restarts an existing Codex thread on a compatible requested instance", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-compatible-codex-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-compatible-codex-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-compatible-codex-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-compatible-codex-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex_work"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);

    expect(harness.startSession).toHaveBeenCalledTimes(2);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex_work"),
      resumeCursor: { opaque: "resume-1" },
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.providerInstanceId).toBe(ProviderInstanceId.make("codex_work"));
  });

  it("restarts the provider session when the thread workspace changes", async () => {
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      },
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-workspace-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-workspace-1"),
          role: "user",
          text: "first in project root",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      cwd: "/tmp/provider-project",
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-worktree-change"),
        threadId: ThreadId.make("thread-1"),
        worktreePath: "/tmp/provider-project-worktree",
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-workspace-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-workspace-2"),
          role: "user",
          text: "second in worktree",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.stopSession.mock.calls.length).toBe(0);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      cwd: "/tmp/provider-project-worktree",
      resumeCursor: { opaque: "resume-1" },
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      },
      runtimeMode: "approval-required",
    });
  });

  it("restarts claude sessions when claude effort changes", async () => {
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      },
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-claude-effort-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-effort-1"),
          role: "user",
          text: "first claude turn",
          attachments: [],
        },
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-sonnet-4-6",
          [{ id: "effort", value: "medium" }],
        ),
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    // A change waits for a turn that is starting or running, so end it first.
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-turn-start-claude-effort-ready"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "claudeAgent",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-claude-effort-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-effort-2"),
          role: "user",
          text: "second claude turn",
          attachments: [],
        },
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-sonnet-4-6",
          [{ id: "effort", value: "max" }],
        ),
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      resumeCursor: { opaque: "resume-1" },
      modelSelection: createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-sonnet-4-6",
        [{ id: "effort", value: "max" }],
      ),
    });
  });

  for (const [status, sending] of [
    ["starting", false],
    ["running", false],
    ["error", false],
    ["error", true],
    ["ready", true],
  ] as const) {
    it(`does not run a message for another Claude instance in the live turn (${status}${sending ? ", still sending" : ""})`, async () => {
      const claude = ProviderInstanceId.make("claudeAgent");
      const selection = { instanceId: claude, model: "claude-sonnet-4-6" };
      const other = { ...selection, instanceId: ProviderInstanceId.make("claude_shared") };
      const harness = await createHarness({ threadModelSelection: selection });
      const threadId = ThreadId.make("thread-1");
      const now = "2026-01-01T00:00:00.000Z";
      const send = (id: string, modelSelection?: ModelSelection) =>
        harness.runEffect(
          harness.engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make(`cmd-${id}`),
            threadId,
            message: { messageId: asMessageId(id), role: "user", text: id, attachments: [] },
            ...(modelSelection ? { modelSelection } : {}),
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            runtimeMode: "approval-required",
            createdAt: now,
          }),
        );
      const show = (id: string, next: "starting" | "running" | "error" | "ready") =>
        harness.runEffect(
          harness.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make(`cmd-session-${id}`),
            threadId,
            session: {
              threadId,
              status: next,
              providerName: "claudeAgent",
              providerInstanceId: claude,
              runtimeMode: "approval-required",
              activeTurnId: null,
              lastError: null,
              updatedAt: now,
            },
            createdAt: now,
          }),
        );
      const failures = async () =>
        (await harness.readModel()).threads
          .find((entry) => entry.id === threadId)!
          .activities.filter((entry) => entry.kind === "provider.turn.start.failed");
      await send("first");
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      const live = harness.runtimeSessions[0]!;
      if (sending) harness.busyThreads.add(threadId);
      else harness.runtimeSessions[0] = { ...live, activeTurnId: asTurnId("live-turn") };
      await show("busy", status);

      await send("second", other);
      await waitFor(async () => (await failures()).length > 0);
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId)!;
      expect(thread.session?.status).toBe(status);
      expect(await failures()).toMatchObject([
        {
          payload: {
            requestId: "second",
            detail: "The message was not sent. Send it again after this turn to use claude_shared.",
          },
        },
      ]);
      expect(harness.startSession).toHaveBeenCalledTimes(1);
      expect(harness.stopSession).not.toHaveBeenCalled();
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);

      // Once the turn is over the same choice is used.
      harness.busyThreads.clear();
      harness.runtimeSessions[0] = live;
      await show("idle", "ready");
      await send("third", other);
      await waitFor(() => harness.sendTurn.mock.calls.length === 2);
      expect(harness.startSession).toHaveBeenCalledTimes(2);
      expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({ modelSelection: other });
      expect(harness.sendTurn).toHaveBeenCalledTimes(2);
    });
  }

  it("restarts the provider session when runtime mode is updated on the thread", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("cmd-runtime-mode-set-initial-full-access"),
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-runtime-mode-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-runtime-mode-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("cmd-runtime-mode-set-1"),
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      return thread?.runtimeMode === "approval-required";
    });
    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-runtime-mode-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-runtime-mode-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);

    expect(harness.stopSession.mock.calls.length).toBe(0);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      resumeCursor: { opaque: "resume-1" },
      runtimeMode: "approval-required",
    });
    expect(harness.sendTurn.mock.calls[1]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.threadId).toBe("thread-1");
    expect(thread?.session?.runtimeMode).toBe("approval-required");
  });

  effectIt.effect("restarts the provider session when the thread's Project role changes", () =>
    Effect.gen(function* () {
      const now = "2026-01-01T00:00:00.000Z";
      const threadId = ThreadId.make("thread-1");
      // Store blocks the way ProviderService does, from the same projection the reactor reads.
      let projection: ProjectionSnapshotQuery["Service"] | undefined;
      const harness = yield* Effect.promise(() =>
        createHarness({
          startSessionEffect: (session) =>
            prepareAssistantRuntime({
              threadId: session.threadId,
              projection: projection!,
              readFile: () => Effect.succeed(""),
            }).pipe(Effect.as(session)),
        }),
      );
      projection = harness.snapshotQuery;
      let commandIndex = 0;
      const nextCommandId = (label: string) =>
        CommandId.make(`cmd-project-role-${label}-${++commandIndex}`);
      const startTurn = () =>
        harness.engine
          .dispatch({
            type: "thread.turn.start",
            commandId: nextCommandId("turn"),
            threadId,
            message: {
              messageId: asMessageId(`user-message-project-role-${commandIndex}`),
              role: "user",
              text: "turn",
              attachments: [],
            },
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            runtimeMode: "approval-required",
            createdAt: now,
          })
          .pipe(Effect.andThen(Effect.promise(() => harness.drain())));
      const setSessionStatus = (status: "starting" | "running" | "ready") =>
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: nextCommandId(`session-${status}`),
          threadId,
          session: {
            threadId,
            status,
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
          createdAt: now,
        });
      const turnWhile = (status: "starting" | "running" | "ready") =>
        setSessionStatus(status).pipe(Effect.andThen(startTurn()));
      const setAssistant = (assistant: { coordinatorThreadId: ThreadId } | null) =>
        harness.engine.dispatch({
          type: "project.meta.update",
          commandId: nextCommandId("assistant"),
          projectId: asProjectId("project-1"),
          assistant,
        });

      yield* startTurn();
      yield* turnWhile("ready");
      expect(harness.startSession.mock.calls.length).toBe(1);
      expect(readAssistantRuntime(threadId)).toBeUndefined();

      yield* setAssistant({ coordinatorThreadId: threadId });
      // A steer into a starting or running turn keeps the session.
      yield* turnWhile("starting");
      yield* turnWhile("running");
      expect(harness.startSession.mock.calls.length).toBe(1);

      yield* turnWhile("ready");
      expect(harness.startSession.mock.calls.length).toBe(2);
      expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
        threadId,
        resumeCursor: { opaque: "resume-1" },
        runtimeMode: "approval-required",
      });
      expect(readAssistantRuntime(threadId)?.roleKey).toMatch(/^coordinator:/);
      // The stored key matches what the reactor computes, so later turns keep the session.
      yield* turnWhile("ready");
      expect(harness.startSession.mock.calls.length).toBe(2);

      // Move to Tasks: the next turn restarts without the block, then stays put.
      yield* setAssistant(null);
      yield* turnWhile("ready");
      expect(harness.startSession.mock.calls.length).toBe(3);
      expect(readAssistantRuntime(threadId)).toBeUndefined();
      yield* turnWhile("ready");
      expect(harness.startSession.mock.calls.length).toBe(3);
      expect(harness.stopSession.mock.calls.length).toBe(0);
    }).pipe(Effect.ensuring(Effect.sync(() => clearAssistantRuntime(ThreadId.make("thread-1"))))),
  );

  it("does not inject derived model options when restarting claude on runtime mode changes", async () => {
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
      },
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-runtime-mode-claude"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "claudeAgent",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("cmd-runtime-mode-set-claude-no-options"),
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);

    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
      },
      runtimeMode: "approval-required",
    });
  });

  it("does not stop the active session when restart fails before rebind", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("cmd-runtime-mode-set-initial-full-access-2"),
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-restart-failure-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-restart-failure-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    harness.startSession.mockImplementationOnce(
      (_: unknown, __: unknown) => Effect.fail("simulated restart failure") as never,
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("cmd-runtime-mode-set-restart-failure"),
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      return thread?.runtimeMode === "approval-required";
    });
    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await harness.drain();

    expect(harness.stopSession.mock.calls.length).toBe(0);
    expect(harness.sendTurn.mock.calls.length).toBe(1);

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.threadId).toBe("thread-1");
    expect(thread?.session?.runtimeMode).toBe("full-access");
  });

  const claudeSelection: ModelSelection = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus-4-6",
  };
  const dispatchUserTurn = (
    harness: Awaited<ReturnType<typeof createHarness>>,
    input: {
      readonly id: string;
      readonly text: string;
      readonly modelSelection?: ModelSelection;
      readonly messageId?: MessageId;
      readonly requiredModel?: string;
    },
  ) =>
    Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make(`cmd-turn-start-${input.id}`),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: input.messageId ?? asMessageId(`user-message-${input.id}`),
          ...(input.requiredModel
            ? {
                source: {
                  kind: "agent" as const,
                  threadId: ThreadId.make("manager"),
                  requiredModel: input.requiredModel,
                },
              }
            : {}),
          role: "user",
          text: input.text,
          attachments: [],
        },
        ...(input.modelSelection !== undefined ? { modelSelection: input.modelSelection } : {}),
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
  describe("unfinished session rotation", () => {
    const threadId = ThreadId.make("thread-1");
    const now = "2026-01-01T00:00:00.000Z";
    const missing = CLAUDE_CONVERSATION_MISSING_DETAIL;
    type Kind = "claudeAgent" | "codex" | "cursor";
    const cursorFor = (kind: Kind, id: string) =>
      kind === "codex"
        ? { threadId: id }
        : kind === "cursor"
          ? { sessionId: id }
          : id === "source"
            ? { threadId, resume: id, resumeSessionAt: "last-reply", turnCount: 7 }
            : { threadId, resume: id, turnCount: 0 };
    const idOf = (cursor: unknown) => {
      const value = cursor as
        | { resume?: string; threadId?: string; sessionId?: string }
        | null
        | undefined;
      return value?.resume ?? value?.sessionId ?? value?.threadId;
    };

    /**
     * A provider that, like Claude, saves a conversation only once it has a
     * message. Pass `disk` and `database` again to stand in for a restart.
     */
    async function rotationHarness(options: {
      readonly kind?: Kind;
      readonly disk?: Set<string>;
      readonly database?: string;
      readonly restarted?: boolean;
      readonly placements?: RemoteAgentStore["Service"]["listForStatus"];
      readonly duringStart?: (id: string) => Effect.Effect<void, ProviderServiceError>;
      readonly duringSend?: (id: string) => Effect.Effect<void, ProviderServiceError>;
    }) {
      const kind = options.kind ?? "claudeAgent";
      const provider = ProviderDriverKind.make(kind);
      const instanceId = ProviderInstanceId.make(kind);
      const disk = options.disk ?? new Set(["source"]);
      const unsaved = new Set<string>();
      const delivered: Array<{ id: string; input: string }> = [];
      const model =
        kind === "codex" ? "gpt-5-codex" : kind === "cursor" ? "default" : "claude-sonnet";
      let spawned = 0;
      const harness: Awaited<ReturnType<typeof createHarness>> = await createHarness({
        admission: admittedStart,
        threadModelSelection: { instanceId, model },
        ...(options.database ? { database: options.database } : {}),
        placements: options.placements ?? Effect.succeed([]),
        startSessionEffect: (session) =>
          Effect.gen(function* () {
            const [, request, flags] = harness.startSession.mock.calls.at(-1) as unknown as [
              ThreadId,
              { resumeCursor?: unknown; verifyClaudeResume?: boolean },
              { fresh?: boolean } | undefined,
            ];
            const binding = Option.getOrUndefined(
              yield* harness.sessionDirectory.getBinding(threadId),
            );
            const resume = flags?.fresh
              ? undefined
              : idOf(request.resumeCursor ?? binding?.resumeCursor);
            if (resume && !disk.has(resume) && request.verifyClaudeResume)
              return yield* new ProviderAdapterRequestError({
                provider,
                method: "claude.resume.missing",
                detail: missing,
              });
            const id = resume ?? `replacement-${++spawned}`;
            if (resume) unsaved.delete(id);
            else unsaved.add(id);
            yield* prepareAssistantRuntime({
              threadId,
              projection: harness.snapshotQuery,
              readFile: () => Effect.succeed(""),
            });
            const resumeCursor =
              resume === undefined
                ? cursorFor(kind, id)
                : (request.resumeCursor ?? binding?.resumeCursor);
            yield* harness.sessionDirectory.upsert({
              threadId,
              provider,
              providerInstanceId: instanceId,
              resumeCursor,
            });
            if (options.duringStart) yield* options.duringStart(id);
            return { ...session, resumeCursor };
          }),
      });
      harness.sendTurn.mockImplementation(
        (raw) =>
          Effect.gen(function* () {
            const id = idOf(harness.runtimeSessions.at(-1)?.resumeCursor)!;
            // The real process only finds out after the session looked ready.
            if (!unsaved.has(id) && !disk.has(id))
              return yield* new ProviderAdapterRequestError({
                provider,
                method: "turn/start",
                detail: missing,
              });
            if (options.duringSend) yield* options.duringSend(id);
            disk.add(id);
            delivered.push({ id, input: (raw as { input: string }).input });
            return { threadId, turnId: asTurnId(`turn-${delivered.length}`) };
          }) as never,
      );
      const sql = await harness.runEffect(Effect.service(SqlClient.SqlClient));
      if (!options.restarted) {
        const cursor = cursorFor(kind, "source");
        await harness.runEffect(
          harness.engine.dispatch({
            type: "project.meta.update",
            commandId: CommandId.make("coordinator"),
            projectId: asProjectId("project-1"),
            assistant: { coordinatorThreadId: threadId },
          }),
        );
        await harness.runEffect(
          prepareAssistantRuntime({
            threadId,
            projection: harness.snapshotQuery,
            readFile: () => Effect.succeed(""),
          }),
        );
        await harness.runEffect(
          harness.sessionDirectory.upsert({
            threadId,
            provider,
            providerInstanceId: instanceId,
            runtimeMode: "approval-required",
            resumeCursor: cursor,
          }),
        );
        harness.runtimeSessions.push({
          threadId,
          provider,
          providerInstanceId: instanceId,
          status: "ready",
          runtimeMode: "approval-required",
          resumeCursor: cursor,
          createdAt: now,
          updatedAt: now,
          cwd: "/tmp/provider-project",
          model,
        });
        await harness.runEffect(
          harness.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("source-ready"),
            threadId,
            session: {
              threadId,
              status: "ready",
              providerName: provider,
              providerInstanceId: instanceId,
              runtimeMode: "approval-required",
              activeTurnId: null,
              lastError: null,
              updatedAt: now,
            },
            createdAt: now,
          }),
        );
      }
      return {
        harness,
        sql,
        disk,
        delivered,
        send: async (id: string) => {
          await dispatchUserTurn(harness, { id, text: id });
          await harness.drain();
        },
        crash: () => harness.runtimeSessions.splice(0),
        coldStart: () =>
          runtime!.runPromise(
            AgentCompletionReactor.recoverUnadoptedAsks(new Set()).pipe(
              Effect.andThen(reconcileProviderSessions),
              Effect.scoped,
            ),
          ),
        /** Everything that tells the user a message did not go through. */
        reports: async () => {
          const thread = await readThread(harness);
          const pending = await harness.runEffect(
            sql`SELECT pending_message_id FROM projection_turns
              WHERE thread_id=${threadId} AND turn_id IS NULL AND state='pending'`,
          );
          return {
            pending,
            failures: (thread?.activities ?? []).filter(
              (item) => item.kind === "provider.turn.start.failed",
            ),
            session: {
              status: thread?.session?.status,
              lastError: thread?.session?.lastError,
            },
          };
        },
        activities: async (prefix: string) =>
          ((await readThread(harness))?.activities ?? []).filter((item) =>
            item.kind.startsWith(prefix),
          ),
        failed: async (count: number) => {
          const read = async () =>
            ((await readThread(harness))?.activities ?? [])
              .filter((item) => item.kind === "provider.turn.start.failed")
              .map((item) => (item.payload as { detail: string }).detail);
          await waitFor(async () => (await read()).length >= count);
          return read();
        },
        state: async () => {
          const binding = Option.getOrThrow(
            await harness.runEffect(harness.sessionDirectory.getBinding(threadId)),
          );
          const [row] = await harness.runEffect(
            sql<{ session_key: string; handoff: string | null }>`
              SELECT session_key, handoff FROM provider_session_rotation
              WHERE thread_id=${threadId}`,
          );
          return { cursor: binding.resumeCursor, handoff: row?.handoff ?? null };
        },
      };
    }

    type Fixture = Awaited<ReturnType<typeof rotationHarness>>;
    const atSource = (kind: Kind = "claudeAgent") => ({
      cursor: cursorFor(kind, "source"),
      handoff: null,
    });
    const texts = (t: Fixture) => t.delivered.map((turn) => turn.input);
    const run = <A, E>(t: Fixture, effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
      Effect.promise(() => t.harness.runEffect(effect));
    const lost = new ProviderAdapterRequestError({
      provider: "claudeAgent",
      method: "turn/start",
      detail: "synthetic connection loss",
    });

    it.each(["claudeAgent", "codex"] as const)("still completes a rotation (%s)", async (kind) => {
      const t = await rotationHarness({ kind });
      await t.send("first");
      await waitFor(async () => (await t.state()).handoff === null);
      expect(t.delivered).toEqual([
        { id: "replacement-1", input: expect.stringContaining("<work_snapshot>") },
      ]);
      expect(texts(t)[0]).toContain("first");
      expect(idOf((await t.state()).cursor)).toBe("replacement-1");
    });

    it("stays on the source when the rotation fails before it is prepared", async () => {
      const t = await rotationHarness({
        placements: Effect.fail(new RemoteAgentStoreError({ detail: "unavailable" })),
      });
      await t.send("first");
      await waitFor(() => t.delivered.length === 1);
      expect(t.delivered).toEqual([{ id: "source", input: "first" }]);
      expect(await t.state()).toEqual(atSource());
      expect(t.harness.startSession).not.toHaveBeenCalled();
    });

    it("stays on the source when work arrives after the rotation is prepared", async () => {
      const t = await rotationHarness({});
      await t.harness.runEffect(t.sql`CREATE TRIGGER hold_rotation
        AFTER INSERT ON provider_session_rotation WHEN NEW.handoff IS NOT NULL BEGIN
          UPDATE projection_threads SET pending_user_input_count=1 WHERE thread_id=NEW.thread_id;
        END`);
      await t.send("first");
      await waitFor(() => t.delivered.length === 1);
      expect(t.delivered).toEqual([{ id: "source", input: "first" }]);
      expect(await t.state()).toEqual(atSource());
    });

    it.each(["stop", "approval", "newer message", "brief unavailable"] as const)(
      "restores the source when the replacement is refused its first turn (%s)",
      async (reason) => {
        let interfere = true;
        let bound = false;
        const t: Fixture = await rotationHarness({
          placements: Effect.suspend(() =>
            reason === "brief unavailable" && bound && interfere
              ? Effect.fail(new RemoteAgentStoreError({ detail: "unavailable" }))
              : Effect.succeed([]),
          ),
          duringStart: (id) =>
            Effect.gen(function* () {
              if (id === "source" || !interfere) return;
              bound = true;
              if (reason === "stop")
                yield* t.harness.engine
                  .dispatch({
                    type: "thread.session.stop",
                    commandId: CommandId.make("stop-in-rotation"),
                    threadId,
                    createdAt: now,
                  })
                  .pipe(Effect.orDie);
              if (reason === "approval")
                yield* run(
                  t,
                  t.sql`INSERT INTO projection_pending_approvals
                    (request_id,thread_id,status,created_at)
                    VALUES ('hold',${threadId},'pending',${now})`,
                );
              if (reason === "newer message") {
                interfere = false;
                yield* Effect.promise(() =>
                  dispatchUserTurn(t.harness, { id: "newer", text: "newer" }),
                );
              }
            }),
        });
        await t.send("refused");
        await t.failed(1);
        if (reason !== "newer message") {
          expect(await t.state()).toEqual(atSource());
          expect(t.harness.runtimeSessions).toEqual([]);
          expect(t.delivered).toEqual([]);
          expect((await readThread(t.harness))?.session?.status).toBe(
            reason === "stop" ? "stopped" : "error",
          );
          interfere = false;
          await t.harness.runEffect(t.sql`DELETE FROM projection_pending_approvals`);
          await t.send("newer");
        }
        await waitFor(() => t.delivered.length > 0);
        expect(t.delivered).toHaveLength(1);
        expect(texts(t)[0]).toContain("newer");
        expect(texts(t)[0]).not.toContain("refused");
        // A stopped thread is idle, so its overdue rotation runs again and completes.
        expect(t.delivered[0]?.id).toBe(reason === "stop" ? "replacement-2" : "source");
      },
    );

    it.each([
      ["finished", "claudeAgent"],
      ["finished", "codex"],
      ["running", "claudeAgent"],
      ["running", "codex"],
    ] as const)(
      "keeps a replacement that took a second message when the first is refused (%s, %s)",
      async (second, kind) => {
        let first = true;
        const t: Fixture = await rotationHarness({
          kind,
          duringSend: () =>
            Effect.gen(function* () {
              if (!first) return;
              first = false;
              yield* Effect.promise(() => dispatchUserTurn(t.harness, { id: "b", text: "second" }));
              yield* Effect.promise(() => waitFor(() => t.delivered.length === 1));
              if (second === "running")
                t.harness.runtimeSessions.push({
                  ...t.harness.runtimeSessions.pop()!,
                  status: "running",
                  activeTurnId: asTurnId("turn-1"),
                });
              return yield* new ProviderValidationError({
                operation: "ProviderService.sendTurn",
                issue: "synthetic refusal",
              });
            }),
        });
        await t.send("first");
        await t.failed(1);
        expect(t.delivered.map((turn) => turn.id)).toEqual(["replacement-1"]);
        expect(idOf((await t.state()).cursor)).toBe("replacement-1");
        // The replacement goes away with its reply saved, as after a restart.
        const replacement = cursorFor(kind, "replacement-1");
        await t.harness.runEffect(
          t.harness.sessionDirectory.upsert({
            threadId,
            provider: ProviderDriverKind.make(kind),
            providerInstanceId: ProviderInstanceId.make(kind),
            resumeCursor:
              kind === "claudeAgent" ? { ...replacement, resumeSessionAt: "reply" } : replacement,
          }),
        );
        t.crash();
        await t.send("third");
        await waitFor(() => t.delivered.length === 2);
        expect(t.delivered[1]?.id).toBe("replacement-1");
        // The refused message carried the work brief, so it is still owed.
        expect(texts(t)[1]).toContain("<work_snapshot>");
      },
    );

    it.each([
      ["accepted", "completed"],
      ["refused", "failed"],
      ["uncertain", "failed"],
    ] as const)(
      "reports a rotation only once its first turn is settled (%s)",
      async (result, outcome) => {
        const during: string[] = [];
        const t: Fixture = await rotationHarness({
          duringSend: () =>
            Effect.gen(function* () {
              const seen = yield* Effect.promise(() => t.activities("session-rotation."));
              during.push(...seen.map((item) => item.kind));
              if (result === "uncertain") return yield* lost;
              if (result === "refused")
                return yield* new ProviderValidationError({
                  operation: "ProviderService.sendTurn",
                  issue: "synthetic refusal",
                });
            }),
        });
        await t.send("first");
        await waitFor(async () => (await t.activities("session-rotation.")).length === 2);
        expect(during).toEqual(["session-rotation.started"]);
        expect((await t.activities("session-rotation.")).map((item) => item.kind)).toEqual([
          "session-rotation.started",
          `session-rotation.${outcome}`,
        ]);
      },
    );

    it("lets a Stop free a rollback that is waiting for a hung restart", async () => {
      const hung = Promise.withResolvers<void>();
      let restarting = false;
      const t: Fixture = await rotationHarness({
        duringStart: () =>
          Effect.suspend(() => {
            if (!restarting) return Effect.void;
            hung.resolve();
            return Effect.never;
          }),
        // The restart takes the thread's lease first, so the rollback must wait for it.
        duringSend: () =>
          Effect.gen(function* () {
            restarting = true;
            yield* t.harness.engine
              .dispatch({
                type: "thread.runtime-mode.set",
                commandId: CommandId.make("restart-in-send"),
                threadId,
                runtimeMode: "full-access",
                createdAt: now,
              })
              .pipe(Effect.orDie);
            yield* Effect.promise(() => hung.promise);
            return yield* new ProviderValidationError({
              operation: "ProviderService.sendTurn",
              issue: "synthetic refusal",
            });
          }),
      });
      await t.send("refused");
      await hung.promise;
      await t.harness.runEffect(
        t.harness.engine.dispatch({
          type: "thread.session.stop",
          commandId: CommandId.make("stop-hung-restart"),
          threadId,
          createdAt: now,
        }),
      );
      await t.failed(1);
      await t.harness.drain();
      expect(await t.state()).toEqual(atSource());
      expect(t.delivered).toEqual([]);
    });

    it("starts a message that arrives during a rollback only once the source is back", async () => {
      const next = Promise.withResolvers<"waits" | "starts">();
      let paused = false;
      const t: Fixture = await rotationHarness({
        duringStart: () =>
          Effect.sync(() => {
            if (paused) next.resolve("starts");
          }),
        duringSend: (id) =>
          id === "source"
            ? Effect.void
            : Effect.fail(
                new ProviderValidationError({
                  operation: "ProviderService.sendTurn",
                  issue: "synthetic refusal",
                }),
              ),
      });
      const stop = t.harness.stopSession.getMockImplementation()!;
      t.harness.stopSession.mockImplementation((input, reason) =>
        Effect.gen(function* () {
          yield* stop(input, reason);
          if (t.harness.sendTurn.mock.calls.length !== 1) return;
          // The replacement is gone and the source is not back yet.
          paused = true;
          leases.onWait = (key) => {
            if (key === threadId) next.resolve("waits");
          };
          yield* Effect.promise(() => dispatchUserTurn(t.harness, { id: "next", text: "next" }));
          yield* Effect.promise(() => next.promise);
          leases.onWait = undefined;
          paused = false;
        }),
      );
      await t.send("refused");
      expect(await next.promise).toBe("waits");
      await waitFor(() => t.delivered.length === 1);
      expect(t.delivered).toEqual([{ id: "source", input: "next" }]);
      expect(await t.state()).toEqual(atSource());
    });

    it.each([
      ["agent result", "finished turn", true],
      ["agent result", "no turn", false],
      ["user message", "finished turn", false],
    ] as const)(
      "handles an interrupt between a start and its rotation (%s, names %s, delivered=%s)",
      async (sender, target, delivers) => {
        const finished = asTurnId("finished");
        const worker = ThreadId.make("worker");
        let armed = false;
        // Reading placements is the last step before the rotation begins.
        const t: Fixture = await rotationHarness({
          placements: Effect.suspend(() => {
            if (!armed) return Effect.succeed([]);
            armed = false;
            return t.harness.engine
              .dispatch({
                type: "thread.turn.interrupt",
                commandId: CommandId.make("late-interrupt"),
                threadId,
                ...(target === "finished turn" ? { turnId: finished } : {}),
                createdAt: now,
              })
              .pipe(Effect.orDie, Effect.as([]));
          }),
        });
        const start = (messageId: MessageId) =>
          t.harness.runEffect(
            t.harness.engine.dispatch({
              type: "thread.turn.start",
              commandId: CommandId.make(`start-${messageId}`),
              threadId,
              message: {
                messageId,
                role: "user",
                text: "work arrived",
                attachments: [],
                ...(sender === "agent result"
                  ? {
                      source: {
                        kind: "agent" as const,
                        threadId: worker,
                        threadTitle: "Worker",
                        replyPath: [threadId, worker],
                      },
                    }
                  : {}),
              },
              interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
              runtimeMode: "approval-required",
              createdAt: now,
            }),
          );
        for (const status of ["running", "ready"] as const)
          await t.harness.runEffect(
            t.harness.engine.dispatch({
              type: "thread.session.set",
              commandId: CommandId.make(`earlier-${status}`),
              threadId,
              session: {
                threadId,
                status,
                providerName: "claudeAgent",
                providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                runtimeMode: "approval-required",
                activeTurnId: status === "running" ? finished : null,
                lastError: null,
                updatedAt: now,
              },
              createdAt: now,
            }),
          );
        await t.harness.drain();
        armed = true;
        await start(asMessageId(sender === "agent result" ? agentPushId(worker, "job") : "typed"));
        await t.harness.drain();
        const order = await t.harness.runEffect(t.sql<{ step: string }>`
          SELECT COALESCE(json_extract(payload_json,'$.activity.kind'),event_type) AS step
          FROM orchestration_events WHERE stream_id=${threadId} AND (
            event_type IN ('thread.turn-start-requested','thread.turn-interrupt-requested')
            OR json_extract(payload_json,'$.activity.kind')='session-rotation.started')
          ORDER BY sequence`);
        expect(order.map(({ step }) => step)).toEqual([
          "thread.turn-start-requested",
          "thread.turn-interrupt-requested",
          "session-rotation.started",
        ]);
        if (delivers) {
          await waitFor(async () => (await t.state()).handoff === null);
          expect(t.delivered).toEqual([
            { id: "replacement-1", input: expect.stringContaining("work arrived") },
          ]);
          expect(idOf((await t.state()).cursor)).toBe("replacement-1");
          expect(t.harness.interruptTurn).not.toHaveBeenCalled();
          return;
        }
        await t.failed(1);
        expect(t.delivered).toEqual([]);
        expect(await t.state()).toEqual(atSource());
        await t.send("next");
        await waitFor(() => t.delivered.length === 1);
        // The stopped rotation never began, so the next message still owes one.
        expect(t.delivered).toEqual([
          target === "no turn"
            ? { id: "replacement-1", input: expect.stringContaining("next") }
            : { id: "source", input: "next" },
        ]);
      },
    );

    it.each(["claudeAgent", "codex"] as const)(
      "restores the source when the provider refuses the send before dispatch (%s)",
      async (kind) => {
        const t = await rotationHarness({
          kind,
          duringSend: (id) =>
            id === "source"
              ? Effect.void
              : Effect.fail(
                  new ProviderValidationError({
                    operation: "ProviderService.sendTurn",
                    issue: "synthetic refusal",
                  }),
                ),
        });
        await t.send("refused");
        await t.failed(1);
        expect(await t.state()).toEqual(atSource(kind));
        await t.send("next");
        await waitFor(() => t.delivered.length === 1);
        expect(t.delivered).toEqual([{ id: "source", input: "next" }]);
      },
    );

    it.each([false, true])(
      "never resends a turn the replacement may have taken (saved=%s)",
      async (saved) => {
        let failing = true;
        const t: Fixture = await rotationHarness({
          duringSend: (id) =>
            Effect.suspend(() => {
              if (!failing) return Effect.void;
              failing = false;
              if (saved) t.disk.add(id);
              return Effect.fail(lost);
            }),
        });
        await t.send("uncertain");
        await t.failed(1);
        expect(idOf((await t.state()).cursor)).toBe("replacement-1");
        expect((await t.state()).handoff).not.toBeNull();
        t.crash();
        await t.send("next");
        await waitFor(() => t.delivered.length === 1);
        expect(t.delivered[0]?.id).toBe(saved ? "replacement-1" : "source");
        expect(texts(t)[0]).toContain("next");
        expect(texts(t)[0]).not.toContain("uncertain");
        await waitFor(async () => (await t.state()).handoff === null);
      },
    );

    it("returns to the source when an accepted first turn was never saved", async () => {
      const t = await rotationHarness({});
      await t.send("accepted");
      await waitFor(async () => (await t.state()).handoff === null && t.delivered.length === 1);
      t.disk.delete("replacement-1");
      t.crash();
      await t.send("next");
      await waitFor(() => t.delivered.length === 2);
      expect(t.delivered[1]).toEqual({ id: "source", input: "next" });
      expect(await t.state()).toEqual(atSource());
    });

    it.each([
      ["claudeAgent", "before the first turn", false],
      ["codex", "before the first turn", false],
      ["claudeAgent", "during the first turn", false],
      ["claudeAgent", "during the first turn", true],
    ] as const)(
      "recovers after a server restart (%s, %s, saved=%s)",
      async (kind, point, saved) => {
        const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-rotation-"));
        createdBaseDirs.add(folder);
        const database = NodePath.join(folder, "state.sqlite");
        // A copy taken mid-rotation is what a killed server leaves behind.
        const snapshot = Effect.suspend(() => run(t, t.sql`VACUUM INTO ${database}`)).pipe(
          Effect.asVoid,
        );
        const t: Fixture = await rotationHarness({
          kind,
          ...(point === "before the first turn"
            ? { duringStart: () => snapshot }
            : { duringSend: () => snapshot }),
        });
        await t.send("before restart");
        await waitFor(() => t.delivered.length === 1);
        await closeHarness();
        const disk = new Set(saved ? ["source", "replacement-1"] : ["source"]);
        const restarted = await rotationHarness({ kind, disk, database, restarted: true });
        const left = await restarted.state();
        expect(idOf(left.cursor)).toBe("replacement-1");
        expect(left.handoff).not.toBeNull();
        // The same steps a cold server runs. A second restart must not report again.
        for (const _ of [1, 2]) await restarted.coldStart();
        expect(await restarted.reports()).toEqual({
          pending: [],
          // Only a message that was on its way to the provider may have arrived.
          failures:
            point === "during the first turn"
              ? [expect.objectContaining({ summary: "Message interrupted by restart" })]
              : [],
          session: {
            status: "error",
            lastError: expect.stringContaining("did not survive a server restart"),
          },
        });
        expect(restarted.delivered).toEqual([]);
        expect(await restarted.state()).toEqual(left);
        await restarted.send("after restart");
        await waitFor(() => restarted.delivered.length === 1);
        expect(restarted.delivered[0]?.id).toBe(saved ? "replacement-1" : "source");
        expect(texts(restarted)[0]).toContain("after restart");
        expect(texts(restarted)[0]).not.toContain("before restart");
        if (!saved) expect(await restarted.state()).toEqual(atSource(kind));
      },
    );

    it("reports a restart once when a message waits behind a rotating one", async () => {
      const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-rotation-"));
      createdBaseDirs.add(folder);
      const database = NodePath.join(folder, "state.sqlite");
      let copied = false;
      const t: Fixture = await rotationHarness({
        duringStart: () =>
          Effect.suspend(() => {
            if (copied) return Effect.void;
            copied = true;
            return Effect.promise(() =>
              dispatchUserTurn(t.harness, { id: "waiting", text: "waiting" }),
            ).pipe(Effect.andThen(run(t, t.sql`VACUUM INTO ${database}`)), Effect.asVoid);
          }),
      });
      await t.send("rotating");
      await waitFor(() => copied && t.delivered.length > 0);
      await closeHarness();
      const restarted = await rotationHarness({ database, restarted: true });
      // The waiting message took the thread's only pending slot.
      expect((await restarted.reports()).pending).toEqual([
        { pending_message_id: "user-message-waiting" },
      ]);
      for (const _ of [1, 2]) {
        await restarted.coldStart();
        // A thread caught while starting gets one error on its session, not one per message.
        expect(await restarted.reports()).toEqual({
          pending: [],
          failures: [],
          session: {
            status: "error",
            lastError: expect.stringContaining("did not survive a server restart"),
          },
        });
      }
      expect(restarted.delivered).toEqual([]);
      await restarted.send("after restart");
      await waitFor(() => restarted.delivered.length === 1);
      expect(restarted.delivered).toEqual([{ id: "source", input: "after restart" }]);
    });

    it.each([true, false])(
      "says when a new session replaces a lost conversation (source saved=%s)",
      async (sourceSaved) => {
        const t = await rotationHarness({ disk: new Set(sourceSaved ? ["source"] : []) });
        await t.harness.runEffect(
          t.harness.sessionDirectory.upsert({
            threadId,
            provider: ProviderDriverKind.make("claudeAgent"),
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            resumeCursor: cursorFor("claudeAgent", "replacement-0"),
          }),
        );
        await t.harness.runEffect(t.sql`INSERT INTO provider_session_rotation
          (thread_id,session_key,started_at,handoff,prepared_at)
          VALUES (${threadId},'["claudeAgent","claudeAgent","source"]',${now},'brief',${now})`);
        t.crash();
        await t.send("first");
        if (sourceSaved) await waitFor(() => t.delivered.length === 1);
        else expect(await t.failed(1)).toEqual([missing]);
        // A stopped thread is idle, so its overdue rotation may run again.
        await t.harness.runEffect(
          t.harness.engine.dispatch({
            type: "thread.session.stop",
            commandId: CommandId.make("stop-before-next"),
            threadId,
            createdAt: now,
          }),
        );
        await t.harness.drain();
        await t.send("next");
        await waitFor(() => t.delivered.at(-1)?.input.includes("next") === true);
        await waitFor(async () => (await t.activities("session-rotation.")).length === 2);
        expect(t.delivered.at(-1)).toEqual({
          id: "replacement-1",
          input: expect.stringContaining("<work_snapshot>"),
        });
        await t.harness.drain();
        const notices = await t.activities("provider.conversation.replaced");
        // Coordinator threads hide routine rows, so this one has to be an error.
        expect(notices.map((item) => [item.tone, item.summary])).toEqual(
          sourceSaved
            ? []
            : [
                [
                  "error",
                  "The old conversation could not be continued. A new session was started from the work brief.",
                ],
              ],
        );
      },
    );

    it("stops with one clear error when it cannot tell which session holds the turn", async () => {
      let failing = true;
      const t = await rotationHarness({
        kind: "cursor",
        duringStart: () =>
          failing
            ? Effect.fail(
                new ProviderAdapterProcessError({
                  provider: "cursor",
                  threadId,
                  detail: "session/load failed",
                }),
              )
            : Effect.void,
      });
      // The server died after marking the turn sent, before the provider answered.
      await t.harness.runEffect(
        t.harness.sessionDirectory.upsert({
          threadId,
          provider: ProviderDriverKind.make("cursor"),
          providerInstanceId: ProviderInstanceId.make("cursor"),
          resumeCursor: cursorFor("cursor", "replacement-0"),
          runtimePayload: rotationSourcePayload({
            cursor: cursorFor("cursor", "source"),
            sent: true,
          }),
        }),
      );
      await t.harness.runEffect(t.sql`INSERT INTO provider_session_rotation
        (thread_id,session_key,started_at,handoff,prepared_at)
        VALUES (${threadId},'["cursor","cursor","source"]',${now},'brief',${now})`);
      t.crash();
      const before = await t.state();
      await t.send("next");
      const [failure, ...more] = await t.failed(1);
      expect(more).toEqual([]);
      expect(failure).toContain("session/load failed");
      expect(failure).toContain("cannot tell whether your last message was delivered");
      expect(t.harness.startSession).toHaveBeenCalledTimes(1);
      expect(t.delivered).toEqual([]);
      expect(await t.state()).toEqual(before);
      // A passing failure recovers on the next message, on the same session.
      failing = false;
      t.disk.add("replacement-0");
      await t.send("later");
      await waitFor(() => t.delivered.length === 1);
      expect(t.delivered[0]?.id).toBe("replacement-0");
    });

    it.each([true, false])(
      "handles a thread already stranded by an older version (source saved=%s)",
      async (sourceSaved) => {
        const t = await rotationHarness({ disk: new Set(sourceSaved ? ["source"] : []) });
        await t.harness.runEffect(
          t.harness.sessionDirectory.upsert({
            threadId,
            provider: ProviderDriverKind.make("claudeAgent"),
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            resumeCursor: cursorFor("claudeAgent", "replacement-0"),
          }),
        );
        await t.harness.runEffect(t.sql`INSERT INTO provider_session_rotation
          (thread_id,session_key,started_at,handoff,prepared_at)
          VALUES (${threadId},'["claudeAgent","claudeAgent","source"]',${now},'brief',${now})`);
        t.crash();
        await t.send("next");
        if (sourceSaved) {
          await waitFor(() => t.delivered.length === 1);
          expect(t.delivered).toEqual([{ id: "source", input: "next" }]);
        } else {
          expect(await t.failed(1)).toEqual([missing]);
          expect(t.delivered).toEqual([]);
          expect(t.harness.sendTurn).not.toHaveBeenCalled();
        }
        // Only resumes were tried. An empty conversation never replaces a lost one.
        expect(
          (t.harness.startSession.mock.calls as unknown[][]).some(
            (call) => (call[2] as { fresh?: boolean } | undefined)?.fresh,
          ),
        ).toBe(false);
        expect(await t.state()).toEqual({
          // The turns before the recovery are unknown, not absent.
          cursor: { threadId, ...recoveredClaudeCursor("source") },
          handoff: null,
        });
      },
    );
  });

  it.each(["model", "startup", "transport", "native"])(
    "records definitive assignment failures before send (%s)",
    async (scenario) => {
      const receipt = Promise.withResolvers<void>();
      const harness = await createHarness({
        ...(scenario === "startup"
          ? {
              startSessionEffect: () =>
                Effect.fail(
                  new ProviderWorkspaceMissingError({
                    threadId: ThreadId.make("thread-1"),
                    cwd: "/missing/worktree",
                  }),
                ),
            }
          : {}),
        afterStartFailure: () => Effect.sync(() => receipt.resolve()),
      });
      harness.sendTurn.mockImplementationOnce(
        () =>
          Effect.fail(
            scenario === "model"
              ? new ProviderValidationError({
                  operation: "ProviderService.sendTurn",
                  issue: "unknown model",
                  modelRefusedBeforeSend: true,
                })
              : new ProviderAdapterRequestError({
                  provider: "claudeAgent",
                  method: "turn/start",
                  detail: "transport lost",
                }),
          ) as never,
      );
      await dispatchUserTurn(harness, {
        id: "assigned",
        text: scenario === "native" ? "/compact" : "work",
        requiredModel: "claude-opus-5-6",
        modelSelection: claudeSelection,
      });
      await receipt.promise;
      const failure = (await readThread(harness))?.activities.find(
        (a) => a.kind === "provider.turn.start.failed",
      );
      expect(failure?.payload).toMatchObject({ requestId: "user-message-assigned" });
      if (scenario === "transport")
        expect(failure?.payload).not.toHaveProperty("refusedBeforeSend");
      else expect(failure?.payload).toMatchObject({ refusedBeforeSend: true });
      expect(harness.sendTurn).toHaveBeenCalledTimes(
        scenario === "startup" || scenario === "native" ? 0 : 1,
      );
    },
  );
  it("records a user steer only after the provider accepts it on the same turn", async () => {
    const harness = await createHarness();
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("event-turn");
    const createdAt = "2026-01-01T00:00:00.000Z";
    const first = Promise.withResolvers<void>();
    harness.sendTurn.mockImplementation(() =>
      Effect.sync(() => {
        first.resolve();
        return { threadId, turnId };
      }),
    );
    await dispatchUserTurn(harness, { id: "initial", text: "Review" });
    await first.promise;
    await harness.drain();
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("running-report"),
        threadId,
        createdAt,
        session: {
          threadId,
          status: "running",
          activeTurnId: turnId,
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          lastError: null,
          updatedAt: createdAt,
        },
      }),
    );
    harness.runtimeSessions[0] = {
      ...harness.runtimeSessions[0]!,
      activeTurnId: turnId,
      status: "running",
    };
    const delivered = await harness.runEffect(
      harness.engine.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "thread.activity-appended" &&
            event.payload.activity.kind === "provider.user-steer.accepted",
        ),
        Stream.take(1),
        Stream.toPull,
        Scope.provide(scope!),
      ),
    );
    const accepted = Promise.withResolvers<void>();
    const submitted = Promise.withResolvers<void>();
    harness.sendTurn.mockImplementationOnce(() =>
      Effect.promise(async () => {
        submitted.resolve();
        await accepted.promise;
        return { threadId, turnId };
      }),
    );
    await dispatchUserTurn(harness, { id: "steer", text: "Use the first option" });
    await submitted.promise;
    const answered = await harness.runEffect(
      harness.engine.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "thread.message-sent" &&
            event.payload.messageId === "clarification:user-message-clarify",
        ),
        Stream.take(1),
        Stream.toPull,
        Scope.provide(scope!),
      ),
    );
    // A clarification while the normal steer is in flight must not reach the
    // provider or take ownership of the pending steer receipt.
    const projectId = asProjectId("project-1");
    const item = {
      id: "agent:pulse",
      statusId: "agent:pulse",
      projectId,
      kind: "progress",
      text: "Checks running.",
      updatedAt: createdAt,
    };
    try {
      await harness.runEffect(
        harness.engine.dispatch({
          type: "project.meta.update",
          projectId,
          commandId: CommandId.make("set-owner"),
          assistant: { coordinatorThreadId: threadId },
        }),
      );
      await harness.runEffect(
        harness.engine.dispatch({
          type: "thread.quiet.publish",
          threadId,
          createdAt,
          commandId: CommandId.make("publish-update"),
          quietThread: {
            revision: 1,
            updatedAt: createdAt,
            items: [item],
            decisions: [],
            history: [],
            activity: [],
            alertIds: [],
            readRevision: 0,
            activeCount: 1,
          },
        }),
      );
      await dispatchUserTurn(harness, {
        id: "clarify",
        text: quoteReplyText(
          {
            messageId: pulseReplyId(1, createdAt, threadId),
            label: "coordinator update 1",
            text: item.text,
          },
          "yes 1",
        ),
      });
    } catch (error) {
      accepted.resolve();
      throw error;
    }
    await harness.runEffect(answered);
    expect(harness.generateCoordinatorAnswer).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        question: "yes 1",
        frozenPublication: "Checks running.",
        recentDiscussion: [],
      }),
    );
    harness.generateCoordinatorAnswer.mockReturnValueOnce(
      Effect.fail(
        new TextGenerationError({
          operation: "generateCoordinatorAnswer",
          detail: "Unsupported model",
        }),
      ),
    );
    const unavailable = await harness.runEffect(
      harness.engine.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "thread.message-sent" &&
            event.payload.messageId === "clarification:user-message-unavailable",
        ),
        Stream.take(1),
        Stream.toPull,
        Scope.provide(scope!),
      ),
    );
    const followUp = {
      id: "unavailable",
      text: quoteReplyText(
        {
          messageId: pulseReplyId(1, createdAt, threadId),
          label: "coordinator update 1",
          text: item.text,
        },
        "Which checks?",
      ),
    };
    await dispatchUserTurn(harness, followUp);
    await harness.runEffect(unavailable);
    await dispatchUserTurn(harness, followUp);
    expect(harness.generateCoordinatorAnswer).toHaveBeenCalledTimes(2);
    expect(harness.generateCoordinatorAnswer).toHaveBeenLastCalledWith(
      expect.objectContaining({
        recentDiscussion: [
          { role: "user", text: "yes 1" },
          { role: "assistant", text: "The checks are running." },
        ],
      }),
    );
    const fallback = (await harness.readModel()).threads
      .find((t) => t.id === threadId)
      ?.messages.find((m) => m.id === "clarification:user-message-unavailable");
    expect(fallback?.text).toContain("isolated answer is unavailable");
    expect(fallback?.text).toContain(item.text);
    const receipts = async () =>
      (await harness.readModel()).threads
        .find((t) => t.id === threadId)
        ?.activities.filter((a) => a.kind === "provider.user-steer.accepted");
    expect(await receipts()).toEqual([]);
    accepted.resolve();
    await harness.runEffect(delivered);
    await harness.drain();
    expect(harness.sendTurn).toHaveBeenCalledTimes(2);
    expect(await receipts()).toMatchObject([
      { turnId, payload: { requestId: "user-message-steer" } },
    ]);
  });

  for (const timing of [
    "same",
    "before dispatch",
    "during preparation",
    "adapter refusal",
  ] as const) {
    effectIt.effect(`guards a linked answer against a changed worker turn (${timing})`, () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-1");
        const t1 = asTurnId("worker-t1");
        const t2 = asTurnId("human-t2");
        const createdAt = "2026-01-01T00:00:00.000Z";
        const first = yield* Deferred.make<void>();
        const outcome = yield* Deferred.make<void>();
        const harness = yield* Effect.promise(() =>
          createHarness({
            admission: allowAllAdmission(),
            afterStartFailure: () => Deferred.succeed(outcome, undefined).pipe(Effect.asVoid),
          }),
        );
        harness.sendTurn.mockImplementation(() =>
          Effect.succeed({ threadId, turnId: t1 }).pipe(
            Effect.tap(() =>
              Deferred.succeed(
                harness.sendTurn.mock.calls.length === 1 ? first : outcome,
                undefined,
              ),
            ),
          ),
        );
        const assignment = asMessageId("cp-agent-message:manager:assignment");
        const source = { kind: "agent" as const, threadId: ThreadId.make("manager") };
        const start = (id: MessageId, turnId?: TurnId) =>
          harness.engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make(id),
            threadId,
            message: {
              messageId: id,
              role: "user",
              text: turnId ? "The annual plan" : "Work",
              attachments: [],
              source: { ...source, ...(turnId ? { answerTurnId: turnId } : {}) },
            },
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            runtimeMode: "approval-required",
            createdAt,
          });
        yield* start(assignment);
        yield* Deferred.await(first);
        yield* Effect.promise(harness.drain);
        expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        const running = (turnId: TurnId) =>
          harness.engine
            .dispatch({
              type: "thread.session.set",
              commandId: CommandId.make("running-" + turnId),
              threadId,
              createdAt,
              session: {
                threadId,
                status: "running",
                providerName: "codex",
                providerInstanceId: ProviderInstanceId.make("codex"),
                runtimeMode: "approval-required",
                activeTurnId: turnId,
                lastError: null,
                updatedAt: createdAt,
              },
            })
            .pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  harness.runtimeSessions[0] = {
                    ...harness.runtimeSessions[0]!,
                    activeTurnId: turnId,
                    status: "running",
                  };
                }),
              ),
            );
        yield* running(t1);
        const detail = Option.getOrThrow(
          yield* harness.snapshotQuery.getThreadDetailSnapshot(threadId, {
            turnLimit: 2,
            agentTurns: true,
          }),
        );
        expect(detail.page?.agentTurns).toEqual([
          { requestId: assignment, turnId: t1, state: "running", guardedAnswer: true },
        ]);
        if (timing === "before dispatch") yield* running(t2);
        if (timing === "during preparation")
          harness.tryHandlePromptCommand.mockImplementationOnce(() =>
            running(t2).pipe(Effect.as(false), Effect.orDie),
          );
        if (timing === "adapter refusal")
          harness.sendTurn.mockImplementationOnce(
            () =>
              running(t2).pipe(
                Effect.andThen(
                  Effect.fail(
                    new ProviderAdapterRequestError({
                      provider: "codex",
                      method: "turn/start",
                      detail: "Original turn changed",
                    }),
                  ),
                ),
              ) as never,
          );
        const answer = start(asMessageId("cp-remote-send:thread-1:peer:reply:guard"), t1);
        if (timing === "before dispatch")
          expect((yield* Effect.flip(answer)).message).toMatch(/worker turn changed/);
        else {
          yield* answer;
          yield* Deferred.await(outcome);
        }
        yield* Effect.promise(harness.drain);
        expect(harness.sendTurn).toHaveBeenCalledTimes(
          timing === "same" || timing === "adapter refusal" ? 2 : 1,
        );
        if (timing === "adapter refusal")
          expect(harness.sendTurn).toHaveBeenLastCalledWith(expect.objectContaining({ threadId }), {
            expectedTurnId: t1,
          });
        const current = (yield* Effect.promise(harness.readModel)).threads.find(
          (t) => t.id === threadId,
        );
        expect(current?.session?.activeTurnId).toBe(timing === "same" ? t1 : t2);
        if (timing === "during preparation" || timing === "adapter refusal")
          expect(
            current?.activities.some((a) => a.summary === "Worker clarification was not sent"),
          ).toBe(true);
      }),
    );
  }

  const readThread = async (harness: Awaited<ReturnType<typeof createHarness>>) =>
    (await harness.readModel()).threads.find((entry) => entry.id === ThreadId.make("thread-1"));
  const readBindingPayload = async (harness: Awaited<ReturnType<typeof createHarness>>) =>
    Option.getOrUndefined(
      await harness.runEffect(harness.sessionDirectory.getBinding(ThreadId.make("thread-1"))),
    )?.runtimePayload;

  it("reconciles 636 handled pushes and batches distinct pending asks across two recipients", async () => {
    const h = await createHarness({ secondThread: true });
    const sql = await h.runEffect(Effect.service(SqlClient.SqlClient));
    const createdAt = "2026-01-01T00:00:00.000Z";
    const recipients = [ThreadId.make("thread-1"), ThreadId.make("thread-2")];
    // Old starts can have other command ids. The exact adopted, completed
    // recipient turn survives in the projection even without a cp-start receipt.
    for (const threadId of recipients) {
      const worker = ThreadId.make("worker-" + threadId);
      const source = { kind: "agent" as const, threadId: worker, replyPath: [threadId, worker] };
      for (let i = 0; i < 321; i++) {
        const messageId = MessageId.make(agentPushId(worker, "ask-" + i));
        const text = formatAgentResult({
          agentTitle: "Worker",
          agentThreadId: worker,
          outcome:
            i === 320 ? { kind: "failed", lastError: "Build blocked" } : { kind: "finished" },
          text: i < 318 ? "Already handled " + i : i === 320 ? "Need a decision." : "Same answer.",
          questions: i === 320 ? ["Which build?"] : [],
        });
        await h.runEffect(
          h.engine.dispatch({
            type: "thread.message.user.append",
            commandId: CommandId.make(messageId),
            threadId,
            message: { messageId, text, attachments: [], source },
            createdAt,
          }),
        );
      }
      await h.runEffect(sql`
        INSERT INTO projection_turns
          (thread_id,turn_id,pending_message_id,state,requested_at,started_at,completed_at,checkpoint_files_json)
        SELECT thread_id,'prior-' || message_id,message_id,'completed',${createdAt},${createdAt},${createdAt},'[]'
        FROM projection_thread_messages WHERE thread_id = ${threadId}
        ORDER BY rowid LIMIT 318
      `);
    }
    // Drain every actual provider call through adoption and completion.
    // Reconstructing the reactor then proves the receipts survive restart.
    const drainResults = () =>
      h.runEffect(
        Effect.gen(function* () {
          const reactor = yield* AgentCompletionReactor.AgentCompletionReactor;
          yield* reactor.start();
          let consumed = h.sendTurn.mock.calls.length;
          while (true) {
            yield* reactor.drain;
            yield* Effect.promise(h.drain);
            if (consumed === h.sendTurn.mock.calls.length) break;
            const calls = h.sendTurn.mock.calls.slice(consumed);
            for (const [input] of calls) {
              const { threadId } = input as { threadId: ThreadId };
              consumed++;
              if (consumed > 642) throw new Error("A result was delivered twice");
              for (const status of ["running", "ready"] as const) {
                yield* h.engine.dispatch({
                  type: "thread.session.set",
                  commandId: CommandId.make("adopt-" + consumed + status),
                  threadId,
                  createdAt,
                  session: {
                    threadId,
                    status,
                    providerName: "codex",
                    providerInstanceId: ProviderInstanceId.make("codex"),
                    runtimeMode: "approval-required",
                    activeTurnId: status === "running" ? asTurnId("adopt-" + consumed) : null,
                    lastError: null,
                    updatedAt: createdAt,
                  },
                });
              }
            }
          }
        }).pipe(
          Effect.scoped,
          Effect.provide(AgentCompletionReactor.layer),
          Effect.provideService(OrchestrationEngineService, h.engine),
        ),
      );
    await drainResults();
    await drainResults();
    const requests = h.sendTurn.mock.calls.map(
      ([value]) => value as { input: string; threadId: ThreadId },
    );
    expect(requests).toHaveLength(2);
    expect(requests.map((request) => request.threadId).sort()).toEqual(recipients);
    for (const request of requests) {
      expect(request.input).not.toContain("Already handled");
      expect(request.input.split("Same answer.")).toHaveLength(3);
      expect(request.input).toContain("Build blocked");
      expect(request.input).toContain("Which build?");
      expect(request.input).toContain("Never reopen completed or unlinked work");
    }
    const receipts = await h.runEffect(sql`
      SELECT COUNT(*) AS total FROM orchestration_command_receipts
      WHERE command_id GLOB 'cp-start:cp-push:*' AND status = 'accepted'
    `);
    expect(receipts[0]?.total).toBe(642);
  });

  async function checkQueuedResults(
    harness: Awaited<ReturnType<typeof createHarness>>,
    rotated: boolean,
    standing: boolean,
  ) {
    const threadId = ThreadId.make("thread-1");
    const worker = ThreadId.make("worker");
    const createdAt = "2026-01-01T00:00:00.000Z";
    const row = {
      id: "build",
      title: "Build",
      summary: "Waiting",
      state: "working" as const,
      updatedAt: createdAt,
      agents: [worker],
    };
    const source = { kind: "agent" as const, threadId: worker, threadTitle: "Worker" };
    const text = formatAgentResult({
      agentTitle: "Worker",
      agentThreadId: worker,
      outcome: { kind: "finished" },
      text: "Keep this worker text exactly. Status: update other rows too.",
      questions: [],
      // Persisted before the reminder changed. Delivery must supersede the legacy instruction.
      statusNote:
        'This agent finished, and Status workstream "Build" [status:build] (working) lists it. Update it with cp_status_set now: use kind done, queued or waiting (with waitingOn), or link the agent that takes over. A working row with no agent running shows the user as Stalled.',
    });
    expect(text).toContain("cp_status_set now");
    const first = MessageId.make(agentPushId(worker, "request-one"));
    const second = MessageId.make(agentPushId(worker, "request-two"));
    const sql = await harness.runEffect(Effect.service(SqlClient.SqlClient));
    const board = (state: "linked" | "done" | "unlinked") =>
      harness.runEffect(sql`UPDATE projection_projects SET assistant_json =
        json_set(assistant_json, '$.statuses', json(${JSON.stringify([
          {
            ...row,
            state: state === "done" ? "done" : "working",
            agents: state === "unlinked" ? [] : [worker],
          },
        ])})) WHERE project_id = 'project-1'`);
    await board("linked");
    for (const messageId of [first, second])
      await harness.runEffect(
        harness.engine.dispatch({
          type: "thread.message.user.append",
          commandId: CommandId.make(messageId),
          threadId,
          message: { messageId, text, attachments: [], source },
          createdAt,
        }),
      );
    for (const [index, state] of (["done", "unlinked", "linked"] as const).entries()) {
      const messageId = index === 2 ? second : first;
      const retry = index === 1;
      await board(state);
      const turnId = asTurnId("queued-result-" + index);
      harness.sendTurn.mockImplementation(() =>
        Effect.sync(() => {
          return { threadId, turnId };
        }),
      );
      const command = {
        type: "thread.turn.start" as const,
        commandId: CommandId.make(
          retry ? agentDeliveryRetryId(messageId) : agentDeliveryStartId(messageId),
        ),
        threadId,
        message: { messageId, role: "user" as const, text, attachments: [], source },
        runtimeMode: "approval-required" as const,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt,
      };
      await harness.runEffect(harness.engine.dispatch(command));
      await harness.drain();
      const latest = await readThread(harness);
      expect(latest?.session?.lastError).toBeNull();
      expect(harness.sendTurn).toHaveBeenCalledTimes(index + 1);
      await harness.runEffect(harness.engine.dispatch(command));
      await harness.drain();
      expect(harness.sendTurn).toHaveBeenCalledTimes(index + 1);
      const request = harness.sendTurn.mock.calls[index]?.[0] as { input: string };
      expect(request.input.split(text)).toHaveLength(2);
      const note = request.input.slice(request.input.indexOf(text) + text.length);
      expect(note).toContain("supersedes all Status instructions");
      expect(note).toContain("Never reopen completed or unlinked work");
      if (standing) {
        expect(note).toContain("first eligible review");
        expect(note).toContain("cp_agent_settle");
        expect(note).toContain("coordinator-only settlement");
        expect(note).not.toContain('reply only "No change."');
      } else {
        expect(note).not.toContain("cp_agent_settle");
        expect(note).toContain('reply only "No change."');
      }
      if (!standing && state === "linked") {
        expect(note).toContain("Visible links at delivery include build");
        expect(note).toContain("cp_status_list");
      } else expect(note).toContain("Take no Status action");
      if (index === 0) {
        expect(harness.startSession).toHaveBeenCalledTimes(rotated ? 1 : 0);
        // The provider accepted a send but did not adopt it. A retry reuses
        // its message with a distinct start command, as the delivery reactor does.
        await harness.runEffect(
          harness.engine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make("failed-start"),
            threadId,
            activity: {
              id: EventId.make("failed-start"),
              tone: "error",
              kind: "provider.turn.start.failed",
              summary: "Unadopted",
              payload: { requestId: messageId },
              turnId: null,
              createdAt,
            },
            createdAt,
          }),
        );
        continue;
      }
      const event = {
        threadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
        provider: ProviderDriverKind.make("codex"),
        turnId,
        createdAt,
      };
      await harness.runEffect(
        harness.emitAndDrain({
          ...event,
          type: "turn.started",
          eventId: EventId.make("begin-" + index),
          payload: {},
        }),
      );
      await harness.runEffect(
        harness.emitAndDrain({
          ...event,
          type: "turn.completed",
          eventId: EventId.make("end-" + index),
          payload: { state: "completed" },
        }),
      );
      const adopted = await harness.runEffect(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<{
            pending_message_id: string;
          }>`SELECT pending_message_id FROM projection_turns WHERE thread_id=${threadId} AND turn_id=${turnId}`;
        }),
      );
      expect(adopted).toEqual([{ pending_message_id: messageId }]);
    }
    const stored = (await readThread(harness))?.messages.filter(
      (m) => m.id === first || m.id === second,
    );
    expect(stored).toHaveLength(2);
    for (const id of [first, second])
      expect(stored?.find((m) => m.id === id)).toMatchObject({ text, source });
  }

  const sharedRules = [
    "# Shared project instructions",
    "Keep the release branch isolated. Run focused checks with synthetic fixtures and record the exact commit in the handoff.",
    "Use the built-in browser for interface checks. Preserve unrelated changes and never restart an active service during validation.",
    "Report outstanding approvals before shipping. A successful build alone does not authorize publication.",
  ].join("\n");
  const globalRules = [
    "# Workspace instructions",
    "Use the account's local time zone for schedules. Check resource headroom before starting a batch and release reservations when finished.",
    "Keep test data separate from production. Do not send messages externally without an explicit request from the user.",
    "Before continuing a delegated task, check whether the owner issued a Stop or a newer assignment.",
  ].join("\n");
  const memories = {
    project: [
      "# Project memory",
      "The coordinator owns the release checklist and routes unanswered questions to the user. The deployment manager handles packaging only.",
      "Pending work stays linked to its existing thread. Keep the original task ID when a reviewer asks for another pass.",
      "The desktop release uses the stable channel. Integration tests use the local fixture project and a temporary database.",
    ].join("\n"),
    globalLedger:
      "Use concise progress reports. Include the failing test name and its log location when a change is blocked. Prefer evidence from the affected worktree and avoid repeating checks that already passed on the same inputs.",
    projectLedger:
      "Project decisions belong to the coordinator. Confirm linked workers are available before dispatch and treat a stale result as informational until its request is verified. Never revive a completed row on a delayed reply.",
  };
  const measuredRuntime = {
    global: {
      path: "/fixture/GLOBAL_AGENTS.md",
      text: globalRules,
      scopes: { coordinators: true, projectAgents: true, tasks: true },
    },
    extraMemoryDirs: () => ledgerMemoryDirs("/fixture/ledger", "build"),
    readFile: (path: string) =>
      Effect.succeed(
        path.endsWith("/AGENTS.md")
          ? sharedRules
          : path.endsWith("/MEMORY.md")
            ? memories.project
            : path.endsWith("/global/INDEX.md")
              ? memories.globalLedger
              : path.endsWith("/build/INDEX.md")
                ? memories.projectLedger
                : "",
      ),
  };

  it.each([
    "rotate",
    "measure-input",
    "queued-ordinary",
    "queued-standing",
    "queued-rotated",
    "spawn-stop",
    "spawn-hold",
    "spawn-revoke",
    "registry-failed",
    "event-registry-failed",
    "recovery-registry-failed",
    "global",
    "standing",
    "rollback",
    "rollback-invalid-resume",
    "rollback-invalid-remaining",
    "rollback-cleanup-error",
    "rollback-stopped",
    "busy",
    "pending",
    "background",
    "one-off",
    "unverified",
    "approval",
    "recovery",
    "stop-failed",
    "binding-failed",
    "result",
  ] as const)("handles manager session rotation at a turn boundary (%s)", async (scenario) => {
    const threadId = ThreadId.make("thread-1");
    const instanceId = ProviderInstanceId.make("codex");
    const now = "2026-01-01T00:00:00.000Z";
    const measure = scenario === "measure-input";
    const userInput = measure
      ? "Check the current build handoff and summarize the remaining review steps. Keep all deployments paused until I approve."
      : "current input";
    const standing = scenario === "standing" || scenario === "queued-standing";
    const queued = scenario.startsWith("queued-");
    const result = scenario === "result" || scenario === "event-registry-failed";
    const busy = scenario === "busy" || result;
    const ingest =
      scenario === "rotate" || scenario === "rollback" || scenario === "binding-failed";
    const pendingId = asMessageId("cp-send:thread-1:ask:abcdef:rotation");
    const exits: ProviderRuntimeEvent[] = [];
    const readAdoption = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{ pending_message_id: string; turn_id: string | null; status: string }>`
        SELECT t.pending_message_id,t.turn_id,s.status FROM projection_turns t
        JOIN projection_thread_sessions s ON s.thread_id=t.thread_id
        WHERE t.thread_id=${threadId} AND t.pending_message_id=${pendingId}`;
    });
    const rotationAtStop: string[] = [];
    const duringStop: unknown[] = [];
    let preparedTask = false;
    let stopAttempts = 0;
    const old: ProviderSession = {
      threadId,
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: instanceId,
      status: busy ? "running" : "ready",
      runtimeMode: "approval-required",
      resumeCursor: { threadId: "old" },
      createdAt: queued && scenario !== "queued-rotated" ? "2099-01-01T00:00:00.000Z" : now,
      updatedAt: now,
      cwd: "/tmp/provider-project",
      model: "gpt-5-codex",
      ...(scenario === "background" ? { claudeHasBackgroundWork: true } : {}),
    };
    let projection: ProjectionSnapshotQuery["Service"] | undefined;
    let directory: ProviderSessionDirectory["Service"] | undefined;
    const harness = await createHarness({
      admission: admittedStart,
      secondThread: standing,
      ingest: ingest || queued,
      placements: scenario.endsWith("registry-failed")
        ? Effect.fail(new RemoteAgentStoreError({ detail: "unavailable" }))
        : Effect.succeed([
            makeRecord({
              threadId: "worker",
              creatorThreadId: threadId,
              title: "linked title sentinel",
            }),
            makeRecord({
              threadId: "foreign sentinel",
              homeProjectId: "foreign",
              creatorThreadId: threadId,
            }),
          ]),
      ...(scenario === "stop-failed" ||
      scenario === "rollback-invalid-remaining" ||
      scenario === "rollback-cleanup-error"
        ? {
            stopSessionEffect: () => {
              if (scenario === "rollback-cleanup-error" && stopAttempts++ === 0) return Effect.void;
              if (scenario === "rollback-invalid-remaining")
                harness.runtimeSessions[0] = { ...old, status: "error" };
              return Effect.fail(
                new ProviderAdapterRequestError({
                  provider: old.provider,
                  method: "stopSession",
                  detail: "synthetic stop failure",
                }),
              );
            },
          }
        : {}),
      startSessionEffect: (session) =>
        Effect.gen(function* () {
          const resumed = (session.resumeCursor as { threadId?: string }).threadId === "old";
          if (scenario === "spawn-stop")
            yield* harness.engine
              .dispatch({
                type: "thread.session.stop",
                commandId: CommandId.make("stop-in-spawn"),
                threadId,
                createdAt: now,
              })
              .pipe(Effect.orDie);
          if (scenario === "spawn-hold")
            yield* Effect.promise(() =>
              harness.runEffect(
                Effect.gen(function* () {
                  const sql = yield* SqlClient.SqlClient;
                  yield* sql`INSERT INTO projection_pending_approvals(request_id,thread_id,status,created_at)
                    VALUES ('hold',${threadId},'pending',${now})`;
                }),
              ),
            );
          if (scenario === "spawn-revoke") {
            preparedTask = yield* Effect.promise(() =>
              harness.runEffect(
                Effect.gen(function* () {
                  const sql = yield* SqlClient.SqlClient;
                  const [row] = yield* sql<{
                    handoff: string;
                  }>`SELECT handoff FROM provider_session_rotation WHERE thread_id=${threadId}`;
                  return row?.handoff.includes("Private task sentinel") === true;
                }),
              ),
            );
            yield* harness.settings
              .updateSettings({ assistant: { tasks: "off" } })
              .pipe(Effect.orDie);
          }
          if (!resumed && (scenario === "rollback" || scenario === "rollback-invalid-resume")) {
            return yield* new ProviderAdapterRequestError({
              provider: old.provider,
              method: "startSession",
              detail: "synthetic start failure",
            });
          }
          if (scenario === "rollback-stopped")
            return yield* new ProviderValidationError({
              operation: "ProviderService.startSession",
              issue: "The session was stopped while it was starting.",
              stoppedWhileStarting: true,
            });
          yield* prepareAssistantRuntime({
            threadId,
            projection: projection!,
            ...(measure
              ? measuredRuntime
              : {
                  readFile: (path: string) =>
                    Effect.succeed(path.endsWith("/MEMORY.md") ? "synthetic memory rule" : ""),
                }),
          });
          const resumeCursor = {
            threadId: resumed && scenario !== "rollback-invalid-resume" ? "old" : "new",
          };
          if (scenario !== "binding-failed" || resumed)
            yield* directory!.upsert({
              threadId,
              provider: old.provider,
              providerInstanceId: instanceId,
              resumeCursor,
            });
          return {
            ...session,
            resumeCursor,
            ...(scenario === "rollback-cleanup-error" ? { status: "error" as const } : {}),
          };
        }),
    });
    projection = harness.snapshotQuery;
    directory = harness.sessionDirectory;
    try {
      if (scenario !== "one-off")
        await harness.runEffect(
          harness.engine.dispatch({
            type: "project.meta.update",
            commandId: CommandId.make("rotation-manager"),
            projectId: asProjectId("project-1"),
            assistant: {
              coordinatorThreadId: standing ? ThreadId.make("thread-2") : threadId,
              ...(scenario === "global" || scenario === "spawn-revoke"
                ? { scope: "global" as const }
                : {}),
            },
          }),
        );
      if (standing)
        await harness.runEffect(
          harness.engine.dispatch({
            type: "thread.pin",
            threadId,
            commandId: CommandId.make("pin-standing"),
          }),
        );
      await harness.runEffect(
        prepareAssistantRuntime({
          threadId,
          projection,
          readFile: (path) =>
            Effect.succeed(path.endsWith("/MEMORY.md") ? "synthetic memory rule" : ""),
        }),
      );
      await harness.runEffect(
        harness.sessionDirectory.upsert({
          threadId,
          provider: old.provider,
          providerInstanceId: instanceId,
          runtimeMode: old.runtimeMode,
          resumeCursor: old.resumeCursor,
        }),
      );
      harness.runtimeSessions.push(old);
      await harness.runEffect(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("rotation-ready"),
          threadId,
          session: {
            threadId,
            status: busy ? "running" : "ready",
            providerName: old.provider,
            providerInstanceId: instanceId,
            runtimeMode: old.runtimeMode,
            activeTurnId: busy ? asTurnId("running") : null,
            lastError: null,
            updatedAt: now,
          },
          createdAt: now,
        }),
      );
      await harness.runEffect(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          if (scenario === "spawn-revoke") {
            yield* harness.settings.updateSettings({ assistant: { tasks: "read" } });
            yield* sql`INSERT INTO projection_tasks VALUES ('a',json_object('id','a','title','Private task sentinel','status','todo','home',json_object('kind','backlog','horizon',NULL),'createdAt',${now},'updatedAt',${now},'links',json_object('projectId','project-1','threadId',${threadId})),${now})`;
          }
          if (scenario === "unverified")
            yield* sql`CREATE TRIGGER corrupt_brief
            AFTER INSERT ON provider_session_rotation BEGIN
              UPDATE provider_session_rotation SET handoff = 'bad' WHERE thread_id=NEW.thread_id;
            END`;
          if (scenario === "recovery" || scenario === "recovery-registry-failed")
            yield* sql`INSERT INTO provider_session_rotation
            (thread_id,session_key,started_at,handoff,prepared_at)
            VALUES (${threadId},'previous',${now},'stale permissions sentinel',${now})`;
          if (scenario === "approval")
            yield* sql`UPDATE projection_threads SET pending_approval_count=1 WHERE thread_id=${threadId}`;
          if (scenario === "pending")
            yield* sql`UPDATE projection_threads
            SET pending_user_input_count=1 WHERE thread_id=${threadId}`;
          yield* sql`INSERT INTO projection_thread_messages
            (message_id,thread_id,role,text,is_streaming,created_at,updated_at)
            VALUES ('history',${threadId},'assistant','old summary sentinel',0,${now},${now})`;
          for (let i = 0; i < 5; i++)
            yield* sql`INSERT INTO projection_thread_activities
            (activity_id,thread_id,tone,kind,summary,payload_json,created_at)
            VALUES (${String(i)},${threadId},'info','context-compaction','backlog sentinel','{}',${now})`;
        }),
      );
      if (queued) {
        if (standing) {
          // A resumed provider can retain the 0.0.121 prompt even with a current runtime key.
          const prior = "Only the coordinator stops or settles agents.";
          setAssistantRuntime(threadId, {
            ...readAssistantRuntime(threadId)!,
            inline: prior,
            pointer: prior,
          });
        }
        await checkQueuedResults(harness, scenario === "queued-rotated", standing);
        return;
      }
      const sent = Promise.withResolvers<void>();
      harness.sendTurn.mockImplementation(() =>
        Effect.sync(() => {
          sent.resolve();
          return { threadId, turnId: asTurnId("rotation-turn") };
        }),
      );
      if (ingest) {
        const db = await harness.runEffect(Effect.service(SqlClient.SqlClient));
        harness.stopSession.mockImplementation((stopInput, reason) =>
          Effect.gen(function* () {
            const event: ProviderRuntimeEvent = {
              type: "session.exited",
              eventId: EventId.make("exit-" + exits.length),
              provider: old.provider,
              threadId: stopInput.threadId,
              createdAt: now,
              payload: {
                exitKind: "graceful",
                ...(reason === "rotation" ? { forRotation: true as const } : {}),
              },
            };
            const edges = yield* db<{ kind: string }>`
              SELECT kind FROM projection_thread_activities
              WHERE thread_id=${threadId} AND kind LIKE 'session-rotation.%'
            `.pipe(Effect.orDie);
            rotationAtStop.push(...edges.map((edge) => edge.kind));
            exits.push(event);
            if (scenario !== "binding-failed") {
              yield* harness.emitAndDrain(event);
              duringStop.push(
                yield* readAdoption.pipe(
                  Effect.provideService(SqlClient.SqlClient, db),
                  Effect.orDie,
                ),
              );
            }
            harness.runtimeSessions.splice(0);
          }),
        );
      }
      await dispatchUserTurn(harness, {
        id: "rotation",
        text: userInput,
        ...(ingest
          ? { messageId: pendingId }
          : result
            ? { messageId: asMessageId("cp-push:worker:request") }
            : {}),
      });
      await harness.drain();
      const readRotation = async () =>
        (await readThread(harness))?.activities.filter((item) =>
          item.kind.startsWith("session-rotation."),
        ) ?? [];
      const expected =
        scenario === "rotate" || scenario === "global"
          ? "completed"
          : scenario === "spawn-stop" ||
              scenario === "spawn-hold" ||
              scenario === "rollback-stopped"
            ? "cancelled"
            : scenario.startsWith("rollback") ||
                scenario === "binding-failed" ||
                scenario === "stop-failed"
              ? "failed"
              : undefined;
      // The rotation ends when the forked send does, after the queue drains.
      if (expected) await waitFor(async () => (await readRotation()).length === 2);
      const edges = await readRotation();
      if (expected) {
        expect(edges.map((edge) => edge.kind)).toEqual([
          "session-rotation.started",
          "session-rotation." + expected,
        ]);
        expect(edges[0]?.payload).toMatchObject({
          rotationId: expect.any(String),
          state: "started",
        });
        expect(edges[1]?.payload).toMatchObject({
          rotationId: (edges[0]!.payload as { rotationId: string }).rotationId,
          state: expected,
        });
        expect(edges.every((edge) => edge.turnId === null)).toBe(true);
        expect(
          (await readThread(harness))?.activities.filter(
            (edge) =>
              edge.kind.startsWith("context-compaction") && edge.summary !== "backlog sentinel",
          ),
        ).toEqual([]);
      }
      if (
        ["one-off", "unverified", "busy", "pending", "approval", "standing", "recovery"].includes(
          scenario,
        )
      )
        expect(edges).toEqual([]);
      if (ingest) expect(rotationAtStop).toEqual(exits.map(() => "session-rotation.started"));
      if (scenario === "rotate") {
        // The same persisted user command can arrive again after reconnect.
        await dispatchUserTurn(harness, { id: "rotation", text: userInput, messageId: pendingId });
        await harness.drain();
        expect(await readRotation()).toEqual(edges);
      }
      if (scenario === "spawn-stop" || scenario === "spawn-hold") {
        expect(harness.startSession).toHaveBeenCalledTimes(1);
        expect(harness.sendTurn).not.toHaveBeenCalled();
        expect((await readThread(harness))?.session?.status).toBe(
          scenario === "spawn-stop" ? "stopped" : "error",
        );
        return;
      }
      if (scenario.startsWith("rollback-")) {
        expect(harness.sendTurn).not.toHaveBeenCalled();
        expect((await readThread(harness))?.session?.status).toBe(
          scenario === "rollback-stopped" ? "stopped" : "error",
        );
        const restored = Option.getOrThrow(
          await harness.runEffect(harness.sessionDirectory.getBinding(threadId)),
        );
        expect(restored.resumeCursor).toEqual(old.resumeCursor);
        // Whatever stopped the replacement must not get the original back.
        if (scenario === "rollback-stopped") expect(harness.startSession).toHaveBeenCalledTimes(1);
        expect(harness.stopSession).toHaveBeenCalledTimes(
          scenario === "rollback-cleanup-error" ? 2 : 1,
        );
        // Even a late ready notice must not let the unbound replacement take a turn.
        if (scenario === "rollback-invalid-resume")
          await harness.runEffect(
            harness.engine.dispatch({
              type: "thread.session.set",
              commandId: CommandId.make("late-ready"),
              threadId,
              session: {
                threadId,
                status: "ready",
                providerName: old.provider,
                providerInstanceId: instanceId,
                runtimeMode: old.runtimeMode,
                activeTurnId: null,
                lastError: null,
                updatedAt: now,
              },
              createdAt: now,
            }),
          );
        await dispatchUserTurn(harness, { id: "unsafe-retry", text: "retry" });
        await harness.drain();
        expect(harness.sendTurn).not.toHaveBeenCalled();
        return;
      }
      if (scenario === "recovery-registry-failed") {
        expect(harness.sendTurn).not.toHaveBeenCalled();
        expect((await readThread(harness))?.session?.status).toBe("error");
        return;
      }
      await sent.promise;
      const request = harness.sendTurn.mock.calls[0]?.[0] as { threadId: string; input: string };
      expect(request.threadId).toBe(threadId);
      expect(request.input).not.toContain("sentinel");
      if (ingest) {
        const starting = [{ pending_message_id: pendingId, turn_id: null, status: "starting" }];
        expect(exits.length).toBe(scenario === "binding-failed" ? 2 : 1);
        expect(duringStop).toHaveLength(scenario === "binding-failed" ? 0 : 1);
        for (const row of duringStop) expect(row).toEqual(starting);
        expect(await harness.runEffect(readAdoption)).toEqual(starting);
        expect(
          isDeliveryIdle(
            (await readThread(harness))?.session ?? null,
            { requestedAt: now },
            "2026-01-02T00:00:00.000Z",
          ),
        ).toBe(false);
        const turnId = asTurnId("rotation-turn");
        await harness.runEffect(
          harness.emitAndDrain({
            type: "turn.started",
            eventId: EventId.make("adoption"),
            provider: old.provider,
            threadId,
            turnId,
            createdAt: now,
            payload: {},
          }),
        );
        for (const exit of exits)
          await harness.runEffect(
            harness.emitAndDrain({ ...exit, eventId: EventId.make("late-" + exit.eventId) }),
          );
        expect(await harness.runEffect(readAdoption)).toEqual([
          { pending_message_id: pendingId, turn_id: turnId, status: "running" },
        ]);
        expect((await readThread(harness))?.session?.activeTurnId).toBe(turnId);
        expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        await harness.runEffect(
          harness.emitAndDrain({
            type: "session.exited",
            eventId: EventId.make("normal-stop"),
            provider: old.provider,
            threadId,
            createdAt: now,
            payload: { exitKind: "graceful" },
          }),
        );
        expect((await readThread(harness))?.session?.status).toBe("stopped");
      }
      if (scenario === "rotate" || scenario === "recovery" || scenario === "result")
        expect(request.input).toContain('"workerId":"worker"');
      expect(request.input.split(userInput)).toHaveLength(2);
      if (result) expect(request.input).toContain("Take no Status action");
      else expect(request.input.endsWith(userInput)).toBe(true);
      expect((await readThread(harness))?.messages.map((m) => m.text)).toContain(
        "old summary sentinel",
      );
      if (scenario === "spawn-revoke") expect(preparedTask).toBe(true);
      if (
        measure ||
        scenario === "rotate" ||
        scenario === "global" ||
        scenario === "standing" ||
        scenario === "spawn-revoke"
      ) {
        expect(harness.stopSession).toHaveBeenCalledTimes(1);
        expect(harness.startSession).toHaveBeenCalledTimes(1);
        expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
          threadId,
          runtimeMode: old.runtimeMode,
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: old.model },
          cwd: old.cwd,
        });
        expect(harness.startSession.mock.calls[0]?.[1]).not.toHaveProperty("resumeCursor");
        expect(request.input).toContain("<work_snapshot>");
        expect(request.input.split("<work_snapshot>")).toHaveLength(2);
        expect(request.input).not.toContain("<control_plane_project");
        const params = await harness.runEffect(
          buildTurnStartParams({
            threadId: "new",
            runtimeThreadId: threadId,
            runtimeMode: old.runtimeMode,
            prompt: request.input,
            interactionMode: "default",
          }),
        );
        expect(params.input).toEqual([{ type: "text", text: request.input }]);
        const context = Object.values(params.additionalContext ?? {})
          .map((entry) => entry.value)
          .join("\n");
        if (measure) {
          const runtime = readAssistantRuntime(threadId)!;
          expect(runtime.instructionsFile?.text).toBe(sharedRules);
          expect(runtime.instructionsFile?.nativeHarnesses).toContain("Codex");
          expect(context).not.toContain(sharedRules);
          expect(context).not.toContain("synthetic memory rule");
          const additional = Object.values(params.additionalContext ?? {}).map(
            (entry) => entry.value,
          );
          const developer = params.collaborationMode?.settings.developer_instructions ?? "";
          const firstInput = [...additional, developer, request.input].join("\n");
          for (const expected of [
            globalRules,
            ...Object.values(memories),
            "You coordinate this Control Plane Project.",
            userInput,
            "<work_snapshot>",
          ]) {
            expect(firstInput.split(expected), expected).toHaveLength(2);
          }
          const bytes = Buffer.byteLength;
          const memoryBytes = Object.values(memories).reduce(
            (sum, memory) => sum + bytes(memory),
            0,
          );
          const roleAndFraming = bytes(runtime.inline) - bytes(globalRules) - memoryBytes;
          const brief = request.input.slice(0, -userInput.length - 2);
          expect(brief.endsWith("</work_snapshot>\n")).toBe(true);
          expect(bytes(brief)).toBeLessThanOrEqual(2000);
          expect(roleAndFraming).toBeGreaterThan(0);
        } else expect(context.split("synthetic memory rule")).toHaveLength(2);
        expect(context).not.toContain("<work_snapshot>");
        expect(context).not.toContain("sentinel");
        expect(request.input).not.toContain("synthetic memory rule");
      } else if (scenario === "recovery" || scenario === "result") {
        expect(harness.stopSession).not.toHaveBeenCalled();
        expect(harness.startSession).not.toHaveBeenCalled();
        expect(request.input).toContain("<work_snapshot>");
      } else if (scenario === "event-registry-failed") {
        expect(request.input).toContain("Hold follow-through");
        expect(harness.stopSession).not.toHaveBeenCalled();
      } else if (scenario === "stop-failed") {
        expect(harness.startSession).not.toHaveBeenCalled();
        expect(harness.stopSession).toHaveBeenCalledTimes(1);
        expect(request.input).toBe(userInput);
      } else if (scenario === "rollback" || scenario === "binding-failed") {
        expect(harness.startSession).toHaveBeenCalledTimes(2);
        expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
          resumeCursor: old.resumeCursor,
        });
        expect(request.input).toBe(userInput);
      } else {
        expect(harness.stopSession).not.toHaveBeenCalled();
        expect(harness.startSession).not.toHaveBeenCalled();
        expect(request.input).toBe(userInput);
      }
    } finally {
      clearAssistantRuntime(threadId);
    }
  });

  it("launches the global Assistant on the one Claude account, even from a split choice", async () => {
    const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "claude-assistant-role-"));
    const harness = await createHarness({
      baseDir,
      planFolders: { old: NodePath.join(baseDir, "default"), next: NodePath.join(baseDir, "work") },
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet",
      },
    });
    NodeFS.mkdirSync(harness.stateDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(harness.stateDir, "environment-id"), "home");
    const store = new ClaudePlanChoiceStore(
      NodePath.join(harness.stateDir, "claude-plan-choices.sqlite"),
    );
    try {
      // A store from before the roles merged: Assistant on one plan, Projects on another.
      store.receive("home", "claudeAgent", "assistant", 3, "a".repeat(64), "old");
      store.receive("home", "claudeAgent", "projects", 1, "b".repeat(64), "next");
    } finally {
      store.close();
    }
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "project.meta.update",
        commandId: CommandId.make("mark-global"),
        projectId: asProjectId("project-1"),
        assistant: { coordinatorThreadId: ThreadId.make("thread-1"), scope: "global" },
      }),
    );
    const sent = Promise.withResolvers<void>();
    harness.sendTurn.mockImplementation(() =>
      Effect.sync(() => {
        sent.resolve();
        return { threadId: ThreadId.make("thread-1"), turnId: asTurnId("turn-1") };
      }),
    );
    await dispatchUserTurn(harness, { id: "assistant", text: "Hello Assistant" });
    await sent.promise;
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({ claudeAccountId: "next" });
  });

  it("keeps a live turn on its account and hands a failed native resume to the queued message", async () => {
    const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "claude-plan-reactor-"));
    const old = NodePath.join(baseDir, "old");
    const next = NodePath.join(baseDir, "next");
    NodeFS.mkdirSync(NodePath.join(old, "projects"), { recursive: true });
    NodeFS.mkdirSync(next);
    NodeFS.symlinkSync(NodePath.join(old, "projects"), NodePath.join(next, "projects"), "junction");
    let starts = 0;
    const harness = await createHarness({
      baseDir,
      planFolders: { old, next },
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet",
      },
      startSessionEffect: (session) =>
        ++starts === 2
          ? Effect.fail(
              new ProviderAdapterRequestError({
                provider: session.provider,
                method: "claude.account.resume",
                detail: "Synthetic resume refusal.",
              }),
            )
          : Effect.succeed(session),
    });
    NodeFS.mkdirSync(harness.stateDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(harness.stateDir, "environment-id"), "home");
    let sent = Promise.withResolvers<void>();
    harness.sendTurn.mockImplementation(() =>
      Effect.sync(() => {
        sent.resolve();
        return { threadId: ThreadId.make("thread-1"), turnId: asTurnId("turn-1") };
      }),
    );
    await dispatchUserTurn(harness, { id: "first", text: "Previous conversation" });
    await sent.promise;
    await harness.drain();
    sent = Promise.withResolvers<void>();
    expect(harness.sendTurn).toHaveBeenCalledTimes(1);
    const store = new ClaudePlanChoiceStore(
      NodePath.join(harness.stateDir, "claude-plan-choices.sqlite"),
    );
    try {
      store.set("home", "claudeAgent", 0, "next", "fake");
    } finally {
      store.close();
    }
    await dispatchUserTurn(harness, { id: "steer", text: "Steer the live turn" });
    await sent.promise;
    await harness.drain();
    sent = Promise.withResolvers<void>();
    expect(harness.startSession).toHaveBeenCalledTimes(1);
    expect(harness.stopSession).not.toHaveBeenCalled();
    const session = harness.runtimeSessions[0]!;
    await harness.runEffect(
      harness.sessionDirectory.upsert({
        threadId: session.threadId,
        provider: session.provider,
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        resumeCursor: session.resumeCursor,
      }),
    );
    harness.runtimeSessions.length = 0;
    await dispatchUserTurn(harness, { id: "queued", text: "Continue from the queue" });
    await sent.promise;
    await harness.drain();
    sent = Promise.withResolvers<void>();
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      claudeAccountId: "next",
      verifyClaudeResume: true,
    });
    expect(harness.startSession.mock.calls[2]?.[1]).toMatchObject({ claudeAccountId: "next" });
    expect(harness.sendTurn.mock.calls.at(-1)?.[0]).toMatchObject({
      input: expect.stringContaining("Previous conversation"),
    });
  });

  it("starts a moved Project thread fresh on the same provider and hands it its restored conversation", async () => {
    const harness = await createHarness();
    await dispatchUserTurn(harness, { id: "before-move", text: "Original coordinator history" });
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    const threadId = ThreadId.make("thread-1");
    await harness.runEffect(
      harness.sessionDirectory.upsert({
        threadId,
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        resumeCursor: { nativeThread: "stale-native-thread" },
      }),
    );
    await harness.runEffect(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO project_move_provider_restarts(thread_id,move_id) VALUES (${threadId},'synthetic-move')`;
      }),
    );
    await dispatchUserTurn(harness, { id: "after-move", text: "Continue on this machine" });
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.stopSession).toHaveBeenCalledTimes(1);
    expect(harness.startSession).toHaveBeenCalledTimes(2);
    expect(harness.startSession.mock.calls[1]?.[1]).not.toHaveProperty("resumeCursor");
    const body = (harness.sendTurn.mock.calls[1]?.[0] as { input?: string } | undefined)?.input;
    expect(body).toContain("USER:\nOriginal coordinator history");
    expect(body).toContain("Continue on this machine");
    await waitFor(
      async () =>
        ((await readBindingPayload(harness)) as { pendingProviderHandoff?: unknown })
          ?.pendingProviderHandoff === null,
    );
  });

  it("hands a started thread to another provider with the conversation so far", async () => {
    const harness = await createHarness();

    await dispatchUserTurn(harness, { id: "switch-1", text: "first" });
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await dispatchUserTurn(harness, {
      id: "switch-2",
      text: "second",
      modelSelection: claudeSelection,
    });
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);

    expect(harness.stopSession).toHaveBeenCalledTimes(1);
    expect(harness.startSession).toHaveBeenCalledTimes(2);
    const handoffStart = harness.startSession.mock.calls[1]?.[1];
    expect(handoffStart).toMatchObject({
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    });
    expect(handoffStart).not.toHaveProperty("resumeCursor");
    const input = (harness.sendTurn.mock.calls[1]?.[0] as { input?: string }).input ?? "";
    expect(input).toContain("You are taking over this conversation from Codex.");
    expect(input).toContain("USER:\nfirst");
    expect(input.endsWith("</previous_conversation>\n\nsecond")).toBe(true);

    const thread = await readThread(harness);
    expect(thread?.session?.providerInstanceId).toBe(ProviderInstanceId.make("claudeAgent"));
    expect(
      thread?.activities.find((activity) => activity.kind === "provider.switched"),
    ).toMatchObject({
      summary: "Switched from Codex to Claude",
      payload: {
        fromProviderInstanceId: "codex",
        toProviderInstanceId: "claudeAgent",
        turnCount: 0,
      },
    });
    await waitFor(async () => {
      const payload = await readBindingPayload(harness);
      return (payload as { pendingProviderHandoff?: unknown })?.pendingProviderHandoff === null;
    });
  });

  it("hands a thread to another provider after its session stopped", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-stopped-provider-switch"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "stopped",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    await dispatchUserTurn(harness, {
      id: "stopped-switch",
      text: "continue with claude",
      modelSelection: claudeSelection,
    });
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    expect(harness.stopSession).not.toHaveBeenCalled();
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    });
    expect(harness.startSession.mock.calls[0]?.[1]).not.toHaveProperty("resumeCursor");
    // Nothing came before this message, so it goes to Claude unchanged.
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({ input: "continue with claude" });
    const thread = await readThread(harness);
    expect(thread?.activities.map((activity) => activity.kind)).toContain("provider.switched");
  });

  it("keeps the handoff owed until a turn carrying it is sent", async () => {
    const harness = await createHarness();

    await dispatchUserTurn(harness, { id: "retry-1", text: "first" });
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    harness.sendTurn.mockImplementationOnce(
      () =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: "claudeAgent",
            method: "turn/start",
            detail: "Claude is over its usage limit.",
          }),
        ) as never,
    );
    await dispatchUserTurn(harness, {
      id: "retry-2",
      text: "second",
      modelSelection: claudeSelection,
    });
    await waitFor(async () =>
      Boolean(
        (await readThread(harness))?.activities.some(
          (activity) => activity.kind === "provider.turn.start.failed",
        ),
      ),
    );
    expect(await readBindingPayload(harness)).toMatchObject({
      pendingProviderHandoff: { fromLabel: "Codex" },
    });

    await dispatchUserTurn(harness, {
      id: "retry-3",
      text: "third",
      modelSelection: claudeSelection,
    });
    await waitFor(() => harness.sendTurn.mock.calls.length === 3);

    expect(harness.startSession).toHaveBeenCalledTimes(2);
    const input = (harness.sendTurn.mock.calls[2]?.[0] as { input?: string }).input ?? "";
    expect(input).toContain("USER:\nfirst");
    expect(input).toContain("USER:\nsecond");
    expect(input.endsWith("\n\nthird")).toBe(true);
    await waitFor(async () => {
      const payload = await readBindingPayload(harness);
      return (payload as { pendingProviderHandoff?: unknown })?.pendingProviderHandoff === null;
    });
  });

  it("builds provider handoff transcript from projection_thread_messages when event log was retention-pruned", async () => {
    const harness = await createHarness();

    await dispatchUserTurn(harness, { id: "pruned-1", text: "first message before prune" });
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    // Simulate retention pruning the earlier message event and advancing pruned_through_sequence
    // while keeping projection_thread_messages intact, including a second same-timestamp assistant reply
    await harness.runEffect(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO projection_thread_messages (
            message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at
          )
          VALUES (
            'msg-pre-horizon-assistant', 'thread-1', 'turn-pre-1', 'assistant',
            'assistant reply before prune', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
          )
        `;
        yield* sql`
          DELETE FROM orchestration_events
          WHERE stream_id = 'thread-1' AND event_type = 'thread.message-sent'
        `;
        yield* sql`
          UPDATE orchestration_retention_state
          SET pruned_through_sequence = 100
          WHERE id = 1
        `;
      }),
    );

    await dispatchUserTurn(harness, {
      id: "pruned-2",
      text: "second turn on claude",
      modelSelection: claudeSelection,
    });
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);

    const input =
      (harness.sendTurn.mock.calls[1]?.[0] as { input?: string } | undefined)?.input ?? "";
    expect(input).toContain("You are taking over this conversation from Codex.");
    expect(input).toContain("first message before prune");
    expect(input).toContain("assistant reply before prune");
    expect(input.endsWith("</previous_conversation>\n\nsecond turn on claude")).toBe(true);
  });

  it("refuses to switch providers while a turn is running", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await dispatchUserTurn(harness, { id: "running-1", text: "first" });
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-running-provider-switch"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("turn-running"),
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    await dispatchUserTurn(harness, {
      id: "running-2",
      text: "second",
      modelSelection: claudeSelection,
    });
    await waitFor(async () =>
      Boolean(
        (await readThread(harness))?.activities.some(
          (activity) => activity.kind === "provider.turn.start.failed",
        ),
      ),
    );

    expect(harness.startSession).toHaveBeenCalledTimes(1);
    expect(harness.stopSession).not.toHaveBeenCalled();
    const thread = await readThread(harness);
    expect(thread?.session?.status).toBe("running");
    expect(
      thread?.activities.find((activity) => activity.kind === "provider.turn.start.failed"),
    ).toMatchObject({
      summary: "Provider switch failed",
      payload: {
        detail: "Wait for Codex to finish its turn, or stop it, before switching to Claude.",
      },
    });
  });

  it("reacts to thread.turn.interrupt-requested by calling provider interrupt", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("turn-1"),
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("cmd-turn-interrupt"),
        threadId: ThreadId.make("thread-1"),
        turnId: asTurnId("turn-1"),
        createdAt: now,
      }),
    );

    await waitFor(() => harness.interruptTurn.mock.calls.length === 1);
    expect(harness.interruptTurn.mock.calls[0]?.[0]).toEqual({
      threadId: "thread-1",
    });
  });

  effectIt.effect(
    "stops a running session and records the failure when provider interrupt fails",
    () =>
      Effect.gen(function* () {
        const harness = yield* Effect.promise(() =>
          createHarness({
            interruptTurnEffect: () =>
              Effect.fail(
                new ProviderAdapterRequestError({
                  provider: "codex",
                  method: "thread.interrupt",
                  detail: "provider session disappeared",
                }),
              ),
            stopSessionEffect: () =>
              Effect.fail(
                new ProviderAdapterRequestError({
                  provider: "codex",
                  method: "session.stop",
                  detail: "provider process already exited",
                }),
              ),
          }),
        );
        const now = "2026-01-01T00:00:00.000Z";

        yield* harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-session-set-interrupt-failure"),
          threadId: ThreadId.make("thread-1"),
          session: {
            threadId: ThreadId.make("thread-1"),
            status: "running",
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId: asTurnId("turn-1"),
            lastError: null,
            updatedAt: now,
          },
          createdAt: now,
        });

        yield* harness.engine.dispatch({
          type: "thread.turn.interrupt",
          commandId: CommandId.make("cmd-turn-interrupt-provider-failure"),
          threadId: ThreadId.make("thread-1"),
          turnId: asTurnId("turn-1"),
          createdAt: now,
        });

        yield* Effect.promise(() =>
          waitFor(async () => {
            const thread = (await harness.readModel()).threads.find(
              (entry) => entry.id === ThreadId.make("thread-1"),
            );
            return thread?.session?.status === "stopped";
          }),
        );

        const thread = (yield* Effect.promise(() => harness.readModel())).threads.find(
          (entry) => entry.id === ThreadId.make("thread-1"),
        );
        expect(thread?.session).toMatchObject({
          status: "stopped",
          activeTurnId: null,
          lastError: "provider session disappeared",
        });
        expect(
          thread?.activities.find((activity) => activity.kind === "provider.turn.interrupt.failed"),
        ).toMatchObject({
          summary: "Provider turn interrupt failed",
          payload: { detail: "provider session disappeared" },
        });
        expect(harness.stopSession).toHaveBeenCalledWith({ threadId: ThreadId.make("thread-1") });
      }),
  );

  effectIt.effect("stops a starting session without a bound turn when interrupt fails", () =>
    Effect.gen(function* () {
      const harness = yield* Effect.promise(() =>
        createHarness({
          interruptTurnEffect: () =>
            Effect.fail(
              new ProviderAdapterRequestError({
                provider: "codex",
                method: "thread.interrupt",
                detail: "provider session disappeared",
              }),
            ),
        }),
      );
      const now = "2026-01-01T00:00:00.000Z";

      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-interrupt-starting"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "starting",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      });

      yield* harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("cmd-turn-interrupt-starting-provider-failure"),
        threadId: ThreadId.make("thread-1"),
        createdAt: now,
      });

      yield* Effect.promise(() => harness.drain());

      const thread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === ThreadId.make("thread-1"),
      );
      expect(thread?.session).toMatchObject({
        status: "stopped",
        activeTurnId: null,
        lastError: "provider session disappeared",
      });
      expect(harness.stopSession).toHaveBeenCalledWith({ threadId: ThreadId.make("thread-1") });
      expect(
        thread?.activities.find((activity) => activity.kind === "provider.turn.interrupt.failed"),
      ).toMatchObject({ payload: { detail: "provider session disappeared" } });
    }),
  );

  effectIt.effect("does not overwrite a session that became ready while an interrupt failed", () =>
    Effect.gen(function* () {
      const harness = yield* Effect.promise(() => createHarness());
      const now = "2026-01-01T00:00:00.000Z";
      const completedAt = "2026-01-01T00:00:01.000Z";

      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-interrupt-race"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("turn-1"),
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      });

      harness.interruptTurn.mockImplementation(() =>
        harness.engine
          .dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("cmd-session-set-natural-completion"),
            threadId: ThreadId.make("thread-1"),
            session: {
              threadId: ThreadId.make("thread-1"),
              status: "ready",
              providerName: "codex",
              runtimeMode: "approval-required",
              activeTurnId: null,
              lastError: null,
              updatedAt: completedAt,
            },
            createdAt: completedAt,
          })
          .pipe(
            Effect.catchCause((cause) => Effect.die(cause)),
            Effect.andThen(
              Effect.fail(
                new ProviderAdapterRequestError({
                  provider: "codex",
                  method: "thread.interrupt",
                  detail: "provider session disappeared",
                }),
              ),
            ),
          ),
      );

      yield* harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("cmd-turn-interrupt-race"),
        threadId: ThreadId.make("thread-1"),
        turnId: asTurnId("turn-1"),
        createdAt: now,
      });

      yield* Effect.promise(() => harness.drain());

      const thread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === ThreadId.make("thread-1"),
      );
      expect(thread?.session).toMatchObject({
        status: "ready",
        activeTurnId: null,
        lastError: null,
        updatedAt: completedAt,
      });
      expect(harness.stopSession).not.toHaveBeenCalled();
      expect(
        thread?.activities.some((activity) => activity.kind === "provider.turn.interrupt.failed"),
      ).toBe(false);
    }),
  );

  it("starts a fresh session when only projected session state exists", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-stale"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-stale"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-stale"),
          role: "user",
          text: "resume codex",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      },
      runtimeMode: "approval-required",
    });
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
    });
  });

  it("rejects active runtime sessions that are missing provider instance ids", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-missing-instance"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    harness.runtimeSessions.push({
      provider: ProviderDriverKind.make("codex"),
      status: "ready",
      runtimeMode: "approval-required",
      threadId: ThreadId.make("thread-1"),
      cwd: "/tmp/provider-project",
      resumeCursor: { opaque: "resume-without-instance" },
      createdAt: now,
      updatedAt: now,
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-missing-instance"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-missing-instance"),
          role: "user",
          text: "resume codex",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      return (
        thread?.activities.some((activity) => activity.kind === "provider.turn.start.failed") ??
        false
      );
    });

    expect(harness.startSession.mock.calls.length).toBe(0);
    expect(harness.sendTurn.mock.calls.length).toBe(0);
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(
      thread?.activities.find((activity) => activity.kind === "provider.turn.start.failed"),
    ).toMatchObject({
      payload: {
        detail: expect.stringContaining("without a provider instance id"),
      },
    });
  });

  it("forwards approval responses without reading unrelated message bodies", async () => {
    const harness = await createHarness({ unreadableHistory: true });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-for-approval"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.approval.respond",
        commandId: CommandId.make("cmd-approval-respond"),
        threadId: ThreadId.make("thread-1"),
        requestId: asApprovalRequestId("approval-request-1"),
        decision: "accept",
        createdAt: now,
      }),
    );

    await harness.drain();
    expect(harness.respondToRequest.mock.calls[0]?.[0]).toEqual({
      threadId: "thread-1",
      requestId: "approval-request-1",
      decision: "accept",
    });
  });

  it("forwards user input answers without reading unrelated message bodies", async () => {
    const harness = await createHarness({ unreadableHistory: true });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-for-user-input"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.user-input.respond",
        commandId: CommandId.make("cmd-user-input-respond"),
        threadId: ThreadId.make("thread-1"),
        requestId: asApprovalRequestId("user-input-request-1"),
        answers: {
          sandbox_mode: "workspace-write",
        },
        createdAt: now,
      }),
    );

    await harness.drain();
    expect(harness.respondToUserInput.mock.calls[0]?.[0]).toEqual({
      threadId: "thread-1",
      requestId: "user-input-request-1",
      answers: {
        sandbox_mode: "workspace-write",
      },
    });
  });

  it("normalizes stale Codex approval callbacks without faking approval resolution", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    harness.respondToRequest.mockImplementation(() =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: ProviderDriverKind.make("codex"),
          method: "item/requestApproval/decision",
          detail: "Unknown pending Codex approval request: approval-request-1",
        }),
      ),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-for-approval-error"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("cmd-approval-requested"),
        threadId: ThreadId.make("thread-1"),
        activity: {
          id: EventId.make("activity-approval-requested"),
          tone: "approval",
          kind: "approval.requested",
          summary: "Command approval requested",
          payload: {
            requestId: "approval-request-1",
            requestKind: "command",
          },
          turnId: null,
          createdAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.approval.respond",
        commandId: CommandId.make("cmd-approval-respond-stale"),
        threadId: ThreadId.make("thread-1"),
        requestId: asApprovalRequestId("approval-request-1"),
        decision: "acceptForSession",
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      if (!thread) return false;
      return thread.activities.some(
        (activity) => activity.kind === "provider.approval.respond.failed",
      );
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread).toBeDefined();

    const failureActivity = thread?.activities.find(
      (activity) => activity.kind === "provider.approval.respond.failed",
    );
    expect(failureActivity).toBeDefined();
    expect(failureActivity?.payload).toMatchObject({
      requestId: "approval-request-1",
      detail: expect.stringContaining("Stale pending approval request: approval-request-1"),
    });

    const resolvedActivity = thread?.activities.find(
      (activity) =>
        activity.kind === "approval.resolved" &&
        typeof activity.payload === "object" &&
        activity.payload !== null &&
        (activity.payload as Record<string, unknown>).requestId === "approval-request-1",
    );
    expect(resolvedActivity).toBeUndefined();
  });

  it("surfaces non-resumable provider user-input callbacks as stale failures", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    harness.respondToUserInput.mockImplementation(() =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: ProviderDriverKind.make("claudeAgent"),
          method: "item/tool/respondToUserInput",
          detail: "Unknown pending Codex user input request: user-input-request-1",
        }),
      ),
    );

    await Effect.runPromise(
      harness.engine
        .dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-session-set-for-user-input-error"),
          threadId: ThreadId.make("thread-1"),
          session: {
            threadId: ThreadId.make("thread-1"),
            status: "running",
            providerName: "claudeAgent",
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
          createdAt: now,
        })
        .pipe(
          Effect.andThen(
            harness.engine.dispatch({
              type: "thread.activity.append",
              commandId: CommandId.make("cmd-user-input-requested"),
              threadId: ThreadId.make("thread-1"),
              activity: {
                id: EventId.make("activity-user-input-requested"),
                tone: "info",
                kind: "user-input.requested",
                summary: "User input requested",
                payload: {
                  requestId: "user-input-request-1",
                  questions: [
                    {
                      id: "sandbox_mode",
                      header: "Sandbox",
                      question: "Which mode should be used?",
                      options: [
                        {
                          label: "workspace-write",
                          description: "Allow workspace writes only",
                        },
                      ],
                    },
                  ],
                },
                turnId: null,
                createdAt: now,
              },
              createdAt: now,
            }),
          ),
          Effect.andThen(
            harness.engine.dispatch({
              type: "thread.user-input.respond",
              commandId: CommandId.make("cmd-user-input-respond-stale"),
              threadId: ThreadId.make("thread-1"),
              requestId: asApprovalRequestId("user-input-request-1"),
              answers: {
                sandbox_mode: "workspace-write",
              },
              createdAt: now,
            }),
          ),
        ),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      if (!thread) return false;
      return thread.activities.some(
        (activity) => activity.kind === "provider.user-input.respond.failed",
      );
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread).toBeDefined();

    const failureActivity = thread?.activities.find(
      (activity) => activity.kind === "provider.user-input.respond.failed",
    );
    expect(failureActivity).toBeDefined();
    expect(failureActivity?.payload).toMatchObject({
      requestId: "user-input-request-1",
      detail: expect.stringContaining("Stale pending user-input request: user-input-request-1"),
    });

    const resolvedActivity = thread?.activities.find(
      (activity) =>
        activity.kind === "user-input.resolved" &&
        typeof activity.payload === "object" &&
        activity.payload !== null &&
        (activity.payload as Record<string, unknown>).requestId === "user-input-request-1",
    );
    expect(resolvedActivity).toBeUndefined();
  });

  effectIt.effect("stops a provider session without reading unrelated message bodies", () =>
    Effect.gen(function* () {
      const harness = yield* Effect.promise(() => createHarness({ unreadableHistory: true }));
      const now = "2026-01-01T00:00:00.000Z";

      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-for-stop"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex_work"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      });

      yield* harness.engine.dispatch({
        type: "thread.session.stop",
        commandId: CommandId.make("cmd-session-stop"),
        threadId: ThreadId.make("thread-1"),
        createdAt: now,
      });

      yield* Effect.promise(() => harness.drain());
      expect(harness.stopSession).toHaveBeenCalledWith({ threadId: ThreadId.make("thread-1") });
      const thread = yield* harness.snapshotQuery
        .getThreadShellById(ThreadId.make("thread-1"))
        .pipe(Effect.map(Option.getOrThrow));
      expect(thread.session).not.toBeNull();
      expect(thread.session?.status).toBe("stopped");
      expect(thread.session?.threadId).toBe("thread-1");
      expect(thread.session?.providerInstanceId).toBe(ProviderInstanceId.make("codex_work"));
      expect(thread.session?.activeTurnId).toBeNull();
    }),
  );

  effectIt.effect("stops a ready provider session after automatic settlement", () =>
    Effect.gen(function* () {
      const sessionStopped = yield* Deferred.make<void>();
      const harness = yield* Effect.promise(() =>
        createHarness({
          stopSessionEffect: () => Deferred.succeed(sessionStopped, undefined).pipe(Effect.asVoid),
        }),
      );
      const now = "2026-01-01T00:00:00.000Z";

      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-for-auto-settle"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex_work"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      });
      const beforeSettlement = yield* Effect.promise(() => harness.readModel());

      yield* harness.engine.dispatch({
        type: "thread.auto-settle",
        commandId: CommandId.make("cmd-auto-settle-with-session"),
        threadId: ThreadId.make("thread-1"),
        snapshotSequence: beforeSettlement.snapshotSequence,
        settledAt: now,
      });

      yield* Deferred.await(sessionStopped);
      yield* Effect.promise(() => harness.drain());
      const readModel = yield* Effect.promise(() => harness.readModel());
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      expect(thread?.settledOverride).toBe("settled");
      expect(thread?.session?.status).toBe("stopped");
      expect(thread?.session?.providerInstanceId).toBe(ProviderInstanceId.make("codex_work"));
    }),
  );

  effectIt.effect(
    "delivers linked manager RPC replies once on their respective provider paths",
    () =>
      Effect.gen(function* () {
        const { dispatchLinked } = yield* Effect.promise(
          () => import("../../linkedManagerRpc.testHelper.ts"),
        );
        const createdAt = "2026-01-01T00:00:00.000Z";
        const placement = makeRecord({
          threadId: "thread-1",
          peerProjectId: "project-1",
          homeProjectId: "home",
          manager: true,
          createdAt,
        });
        const harness = yield* Effect.promise(() =>
          createHarness({
            placements: Effect.succeed([placement]),
            initialTitle: "manager: Export",
          }),
        );
        const threadId = ThreadId.make(placement.threadId);
        yield* harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("manager-session"),
          threadId,
          createdAt,
          session: {
            threadId,
            status: "running",
            providerName: "codex",
            runtimeMode: placement.runtimeMode,
            activeTurnId: null,
            lastError: null,
            updatedAt: createdAt,
          },
        });
        for (const mode of ["provider", "message"] as const) {
          const requestId = asApprovalRequestId("format-" + mode);
          const answers = { format: mode === "provider" ? "zip" : "tar" };
          yield* harness.engine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make("ask-" + mode),
            threadId,
            createdAt,
            activity: {
              id: EventId.make("question-" + mode),
              tone: "info",
              kind: "user-input.requested",
              summary: "Choose format",
              createdAt,
              turnId: null,
              payload: {
                requestId,
                ...(mode === "message" ? { responseMode: "message" } : {}),
                questions: [
                  {
                    id: "format",
                    header: "Format",
                    question: "Which archive?",
                    options: [
                      { label: "zip", description: "Portable" },
                      { label: "tar", description: "Keep permissions" },
                    ],
                  },
                ],
              },
            },
          });
          const receipt = yield* dispatchLinked(harness.engine, {
            type: "thread.user-input.respond",
            commandId: CommandId.make("reply-" + mode),
            threadId,
            requestId,
            answers,
            createdAt,
          });
          expect(receipt).toMatchObject({
            _tag: "Exit",
            requestId: "1",
            exit: { _tag: "Success", value: { sequence: expect.any(Number) } },
          });
          yield* Effect.promise(() => harness.drain());
          expect(harness.respondToUserInput.mock.calls).toEqual([
            [{ threadId, requestId: "format-provider", answers: { format: "zip" } }],
          ]);
          expect(harness.sendTurn).toHaveBeenCalledTimes(mode === "message" ? 1 : 0);
        }
        expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
          threadId,
          input: "Which archive?\ntar",
        });
      }),
  );
});
