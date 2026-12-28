import { HostProcessArchitecture, HostProcessPlatform } from "@cp/shared/hostProcess";
import {
  isLinkTokenScopes,
  linkSubjectHolder,
  LINK_HOLDER_ID_PATTERN,
} from "../agentMachines/linkToken.ts";
import { Reach } from "../reach/Reach.ts";
import { linkedCreationTime } from "./linkedCreation.ts";
import { AGENT_FIRST_MESSAGE_PREFIX, CUT_OFF_BY_RESTART } from "./agentProtocol.ts";
import { AgentAdmission, inspectAdmission } from "../agentMachines/admission.ts";
import {
  LOOKS_UP_START_HEADER,
  type AgentWorkloadEstimate,
  type RemoteManagerIdentity,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  EnvironmentTurnRefusedError,
  EnvironmentCapacityDeferredError,
  ProviderInstanceId,
  isGuardedHandoffCommand,
  type ClientOrchestrationCommand,
  type OrchestrationCommand,
  type ThreadId,
  MAX_PEER_MESSAGES,
} from "@cp/contracts";
import * as DateTime from "effect/DateTime";
import * as FileSystem from "effect/FileSystem";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as HttpEffect from "effect/unstable/http/HttpEffect";
import * as HttpServerResponse from "effect/unstable/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { OrchestrationCommandReceiptRepository } from "../persistence/Services/OrchestrationCommandReceipts.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { isPeerDelivery } from "./agentPeers.ts";
import { isOrchestrationCommandRejection } from "./Errors.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { workspaceFingerprint } from "../agentMachines/workspaceFingerprint.ts";
import { cleanWorkspace } from "../agentMachines/workspaceResume.ts";
import { resolveAgentModel } from "../mcp/toolkits/agents/agentScope.ts";
import { isThreadBusy } from "../agentMachines/remoteAgentState.ts";
import { threadHasQueuedTurnStart } from "./ThreadSettlementPolicy.ts";
import { ProjectionTurnRepository } from "../persistence/Services/ProjectionTurns.ts";
import { ProjectionTurnRepositoryLive } from "../persistence/Layers/ProjectionTurns.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { makeProjectReadiness } from "../agentMachines/projectReadiness.ts";
import { projectThreadDetailSnapshot } from "./ActivityPayloadProjection.ts";
import { cleanupFailedUploadedAttachments, normalizeDispatchCommand } from "./Normalizer.ts";
import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  failEnvironmentInvalidRequest,
  failEnvironmentNotFound,
  requireEnvironmentScope,
} from "../auth/http.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";
import { cutOffTurns, lastResumeAttempt } from "./projectQuestions.ts";
import { markAnswered, mayBeReportedByHome } from "./waitingStarts.ts";

function withHttpAgentMessageSource(command: OrchestrationCommand): OrchestrationCommand {
  if (command.type !== "thread.turn.start" || command.message.source !== undefined) {
    return command;
  }
  return {
    ...command,
    message: {
      ...command.message,
      source: { kind: "agent" },
    },
  };
}

