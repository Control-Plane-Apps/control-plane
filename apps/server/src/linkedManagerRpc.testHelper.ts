import { ProjectFaviconResolver } from "./project/ProjectFaviconResolver.ts";
import { TraceDiagnostics } from "./diagnostics/TraceDiagnostics.ts";
import { ServerSecretStore } from "./auth/ServerSecretStore.ts";
import { AgentMachines } from "./agentMachines/AgentMachines.ts";
import * as AnalyticsService from "./telemetry/AnalyticsService.ts";
import { AssistantHome } from "./reach/AssistantHome.ts";
import { AssistantNeedsYou } from "./reach/AssistantNeedsYou.ts";
import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as CheckpointDiffQuery from "./checkpointing/CheckpointDiffQuery.ts";
import * as DeviceService from "./device/DeviceService.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as HostResources from "./resourceTelemetry/HostResources.ts";
import * as Keybindings from "./keybindings.ts";
import * as MemoryLedger from "./memory/MemoryLedger.ts";
import * as ModelManifest from "./provider/ModelManifest.ts";
import * as OrchestrationEngine from "./orchestration/Services/OrchestrationEngine.ts";
import * as PairingGrantStore from "./auth/PairingGrantStore.ts";
import * as PortScanner from "./preview/PortScanner.ts";
import * as PreviewAutomationBroker from "./mcp/PreviewAutomationBroker.ts";
import * as PreviewManager from "./preview/Manager.ts";
import * as SharedBrowser from "./preview/SharedBrowser.ts";
import * as ProcessDiagnostics from "./diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "./diagnostics/ProcessResourceMonitor.ts";
import * as ProjectCloneTracker from "./project/ProjectCloneTracker.ts";
import { ProjectCoordinatorMove } from "./reach/ProjectCoordinatorMove.ts";
import * as ProjectSetupScriptRunner from "./project/ProjectSetupScriptRunner.ts";
import * as ProjectionSnapshotQuery from "./orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderAuthService } from "./provider/Services/ProviderAuthService.ts";
import { ProviderInstanceRegistry } from "./provider/Services/ProviderInstanceRegistry.ts";
import * as ProviderMaintenance from "./provider/providerMaintenance.ts";
import * as ProviderRegistry from "./provider/Services/ProviderRegistry.ts";
import * as ProviderService from "./provider/Services/ProviderService.ts";
import * as ProviderSessionDirectory from "./provider/Services/ProviderSessionDirectory.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import * as PullRequestSyncReactor from "./orchestration/PullRequestSyncReactor.ts";
import * as RelayClient from "@cp/shared/relayClient";
import * as RemoteOpenTargets from "./environment/RemoteOpenTargets.ts";
import * as RepositoryIdentityResolver from "./project/RepositoryIdentityResolver.ts";
import * as ResourceTelemetry from "./resourceTelemetry/ResourceTelemetry.ts";
import * as ReviewService from "./review/ReviewService.ts";
import { ScheduleService } from "./schedules/ScheduleService.ts";
import * as ServerConfig from "./config.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as ServerSelfUpdate from "./cloud/selfUpdate.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import * as SourceControlRepositoryService from "./sourceControl/SourceControlRepositoryService.ts";
import { TaskSyncService } from "./taskSync/TaskSyncService.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import { ThreadDeletionReactor } from "./orchestration/Services/ThreadDeletionReactor.ts";
import * as UsageLimitSources from "./usage/UsageLimitSources.ts";
import * as UsageService from "./usage/UsageService.ts";
import * as VcsProvisioningService from "./vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import * as WorkspaceEntries from "./workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";
import * as WorktreeSetupTracker from "./project/WorktreeSetupTracker.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type ClientOrchestrationCommand,
  AuthSessionId,
  AuthOrchestrationOperateScope,
  ORCHESTRATION_WS_METHODS,
} from "@cp/contracts";
import { HostProcessEnvironment } from "@cp/shared/hostProcess";
import { Effect, Layer, Queue } from "effect";
import { HttpRouter, HttpServerRequest, HttpClient } from "effect/unstable/http";
import * as Socket from "effect/unstable/socket/Socket";
import { AntigravityInstallation } from "./provider/AntigravityInstallation.ts";
import { SqlitePersistenceMemory } from "./persistence/Layers/Sqlite.ts";
import { VcsProcess } from "./vcs/VcsProcess.ts";
import { websocketRpcRouteLayer } from "./ws.ts";

