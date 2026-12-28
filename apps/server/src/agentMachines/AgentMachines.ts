import { isProgressExchange } from "../orchestration/progressClarification.ts";
import { ServerConfig } from "../config.ts";
import { reconcileClaudePlans } from "../claudePlans/reconcile.ts";
/**
 * Linked machines: linking, tokens, health, and the inputs placement needs.
 * The bearer token lives in the secret store, never in settings, and is sent
 * only after the peer's descriptor proves it is still the machine that was
 * linked. Fork-owned; see docs/internals/multi-machine-agents.md.
 *
 * @module AgentMachines
 */
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { withProjectWriter } from "../reach/projectMoveFence.ts";
import * as NodeCrypto from "node:crypto";
import {
  type AgentWorkloadEstimate,
  type RemoteManagerIdentity,
  supportsAssistantStatusActions,
  CommandId,
  HANDOFF_TRANSCRIPT_MAX_CHARS,
  ProjectId,
  ThreadId,
  LOCAL_AGENT_MACHINE,
  AgentMachinesError,
  type AgentMachineConfig,
  type AgentWorkspaceProbe,
  type WaitingAgent,
  type ModelSelection,
  type AgentPlacementSettings,
  type AgentMachinesInput,
  type AgentMachinesResult,
  type AgentMachineStatus,
  type HostResourcesSnapshot,
  type OrchestrationShellSnapshot,
  type OrchestrationThreadDetailSnapshot,
} from "@cp/contracts";
import { resolveRemotePairingTarget } from "@cp/shared/remote";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import {
  agentMachineSecretName,
  decodeTokenSecret,
  encodeTokenSecret,
  type TokenSecret,
} from "./machineToken.ts";
import * as HttpClient from "effect/unstable/http/HttpClient";

import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { missingReadiness, makeProjectReadiness } from "./projectReadiness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionSnapshotQuery from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  dispatchPeerCommand,
  exchangePairingCredential,
  fetchPeerDescriptor,
  fetchPeerShell,
  fetchPeerHostResources,
  fetchPeerHostResourcesSnapshot,
  fetchPeerReadiness,
  fetchHandoffWorkspace,
  fetchHandoffThread,
  fetchPeerWorkspace,
  fetchPeerThread,
  PeerError,
  CUT_SHORT,
  NOT_SENT,
  OUT_OF_TIME,
  postPeerReach,
  renewPeerToken,
  sendClaudePlanAssignment,
  requirePeerIdentity,
  ANSWER_TOO_LONG,
  PATIENT_SHELL_TIMEOUT,
  PeerRequestLimit,
  POLL_REQUEST_TIMEOUT,
  POLL_UNANSWERED,
  STILL_ANSWERING,
  retirePeerToken,
  validatePeerBaseUrl,
  type PeerCommand,
} from "./AgentMachineClient.ts";
import { limitBeforeSend } from "./patientShell.ts";
import {
  LinkRenewRefusal,
  MAX_RENEWAL_SLEEP_MS,
  renewalDueAtMs,
  retireGraceMs,
  retryDelayMs,
  tokenLifetimeMs,
} from "./linkToken.ts";
import { normalizeMachineLabel, type PlacementCandidate } from "./placement.ts";
import { TurnoverReader, turnoverForReport } from "./turnoverReport.ts";
import { buildNativeReport } from "./nativeActivity.ts";
import { matchPeerProject, type ProjectMatch } from "./projectMatch.ts";
import { inspectAdmission, type Offer } from "./admission.ts";
import { isThreadBusy } from "./remoteAgentState.ts";
import { withRemoteAgentLock } from "./remoteAgentLock.ts";
import { recoverOutageHold } from "./recoverOutageHold.ts";
import { resumeBlocker } from "./workspaceResume.ts";
import {
  classifyMiss,
  POLL_STALL_INCONCLUSIVE_MS,
  LINK_UP,
  LocalStallMeter,
  observeLink,
  startLocalStallMeter,
  type LinkLiveness,
} from "./linkLiveness.ts";
import { RemoteAgentStore, type RemoteAgentRecord } from "./RemoteAgentStore.ts";
import { resolveAgentModel } from "../mcp/toolkits/agents/agentScope.ts";
import { forkParked } from "../serverActivation.ts";

const SNAPSHOT_TTL_MS = 5_000;
/** A machine that failed a probe is not retried this soon. */
const OFFLINE_TTL_MS = 30_000;
/** Marks a PeerError caused by this machine's own settings read. */
const LOCAL_SETTINGS_FAILURE = "local-settings";
const IDENTITY_TTL_MS = 60_000;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export { agentMachineSecretName };

export interface HomeProject {
  readonly linkedRequestId?: string;
  readonly manager?: boolean;
  readonly baseModel?: ModelSelection;
  readonly estimate?: AgentWorkloadEstimate | undefined;
  readonly requestedModel?: string | undefined;
  readonly id: string;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly repositoryIdentity?: { readonly canonicalKey: string } | null | undefined;
}

export interface PlacementInputs {
  readonly settings: AgentPlacementSettings;
  /** The settings put every agent on this machine, so no linked machine was probed. */
  readonly localOnly: boolean;
  readonly candidates: ReadonlyArray<PlacementCandidate>;
  /** The matching Project on each reachable linked machine. */
  readonly peerProjectIds: ReadonlyMap<string, string>;
}

export interface AgentMachinesShape {
  readonly syncClaudePlans?: Effect.Effect<void>;
  readonly manage: (
    input: AgentMachinesInput,
  ) => Effect.Effect<AgentMachinesResult, AgentMachinesError>;
  /** This machine plus every enabled linked machine, with reachability, Project match and capacity. */
  readonly placementInputs: (
    project: HomeProject,
    options: { readonly requested: string | undefined },
  ) => Effect.Effect<PlacementInputs, AgentMachinesError>;
  /** Cached for a few seconds unless `fresh`; the bridge polls fresh. */
  readonly shell: (
    machineId: string,
    options?: {
      readonly fresh?: boolean;
      readonly telemetry?: boolean;
      /** Reads on while a slow answer keeps arriving. Only for callers that may wait. */
      readonly patient?: boolean;
    },
  ) => Effect.Effect<OrchestrationShellSnapshot, PeerError>;
  /** Peek only. Reading a title must never trigger a fetch from a peer. */
  readonly cachedShell?: (machineId: string) => OrchestrationShellSnapshot | undefined;
  readonly thread: (
    machineId: string,
    threadId: string,
    turnLimit: number,
    beforeCursor?: string,
    decisionRequest?: string,
    /** Machines before 0.0.142 still answer none for an archived thread. */
    includeArchived?: boolean,
  ) => Effect.Effect<Option.Option<OrchestrationThreadDetailSnapshot>, PeerError>;
  readonly resolveModel: (
    machineId: string,
    projectId: string,
    base: ModelSelection,
    requested: string | undefined,
    estimate?: AgentWorkloadEstimate,
  ) => Effect.Effect<ModelSelection, PeerError>;
  readonly workspace: (
    machineId: string,
    projectId: string,
    threadId: string,
    freshIdentity?: boolean,
    fingerprint?: boolean,
  ) => Effect.Effect<AgentWorkspaceProbe, PeerError>;
  readonly dispatch: (
    machineId: string,
    command: PeerCommand,
    estimate?: AgentWorkloadEstimate,
    manager?: RemoteManagerIdentity,
    /** With a first turn: create the thread and start the turn under one peer launch check. */
    bundledCreate?: PeerCommand,
    /** `sequence` is the original one when the peer already had this command. */
  ) => Effect.Effect<{ readonly sequence: number } | void, PeerError>;
  /** Marks a machine as needing a fresh link after the peer refused its token. */
  readonly markNeedsRelink: (machineId: string) => Effect.Effect<void>;
  readonly isReachable: (machineId: string) => Effect.Effect<boolean>;
  /** How this machine is named to a linked one. */
  readonly homeLabel: Effect.Effect<string>;
  /** Every linked machine, enabled for placement or not: all are in the Assistant's reach. */
  readonly statusCardFor?: (id: string) => boolean | undefined;
  readonly statusActionsFor?: (id: string) => boolean | undefined;
  readonly statusQuestionsFor?: (id: string) => boolean | undefined;
  readonly managerInstructionsFor?: (id: string) => boolean | undefined;
  readonly linked: Effect.Effect<ReadonlyArray<{ readonly id: string; readonly label: string }>>;
  /** Posts one cross-server reach op; fails fast for a few seconds after a failed call. */
  readonly reach: (
    machineId: string,
    body: unknown,
    options?: { readonly timeout?: Duration.Duration; readonly fresh?: boolean },
  ) => Effect.Effect<unknown, PeerError>;
  /** Read a linked peer's whole-host resource snapshot; fails fast while known offline unless fresh. */
  readonly peerHostResources?: (
    machineId: string,
    options?: { readonly fresh?: boolean },
  ) => Effect.Effect<HostResourcesSnapshot, PeerError>;
  /** The last known health of a linked machine, and when it last answered. */
  readonly healthOf: (machineId: string) => Effect.Effect<MachineHealth>;
  /**
   * Renews every link token that is due and not waiting out a backoff.
   * Answers how long until the next one may be due, for the renewal loop.
   */
  readonly renewDueTokens: Effect.Effect<number>;
  /** Completes when a link is made, so the renewal loop looks again before its sleep ends. */
  readonly linksChanged: Effect.Effect<void>;
}

/** Renewal that did not succeed, per machine, until it does or the machine is linked again. */
interface RenewalTrouble {
  readonly state: "retrying" | "peer-outdated" | "stopped" | "not-renewable";
  readonly detail: string;
  readonly failures: number;
  readonly nextAttemptAtMs: number;
  /** The token it applies to: a fresh link starts clean. */
  readonly token: string;
  /** Only schedules the next attempt; nothing to show. */
  readonly quiet?: boolean;
}

export interface MachineHealth {
  readonly status: AgentMachineStatus["status"] | "unknown";
  readonly detail: string | null;
  /** ISO time of the last successful call, or null when none this run. */
  readonly lastSeenAt: string | null;
}

/** A machine that sends bytes but no whole answer for this long misses, like a silent one. */
const UNFINISHED_LIMIT_MS = 60_000;