export const orchestrationHttpApiLayer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "orchestration",
  Effect.fnUntraced(function* (handlers) {
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
    const orchestrationEngine = yield* OrchestrationEngineService;
    const projectCloneTracker = yield* ProjectCloneTracker.ProjectCloneTracker;

    const projectReadiness = yield* makeProjectReadiness;
    const inspect = yield* inspectAdmission;
    const admission = Option.getOrNull(yield* Effect.serviceOption(AgentAdmission));
    const admittedLaunches = yield* Semaphore.make(1);
    const reach = yield* Reach;
    const sql = yield* SqlClient.SqlClient;
    // The routes are built before the server resumes the turns a restart cut off.
    const earlierAttempts = yield* lastResumeAttempt(sql).pipe(Effect.orDie);
    /** Only a linked home reads these. Everything else sees the turns as they are stored. */
    const cutOffFor = (
      principal: EnvironmentAuthenticatedPrincipal["Service"],
      reason: Parameters<typeof failEnvironmentInternal>[0],
      threadId?: ThreadId,
    ) =>
      principal.method === "bearer-access-token" && isLinkTokenScopes([...principal.scopes])
        ? cutOffTurns(sql, earlierAttempts, threadId).pipe(
            Effect.catch((cause) => failEnvironmentInternal(reason, cause)),
          )
        : Effect.succeed([]);
    const providers = yield* ProviderRegistry;
    const turns = yield* ProjectionTurnRepository;
    const receipts = yield* OrchestrationCommandReceiptRepository;
    const git = yield* GitVcsDriver;
    const fs = yield* FileSystem.FileSystem;
    // Effect exposes the class name HttpApiEndpoint at runtime. Bind each guard
    // to its registered route explicitly.
    const dispatch = Effect.fn("environment.orchestration.dispatch")(function* (
      endpoint: string,
      payload: ClientOrchestrationCommand,
      estimate?: AgentWorkloadEstimate,
      remoteManager?: RemoteManagerIdentity,
      launchMeasured?: true,
      looksUp?: string,
    ) {
      yield* annotateEnvironmentRequest(endpoint);
      const principal = yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
      if (payload.type === "thread.turn.start" && payload.managerPhaseApproval !== undefined)
        return yield* failEnvironmentInvalidRequest("invalid_command");
      if (
        remoteManager &&
        (endpoint !== "remoteManagerCreate" ||
          payload.type !== "thread.create" ||
          principal.method !== "bearer-access-token" ||
          !isLinkTokenScopes([...principal.scopes]) ||
          linkSubjectHolder(principal.subject) !== remoteManager.machineId)
      )
        return yield* failEnvironmentInvalidRequest("invalid_command");
      if (
        (endpoint === "agentStart" ||
          endpoint === "estimatedAgentStart" ||
          endpoint === "admittedAgentLaunchTurn") &&
        (payload.type !== "thread.turn.start" ||
          !payload.message.messageId.startsWith(AGENT_FIRST_MESSAGE_PREFIX))
      )
        return yield* failEnvironmentInvalidRequest("invalid_command");
      if (
        endpoint === "agentLifecycle" &&
        (!("agentLifecycle" in payload) ||
          !payload.agentLifecycle ||
          payload.agentLifecycle.localCaller)
      )
        return yield* failEnvironmentInvalidRequest("invalid_command");
      if (endpoint === "handoffDispatch" && !isGuardedHandoffCommand(payload))
        return yield* failEnvironmentInvalidRequest("invalid_command");
      yield* ProjectCloneTracker.rejectCommandsDuringClone(projectCloneTracker, payload).pipe(
        Effect.catch((cause) => failEnvironmentInternal("orchestration_dispatch_failed", cause)),
      );
      const normalized = withHttpAgentMessageSource(
        yield* normalizeDispatchCommand(payload).pipe(
          Effect.catch(() => failEnvironmentInvalidRequest("invalid_command")),
        ),
      );
      const createdAt = linkedCreationTime(endpoint, principal, payload);
      const normalizedCommand =
        normalized.type === "thread.create" && createdAt !== undefined
          ? { ...normalized, createdAt }
          : normalized;
      const linked =
        principal.method === "bearer-access-token" && isLinkTokenScopes([...principal.scopes]);
      const unanswered =
        endpoint === "dispatch" &&
        linked &&
        looksUp !== "1" &&
        normalizedCommand.type === "thread.turn.start" &&
        mayBeReportedByHome(normalizedCommand.threadId, normalizedCommand.message.messageId)
          ? normalizedCommand
          : null;
      const holder =
        (endpoint === "agentStart" ||
          endpoint === "estimatedAgentStart" ||
          endpoint === "admittedAgentLaunchTurn") &&
        linked
          ? linkSubjectHolder(principal.subject)
          : null;
      const options =
        holder && LINK_HOLDER_ID_PATTERN.test(holder)
          ? {
              linkedStartHomeId: holder,
              ...(estimate ? { agentEstimate: estimate } : {}),
              ...(launchMeasured ? { launchMeasured } : {}),
            }
          : remoteManager
            ? { remoteManager }
            : estimate
              ? { agentEstimate: estimate }
              : unanswered
                ? { unansweredStart: true as const }
                : undefined;
      const result = yield* orchestrationEngine.dispatch(normalizedCommand, options).pipe(
        Effect.tapError(() => cleanupFailedUploadedAttachments(payload, normalizedCommand)),
        Effect.catch((cause) =>
          Effect.gen(function* () {
            if (
              normalizedCommand.type === "thread.turn.start" &&
              cause._tag === "AgentCapacityDeferred"
            ) {
              return yield* new EnvironmentCapacityDeferredError({
                commandId: normalizedCommand.commandId,
                threadId: normalizedCommand.threadId,
                detail: cause.detail,
              });
            }
            if (
              ((normalizedCommand.type === "thread.turn.start" &&
                // Any linked send: its home must know that a repeat cannot work.
                (isPeerDelivery(normalizedCommand.message.messageId) ||
                  normalizedCommand.message.messageId.startsWith("cp-remote-send:"))) ||
                (endpoint === "agentLifecycle" &&
                  "agentLifecycle" in normalizedCommand &&
                  normalizedCommand.agentLifecycle)) &&
              (isOrchestrationCommandRejection(cause) ||
                cause._tag === "OrchestrationCommandPreviouslyRejectedError")
            ) {
              const receipt = Option.getOrNull(
                yield* receipts
                  .getByCommandId({
                    commandId: normalizedCommand.commandId,
                  })
                  .pipe(Effect.orElseSucceed(() => Option.none())),
              );
              if (
                receipt?.status === "rejected" &&
                receipt.aggregateKind === "thread" &&
                receipt.aggregateId === normalizedCommand.threadId
              ) {
                return yield* new EnvironmentTurnRefusedError({
                  commandId: normalizedCommand.commandId,
                  threadId: normalizedCommand.threadId,
                  detail: receipt.error ?? "The destination refused this turn.",
                });
              }
            }
            return yield* failEnvironmentInternal("orchestration_dispatch_failed", cause);
          }),
        ),
      );
      yield* ProjectCloneTracker.discardCloneForDeletedProject(
        projectCloneTracker,
        normalizedCommand,
      );
      if (unanswered) {
        // Before the answer, so a start whose home got one always runs. If the home hung up
        // or this process dies earlier, the start stays unanswered.
        yield* markAnswered(sql, unanswered.threadId, unanswered.message.messageId).pipe(
          Effect.catch((cause) => failEnvironmentInternal("orchestration_dispatch_failed", cause)),
        );
      }
      return result;
    });
    return handlers
      .handle(
        "agentWorkspace",
        Effect.fn("environment.orchestration.agentWorkspace")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          const { projectId, threadId } = args.params;
          const project = Option.getOrUndefined(
            yield* projectionSnapshotQuery
              .getProjectShellById(projectId)
              .pipe(
                Effect.catch((cause) =>
                  failEnvironmentInternal("orchestration_snapshot_failed", cause),
                ),
              ),
          );
          const thread = Option.getOrUndefined(
            yield* projectionSnapshotQuery
              .getThreadShellById(threadId)
              .pipe(
                Effect.catch((cause) =>
                  failEnvironmentInternal("orchestration_snapshot_failed", cause),
                ),
              ),
          );
          if (
            !project ||
            !thread ||
            thread.projectId !== projectId ||
            project.assistant?.archivedAt != null ||
            // A settled thread stays answerable: a follow-up wakes it, and its
            // home may still hold it until this workspace is verified.
            thread.archivedAt !== null
          ) {
            return yield* failEnvironmentNotFound("thread_not_found");
          }
          const now = DateTime.formatIso(yield* DateTime.now);
          const pending = yield* turns
            .getPendingTurnStartByThreadId({ threadId })
            .pipe(
              Effect.catch((cause) =>
                failEnvironmentInternal("orchestration_snapshot_failed", cause),
              ),
            );
          const idle =
            Option.isNone(pending) &&
            !isThreadBusy(thread) &&
            thread.backgroundLiveness == null &&
            thread.latestTurn?.state !== "running" &&
            !threadHasQueuedTurnStart(thread, now);
          const root = yield* fs
            .realPath(thread.worktreePath ?? project.workspaceRoot)
            .pipe(Effect.orElseSucceed(() => null));
          if (!root) return { workspace: null, position: null, idle };
          const workspace = yield* Effect.gen(function* () {
            const result = yield* git.execute({
              operation: "agent.workspace",
              cwd: root,
              args: [
                "--no-optional-locks",
                "status",
                "--porcelain=v2",
                "--branch",
                "--untracked-files=normal",
                "--ignore-submodules=none",
              ],
              timeoutMs: 2000,
              maxOutputBytes: 4096,
            });
            const position = cleanWorkspace(root, result.stdout, true);
            if (!position || (thread.branch && thread.branch !== position.branch))
              return { workspace: null, position: null };
            return {
              workspace: result.stdoutTruncated ? null : cleanWorkspace(root, result.stdout),
              position,
            };
          }).pipe(Effect.orElseSucceed(() => ({ workspace: null, position: null })));
          return { ...workspace, root, idle };
        }),
      )
      .handle(
        "handoffWorkspace",
        Effect.fn("environment.orchestration.handoffWorkspace")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          const project = Option.getOrNull(
            yield* projectionSnapshotQuery
              .getProjectShellById(args.params.projectId)
              .pipe(
                Effect.catch((cause) =>
                  failEnvironmentInternal("orchestration_snapshot_failed", cause),
                ),
              ),
          );
          if (!project?.repositoryIdentity || project.assistant?.archivedAt != null)
            return yield* failEnvironmentNotFound("project_not_found");
          let directory = project.workspaceRoot;
          if (args.payload.threadId) {
            const thread = Option.getOrNull(
              yield* projectionSnapshotQuery
                .getThreadShellById(
                  args.payload.threadId,
                  args.payload.waitId
                    ? { projectId: project.id, waitId: args.payload.waitId }
                    : undefined,
                )
                .pipe(
                  Effect.catch((cause) =>
                    failEnvironmentInternal("orchestration_snapshot_failed", cause),
                  ),
                ),
            );
            if (!thread || thread.projectId !== project.id)
              return yield* failEnvironmentNotFound("thread_not_found");
            directory = thread.worktreePath ?? directory;
          }
          return yield* Effect.tryPromise(() =>
            workspaceFingerprint(directory, project.repositoryIdentity ?? undefined),
          ).pipe(
            Effect.map((proof) => ({
              ...proof,
              heldHandoff: true as const,
              reusableHandoff: true as const,
            })),
            Effect.catch((cause) =>
              failEnvironmentInternal("orchestration_snapshot_failed", cause),
            ),
          );
        }),
      )
      .handle(
        "handoffThread",
        Effect.fn("environment.orchestration.handoffThread")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          const detail = yield* projectionSnapshotQuery
            .getThreadDetailSnapshot(
              args.params.threadId,
              { turnLimit: 8 },
              { projectId: args.params.projectId, waitId: args.payload.waitId },
            )
            .pipe(
              Effect.catch((cause) =>
                failEnvironmentInternal("orchestration_thread_snapshot_failed", cause),
              ),
            );
          if (Option.isNone(detail)) return yield* failEnvironmentNotFound("thread_not_found");
          return projectThreadDetailSnapshot(detail.value, false);
        }),
      )
      .handle(
        "projectReadiness",
        Effect.fn("environment.orchestration.projectReadiness")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          const principal = yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          yield* HttpEffect.appendPreResponseHandler((_request, response) =>
            Effect.succeed(HttpServerResponse.setHeader(response, "cache-control", "no-store")),
          );
          const holder =
            principal.method === "bearer-access-token" && isLinkTokenScopes([...principal.scopes])
              ? linkSubjectHolder(principal.subject)
              : null;
          const project = yield* projectionSnapshotQuery
            .getProjectShellById(args.params.projectId)
            .pipe(
              Effect.catch((cause) =>
                failEnvironmentInternal("orchestration_snapshot_failed", cause),
              ),
            );
          if (Option.isNone(project)) return yield* failEnvironmentNotFound("project_not_found");
          const instances = yield* providers.getProviders;
          const { instanceId, model, estimate } = args.payload;
          const resolved =
            model &&
            resolveAgentModel({
              requested: model,
              base: { instanceId: ProviderInstanceId.make(instanceId), model },
              providers: instances,
            });
          const selection =
            resolved && resolved.kind === "resolved" ? resolved.modelSelection : undefined;
          const provider = instances.find(
            (entry) => entry.instanceId === (model ? selection?.instanceId : instanceId),
          );
          const readiness = yield* projectReadiness(project.value, provider);
          // A tagged incoming link identifies the home, but managers also need
          // a return route to it. Workers do not need this placement proof.
          const canReachHome =
            holder &&
            LINK_HOLDER_ID_PATTERN.test(holder) &&
            (yield* reach.machines).some((machine) => machine.id === holder);
          const result = {
            ...readiness,
            ...(canReachHome ? { boundHomeEnvironmentId: holder } : {}),
            ...(estimate ? { estimate } : {}),
            ...(selection && readiness.provider ? { modelSelection: selection } : {}),
          };
          // Model resolution follows placement. The turn checks capacity again at dispatch.
          if (args.payload.purpose === "model") return result;
          const capacity = yield* inspect(project.value.id);
          return "offer" in capacity
            ? {
                ...result,
                capacity: {
                  ...capacity.offer,
                  platform: yield* HostProcessPlatform,
                  architecture: yield* HostProcessArchitecture,
                },
              }
            : { ...result, capacityReason: capacity.reason };
        }),
      )
      .handle(
        "snapshot",
        Effect.fn("environment.orchestration.snapshot")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          // Serve the lightweight command read model (thread bodies empty)
          // instead of the fully hydrated snapshot. Hydrating every message
          // and activity payload in the database has OOM-killed servers, and
          // the route's only consumer (the project CLI) reads projects alone —
          // UI clients load the shell and per-thread snapshots instead.
          return yield* projectionSnapshotQuery
            .getCommandReadModel()
            .pipe(
              Effect.catch((cause) =>
                failEnvironmentInternal("orchestration_snapshot_failed", cause),
              ),
            );
        }),
      )
      .handle(
        "shellSnapshot",
        Effect.fn("environment.orchestration.shellSnapshot")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          const principal = yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          // A home ends a request on its turn's state, and one that a restart cut off can
          // look completed. A home sees it as running while this server still resumes it,
          // and as failed when nothing goes on with it. `threadSnapshot` has to agree.
          const cutOff = yield* cutOffFor(principal, "orchestration_snapshot_failed");
          return yield* projectionSnapshotQuery.getShellSnapshot().pipe(
            Effect.map((snapshot) => ({
              ...snapshot,
              threads: cutOff.length
                ? snapshot.threads.map((thread) => {
                    const turn = thread.latestTurn;
                    const cut = cutOff.find(
                      (item) => item.threadId === thread.id && item.turnId === turn?.turnId,
                    );
                    if (!turn || !cut) return thread;
                    if (cut.resumes)
                      return {
                        ...thread,
                        latestTurn: { ...turn, state: "running" as const, completedAt: null },
                      };
                    return {
                      ...thread,
                      latestTurn: { ...turn, state: "error" as const },
                      session: thread.session && {
                        ...thread.session,
                        lastError: CUT_OFF_BY_RESTART,
                      },
                    };
                  })
                : snapshot.threads,
              projectPeerMessageLimits: true,
              projectRequiredModel: true,
              projectPeerMessageMaxTotal: MAX_PEER_MESSAGES,
            })),
            Effect.catch((cause) =>
              failEnvironmentInternal("orchestration_snapshot_failed", cause),
            ),
          );
        }),
      )
      .handle(
        "threadSnapshot",
        Effect.fn("environment.orchestration.threadSnapshot")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          const principal = yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          const snapshot = yield* projectionSnapshotQuery
            .getThreadDetailSnapshot(
              args.params.threadId,
              args.payload.turnLimit === undefined
                ? undefined
                : {
                    turnLimit: args.payload.turnLimit,
                    ...(args.payload.decisionRequest
                      ? { decisionRequest: args.payload.decisionRequest }
                      : {}),
                    ...(args.payload.includeArchived === "true" ? { includeArchived: true } : {}),
                    ...(args.payload.agentTurns === "true" ? { agentTurns: true } : {}),
                    ...(args.payload.beforeCursor !== undefined
                      ? { beforeCursor: args.payload.beforeCursor }
                      : {}),
                  },
            )
            .pipe(
              Effect.catch((cause) =>
                failEnvironmentInternal("orchestration_thread_snapshot_failed", cause),
              ),
            );
          if (Option.isNone(snapshot)) {
            return yield* failEnvironmentNotFound("thread_not_found");
          }
          const detail = projectThreadDetailSnapshot(
            snapshot.value,
            args.payload.reasoningMessages === "true",
          );
          const cutOff = (yield* cutOffFor(
            principal,
            "orchestration_thread_snapshot_failed",
            args.params.threadId,
          )).filter((turn) => !turn.resumes);
          if (!cutOff.length) return detail;
          const failed = <T extends { readonly turnId: string }>(turn: T) =>
            cutOff.some((cut) => cut.turnId === turn.turnId)
              ? { ...turn, state: "error" as const }
              : turn;
          const { page, thread } = detail;
          return {
            ...detail,
            thread: { ...thread, latestTurn: thread.latestTurn && failed(thread.latestTurn) },
            ...(page?.agentTurns
              ? { page: { ...page, agentTurns: page.agentTurns.map(failed) } }
              : {}),
          };
        }),
      )
      .handle("remoteManagerCreate", (args) =>
        dispatch("remoteManagerCreate", args.payload.command, undefined, args.payload.manager),
      )
      .handle(
        "admittedAgentLaunch",
        Effect.fn("environment.orchestration.admittedAgentLaunch")(function* (args) {
          const { create, turn, estimate } = args.payload;
          const principal = yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          // Only a linked home's automatic agent create and its own first turn.
          if (
            create.type !== "thread.create" ||
            linkedCreationTime("admittedAgentLaunch", principal, create) === undefined ||
            turn.threadId !== create.threadId ||
            !turn.message.messageId.startsWith(AGENT_FIRST_MESSAGE_PREFIX)
          )
            return yield* failEnvironmentInvalidRequest("invalid_command");
          // One admitted launch at a time on this machine: the next one's check
          // reads after this one's create and first turn have committed.
          return yield* admittedLaunches.withPermits(1)(
            Effect.gen(function* () {
              const decided = Option.isSome(
                yield* receipts
                  .getByCommandId({ commandId: create.commandId })
                  .pipe(
                    Effect.catch((cause) =>
                      failEnvironmentInternal("orchestration_dispatch_failed", cause),
                    ),
                  ),
              );
              const existing = Option.isSome(
                yield* projectionSnapshotQuery
                  .getThreadShellById(create.threadId)
                  .pipe(
                    Effect.catch((cause) =>
                      failEnvironmentInternal("orchestration_snapshot_failed", cause),
                    ),
                  ),
              );
              // A retry of a create this machine already decided replays it, and
              // its first turn gets the ordinary independent check.
              if (decided || existing || !admission) {
                yield* dispatch("admittedAgentLaunch", create);
                return yield* dispatch("admittedAgentLaunchTurn", turn, estimate);
              }
              // The launch's one capacity reading. A refusal is before any side
              // effect, so the home may place the agent elsewhere.
              const decision = yield* admission.inspect(create.projectId);
              if ("reason" in decision)
                return yield* new EnvironmentCapacityDeferredError({
                  commandId: create.commandId,
                  threadId: create.threadId,
                  detail: decision.reason,
                });
              yield* dispatch("admittedAgentLaunch", create);
              return yield* dispatch("admittedAgentLaunchTurn", turn, estimate, undefined, true);
            }),
          );
        }),
      )
      .handle("estimatedAgentStart", (args) =>
        dispatch("estimatedAgentStart", args.payload.command, args.payload.estimate),
      )
      .handle("agentStart", (args) => dispatch("agentStart", args.payload))
      .handle("dispatch", (args) =>
        dispatch(
          "dispatch",
          args.payload,
          undefined,
          undefined,
          undefined,
          args.headers[LOOKS_UP_START_HEADER],
        ),
      )
      .handle("agentLifecycle", (args) => dispatch("agentLifecycle", args.payload))
      .handle("handoffDispatch", (args) => dispatch("handoffDispatch", args.payload));
  }),
).pipe(Layer.provide([ProjectionTurnRepositoryLive, OrchestrationCommandReceiptRepositoryLive]));