// Supply a synthetic linked session. The route still checks the RPC scope.
const dependencies = Layer.mergeAll(
  Layer.mock(EnvironmentAuth.EnvironmentAuth)({
    authenticateWebSocketUpgrade: () =>
      Effect.succeed({
        sessionId: AuthSessionId.make("peer-session"),
        subject: "agent-machine:home",
        method: "bearer-access-token",
        scopes: [AuthOrchestrationOperateScope],
      }),
  }),
  Layer.mock(SessionStore.SessionStore)({
    cookieName: "peer-session",
    legacyCookieName: undefined,
    recordClientConnection: () => Effect.void,
    holdDeviceSession: () => Effect.never,
    markConnected: () => Effect.void,
    markDisconnected: () => Effect.void,
  }),
  Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({ enqueueCommand: (command) => command }),
  Layer.mock(AnalyticsService.AnalyticsService)({ record: () => Effect.void }),
  Layer.succeed(HostProcessEnvironment, {}),
  ServerSettings.layerTest(),
  ServerConfig.layerTest(process.cwd(), { prefix: "manager-rpc-" }),
  SqlitePersistenceMemory,
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("Unexpected HTTP request")),
  ),
  Layer.mock(ServerSecretStore)({}),
  Layer.mock(TraceDiagnostics)({}),
  Layer.mock(ProjectFaviconResolver)({}),
  Layer.mock(AntigravityInstallation)({ managedDirectory: "/fixture/antigravity" }),
  Layer.mock(VcsProcess)({}),
  Layer.mock(ProjectionSnapshotQuery.ProjectionSnapshotQuery)({}),
  Layer.mock(ThreadDeletionReactor)({}),
  Layer.mock(CheckpointDiffQuery.CheckpointDiffQuery)({}),
  Layer.mock(Keybindings.Keybindings)({}),
  Layer.mock(UsageLimitSources.UsageLimitSources)({}),
  Layer.mock(ExternalLauncher.ExternalLauncher)({}),
  Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
  Layer.mock(GitWorkflowService.GitWorkflowService)({}),
  Layer.mock(ReviewService.ReviewService)({}),
  Layer.mock(VcsProvisioningService.VcsProvisioningService)({}),
  Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
  Layer.mock(TerminalManager.TerminalManager)({}),
  Layer.mock(PreviewManager.PreviewManager)({}),
  Layer.mock(DeviceService.DeviceService)({}),
  Layer.mock(PortScanner.PortDiscovery)({}),
  Layer.mock(ProviderRegistry.ProviderRegistry)({}),
  Layer.mock(ModelManifest.ModelManifest)({}),
  Layer.succeed(ProviderMaintenance.ProviderVersionCache, new Map()),
  Layer.mock(ProviderService.ProviderService)({}),
  Layer.mock(ProviderSessionDirectory.ProviderSessionDirectory)({}),
  Layer.mock(ProviderAuthService)({}),
  Layer.mock(ProviderInstanceRegistry)({}),
  Layer.mock(ServerSelfUpdate.ServerSelfUpdate)({}),
  Layer.mock(ServerLifecycleEvents.ServerLifecycleEvents)({}),
  Layer.mock(WorkspaceEntries.WorkspaceEntries)({}),
  Layer.mock(WorkspaceFileSystem.WorkspaceFileSystem)({}),
  Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
  Layer.mock(WorktreeSetupTracker.WorktreeSetupTracker)({}),
  Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
  Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
  Layer.mock(ScheduleService)({}),
  Layer.mock(TaskSyncService)({}),
  Layer.mock(ServerEnvironment.ServerEnvironment)({}),
  Layer.mock(BackgroundPolicy.BackgroundPolicy)({}),
  Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
  Layer.mock(PullRequestService.PullRequestService)({}),
  Layer.mock(PullRequestSyncReactor.PullRequestSyncReactor)({}),
  Layer.mock(PairingGrantStore.PairingGrantStore)({}),
  Layer.mock(ProcessDiagnostics.ProcessDiagnostics)({}),
  Layer.mock(AgentMachines)({}),
  Layer.mock(AssistantHome)({}),
  Layer.mock(ProjectCoordinatorMove)({}),
  Layer.mock(AssistantNeedsYou)({}),
  Layer.mock(MemoryLedger.MemoryLedger)({ root: "/fixture/memory" }),
  Layer.mock(HostResources.HostResources)({}),
  Layer.mock(ProcessResourceMonitor.ProcessResourceMonitor)({}),
  Layer.mock(ResourceTelemetry.ResourceTelemetry)({}),
  Layer.mock(UsageService.UsageService)({}),
  Layer.mock(RelayClient.RelayClient)({}),
  Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
  SharedBrowser.layerTest(),
  Layer.mock(WorkspacePaths.WorkspacePaths)({}),
);
export const dispatchLinked = (
  engine: OrchestrationEngine.OrchestrationEngineShape,
  payload: ClientOrchestrationCommand,
) =>
  dispatchLinkedFrame(
    engine,
    JSON.stringify({
      _tag: "Request",
      id: "1",
      tag: ORCHESTRATION_WS_METHODS.dispatchCommand,
      headers: [],
      payload,
    }),
  ).pipe(Effect.map((frame) => JSON.parse(frame) as unknown));

export const dispatchLinkedFrame = (
  engine: OrchestrationEngine.OrchestrationEngineShape,
  frame: string,
) =>
  Effect.gen(function* () {
    const route = yield* HttpRouter.toHttpEffect(websocketRpcRouteLayer);
    const frames = yield* Queue.unbounded<string>();
    const replies = yield* Queue.unbounded<string>();
    const write: Socket.Writer["write"] = (frame) =>
      typeof frame === "string"
        ? Queue.offer(replies, frame).pipe(Effect.asVoid)
        : Effect.die("Expected JSON");
    const socket = Socket.make({
      reader: Effect.succeed({
        pull: Queue.take(frames).pipe(Effect.map((frame) => [frame] as const)),
        upgrade: () => Effect.die("No TLS"),
      }),
      writer: Effect.succeed({
        write,
        writeAll: (chunks) => Effect.forEach(chunks, write, { discard: true }),
      }),
    });
    const request = HttpServerRequest.fromWeb(new Request("http://peer.invalid/ws"));
    Object.defineProperty(request, "upgrade", { value: Effect.succeed(socket) });
    yield* Queue.offer(frames, frame);
    return yield* Effect.raceFirst(
      route.pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, request),
        Effect.andThen(Effect.die("Socket closed before RPC receipt")),
      ),
      Queue.take(replies),
    );
  }).pipe(
    Effect.scoped,
    Effect.provideService(OrchestrationEngine.OrchestrationEngineService, engine),
    Effect.provide(dependencies.pipe(Layer.provideMerge(NodeServices.layer))),
  );