/** Unguessable, since a retry with it gets the renewed token back: 128 random bits, hex. */
function newRenewRequestId(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Retries of a renew whose answer did not arrive; all land well inside the issuer's grace. */
const RENEW_ANSWER_RETRIES = 3;

/** Two seconds apart, or a quarter of the grace for a short test lifetime. */
function renewRetrySpacing(stored: { readonly issuedAt?: string; readonly expiresAt: string }) {
  const expiresAtMs = Date.parse(stored.expiresAt);
  const issuedAtRaw = stored.issuedAt === undefined ? Number.NaN : Date.parse(stored.issuedAt);
  const lifetimeMs = tokenLifetimeMs({
    issuedAtMs: Number.isNaN(issuedAtRaw) ? undefined : issuedAtRaw,
    expiresAtMs,
  });
  return Duration.millis(Math.max(50, Math.min(2_000, Math.floor(retireGraceMs(lifetimeMs) / 4))));
}

/** After a failed reach call, further calls to that machine fail at once for this long. */
const REACH_OFFLINE_TTL_MS = 10_000;

export class AgentMachines extends Context.Service<AgentMachines, AgentMachinesShape>()(
  "t3/agentMachines/AgentMachines",
) {}

export class PeerHostResourcesReader extends Context.Service<
  PeerHostResourcesReader,
  typeof fetchPeerHostResources
>()("t3/agentMachines/AgentMachines/PeerHostResourcesReader") {}

interface Health {
  status: AgentMachineStatus["status"];
  detail?: string;
  checkedAtMs: number;
  /** The failure was a timeout: the peer may be slow, not gone. */
  timedOut?: boolean;
}

const make = Effect.gen(function* () {
  const turnoverReader = Option.getOrUndefined(yield* Effect.serviceOption(TurnoverReader));
  const readPeerHostResources = Option.getOrElse(
    yield* Effect.serviceOption(PeerHostResourcesReader),
    () => fetchPeerHostResources,
  );
  const projectReadiness = yield* makeProjectReadiness;
  const providers = yield* ProviderRegistry;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const snapshots = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;
  const store = yield* RemoteAgentStore;
  const sql = yield* SqlClient.SqlClient;
  const stallMeter = (yield* LocalStallMeter) ?? (yield* startLocalStallMeter);
  const withAgentWriter = <A>(threadId: string, operation: Effect.Effect<A, AgentMachinesError>) =>
    Effect.gen(function* () {
      const record = Option.getOrNull(
        yield* store.get(threadId).pipe(Effect.mapError(storeFailure)),
      );
      if (!record) return yield* new AgentMachinesError({ detail: "Unknown linked agent." });
      return yield* withProjectWriter(sql, record.homeProjectId, operation).pipe(
        Effect.mapError((error) =>
          error._tag === "AgentMachinesError"
            ? error
            : new AgentMachinesError({ detail: error.message }),
        ),
      );
    });
  const httpClient = yield* HttpClient.HttpClient;

  const health = new Map<string, Health>();
  /** Consecutive answers and misses; `health` turns offline only once this says down. */
  const liveness = new Map<string, LinkLiveness>();
  const lastSeen = new Map<string, number>();
  /** When the first patient read began that never got a whole answer; gone with the next answer. */
  const unfinishedSince = new Map<string, number>();
  // Other peer calls and token renewals update lastSeen without observing inventory.
  const lastReports = new Map<string, string>();
  const shells = new Map<string, { snapshot: OrchestrationShellSnapshot; atMs: number }>();
  const identities = new Map<
    string,
    {
      verifiedAt: number;
      statusCard: boolean;
      statusActions: boolean;
      statusQuestions: boolean;
      managerInstructions: boolean;
      remoteManagerV1: boolean;
    }
  >();
  const renewal = new Map<string, RenewalTrouble>();
  const linkChanges = yield* Queue.sliding<void>(1);
  /** Serializes token writes: a renewal in flight can never restore a token unlink removed. */
  const tokenLock = yield* Semaphore.make(1);

  const nowMs = DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));
  const withHttp = <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient>) =>
    effect.pipe(Effect.provideService(HttpClient.HttpClient, httpClient));

  const placementSettings = settingsService.getSettings.pipe(
    Effect.map((settings) => settings.agentPlacement),
    Effect.mapError(() => new AgentMachinesError({ detail: "Could not read settings." })),
  );

  const readToken = (machineId: string) =>
    secrets.get(agentMachineSecretName(machineId)).pipe(
      Effect.map((bytes) =>
        Option.flatMap(bytes, (value) => decodeTokenSecret(textDecoder.decode(value))),
      ),
      Effect.mapError(
        () => new PeerError({ kind: "unauthorized", detail: "Could not read the stored token." }),
      ),
    );

  const writeToken = (machineId: string, secret: TokenSecret) =>
    secrets.set(agentMachineSecretName(machineId), textEncoder.encode(encodeTokenSecret(secret)));

  const machineConfig = (machineId: string) =>
    settingsService.getSettings.pipe(
      Effect.map((settings) => settings.agentPlacement.machines[machineId]),
      Effect.mapError(
        () =>
          new PeerError({
            kind: "unreachable",
            detail: "Could not read settings.",
            code: LOCAL_SETTINGS_FAILURE,
          }),
      ),
      Effect.flatMap((config) =>
        config === undefined
          ? Effect.fail(new PeerError({ kind: "rejected", detail: "That machine is not linked." }))
          : Effect.succeed(config),
      ),
    );

  const record = (machineId: string, next: Omit<Health, "checkedAtMs">) =>
    nowMs.pipe(
      Effect.tap((at) => Effect.sync(() => health.set(machineId, { ...next, checkedAtMs: at }))),
    );

  /** Runs `use` against a linked machine after its identity is confirmed, keeping health current. */
  const withPeer = <A>(
    machineId: string,
    use: (peer: {
      baseUrl: string;
      token: string;
      config: AgentMachineConfig;
      managerLink: boolean;
    }) => Effect.Effect<A, PeerError, HttpClient.HttpClient>,
    freshIdentity: boolean | "remoteManager" = false,
    operation: "machine" | "plan" | "telemetry" = "machine",
    identityLimit?: Duration.Duration,
  ): Effect.Effect<A, PeerError> =>
    Effect.suspend(() => {
      const stallAtStart = stallMeter();
      // A machine already known to be away gets the usual time only.
      const mayWait = operation === "machine" && !liveness.get(machineId)?.down;
      return Effect.gen(function* () {
        const config = yield* machineConfig(machineId);
        const stored = yield* readToken(machineId);
        if (Option.isNone(stored)) {
          if (operation !== "telemetry")
            yield* record(machineId, { status: "needs-relink", detail: "No stored token." });
          return yield* new PeerError({
            kind: "unauthorized",
            detail: "This machine needs to be linked again.",
          });
        }
        const verifiedAt = identities.get(machineId)?.verifiedAt;
        const now = yield* nowMs;
        if (freshIdentity || verifiedAt === undefined || now - verifiedAt > IDENTITY_TTL_MS) {
          const descriptor = yield* requirePeerIdentity(config.baseUrl, machineId, identityLimit);
          if (freshIdentity === "remoteManager" && descriptor.capabilities.remoteManagerV1 !== true)
            return yield* new PeerError({
              kind: "incompatible",
              detail: "Update Control Plane on this machine to place a manager there.",
            });
          if (operation !== "telemetry")
            identities.set(machineId, {
              verifiedAt: now,
              statusCard: descriptor.capabilities.statusCard === true,
              statusActions: supportsAssistantStatusActions(descriptor),
              statusQuestions: descriptor.capabilities.assistantStatusQuestions === true,
              managerInstructions: descriptor.capabilities.managerInstructions === true,
              remoteManagerV1: descriptor.capabilities.remoteManagerV1 === true,
            });
        }
        const result = yield* use({
          baseUrl: config.baseUrl,
          token: stored.value.token,
          config,
          // A tagged link is necessary. The destination still checks the authenticated home.
          managerLink:
            stored.value.tagged === true && identities.get(machineId)?.remoteManagerV1 === true,
        });
        // A plan receipt only confirms the plan endpoint. It cannot clear a
        // shell refusal or establish placement readiness.
        if (operation === "machine") {
          const next = observeLink(liveness.get(machineId) ?? LINK_UP, "answered", now);
          liveness.set(machineId, next);
          if (!next.down) yield* record(machineId, { status: "connected" });
          lastSeen.set(machineId, yield* nowMs);
          unfinishedSince.delete(machineId);
        }
        return result;
      }).pipe(
        Effect.provideService(PeerRequestLimit, limitBeforeSend(mayWait)),
        withHttp,
        Effect.tapError((error) =>
          Effect.flatMap(nowMs, (failedAt) => {
            if (operation === "telemetry") return Effect.void;
            // A local settings fault says nothing about the peer.
            if (error.code === LOCAL_SETTINGS_FAILURE) return Effect.void;
            // Its answer was still arriving, so this is neither a miss nor a whole answer.
            if (error.code === STILL_ANSWERING) return Effect.void;
            // It got no request, or less than the usual time for its answer.
            if (error.code === OUT_OF_TIME || error.code === CUT_SHORT) return Effect.void;
            // Bytes alone do not keep a machine up: it must finish an answer now and then.
            if (error.code === ANSWER_TOO_LONG) {
              const since =
                unfinishedSince.get(machineId) ??
                failedAt - Duration.toMillis(PATIENT_SHELL_TIMEOUT);
              unfinishedSince.set(machineId, since);
              if (failedAt - since < UNFINISHED_LIMIT_MS) return Effect.void;
            }
            // The peer answered: a refusal or deferral says nothing against its liveness.
            if (
              error.kind === "plan-forbidden" ||
              error.kind === "deferred" ||
              error.kind === "rejected" ||
              error.kind === "turn-refused"
            )
              return Effect.void;
            if (error.kind === "timeout" || error.kind === "unreachable") {
              const observation = classifyMiss(
                error.kind,
                stallMeter() - stallAtStart,
                error.code === POLL_UNANSWERED ? POLL_STALL_INCONCLUSIVE_MS : undefined,
              );
              if (observation === "inconclusive") {
                return Effect.logInfo("linked machine call timed out while this machine stalled", {
                  machineId,
                  localStallMs: Math.round(stallMeter() - stallAtStart),
                });
              }
              const next = observeLink(liveness.get(machineId) ?? LINK_UP, observation, failedAt);
              liveness.set(machineId, next);
              identities.delete(machineId);
              shells.delete(machineId);
              // Below the miss threshold the machine stays up; the caller still gets the error.
              if (!next.down) return Effect.void;
            }
            return record(machineId, {
              status:
                error.kind === "unauthorized"
                  ? "needs-relink"
                  : error.kind === "incompatible"
                    ? "incompatible"
                    : error.kind === "wrong-environment"
                      ? "wrong-environment"
                      : "offline",
              detail: error.detail,
              ...(error.kind === "timeout" ? { timedOut: true } : {}),
            }).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  identities.delete(machineId);
                  shells.delete(machineId);
                }),
              ),
              Effect.asVoid,
            );
          }),
        ),
      );
    });

  const shell: AgentMachinesShape["shell"] = (machineId, options) =>
    Effect.gen(function* () {
      const now = yield* nowMs;
      const cached = shells.get(machineId);
      if (options?.fresh !== true && cached !== undefined && now - cached.atMs < SNAPSHOT_TTL_MS) {
        return cached.snapshot;
      }
      const failed = health.get(machineId);
      if (
        options?.fresh !== true &&
        failed !== undefined &&
        failed.status !== "connected" &&
        now - failed.checkedAtMs < OFFLINE_TTL_MS
      ) {
        return yield* new PeerError({
          kind: failed.status === "needs-relink" ? "unauthorized" : "unreachable",
          detail: failed.detail ?? "The linked machine is unavailable.",
        });
      }
      if (options?.telemetry)
        return yield* withPeer(
          machineId,
          ({ baseUrl, token }) => fetchPeerShell(baseUrl, token),
          false,
          "telemetry",
        );
      const snapshot = yield* withPeer(
        machineId,
        ({ baseUrl, token }) => fetchPeerShell(baseUrl, token, options?.patient),
        false,
        "machine",
        options?.patient ? POLL_REQUEST_TIMEOUT : undefined,
      ).pipe(
        // A peer that answers but refuses the shell (such as a missing route on an
        // older build) cannot be polled: show it and let pollers back off.
        Effect.tapError((error) =>
          error.kind === "rejected"
            ? record(machineId, { status: "incompatible", detail: error.detail })
            : Effect.void,
        ),
      );
      shells.set(machineId, { snapshot, atMs: now });
      return snapshot;
    });

  const inspect = yield* inspectAdmission;

  const ineligibleReason = (match: ProjectMatch, projectTitle: string): string | null => {
    switch (match.kind) {
      case "matched":
        return null;
      case "missing":
        return `no matching Project for ${projectTitle} on that machine`;
      case "ambiguous":
        return `${match.count} Projects match ${projectTitle} on that machine`;
    }
  };

  const placementInputs: AgentMachinesShape["placementInputs"] = (project, options) =>
    Effect.gen(function* () {
      const globalSettings = yield* placementSettings;
      const override = globalSettings.projectMachineOrders?.[project.id];
      const settings =
        globalSettings.mode === "priority" && override !== undefined
          ? { ...globalSettings, machineOrder: override }
          : globalSettings;
      const requirements = settings.projectRequirements?.[project.id] ?? [];
      const baseInstanceId = project.baseModel?.instanceId ?? "";
      const wanted = options.requested?.trim().toLowerCase();
      const matches = (id: string, label: string) =>
        wanted === undefined ||
        id.toLowerCase() === wanted ||
        normalizeMachineLabel(label) === normalizeMachineLabel(wanted);
      const homeReadiness = Effect.gen(function* () {
        const instances = yield* providers.getProviders;
        const model =
          project.baseModel &&
          resolveAgentModel({
            requested: project.requestedModel ?? project.baseModel.model,
            base: project.baseModel,
            providers: instances,
          });
        const provider =
          model?.kind === "resolved"
            ? instances.find((entry) => entry.instanceId === model.modelSelection.instanceId)
            : undefined;
        return yield* projectReadiness(project, provider);
      });
      const localCandidate = Effect.gen(function* () {
        const descriptor = yield* environment.getDescriptor;
        if (!matches(LOCAL_AGENT_MACHINE, descriptor.label))
          return {
            id: LOCAL_AGENT_MACHINE,
            label: descriptor.label,
            ineligibleReason: "another machine was requested",
            capacity: null,
          } satisfies PlacementCandidate;
        const ready = yield* homeReadiness;
        const decision = yield* inspect(project.id);
        return {
          id: LOCAL_AGENT_MACHINE,
          label: descriptor.label,
          ineligibleReason:
            missingReadiness(ready, requirements) ??
            ("reason" in decision ? decision.reason : null),
          capacity: "offer" in decision ? decision.offer : null,
        } satisfies PlacementCandidate;
      });
      // Every agent stays here unless the caller names a machine: no probes.
      if (settings.mode === "local" && options.requested === undefined) {
        return {
          settings,
          localOnly: true,
          candidates: [yield* localCandidate],
          peerProjectIds: new Map<string, string>(),
        } satisfies PlacementInputs;
      }
      const enabled = Object.entries(settings.machines).filter(([id, config]) => {
        if (!config.enabled || !matches(id, config.label)) return false;
        if (settings.mode === "priority") {
          return (settings.machineOrder ?? [LOCAL_AGENT_MACHINE]).includes(id);
        }
        return (
          settings.mode === "balanced" || wanted !== undefined || id === settings.singleMachineId
        );
      });
      const requestingHome = project.manager ? yield* environment.getEnvironmentId : undefined;
      const peerProjectIds = new Map<string, string>();
      const remote = yield* Effect.forEach(
        enabled,
        ([id, config]) =>
          shell(id).pipe(
            Effect.flatMap((snapshot) =>
              Effect.gen(function* () {
                const projects = project.manager
                  ? snapshot.projects.filter((peer) => peer.assistant == null)
                  : snapshot.projects;
                let match = matchPeerProject(project, projects, settings.mode === "priority");
                if (match.kind === "ambiguous") {
                  // A coordinator move can name a separate source checkout. Only trust
                  // the latest move, on its original machine, while this home owns it.
                  const [binding] = yield* sql<{ checkout: string; root: string | null }>`
                    SELECT COALESCE(json_extract(requirements, '$.checkoutSelection.sourceProjectId'),
                                    peer_project_id) AS checkout,
                           json_extract(requirements, '$.checkoutSelection.sourceRoot') AS root
                    FROM project_move_receipts
                    WHERE rowid=(SELECT MAX(rowid) FROM project_move_receipts WHERE project_id=${project.id})
                      AND peer_id=${id} AND role='target' AND phase='active'
                      AND COALESCE(json_extract(requirements, '$.checkoutSelection.destinationRoot'),
                                   ${project.workspaceRoot})=${project.workspaceRoot}
                  `.pipe(Effect.orElseSucceed(() => []));
                  const checkout = projects.find((peer) => peer.id === binding?.checkout);
                  if (
                    binding &&
                    checkout &&
                    (binding.root === null || binding.root === checkout.workspaceRoot)
                  ) {
                    const bound = matchPeerProject(project, [checkout], true);
                    if (bound.kind === "matched") match = bound;
                  }
                }
                if (match.kind === "matched") peerProjectIds.set(id, match.projectId);
                let capacity: Offer | null = null;
                let reason = ineligibleReason(match, project.title);
                let capacityMeasurement: string | undefined;
                if (match.kind === "matched") {
                  const peer = projects.find((entry) => entry.id === match.projectId);
                  const instanceId = peer?.defaultModelSelection?.instanceId ?? baseInstanceId;
                  const result = yield* Effect.result(
                    withPeer(
                      id,
                      ({ baseUrl, token, config, managerLink }) =>
                        !config.enabled
                          ? Effect.fail(
                              new PeerError({ kind: "rejected", detail: "Machine disabled." }),
                            )
                          : fetchPeerReadiness(
                              baseUrl,
                              token,
                              match.projectId,
                              instanceId,
                              project.requestedModel ??
                                peer?.defaultModelSelection?.model ??
                                project.baseModel?.model,
                              project.estimate,
                              undefined,
                              options.requested === id ? project.linkedRequestId : undefined,
                            ).pipe(Effect.map((ready) => ({ ...ready, managerLink }))),
                      project.manager === true,
                    ),
                  );
                  reason =
                    result._tag === "Success"
                      ? missingReadiness(
                          {
                            ...result.success,
                            provider:
                              result.success.provider &&
                              result.success.modelSelection !== undefined,
                          },
                          requirements,
                        )
                      : "check the connection and update Control Plane on the linked machine to verify Project readiness";
                  if (result._tag === "Success") {
                    const offer = result.success.capacity;
                    if (!offer && !reason)
                      capacityMeasurement = result.success.capacityMeasurement?.trim();
                    if (offer?.environmentId === id)
                      capacity = project.manager
                        ? {
                            ...offer,
                            managerCapable:
                              result.success.managerLink &&
                              requestingHome !== undefined &&
                              result.success.boundHomeEnvironmentId === requestingHome,
                          }
                        : offer;
                    else
                      reason ??= offer
                        ? "wrong capacity controller"
                        : (result.success.capacityReason ?? "capacity controller unavailable");
                  }
                }
                return {
                  id,
                  label: config.label,
                  ineligibleReason: reason,
                  ...(capacityMeasurement ? { capacityMeasurement } : {}),
                  capacity,
                };
              }),
            ),
            Effect.catch((error) =>
              Effect.succeed<PlacementCandidate>({
                id,
                label: config.label,
                ineligibleReason:
                  error.kind === "unauthorized" ? "needs to be linked again" : error.detail,
                capacity: null,
              }),
            ),
          ),
        { concurrency: "unbounded" },
      );
      return {
        settings,
        localOnly: false,
        candidates: [yield* localCandidate, ...remote],
        peerProjectIds,
      } satisfies PlacementInputs;
    });

  const statusOf = (machineId: string, homeProjects: ReadonlyArray<HomeProject>) =>
    Effect.gen(function* () {
      // A check always probes, so a machine that came back shows as connected.
      health.delete(machineId);
      shells.delete(machineId);
      const outcome = yield* Effect.result(
        withPeer(machineId, ({ baseUrl, token }) =>
          Effect.gen(function* () {
            const snapshot = yield* fetchPeerShell(baseUrl, token);
            // updatedAt is the last mutation. A quiet Project can still have a live turn.
            const atMs = yield* nowMs;
            // Publish the observation before optional reads can finish out of order across clients.
            const reportedAt = DateTime.formatIso(DateTime.makeUnsafe(atMs));
            shells.set(machineId, { snapshot, atMs });
            lastReports.set(machineId, reportedAt);
            const report = buildNativeReport(homeProjects, snapshot);
            const resources = yield* readPeerHostResources(baseUrl, token, report?.projects ?? []);
            return { snapshot, atMs, reportedAt, report, resources };
          }),
        ),
      );
      const stored = yield* readToken(machineId).pipe(
        Effect.catch(() => Effect.succeed(Option.none())),
      );
      const tokenExpiresAt = Option.match(stored, {
        onNone: () => undefined,
        onSome: (v) => v.expiresAt,
      });
      const trouble = Option.match(stored, {
        onNone: () => undefined,
        onSome: (v) => {
          const known = renewal.get(machineId);
          return known !== undefined && known.token === v.token && known.quiet !== true
            ? known
            : undefined;
        },
      });
      const token = {
        ...(tokenExpiresAt === undefined ? {} : { tokenExpiresAt }),
        ...(Option.isSome(stored) && stored.value.renewedAt !== undefined
          ? { tokenRenewedAt: stored.value.renewedAt }
          : {}),
        ...(trouble === undefined
          ? {}
          : { tokenRenewal: trouble.state, tokenRenewalDetail: trouble.detail }),
      };
      if (outcome._tag === "Failure") {
        const known = health.get(machineId);
        const lastReportedAt = lastReports.get(machineId);
        return {
          id: machineId,
          ...(lastReportedAt === undefined ? {} : { lastReportedAt }),
          // One failed check is not an outage: offline only once the link is judged down.
          status: known?.status ?? (liveness.get(machineId)?.down ? "offline" : "connected"),
          detail: outcome.failure.detail,
          ...token,
          matchedProjectCount: 0,
          projectCount: homeProjects.length,
        } satisfies AgentMachineStatus;
      }
      const { snapshot, atMs, reportedAt, report, resources } = outcome.success;
      const turnover =
        report && turnoverReader
          ? yield* turnoverForReport(turnoverReader, machineId, report.projects, atMs)
          : undefined;
      const matched = homeProjects.filter(
        (project) => matchPeerProject(project, snapshot.projects).kind === "matched",
      ).length;
      return {
        id: machineId,
        status: "connected",
        lastReportedAt: reportedAt,
        ...(report || resources
          ? {
              activity: {
                ...(report?.activity ?? { agents: [] }),
                reportedAt,
                ...resources,
                ...(turnover && { turnover }),
              },
            }
          : {}),
        ...token,
        matchedProjectCount: matched,
        projectCount: homeProjects.length,
      } satisfies AgentMachineStatus;
    });

  const check = Effect.gen(function* () {
    const settings = yield* placementSettings;
    const local = yield* snapshots
      .getShellSnapshot()
      .pipe(Effect.mapError(() => new AgentMachinesError({ detail: "Could not read Projects." })));
    const homeProjects = local.projects.filter(
      (project) =>
        project.assistant != null &&
        project.assistant.archivedAt == null &&
        project.assistant.retiredAt == null,
    );
    return yield* Effect.forEach(
      Object.keys(settings.machines),
      (id) => statusOf(id, homeProjects),
      { concurrency: "unbounded" },
    );
  });

  const link = (input: Extract<AgentMachinesInput, { action: "link" }>) =>
    Effect.gen(function* () {
      const fail = (detail: string) => new AgentMachinesError({ detail });
      const target = yield* Effect.try({
        try: () => resolveRemotePairingTarget({ pairingUrl: input.pairingUrl }),
        catch: () => fail("That is not a valid pairing link. Create one on the other machine."),
      });
      const asPeerFailure = Effect.mapError((error: PeerError) => fail(error.detail));
      const baseUrl = yield* validatePeerBaseUrl(input.baseUrl ?? target.httpBaseUrl).pipe(
        asPeerFailure,
      );
      const descriptor = yield* withHttp(fetchPeerDescriptor(baseUrl)).pipe(asPeerFailure);
      if (input.expectedId !== undefined && descriptor.environmentId !== input.expectedId) {
        return yield* fail(
          "That pairing link is for a different machine than the one being relinked.",
        );
      }
      const selfId = yield* environment.getEnvironmentId;
      if (descriptor.environmentId === selfId) {
        return yield* fail("That link points at this machine.");
      }
      const exchanged = yield* withHttp(
        exchangePairingCredential({
          baseUrl,
          credential: target.credential,
          clientLabel: `Agent placement from ${(yield* environment.getDescriptor).label}`,
        }),
      ).pipe(asPeerFailure);
      const now = yield* DateTime.now;
      const expiresAt = DateTime.formatIso(
        DateTime.add(now, { seconds: exchanged.expiresInSeconds }),
      );
      const secretName = agentMachineSecretName(descriptor.environmentId);
      yield* writeToken(descriptor.environmentId, {
        token: exchanged.token,
        expiresAt,
        issuedAt: DateTime.formatIso(now),
      }).pipe(
        Effect.mapError(() => fail("Could not store the machine's token.")),
        tokenLock.withPermit,
      );
      const existing = (yield* placementSettings).machines[descriptor.environmentId];
      yield* settingsService
        .updateSettings({
          agentPlacement: {
            machines: {
              [descriptor.environmentId]: {
                label: existing?.label ?? descriptor.label,
                baseUrl,
                enabled: existing?.enabled ?? true,
                preference: existing?.preference ?? 50,
              },
            },
          },
        })
        .pipe(
          Effect.tapError(() => secrets.remove(secretName).pipe(Effect.ignore)),
          Effect.mapError(() => fail("Could not save the machine.")),
        );
      lastReports.delete(descriptor.environmentId);
      health.delete(descriptor.environmentId);
      liveness.delete(descriptor.environmentId);
      shells.delete(descriptor.environmentId);
      identities.delete(descriptor.environmentId);
      renewal.delete(descriptor.environmentId);
      // Renew at once so the issuer tags the token with this machine's id before anything uses
      // it (link back needs a tagged token). A tagged link answers "too early", which is fine.
      yield* renewToken(descriptor.environmentId, {
        token: exchanged.token,
        expiresAt,
        issuedAt: DateTime.formatIso(now),
      }).pipe(Effect.ignore);
      yield* Queue.offer(linkChanges, undefined);
      return { id: descriptor.environmentId, label: descriptor.label };
    });

  /** Gives the token back to the peer, so it stops working there too. Best effort: the peer may be away. */
  const retireAtPeer = (id: string) =>
    Effect.gen(function* () {
      const config = yield* machineConfig(id);
      const stored = yield* readToken(id);
      if (Option.isNone(stored)) return;
      yield* requirePeerIdentity(config.baseUrl, id);
      yield* retirePeerToken(config.baseUrl, stored.value.token);
    }).pipe(withHttp, Effect.ignore);

  const unlink = (id: string) =>
    tokenLock.withPermit(
      Effect.gen(function* () {
        const fail = (detail: string) => new AgentMachinesError({ detail });
        yield* retireAtPeer(id);
        yield* settingsService
          .updateSettings({ agentPlacement: { machines: { [id]: null } } })
          .pipe(Effect.mapError(() => fail("Could not save settings.")));
        yield* secrets.remove(agentMachineSecretName(id)).pipe(Effect.ignore);
        const at = DateTime.formatIso(yield* DateTime.now);
        const records = yield* store.list.pipe(Effect.orElseSucceed(() => []));
        for (const agent of records) {
          if (agent.machineId !== id || agent.state === "lost") continue;
          yield* store
            .update(agent.threadId, (current) => ({ ...current, state: "lost", endedAt: at }))
            .pipe(Effect.ignore);
        }
        lastReports.delete(id);
        health.delete(id);
        liveness.delete(id);
        shells.delete(id);
        identities.delete(id);
        renewal.delete(id);
      }),
    );

  /**
   * Trades the stored token for a fresh one over the link itself: identity
   * first, then renew, then prove the new token works before storing it. The
   * old token is retired after a short grace, for calls already in flight.
   */
  const renewToken = (machineId: string, stored: TokenSecret) =>
    tokenLock.withPermit(
      Effect.gen(function* () {
        const config = yield* machineConfig(machineId);
        const selfId = yield* environment.getEnvironmentId;
        yield* requirePeerIdentity(config.baseUrl, machineId);
        // One id for this renewal and all its retries.
        const requestId = yield* Effect.sync(newRenewRequestId);
        const fresh = yield* renewPeerToken({
          baseUrl: config.baseUrl,
          token: stored.token,
          environmentId: selfId,
          requestId,
        }).pipe(
          // The answer may be lost after the issuer renewed (timeout, reset). Retrying with the
          // old token inside its grace returns the same new token, so retry before giving up.
          Effect.retry({
            times: RENEW_ANSWER_RETRIES,
            while: (error) => error.kind === "timeout" || error.kind === "unreachable",
            schedule: Schedule.spaced(renewRetrySpacing(stored)),
          }),
          Effect.catchIf(
            (error) => error.code === LinkRenewRefusal.tooEarly,
            (error) =>
              // Already tagged by the issuer: remember it, and renew when due.
              (stored.tagged === true
                ? Effect.void
                : writeToken(machineId, { ...stored, tagged: true }).pipe(Effect.ignore)
              ).pipe(Effect.andThen(Effect.fail(error))),
          ),
        );
        const giveBack = retirePeerToken(config.baseUrl, fresh.token).pipe(Effect.ignore);
        yield* fetchPeerShell(config.baseUrl, fresh.token).pipe(Effect.tapError(() => giveBack));
        // Unlinked or relinked meanwhile: the new token is not wanted.
        const current = yield* readToken(machineId);
        const stillLinked = (yield* Effect.result(machineConfig(machineId)))._tag === "Success";
        if (!stillLinked || Option.isNone(current) || current.value.token !== stored.token) {
          yield* giveBack;
          return;
        }
        const now = yield* DateTime.now;
        const issuedAt = DateTime.formatIso(now);
        yield* writeToken(machineId, {
          token: fresh.token,
          expiresAt: DateTime.formatIso(DateTime.add(now, { seconds: fresh.expiresInSeconds })),
          issuedAt,
          renewedAt: issuedAt,
          tagged: true,
        }).pipe(
          Effect.tapError(() => giveBack),
          Effect.mapError(
            () => new PeerError({ kind: "rejected", detail: "Could not store the renewed token." }),
          ),
        );
        shells.delete(machineId);
        yield* record(machineId, { status: "connected" });
        lastSeen.set(machineId, DateTime.toEpochMillis(now));
        const grace = retireGraceMs(fresh.expiresInSeconds * 1000);
        yield* Effect.forkDetach(
          Effect.sleep(grace).pipe(
            Effect.andThen(retirePeerToken(config.baseUrl, stored.token)),
            withHttp,
            Effect.ignore,
          ),
        );
      }).pipe(withHttp),
    );

  const troubleAfter = (
    error: PeerError,
    previous: RenewalTrouble | undefined,
    stored: TokenSecret,
    timing: { readonly lifetimeMs: number; readonly nowMs: number; readonly expiresAtMs: number },
  ): RenewalTrouble => {
    const failures = (previous?.failures ?? 0) + 1;
    const nextAttemptAtMs = timing.nowMs + retryDelayMs({ failures, ...timing });
    if (error.code === LinkRenewRefusal.alreadyRenewed) {
      return {
        state: "stopped",
        detail:
          "This link's token was already renewed by another copy of it. Link the machine again, and unlink it on the other machine if you did not renew it there.",
        failures,
        nextAttemptAtMs: Number.POSITIVE_INFINITY,
        token: stored.token,
      };
    }
    if (error.code === LinkRenewRefusal.notRenewable) {
      return {
        state: "not-renewable",
        detail:
          "Linked with a general pairing link, so it will not renew. Link it again with a machine link (Agent machines, Create link on that machine).",
        failures,
        nextAttemptAtMs: Number.POSITIVE_INFINITY,
        token: stored.token,
      };
    }
    if (error.code === LinkRenewRefusal.tooEarly) {
      return {
        state: "retrying",
        detail: "",
        failures: 0,
        nextAttemptAtMs,
        token: stored.token,
      };
    }
    switch (error.kind) {
      case "unauthorized":
        return {
          state: "stopped",
          detail: "The linked machine no longer accepts this link. Link it again.",
          failures,
          nextAttemptAtMs: Number.POSITIVE_INFINITY,
          token: stored.token,
        };
      case "wrong-environment":
        return {
          state: "stopped",
          detail: error.detail,
          failures,
          nextAttemptAtMs: Number.POSITIVE_INFINITY,
          token: stored.token,
        };
      case "incompatible":
        return {
          state: "peer-outdated",
          detail: `${error.detail} Until then this link ends when its token expires.`,
          failures,
          nextAttemptAtMs,
          token: stored.token,
        };
      default:
        return {
          state: "retrying",
          detail: `Could not renew: ${error.detail}`,
          failures,
          nextAttemptAtMs,
          token: stored.token,
        };
    }
  };

  const renewDueTokens: AgentMachinesShape["renewDueTokens"] = Effect.gen(function* () {
    const settings = yield* placementSettings.pipe(Effect.orElseSucceed(() => null));
    if (settings === null) return MAX_RENEWAL_SLEEP_MS;
    let nextLookMs = MAX_RENEWAL_SLEEP_MS;
    for (const machineId of Object.keys(settings.machines)) {
      const stored = yield* readToken(machineId).pipe(
        Effect.orElseSucceed(() => Option.none<TokenSecret>()),
      );
      if (Option.isNone(stored)) continue;
      const expiresAtMs = Date.parse(stored.value.expiresAt);
      if (Number.isNaN(expiresAtMs)) continue;
      const issuedAtRaw =
        stored.value.issuedAt === undefined ? Number.NaN : Date.parse(stored.value.issuedAt);
      const issuedAtMs = Number.isNaN(issuedAtRaw) ? undefined : issuedAtRaw;
      const lifetimeMs = tokenLifetimeMs({ issuedAtMs, expiresAtMs });
      const dueAtMs = renewalDueAtMs({ issuedAtMs, expiresAtMs });
      const known = renewal.get(machineId);
      const previous =
        known !== undefined && known.token === stored.value.token ? known : undefined;
      const now = yield* nowMs;
      if (now >= expiresAtMs) {
        renewal.set(machineId, {
          state: "stopped",
          detail: "The link expired while this machine could not renew it. Link it again.",
          failures: previous?.failures ?? 0,
          nextAttemptAtMs: Number.POSITIVE_INFINITY,
          token: stored.value.token,
        });
        yield* record(machineId, {
          status: "needs-relink",
          detail: "The link expired. Link it again.",
        });
        continue;
      }
      // Untagged: renew now so the issuer tags it; a "too early" answer means it already is.
      const effectiveDueAtMs = stored.value.tagged === true ? dueAtMs : 0;
      const attemptAtMs = Math.max(effectiveDueAtMs, previous?.nextAttemptAtMs ?? 0);
      if (now < attemptAtMs) {
        nextLookMs = Math.min(nextLookMs, attemptAtMs - now);
        continue;
      }
      const outcome = yield* Effect.result(renewToken(machineId, stored.value));
      if (outcome._tag === "Success") {
        renewal.delete(machineId);
        continue;
      }
      const trouble = troubleAfter(outcome.failure, previous, stored.value, {
        lifetimeMs,
        nowMs: now,
        expiresAtMs,
      });
      if (outcome.failure.code === LinkRenewRefusal.tooEarly) {
        // Not trouble: wait for the due time (or a short retry if the clocks disagree).
        renewal.set(machineId, {
          ...trouble,
          quiet: true,
          nextAttemptAtMs: Math.max(dueAtMs, trouble.nextAttemptAtMs),
        });
        nextLookMs = Math.min(
          nextLookMs,
          Math.max(0, Math.max(dueAtMs, trouble.nextAttemptAtMs) - now),
        );
        continue;
      }
      renewal.set(machineId, trouble);
      if (trouble.state === "stopped") {
        yield* record(machineId, { status: "needs-relink", detail: trouble.detail });
      } else {
        nextLookMs = Math.min(nextLookMs, Math.max(0, trouble.nextAttemptAtMs - now));
      }
      yield* Effect.logWarning("Could not renew a linked machine's token.").pipe(
        Effect.annotateLogs({ machineId, reason: outcome.failure.detail, state: trouble.state }),
      );
    }
    return Math.max(250, nextLookMs);
  });

  const workspace: AgentMachinesShape["workspace"] = (
    machineId,
    projectId,
    threadId,
    freshIdentity,
    fingerprint,
  ) =>
    withPeer(
      machineId,
      ({ baseUrl, token }) =>
        fetchPeerWorkspace(baseUrl, token, projectId, threadId).pipe(
          Effect.filterOrElse(
            (probe) => !fingerprint || !probe.idle,
            (probe) =>
              fetchHandoffWorkspace(baseUrl, token, projectId, threadId).pipe(
                Effect.map((workspace) => ({ ...probe, workspace })),
              ),
          ),
        ),

      freshIdentity,
    );

  const storeFailure = () =>
    new AgentMachinesError({ detail: "Could not access the remote agent registry." });
  // Worker handoffs cannot preserve a manager's original placement and pin.
  const managerHandoffError = "Managers cannot use worker handoffs. Check the original machine.";
  // Managed sends are bound to the worker incarnation that accepted them.
  const hasManagedSend = (record: RemoteAgentRecord) =>
    record.queuedSends.some((send) => send.managedOneOff === true);
  const managedSendError = "Resolve queued manager messages before moving this worker.";
  const waitingStatus = (agent: RemoteAgentRecord, waitId: string) =>
    Effect.gen(function* () {
      const managedSendPending = hasManagedSend(agent);
      if (agent.handoff) {
        const phase = agent.handoff.phase;
        const handoffStatus = {
          threadId: agent.threadId,
          title: agent.title,
          machineId: agent.machineId,
          machineLabel: agent.machineLabel,
          waitId,
          branch: agent.handoff.branch,
          commit: agent.handoff.commit,
          ...(phase ? { handoffPhase: phase } : {}),
        };
        if (agent.manager === true) {
          return {
            ...handoffStatus,
            canResume: false,
            destinations: [],
            detail: managerHandoffError,
          } satisfies WaitingAgent;
        }
        const labels = (yield* placementSettings).machines;
        const destination = agent.handoff.destinationId;
        const activating = phase === "committed";
        return {
          ...handoffStatus,
          canResume: !!phase && !activating,
          ...(phase && !activating
            ? {
                recoveryLabel: phase === "prepared" ? "Cancel handoff" : "Recover original machine",
              }
            : {}),
          ...(activating && !managedSendPending ? { activationDestination: destination } : {}),
          destinations:
            !managedSendPending && phase && phase !== "recovering"
              ? [{ id: destination, label: labels[destination]?.label ?? destination }]
              : [],
          detail: managedSendPending
            ? managedSendError
            : activating
              ? "Ownership is committed. Retry activation on the destination."
              : phase === "recovering"
                ? "Original-machine recovery is in progress. Retry recovery to finish."
                : phase
                  ? "Retry the handoff or recover the original machine. Recovery needs only the original machine online."
                  : "This older handoff has no ownership receipts. Inspect both machines before recovery.",
        } satisfies WaitingAgent;
      }
      const probed = yield* Effect.result(
        workspace(
          agent.machineId,
          agent.peerProjectId,
          agent.threadId,
          true,
          agent.workspaceCheckpoint?.digest !== undefined,
        ),
      );
      const probe = probed._tag === "Success" ? probed.success : null;
      // Only an unreachable machine needs waking. A slow or refused check says so.
      const reason =
        (probed._tag === "Failure" && probed.failure.kind !== "unreachable"
          ? probed.failure.kind === "timeout"
            ? `${agent.machineLabel} did not answer in time. Refresh to check again.`
            : `Could not check ${agent.machineLabel}: ${probed.failure.detail}`
          : resumeBlocker(agent.workspaceCheckpoint, probe)) ??
        (agent.inFlight !== null ? "Wait for the outstanding result to be collected." : null);
      const enabled = (yield* placementSettings).machines;
      const destinations =
        agent.manager !== true &&
        !managedSendPending &&
        (agent.workspacePosition || agent.workspaceCheckpoint) &&
        probe?.idle &&
        agent.inFlight === null &&
        !agent.stoppingAt
          ? Object.entries(enabled)
              .filter(([id, config]) => config.enabled && id !== agent.machineId)
              .map(([id, config]) => ({ id, label: config.label }))
          : [];
      return {
        destinations,
        threadId: agent.threadId,
        title: agent.title,
        machineId: agent.machineId,
        machineLabel: agent.machineLabel,
        branch: (agent.workspacePosition ?? agent.workspaceCheckpoint)?.branch ?? null,
        commit: (agent.workspacePosition ?? agent.workspaceCheckpoint)?.commit ?? null,
        canResume: reason === null,
        detail:
          reason ??
          (managedSendPending
            ? managedSendError
            : "The original agent is idle in its verified workspace."),
        waitId,
      } satisfies WaitingAgent;
    });
  const checkedMachines = Effect.gen(function* () {
    const machines = yield* check;
    const linked = (yield* placementSettings).machines;
    const records = yield* store.list.pipe(Effect.mapError(storeFailure));
    // Agents on a machine that is no longer linked cannot be resumed or moved here.
    const held = records.filter(
      (agent) => agent.state === "open" && agent.waitId && linked[agent.machineId] !== undefined,
    );
    // One shell per machine shows which held threads are still live there.
    const liveThreads = new Map<string, ReadonlySet<string> | null>();
    for (const machineId of new Set(held.map((agent) => agent.machineId))) {
      const snapshot = yield* Effect.result(shell(machineId));
      liveThreads.set(
        machineId,
        snapshot._tag === "Success"
          ? new Set(
              snapshot.success.threads
                // A settled thread can be woken by a follow-up, so its hold still matters.
                .filter((thread) => thread.archivedAt === null)
                .map((thread) => thread.id),
            )
          : null,
      );
    }
    const waitingAgents = yield* Effect.forEach(
      held,
      (agent) =>
        Effect.gen(function* () {
          const live = liveThreads.get(agent.machineId);
          // A finished or removed thread cannot resume. A handoff archives its source.
          if (live && !live.has(agent.threadId) && !agent.handoff) return [];
          // Refresh clears an automatic hold the machine now verifies, as a poll would.
          const current = live
            ? yield* withRemoteAgentLock(
                agent.threadId,
                recoverOutageHold({ workspace }, store, agent),
              ).pipe(Effect.mapError(storeFailure))
            : agent;
          if (!current?.waitId || current.state !== "open") return [];
          return [yield* waitingStatus(current, current.waitId)];
        }),
      { concurrency: 2 },
    );
    return { machines, waitingAgents: waitingAgents.flat() };
  });
  const resume = (threadId: string, waitId: string) =>
    Effect.gen(function* () {
      const agent = Option.getOrNull(
        yield* store.get(threadId).pipe(Effect.mapError(storeFailure)),
      );
      const stale = () =>
        new AgentMachinesError({
          detail: "This agent's waiting state changed. Refresh Agent machines.",
        });
      if (!agent || agent.state !== "open") return yield* stale();
      if (agent.waitId == null && agent.lastResumedWaitId === waitId) return;
      if (agent.waitId !== waitId || agent.handoff) return yield* stale();
      const status = yield* waitingStatus(agent, waitId);
      if (!status.canResume) return yield* new AgentMachinesError({ detail: status.detail });
      const availableSince = DateTime.formatIso(yield* DateTime.now);
      const updated = Option.getOrNull(
        yield* store
          .update(threadId, (current) =>
            !current.handoff &&
            current.waitId === waitId &&
            current.state === "open" &&
            current.inFlight === null
              ? {
                  ...current,
                  waitId: null,
                  availableSince,
                  lastResumedWaitId: waitId,
                  resumeCheckpoint: agent.workspaceCheckpoint ?? null,
                }
              : current,
          )
          .pipe(Effect.mapError(storeFailure)),
      );
      if (!updated || updated.waitId != null || updated.lastResumedWaitId !== waitId)
        return yield* stale();
    });

  /** Stops waiting for a held agent that will not resume. Its queued messages are dropped. */
  const dismiss = (threadId: string, waitId: string) =>
    Effect.gen(function* () {
      const changed = new AgentMachinesError({
        detail: "This agent's waiting state changed. Refresh Agent machines.",
      });
      const agent = Option.getOrNull(
        yield* store.get(threadId).pipe(Effect.mapError(storeFailure)),
      );
      if (!agent || agent.state !== "open" || agent.waitId !== waitId) return yield* changed;
      // A queued result belongs to this agent's manager and must still be delivered.
      const queuedResult = (record: RemoteAgentRecord) =>
        record.queuedSends.some((send) =>
          send.messageId.startsWith(`cp-remote-send:${record.threadId}:result:`),
        );
      const blocker = agent.handoff
        ? "Retry or recover the handoff first."
        : agent.stoppingAt
          ? "Stop is pending on this machine."
          : agent.inFlight !== null
            ? "Wait for the outstanding result to be collected."
            : queuedResult(agent)
              ? "Wait for its queued result to reach its manager."
              : null;
      if (blocker) return yield* new AgentMachinesError({ detail: blocker });
      const endedAt = DateTime.formatIso(yield* DateTime.now);
      const updated = Option.getOrNull(
        yield* store
          .update(threadId, (current) =>
            current.state === "open" &&
            current.waitId === waitId &&
            !current.handoff &&
            !current.stoppingAt &&
            current.inFlight === null &&
            !queuedResult(current)
              ? {
                  // The bridge tells each queued sender and then clears the queue.
                  ...current,
                  state: "lost",
                  endedAt,
                  waitId: null,
                  lastPhase: "failed",
                }
              : current,
          )
          .pipe(Effect.mapError(storeFailure)),
      );
      if (updated?.state !== "lost") return yield* changed;
    });

  const moveError = (detail: string) => new AgentMachinesError({ detail });
  const dispatchHandoff = (id: string, command: PeerCommand) =>
    withPeer(id, ({ baseUrl, token }) => dispatchPeerCommand(baseUrl, token, command), true);
  const releaseThread = (
    id: string,
    threadId: string,
    waitId: string,
    role: "source" | "destination",
    key: string,
  ) =>
    dispatchHandoff(id, {
      type: "thread.unarchive",
      threadId: ThreadId.make(threadId),
      commandId: CommandId.make(`cp-handoff-release:${role}:${waitId}`),
      handoffRelease: { waitId, role, key },
    });
  const handoffUpdate = (
    threadId: string,
    waitId: string,
    change: (
      record: RemoteAgentRecord,
      intent: NonNullable<RemoteAgentRecord["handoff"]>,
    ) => RemoteAgentRecord,
  ) =>
    Effect.gen(function* () {
      let applied = false;
      const saved = Option.getOrNull(
        yield* store
          .update(threadId, (latest) => {
            if (
              latest.waitId !== waitId ||
              latest.handoff?.waitId !== waitId ||
              latest.state !== "open" ||
              latest.stoppingAt ||
              latest.inFlight
            )
              return latest;
            applied = true;
            return change(latest, latest.handoff);
          })
          .pipe(Effect.mapError(storeFailure)),
      );
      if (!applied || !saved)
        return yield* moveError("The waiting agent changed. Refresh Waiting agents.");
      return saved;
    });
  const activate = (record: RemoteAgentRecord, waitId: string) =>
    Effect.gen(function* () {
      const intent = record.handoff;
      if (
        intent?.phase !== "committed" ||
        !intent.destinationKey ||
        intent.destinationId !== record.machineId
      )
        return yield* moveError("Destination ownership is unconfirmed.");
      const destinationThread = () =>
        withPeer(
          record.machineId,
          ({ baseUrl, token }) =>
            fetchHandoffThread(baseUrl, token, record.peerProjectId, record.threadId, waitId),
          true,
        );
      if ((yield* destinationThread()).thread.archivedAt) {
        const workspace = yield* withPeer(
          record.machineId,
          ({ baseUrl, token }) =>
            fetchHandoffWorkspace(baseUrl, token, record.peerProjectId, record.threadId, waitId),
          true,
        );
        if (
          workspace.root !== intent.targetRoot ||
          workspace.branch !== intent.branch ||
          workspace.commit !== intent.commit ||
          workspace.digest !== intent.digest
        ) {
          return yield* moveError(
            "Restore the verified destination checkout before retrying activation.",
          );
        }
      }
      yield* releaseThread(
        record.machineId,
        record.threadId,
        waitId,
        "destination",
        intent.destinationKey,
      );
      const active = (yield* destinationThread()).thread;
      if (active.archivedAt || active.projectId !== record.peerProjectId)
        return yield* moveError("Destination activation is unconfirmed. Retry activation.");
      yield* handoffUpdate(record.threadId, waitId, (latest) => ({
        ...latest,
        handoff: null,
        waitId: null,
        lastResumedWaitId: waitId,
      }));
    });

  const releaseHash = (key: string) => NodeCrypto.createHash("sha256").update(key).digest("hex");

  const recoverHandoff = (threadId: string, waitId: string) =>
    withRemoteAgentLock(
      threadId,
      Effect.gen(function* () {
        const record = Option.getOrNull(
          yield* store.get(threadId).pipe(Effect.mapError(storeFailure)),
        );
        if (record?.manager === true) return yield* moveError(managerHandoffError);
        if (record?.lastRecoveredWaitId === waitId) return;
        if (!record?.handoff) return yield* moveError("This handoff is no longer pending.");
        const intent = record.handoff;
        if (
          record.waitId !== waitId ||
          !intent.phase ||
          intent.phase === "committed" ||
          !intent.sourceKey
        )
          return yield* moveError(
            "The original machine cannot be recovered from this ownership state.",
          );
        const source = () =>
          withPeer(
            record.machineId,
            ({ baseUrl, token }) =>
              fetchHandoffThread(baseUrl, token, record.peerProjectId, threadId, waitId),
            true,
          );
        const original = (yield* source()).thread;
        if (original.projectId !== record.peerProjectId || original.settledAt != null)
          return yield* moveError("Verify the original thread before recovery.");
        if (intent.phase === "prepared") {
          if (original.archivedAt)
            return yield* moveError(
              "The original thread is archived. Recovery requires its fence receipt.",
            );
        } else {
          // Commit to rollback before revealing the source release key. From here the
          // destination activation key can never be sent, even after a lost response.
          yield* handoffUpdate(threadId, waitId, (latest, move) => ({
            ...latest,
            handoff: { ...move, phase: "recovering" },
          }));
          yield* releaseThread(record.machineId, threadId, waitId, "source", intent.sourceKey);
          if ((yield* source()).thread.archivedAt)
            return yield* moveError("The original machine has not confirmed recovery.");
        }
        // Rotate the wait ID so delayed clicks or receipts cannot restart this move.
        yield* handoffUpdate(threadId, waitId, (latest) => ({
          ...latest,
          handoff: null,
          waitId: NodeCrypto.randomUUID(),
          lastRecoveredWaitId: waitId,
          ...(intent.phase !== "prepared" && intent.replacementKey
            ? {
                abandonedHolds: [
                  ...(latest.abandonedHolds ?? []),
                  {
                    destinationId: intent.destinationId,
                    projectId: intent.projectId,
                    waitId,
                    key: intent.replacementKey,
                  },
                ],
              }
            : {}),
          workspaceCheckpoint: {
            root: intent.sourceRoot,
            branch: intent.branch,
            commit: intent.commit,
            digest: intent.digest,
          },
        }));
      }).pipe(Effect.mapError((e) => moveError(e.detail))),
    );

  const moveWaiting = (threadId: string, waitId: string, destinationId: string) =>
    withRemoteAgentLock(
      threadId,
      Effect.gen(function* () {
        const record = Option.getOrNull(
          yield* store.get(threadId).pipe(Effect.mapError(storeFailure)),
        );
        if (record?.manager === true) return yield* moveError(managerHandoffError);
        if (
          record?.lastResumedWaitId === waitId &&
          record.machineId === destinationId &&
          !record.waitId
        )
          return;
        if (record && hasManagedSend(record)) return yield* moveError(managedSendError);
        if (
          record?.waitId === waitId &&
          record.handoff?.phase === "committed" &&
          record.machineId === destinationId
        )
          return yield* activate(record, waitId);
        if (record?.handoff && (!record.handoff.phase || record.handoff.phase === "recovering"))
          return yield* moveError("Complete original-machine recovery before another move.");
        if (
          !record ||
          record.state !== "open" ||
          record.waitId !== waitId ||
          record.inFlight ||
          record.stoppingAt ||
          record.machineId === destinationId ||
          (record.handoff && record.handoff.destinationId !== destinationId)
        )
          return yield* moveError(
            "This handoff is stale or the agent still has outstanding work. Refresh Waiting agents.",
          );
        const settings = yield* placementSettings;
        const destination = settings.machines[destinationId];
        if (!destination?.enabled) return yield* moveError("Select an enabled linked destination.");
        const sourceId = record.machineId;
        const home = Option.getOrNull(
          yield* snapshots
            .getProjectShellById(ProjectId.make(record.homeProjectId))
            .pipe(Effect.mapError(storeFailure)),
        );
        if (!home?.repositoryIdentity?.canonicalKey || home.assistant?.archivedAt != null)
          return yield* moveError("The home Project needs a verified repository identity.");
        const sourceShell = yield* shell(sourceId, { fresh: true });
        const sourceProject = sourceShell.projects.find(
          (project) => project.id === record.peerProjectId,
        );
        if (
          sourceProject?.repositoryIdentity?.canonicalKey !== home.repositoryIdentity.canonicalKey
        )
          return yield* moveError("The original Project repository identity changed.");
        const targetShell = yield* shell(destinationId, { fresh: true });
        const match = matchPeerProject(home, targetShell.projects, true);
        if (
          match.kind !== "matched" ||
          (record.handoff && match.projectId !== record.handoff.projectId)
        )
          return yield* moveError("Register an unambiguous destination checkout of this Project.");
        const targetProject = match.projectId;
        const priorHolds = (record.abandonedHolds ?? []).filter(
          (h) => h.destinationId === destinationId && h.projectId === targetProject,
        );
        const existing = targetShell.threads.find((thread) => thread.id === threadId);
        if (
          !record.handoff &&
          existing &&
          !(priorHolds.length && existing.archivedAt && existing.projectId === targetProject)
        )
          return yield* moveError("A thread with this identity already exists on the destination.");
        const destinationBusy = targetShell.threads.some(
          (thread) =>
            thread.id !== threadId &&
            thread.projectId === targetProject &&
            thread.archivedAt === null &&
            (isThreadBusy(thread) ||
              thread.backgroundLiveness != null ||
              thread.hasPendingApprovals ||
              thread.hasPendingUserInput),
        );
        if (destinationBusy)
          return yield* moveError("Wait for other agents in the destination Project to finish.");

        const sourceDetail = () =>
          withPeer(
            sourceId,
            ({ baseUrl, token }) =>
              fetchHandoffThread(baseUrl, token, record.peerProjectId, threadId, waitId),
            true,
          );
        const source = (yield* sourceDetail()).thread;
        if (!source || source.projectId !== record.peerProjectId || source.settledAt != null)
          return yield* moveError("The original agent is missing or settled.");
        // The scoped source endpoint returns an archived row only with this wait's durable fence.
        const fence = source.archivedAt !== null;
        if (source.archivedAt && !record.handoff)
          return yield* moveError("The original agent was archived independently.");
        const proof = (id: string, projectId: string, agent?: string) =>
          withPeer(
            id,
            ({ baseUrl, token }) =>
              fetchHandoffWorkspace(baseUrl, token, projectId, agent, agent ? waitId : undefined),
            true,
          );
        const prior = record.workspacePosition ?? record.workspaceCheckpoint;
        if (!prior)
          return yield* moveError(
            "No original branch and commit were recorded before this agent went offline.",
          );
        const before = yield* proof(sourceId, record.peerProjectId, threadId);
        const target = yield* proof(destinationId, targetProject);
        if (
          !before.heldHandoff ||
          !target.heldHandoff ||
          ((!record.handoff || record.handoff.replacementKey) && !target.reusableHandoff)
        )
          return yield* moveError(
            "Update both machines to a version that supports held agent handoffs.",
          );
        const same = (a: Pick<typeof before, "branch" | "commit" | "digest">, b: typeof before) =>
          a.branch === b.branch && a.commit === b.commit && a.digest === b.digest;
        if (
          !same(before, target) ||
          (source.branch && source.branch !== before.branch) ||
          before.root !== prior.root ||
          before.branch !== prior.branch ||
          before.commit !== prior.commit ||
          (record.handoff &&
            (!same(record.handoff, before) ||
              before.root !== record.handoff.sourceRoot ||
              target.root !== record.handoff.targetRoot))
        )
          return yield* moveError(
            "Prepare a matching destination checkout, including its branch, commit, index and untracked files.",
          );
        const ready = yield* withPeer(
          destinationId,
          ({ baseUrl, token }) =>
            fetchPeerReadiness(
              baseUrl,
              token,
              targetProject,
              source.modelSelection.instanceId,
              source.modelSelection.model,
            ),
          true,
        );
        const missing = missingReadiness(ready, settings.projectRequirements?.[home.id] ?? []);
        if (!ready.modelSelection || missing)
          return yield* moveError(
            missing ?? "The original model is unavailable on this destination.",
          );
        const timestamp = record.handoff?.createdAt ?? DateTime.formatIso(yield* DateTime.now);
        const intent = record.handoff ?? {
          phase: "prepared" as const,
          sourceKey: NodeCrypto.randomUUID(),
          destinationKey: NodeCrypto.randomUUID(),
          replacementKey: NodeCrypto.randomUUID(),
          waitId,
          destinationId,
          projectId: targetProject,
          sourceRoot: before.root,
          targetRoot: target.root,
          branch: before.branch,
          commit: before.commit,
          digest: before.digest,
          createdAt: timestamp,
        };
        const current = Option.getOrNull(
          yield* store
            .update(threadId, (latest) =>
              latest.machineId === sourceId &&
              latest.waitId === waitId &&
              latest.state === "open" &&
              !latest.inFlight &&
              !latest.stoppingAt
                ? { ...latest, handoff: latest.handoff ?? intent }
                : latest,
            )
            .pipe(Effect.mapError(storeFailure)),
        );
        if (current?.handoff?.destinationId !== destinationId)
          return yield* moveError("The agent changed before handoff.");
        if (!intent.sourceKey || !intent.destinationKey)
          return yield* moveError("Missing handoff ownership receipt.");
        const tid = ThreadId.make(threadId);
        if (!fence) {
          const original = yield* workspace(sourceId, record.peerProjectId, threadId, true);
          if (!original.idle)
            return yield* moveError("Wait for the original agent to finish before moving it.");
          yield* handoffUpdate(threadId, waitId, (latest, move) => ({
            ...latest,
            handoff: { ...move, phase: "fencing" },
          }));
          if (source.session && source.session.status !== "stopped") {
            yield* dispatchHandoff(sourceId, {
              type: "thread.session.stop",
              handoffWaitId: waitId,
              commandId: CommandId.make(`cp-handoff-stop:${waitId}:${source.updatedAt}`),
              threadId: tid,
              createdAt: timestamp,
            });
          }
          const stopped = (yield* sourceDetail()).thread;
          if (!stopped || (stopped.session && stopped.session.status !== "stopped"))
            return yield* moveError(
              "Waiting for the original session to stop. Retry this handoff.",
            );
          yield* dispatchHandoff(sourceId, {
            type: "thread.archive",
            commandId: CommandId.make(`cp-handoff-fence:${waitId}:${stopped.updatedAt}`),
            threadId: tid,
            handoff: {
              waitId,
              expectedUpdatedAt: stopped.updatedAt,
              releaseHash: releaseHash(intent.sourceKey),
            },
          });
        }
        const sealed = (yield* sourceDetail()).thread;
        const sourceReceipt = sealed.activities.find(
          (activity) =>
            activity.kind === "agent.handoff.fenced" &&
            activity.id === `cp-handoff-fence:${waitId}`,
        )?.payload as { releaseHash?: string } | undefined;
        if (!sealed.archivedAt || sourceReceipt?.releaseHash !== releaseHash(intent.sourceKey))
          return yield* moveError("The original machine has not confirmed its execution fence.");
        yield* handoffUpdate(threadId, waitId, (latest, move) => ({
          ...latest,
          handoff: { ...move, phase: "fenced" },
        }));
        if (
          !same(before, yield* proof(sourceId, record.peerProjectId, threadId)) ||
          !same(target, yield* proof(destinationId, targetProject))
        )
          return yield* moveError(
            "Workspace contents changed. Execution is held on both machines.",
          );
        const homeMachine = (yield* environment.getDescriptor).environmentId;
        const previousHold = source.activities.find(
          (activity) => activity.kind === "agent.handoff.held",
        );
        const previous = (previousHold?.payload as { transcript?: unknown } | undefined)
          ?.transcript;
        // Read after the fence: the original can still store text until it is archived.
        const transcript = sealed.messages
          .filter(
            (message) =>
              (message.role === "user" || message.role === "assistant") &&
              !isProgressExchange(message),
          )
          .reduce(
            (recent, message) =>
              [recent, `${message.role}: ${message.text.slice(-HANDOFF_TRANSCRIPT_MAX_CHARS)}`]
                .filter(Boolean)
                .join("\n")
                .slice(-HANDOFF_TRANSCRIPT_MAX_CHARS),
            typeof previous === "string" ? previous.slice(-HANDOFF_TRANSCRIPT_MAX_CHARS) : "",
          );
        const hold = {
          transcript,
          waitId,
          machineId: homeMachine,
          projectId: home.id,
          releaseHash: releaseHash(intent.destinationKey),
          ...(intent.replacementKey ? { replacementHash: releaseHash(intent.replacementKey) } : {}),
        };
        yield* dispatchHandoff(destinationId, {
          handoffHold: hold,
          ...(priorHolds.length
            ? { replaceHolds: priorHolds.map(({ waitId, key }) => ({ waitId, key })) }
            : {}),
          type: "thread.create",
          commandId: CommandId.make(`cp-handoff-create:${waitId}`),
          threadId: tid,
          projectId: ProjectId.make(targetProject),
          title: record.title,
          modelSelection: ready.modelSelection,
          runtimeMode: record.runtimeMode,
          interactionMode: sealed.interactionMode,
          branch: target.branch,
          worktreePath: null,
          createdAt: timestamp,
        });
        const landed = (yield* withPeer(
          destinationId,
          ({ baseUrl, token }) =>
            fetchHandoffThread(baseUrl, token, targetProject, threadId, waitId),
          true,
        )).thread;
        const held = landed.activities.find(
          (a) => a.kind === "agent.handoff.held" && a.id === `cp-handoff-hold:${waitId}`,
        )?.payload as Partial<typeof hold> | undefined;
        const landedProof = yield* proof(destinationId, targetProject, threadId);
        if (
          !landed ||
          landed.projectId !== targetProject ||
          !landed.archivedAt ||
          held?.releaseHash !== hold.releaseHash ||
          (hold.replacementHash && held.replacementHash !== hold.replacementHash) ||
          held?.machineId !== homeMachine ||
          held?.projectId !== home.id ||
          held?.transcript !== transcript ||
          landed.settledAt ||
          !same(target, landedProof) ||
          landedProof.root !== target.root
        )
          return yield* moveError("Destination verification failed. The original remains fenced.");
        const committed = Option.getOrNull(
          yield* store
            .update(threadId, (latest) =>
              latest.machineId === sourceId &&
              latest.handoff?.waitId === waitId &&
              latest.handoff.phase === "fenced" &&
              latest.state === "open" &&
              !latest.stoppingAt &&
              latest.inFlight === null
                ? {
                    ...latest,
                    machineId: destinationId,
                    machineLabel: destination.label,
                    peerProjectId: targetProject,
                    peerCreatedAt: landed.createdAt,
                    handoff: { ...latest.handoff, phase: "committed" },
                    abandonedHolds:
                      latest.abandonedHolds?.filter(
                        (h) => h.destinationId !== destinationId || h.projectId !== targetProject,
                      ) ?? [],
                    handoffHomeMachine: homeMachine,
                    handoffContext: null,
                    waitId,
                    workspaceRoot: target.root,
                    workspacePosition: target,
                    workspaceCheckpoint: target,
                    resumeCheckpoint: target,
                    workspaceObservedFor: landed.updatedAt,
                    lastPhase: "idle",
                    queuedSends: latest.queuedSends.map(
                      ({ baselineTurnId: _baseline, ...item }) => item,
                    ),
                  }
                : latest,
            )
            .pipe(Effect.mapError(storeFailure)),
        );
        if (committed?.machineId !== destinationId)
          return yield* moveError("Ownership changed during handoff. Inspect both threads.");
        yield* activate(committed, waitId);
      }).pipe(Effect.mapError((e) => moveError(e.detail))),
    );

  const manage: AgentMachinesShape["manage"] = (input) =>
    Effect.gen(function* () {
      switch (input.action) {
        case "link": {
          const linked = yield* link(input);
          return { linked, machines: yield* check };
        }
        case "coordinatorMove":
          return yield* new AgentMachinesError({ detail: "Use the coordinator move service." });
        case "linkBack":
          // Needs this server's own pairing and the reach route; ws.ts sends it to AssistantHome.
          return yield* new AgentMachinesError({ detail: "Link back is not available here." });
        case "unlink": {
          yield* unlink(input.id);
          return { machines: yield* check };
        }
        case "recoverHandoff":
          yield* withAgentWriter(input.threadId, recoverHandoff(input.threadId, input.waitId));
          return yield* checkedMachines;
        case "resume":
          if (input.destinationId)
            yield* withAgentWriter(
              input.threadId,
              moveWaiting(input.threadId, input.waitId, input.destinationId),
            );
          else
            yield* withAgentWriter(
              input.threadId,
              withRemoteAgentLock(input.threadId, resume(input.threadId, input.waitId)),
            );
          return yield* checkedMachines;
        case "dismiss":
          yield* withAgentWriter(
            input.threadId,
            withRemoteAgentLock(input.threadId, dismiss(input.threadId, input.waitId)),
          );
          return yield* checkedMachines;
        case "check":
          return yield* checkedMachines;
      }
    });

  const inFlightPlans = new Set<string>();
  const syncClaudePlans = Effect.gen(function* () {
    const owner = (yield* settingsService.getSettings).claudePlanOwnerEnvironmentId;
    if (!owner) return;
    const self = yield* environment.getEnvironmentId;
    if (self !== owner) return;
    const peers = Object.keys((yield* placementSettings).machines).filter((id) => id !== owner);
    if (!peers.length) return;
    const server = yield* ServerConfig;
    return yield* reconcileClaudePlans(
      server.stateDir,
      self,
      owner,
      peers,
      (peer, assignment) =>
        withPeer(
          peer,
          ({ baseUrl, token }) => sendClaudePlanAssignment(baseUrl, token, assignment),
          false,
          "plan",
        ).pipe(
          Effect.catch((error) =>
            Effect.succeed({
              status:
                error.kind === "incompatible" ? ("updateRequired" as const) : ("waiting" as const),
              running: null,
            }),
          ),
        ),
      inFlightPlans,
    );
  });
  const serverConfig = yield* Effect.serviceOption(ServerConfig);
  const pathService = yield* Effect.serviceOption(Path.Path);
  if (Option.isSome(serverConfig) && Option.isNone(pathService))
    yield* Effect.logWarning("Claude plan sync is off: the Path service was not provided.");

  return {
    manage,
    syncClaudePlans:
      Option.isSome(serverConfig) && Option.isSome(pathService)
        ? syncClaudePlans.pipe(
            Effect.provideService(ServerConfig, serverConfig.value),
            Effect.provideService(Path.Path, pathService.value),
            Effect.ignoreCause,
          )
        : Effect.void,
    resolveModel: (id, projectId, base, requested, estimate) =>
      withPeer(id, ({ baseUrl, token }) =>
        fetchPeerReadiness(
          baseUrl,
          token,
          projectId,
          base.instanceId,
          requested ?? base.model,
          estimate,
          "model",
        ).pipe(
          Effect.flatMap(({ modelSelection }) =>
            modelSelection
              ? Effect.succeed(
                  modelSelection.instanceId === base.instanceId &&
                    modelSelection.model === base.model
                    ? base
                    : modelSelection,
                )
              : Effect.fail(
                  new PeerError({
                    kind: "rejected",
                    detail:
                      "The destination could not verify the requested model and provider login.",
                  }),
                ),
          ),
        ),
      ),
    workspace,
    placementInputs,
    shell,
    thread: (machineId, threadId, turnLimit, beforeCursor, decisionRequest, includeArchived) =>
      withPeer(machineId, ({ baseUrl, token }) =>
        fetchPeerThread(
          baseUrl,
          token,
          threadId,
          turnLimit,
          beforeCursor,
          decisionRequest,
          includeArchived,
        ),
      ),
    dispatch: (machineId, command, estimate, manager, bundledCreate) =>
      withPeer(
        machineId,
        ({ baseUrl, token }) =>
          dispatchPeerCommand(baseUrl, token, command, estimate, manager, bundledCreate),
        manager ? "remoteManager" : false,
      ),
    markNeedsRelink: (machineId) =>
      record(machineId, {
        status: "needs-relink",
        detail: "The linked machine refused the token.",
      }).pipe(Effect.asVoid),
    homeLabel: environment.getDescriptor.pipe(Effect.map((descriptor) => descriptor.label)),
    cachedShell: (id) => shells.get(id)?.snapshot,
    statusCardFor: (id) => identities.get(id)?.statusCard,
    statusActionsFor: (id) => identities.get(id)?.statusActions,
    statusQuestionsFor: (id) => identities.get(id)?.statusQuestions,
    managerInstructionsFor: (id) => identities.get(id)?.managerInstructions,
    linked: settingsService.getSettings.pipe(
      Effect.map((settings) =>
        Object.entries(settings.agentPlacement.machines).map(([id, config]) => ({
          id,
          label: config.label,
        })),
      ),
      Effect.orElseSucceed(() => []),
    ),
    reach: (machineId, body, options) =>
      Effect.suspend(() => {
        let posted = false;
        return Effect.gen(function* () {
          const failed = health.get(machineId);
          const now = yield* nowMs;
          // After a timeout the next call still goes out: a move's abort or commit must not be held back.
          if (
            failed !== undefined &&
            failed.status !== "connected" &&
            failed.timedOut !== true &&
            options?.fresh !== true &&
            now - failed.checkedAtMs < REACH_OFFLINE_TTL_MS
          ) {
            return yield* new PeerError({
              kind: failed.status === "needs-relink" ? "unauthorized" : "unreachable",
              detail: failed.detail ?? "The linked machine is unavailable.",
            });
          }
          return yield* withPeer(machineId, ({ baseUrl, token }) =>
            Effect.suspend(() => {
              posted = true;
              return postPeerReach(baseUrl, token, body, options?.timeout);
            }),
          );
        }).pipe(
          Effect.mapError((error) =>
            // A check that was cut short came before the request, so this never left.
            posted || (error.code && error.code !== CUT_SHORT)
              ? error
              : new PeerError({ kind: error.kind, detail: error.detail, code: NOT_SENT }),
          ),
        );
      }),
    peerHostResources: (machineId, options) =>
      Effect.gen(function* () {
        const failed = health.get(machineId);
        const now = yield* nowMs;
        if (
          options?.fresh !== true &&
          failed !== undefined &&
          failed.status !== "connected" &&
          now - failed.checkedAtMs < OFFLINE_TTL_MS
        ) {
          return yield* new PeerError({
            kind:
              failed.status === "needs-relink"
                ? "unauthorized"
                : failed.status === "incompatible"
                  ? "incompatible"
                  : failed.status === "wrong-environment"
                    ? "wrong-environment"
                    : "unreachable",
            detail: failed.detail ?? "The linked machine is unavailable.",
          });
        }
        return yield* withPeer(
          machineId,
          ({ baseUrl, token }) => fetchPeerHostResourcesSnapshot(baseUrl, token),
          false,
          "telemetry",
        );
      }),
    healthOf: (machineId) =>
      Effect.sync(() => {
        const known = health.get(machineId);
        const seen = lastSeen.get(machineId);
        return {
          status: known?.status ?? "unknown",
          detail: known?.detail ?? null,
          lastSeenAt: seen === undefined ? null : DateTime.formatIso(DateTime.makeUnsafe(seen)),
        } satisfies MachineHealth;
      }),
    renewDueTokens,
    linksChanged: Queue.take(linkChanges).pipe(Effect.asVoid),
    isReachable: (machineId) =>
      Effect.sync(() => health.get(machineId)?.status).pipe(
        Effect.map((status) => status === undefined || status === "connected"),
      ),
  } satisfies AgentMachinesShape;
});

export const AgentMachinesLive = Layer.effect(AgentMachines, make);

/** Keeps every link renewed while this server runs; see `renewDueTokens`. */
export const AgentMachineLinkRenewalLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const machines = yield* AgentMachines;
    if (machines.syncClaudePlans)
      yield* forkParked(
        machines.syncClaudePlans.pipe(Effect.repeat(Schedule.spaced("30 seconds"))),
      );
    yield* forkParked(
      Effect.gen(function* () {
        while (true) {
          const waitMs = yield* machines.renewDueTokens;
          yield* Effect.raceFirst(Effect.sleep(Duration.millis(waitMs)), machines.linksChanged);
        }
      }),
    );
  }),
);
