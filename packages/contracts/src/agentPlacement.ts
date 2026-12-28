import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

const positiveDemand = Schema.Int.check(Schema.isGreaterThan(0));
export const AgentExecutionCapabilities = Schema.Struct({
  worker: Schema.Boolean,
  manager: Schema.Boolean,
  standing: Schema.Boolean,
});
export type AgentExecutionCapabilities = typeof AgentExecutionCapabilities.Type;

export const AgentWorkloadEstimate = Schema.Struct({
  workload: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  bytes: positiveDemand,
  millicores: positiveDemand,
});
export type AgentWorkloadEstimate = typeof AgentWorkloadEstimate.Type;

export function matchesAgentEstimate(
  stored: AgentWorkloadEstimate | undefined,
  supplied: AgentWorkloadEstimate,
): boolean {
  return (
    stored?.workload === supplied.workload &&
    stored.bytes === supplied.bytes &&
    stored.millicores === supplied.millicores
  );
}

// Fork-owned. Where a coordinator's new agents run. See
// docs/internals/multi-machine-agents.md. Imports only baseSchemas so
// settings.ts and rpc.ts can import this module without a cycle.

/**
 * `local` starts every agent on this machine (today's behaviour), `single`
 * sends them all to one machine, `balanced` spreads them by load.
 */
export const AgentPlacementMode = Schema.Literals(["local", "single", "balanced", "priority"]);
export type AgentPlacementMode = typeof AgentPlacementMode.Type;
export const DEFAULT_AGENT_PLACEMENT_MODE: AgentPlacementMode = "local";

/** The same vocabulary as the client's Load balancing: Prefer, Normal, Less often, Manual only. */
export const AgentMachinePreference = Schema.Literals([100, 50, 25, 0]);
export type AgentMachinePreference = typeof AgentMachinePreference.Type;
export const DEFAULT_AGENT_MACHINE_PREFERENCE: AgentMachinePreference = 50;

/** The linked machine's environment id, as its own descriptor reports it. */
export const AgentMachineId = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
export type AgentMachineId = typeof AgentMachineId.Type;

/** What the user picks for "this machine" in `singleMachineId`. */
export const LOCAL_AGENT_MACHINE = "local";

/** A linked machine. Its bearer token lives in the server secret store, never here. */
export const AgentMachineConfig = Schema.Struct({
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  /** https, or http to a loopback, private-range or tailnet host. */
  baseUrl: TrimmedNonEmptyString.check(Schema.isMaxLength(2048)),
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  preference: AgentMachinePreference.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AGENT_MACHINE_PREFERENCE)),
  ),
});
export type AgentMachineConfig = typeof AgentMachineConfig.Type;

const MachineOrder = Schema.Array(AgentMachineId).check(Schema.isMinLength(1), Schema.isUnique());

export const AgentIntegration = Schema.Literals([
  "gh",
  "sentry",
  "readReplica",
  "eas",
  "vercel",
  "posthog",
  "mcp",
]);
export type AgentIntegration = typeof AgentIntegration.Type;
const RequiredIntegrations = Schema.Array(AgentIntegration).check(Schema.isUnique());

export const AgentPlacementSettings = Schema.Struct({
  projectRequirements: Schema.optionalKey(
    Schema.Record(TrimmedNonEmptyString, RequiredIntegrations),
  ),
  machineOrder: Schema.optionalKey(MachineOrder),
  projectMachineOrders: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, MachineOrder)),
  mode: AgentPlacementMode.pipe(Schema.withDecodingDefault(Effect.succeed("local" as const))),
  /** For `single`: a machine id, or `local`. Null reads as this machine. */
  singleMachineId: Schema.NullOr(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** This machine's weight in `balanced`. */
  localPreference: AgentMachinePreference.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AGENT_MACHINE_PREFERENCE)),
  ),
  /** Use this machine when no other is eligible. An explicit machine never falls back. */
  allowLocalFallback: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  machines: Schema.Record(AgentMachineId, AgentMachineConfig).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
});
export type AgentPlacementSettings = typeof AgentPlacementSettings.Type;

/** Per-entry `machines`, like `usageLimitSources`: `null` removes an entry. */
export const AgentPlacementSettingsPatch = Schema.Struct({
  projectRequirements: Schema.optionalKey(
    Schema.Record(TrimmedNonEmptyString, Schema.NullOr(RequiredIntegrations)),
  ),
  machineOrder: Schema.optionalKey(MachineOrder),
  projectMachineOrders: Schema.optionalKey(
    Schema.Record(TrimmedNonEmptyString, Schema.NullOr(MachineOrder)),
  ),
  mode: Schema.optionalKey(AgentPlacementMode),
  singleMachineId: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  localPreference: Schema.optionalKey(AgentMachinePreference),
  allowLocalFallback: Schema.optionalKey(Schema.Boolean),
  machines: Schema.optionalKey(Schema.Record(AgentMachineId, Schema.NullOr(AgentMachineConfig))),
});
export type AgentPlacementSettingsPatch = typeof AgentPlacementSettingsPatch.Type;

// ── RPC ────────────────────────────────────────────────────────────

export const CoordinatorCheckoutOption = Schema.Struct({
  projectId: TrimmedNonEmptyString,
  title: Schema.String,
  workspaceRoot: TrimmedNonEmptyString,
  repository: TrimmedNonEmptyString,
  blockedReason: Schema.optionalKey(Schema.String),
});
export type CoordinatorCheckoutOption = typeof CoordinatorCheckoutOption.Type;

export const CoordinatorMoveProgress = Schema.Struct({
  step: Schema.String,
  completed: Schema.optionalKey(NonNegativeInt),
  total: Schema.optionalKey(NonNegativeInt),
});
export type CoordinatorMoveProgress = typeof CoordinatorMoveProgress.Type;

export const CoordinatorMoveInput = Schema.Struct({
  progressId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(100))),
  action: Schema.Literal("coordinatorMove"),
  projectId: TrimmedNonEmptyString,
  operation: Schema.Literals(["status", "options", "preflight", "move", "retry", "rollback"]),
  destinationId: Schema.optionalKey(AgentMachineId),
  sourceCheckoutProjectId: Schema.optionalKey(TrimmedNonEmptyString),
  destinationProjectId: Schema.optionalKey(TrimmedNonEmptyString),
  moveId: Schema.optionalKey(TrimmedNonEmptyString),
  approvalDigest: Schema.optionalKey(TrimmedNonEmptyString),
});
export type CoordinatorMoveInput = typeof CoordinatorMoveInput.Type;

export const CoordinatorMoveStatus = Schema.Struct({
  supportsProgress: Schema.optionalKey(Schema.Boolean),
  progress: Schema.optionalKey(CoordinatorMoveProgress),
  phase: Schema.String,
  ownerId: Schema.String,
  moveId: Schema.optionalKey(Schema.String),
  destinationId: Schema.optionalKey(Schema.String),
  sourceCheckoutProjectId: Schema.optionalKey(TrimmedNonEmptyString),
  destinationProjectId: Schema.optionalKey(TrimmedNonEmptyString),
  sourceCheckouts: Schema.optionalKey(Schema.Array(CoordinatorCheckoutOption)),
  destinationProjects: Schema.optionalKey(Schema.Array(CoordinatorCheckoutOption)),
  incoming: Schema.optionalKey(Schema.Boolean),
  approvalDigest: Schema.optionalKey(TrimmedNonEmptyString),
  detail: Schema.String,
  ready: Schema.Boolean,
});
export type CoordinatorMoveStatus = typeof CoordinatorMoveStatus.Type;

// Both generations use protocol 1. Older readers require a completion time
// and reject the released state, so only opt-in callers can receive both.
const turnoverCapability = { supportsPendingTurnover: Schema.optionalKey(Schema.Boolean) };

export const AgentMachinesInput = Schema.Union([
  Schema.Struct({ ...turnoverCapability, ...CoordinatorMoveInput.fields }),
  Schema.Struct({
    ...turnoverCapability,
    action: Schema.Literal("link"),
    /** The pairing link created on the other machine. */
    pairingUrl: TrimmedNonEmptyString,
    /** Overrides the link's address when it is not reachable from this machine. */
    baseUrl: Schema.optionalKey(TrimmedNonEmptyString),
    /** Relinking: refuse a link that leads to any other machine than this one. */
    expectedId: Schema.optionalKey(AgentMachineId),
  }),
  Schema.Struct({ ...turnoverCapability, action: Schema.Literal("unlink"), id: AgentMachineId }),
  /**
   * Has a linked machine link this one back, so an Assistant on either can
   * reach the other: this machine mints a pairing credential and the other
   * redeems it at `baseUrl`, this machine's address as the other reaches it.
   */
  Schema.Struct({
    ...turnoverCapability,
    action: Schema.Literal("linkBack"),
    id: AgentMachineId,
    baseUrl: TrimmedNonEmptyString,
  }),
  Schema.Struct({ ...turnoverCapability, action: Schema.Literal("check") }),
  Schema.Struct({
    ...turnoverCapability,
    action: Schema.Literal("recoverHandoff"),
    threadId: TrimmedNonEmptyString,
    waitId: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    ...turnoverCapability,
    action: Schema.Literal("dismiss"),
    threadId: TrimmedNonEmptyString,
    waitId: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    ...turnoverCapability,
    action: Schema.Literal("dismissNotices"),
    /** The differences a person has seen. */
    ids: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    ...turnoverCapability,
    action: Schema.Literal("resume"),
    destinationId: Schema.optional(AgentMachineId),
    threadId: TrimmedNonEmptyString,
    waitId: TrimmedNonEmptyString,
  }),
]);
export type AgentMachinesInput = typeof AgentMachinesInput.Type;

export const AgentMachineStatusKind = Schema.Literals([
  "connected",
  "offline",
  "needs-relink",
  "incompatible",
  "wrong-environment",
]);
export type AgentMachineStatusKind = typeof AgentMachineStatusKind.Type;

/**
 * - `retrying`: the last renewal failed (machine offline); it is retried with backoff.
 * - `peer-outdated`: the linked machine runs a build without renewal; the token works until it expires.
 * - `stopped`: the linked machine refused the token (revoked or unlinked there, or renewed
 *   elsewhere), or it expired.
 * - `not-renewable`: linked with a general pairing link, not a machine link; it works until it
 *   expires.
 */
export const AgentMachineTokenRenewal = Schema.Literals([
  "retrying",
  "peer-outdated",
  "stopped",
  "not-renewable",
]);
export type AgentMachineTokenRenewal = typeof AgentMachineTokenRenewal.Type;

export const AgentMachinePairingInput = Schema.Struct({
  /** This machine's address as the machine that will redeem the link reaches it. */
  baseUrl: TrimmedNonEmptyString,
  /** Who the link is for, shown in Settings, Connections. */
  label: TrimmedNonEmptyString,
  /**
   * The environment id of the machine that will redeem it, when known (a
   * relink): its token is tagged for that machine, so unlinking it here
   * revokes it. Without it the link is an untagged machine link.
   */
  holderId: Schema.optionalKey(AgentMachineId.check(Schema.isPattern(/^[A-Za-z0-9._:-]{1,128}$/))),
});
export type AgentMachinePairingInput = typeof AgentMachinePairingInput.Type;

export const AgentMachinePairingResult = Schema.Struct({ pairingUrl: Schema.String });
export type AgentMachinePairingResult = typeof AgentMachinePairingResult.Type;

const JobText = TrimmedNonEmptyString.check(Schema.isMaxLength(512));

const ActivityTime = IsoDateTime.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/),
  Schema.makeFilter((value) => Number.isFinite(Date.parse(value))),
);

export const AgentMachineTurnover = Schema.Struct({
  projectId: JobText,
  assignmentId: JobText,
  phaseId: JobText,
  attempt: NonNegativeInt,
  owner: JobText,
  completedAt: Schema.optionalKey(ActivityTime),
  state: Schema.Literals(["started", "waiting", "released", "unknown"]),
  observedAt: Schema.optionalKey(ActivityTime),
  expiresAt: Schema.optionalKey(ActivityTime),
  releasedAt: Schema.optionalKey(ActivityTime),
  startedAt: Schema.optionalKey(ActivityTime),
  elapsedMs: Schema.optionalKey(NonNegativeInt),
  reason: Schema.optionalKey(JobText),
  duplicateReceipts: NonNegativeInt,
  delayedReceipts: NonNegativeInt,
});
export type AgentMachineTurnover = typeof AgentMachineTurnover.Type;

export const AgentCapacityWait = Schema.Struct({
  projectId: JobText,
  assignmentId: JobText,
  phaseId: JobText,
  measurement: JobText,
  nextCheckAt: Schema.optionalKey(ActivityTime),
});
export type AgentCapacityWait = typeof AgentCapacityWait.Type;

export const AgentMachineActivity = Schema.Struct({
  capacityWaits: Schema.optionalKey(Schema.Array(AgentCapacityWait)),
  reportedAt: ActivityTime,
  turnover: Schema.optionalKey(Schema.Array(AgentMachineTurnover)),
  agents: Schema.Array(
    Schema.Struct({
      projectId: Schema.String,
      projectName: Schema.String,
      peerProjectId: Schema.optionalKey(Schema.String),
      threadId: Schema.String,
      title: Schema.String,
      role: Schema.Literals(["manager", "worker"]),
    }),
  ),
  /** Omitted when the host cannot report supervised jobs. */
  jobs: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: JobText,
        ownerThreadId: JobText,
        projectId: JobText,
        peerProjectId: Schema.optionalKey(JobText),
        title: JobText,
      }),
    ),
  ),
  availableBytes: Schema.optionalKey(NonNegativeInt),
  totalMemoryBytes: Schema.optionalKey(NonNegativeInt),
  reservedBytes: Schema.optionalKey(NonNegativeInt),
  cpuCount: Schema.optionalKey(PositiveInt),
  cpuUtilization: Schema.optionalKey(
    Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  ),
  diskAvailableBytes: Schema.optionalKey(NonNegativeInt),
  diskIoBytesPerSecond: Schema.optionalKey(NonNegativeInt),
  memoryTight: Schema.optionalKey(Schema.Boolean),
  resourcesSampledAt: Schema.optionalKey(NonNegativeInt),
  reason: Schema.optionalKey(Schema.String),
});
export type AgentMachineActivity = typeof AgentMachineActivity.Type;

export const AgentMachineStatus = Schema.Struct({
  activity: Schema.optionalKey(AgentMachineActivity),
  lastReportedAt: Schema.optionalKey(IsoDateTime),
  id: AgentMachineId,
  status: AgentMachineStatusKind,
  detail: Schema.optionalKey(Schema.String),
  /** When the stored token stops working unless it is renewed first. */
  tokenExpiresAt: Schema.optionalKey(Schema.String),
  /** When the token was last renewed automatically; absent until the first renewal. */
  tokenRenewedAt: Schema.optionalKey(Schema.String),
  /** How automatic renewal stands; absent when it has nothing to report. */
  tokenRenewal: Schema.optionalKey(AgentMachineTokenRenewal),
  /** Why renewal is retrying, waiting or stopped. */
  tokenRenewalDetail: Schema.optionalKey(Schema.String),
  /** Projects on this machine with a matching Project on the linked one. */
  matchedProjectCount: Schema.Int,
  projectCount: Schema.Int,
});
export type AgentMachineStatus = typeof AgentMachineStatus.Type;

export const AgentWorkspaceCheckpoint = Schema.Struct({
  digest: Schema.optionalKey(TrimmedNonEmptyString),
  root: TrimmedNonEmptyString,
  branch: TrimmedNonEmptyString,
  commit: TrimmedNonEmptyString,
});
export type AgentWorkspaceCheckpoint = typeof AgentWorkspaceCheckpoint.Type;

export const HandoffFingerprint = Schema.Struct({
  ...AgentWorkspaceCheckpoint.fields,
  reusableHandoff: Schema.optionalKey(Schema.Literal(true)),
  heldHandoff: Schema.optionalKey(Schema.Literal(true)),
  digest: TrimmedNonEmptyString,
});
export type HandoffFingerprint = typeof HandoffFingerprint.Type;

export const AgentWorkspaceProbe = Schema.Struct({
  root: Schema.optionalKey(TrimmedNonEmptyString),
  position: Schema.optionalKey(Schema.NullOr(AgentWorkspaceCheckpoint)),
  workspace: Schema.NullOr(AgentWorkspaceCheckpoint),
  idle: Schema.Boolean,
});
export type AgentWorkspaceProbe = typeof AgentWorkspaceProbe.Type;

export const AgentHandoffPhase = Schema.Literals([
  "prepared",
  "fencing",
  "fenced",
  "recovering",
  "committed",
]);
export type AgentHandoffPhase = typeof AgentHandoffPhase.Type;

export const WaitingAgent = Schema.Struct({
  handoffPhase: Schema.optionalKey(AgentHandoffPhase),
  threadId: Schema.String,
  title: Schema.String,
  machineId: Schema.String,
  machineLabel: Schema.String,
  branch: Schema.NullOr(Schema.String),
  commit: Schema.NullOr(Schema.String),
  canResume: Schema.Boolean,
  recoveryLabel: Schema.optionalKey(Schema.String),
  activationDestination: Schema.optionalKey(AgentMachineId),
  destinations: Schema.optional(
    Schema.Array(Schema.Struct({ id: AgentMachineId, label: TrimmedNonEmptyString })),
  ),
  detail: Schema.String,
  waitId: Schema.String,
});
export type WaitingAgent = typeof WaitingAgent.Type;

/** One thing that happened to a linked agent while an older version ran this home. */
export const LinkedAgentDifference = Schema.Struct({
  /** The same difference always has the same id, so it is told once. */
  id: Schema.String,
  at: Schema.String,
  outcome: Schema.Literals([
    "sent-now",
    "result-collected",
    "needs-check",
    "on-hold",
    "removed",
    "kept",
  ]),
  title: Schema.String,
  detail: Schema.String,
  threadId: Schema.optionalKey(Schema.String),
  projectId: Schema.optionalKey(Schema.String),
  machineLabel: Schema.optionalKey(Schema.String),
});
export type LinkedAgentDifference = typeof LinkedAgentDifference.Type;

/** What a person should know about this home's saved list of linked agents. */
export const LinkedAgentNotices = Schema.Struct({
  differences: Schema.Array(LinkedAgentDifference),
  /** The list could not be moved into the database. It is tried again at each start. */
  importError: Schema.optionalKey(Schema.String),
  /** The copy that an older version would need could not be written several times in a row. */
  copyFailing: Schema.optionalKey(Schema.Boolean),
  /** Agents that are kept but that this version cannot read. */
  unreadable: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type LinkedAgentNotices = typeof LinkedAgentNotices.Type;

export const AgentMachinesResult = Schema.Struct({
  coordinatorMove: Schema.optionalKey(CoordinatorMoveStatus),
  waitingAgents: Schema.optionalKey(Schema.Array(WaitingAgent)),
  /** Missing when there is nothing to say, and from older servers. */
  agentNotices: Schema.optionalKey(LinkedAgentNotices),
  /** The entry `link` added. */
  linked: Schema.optionalKey(Schema.Struct({ id: AgentMachineId, label: Schema.String })),
  machines: Schema.Array(AgentMachineStatus),
});
export type AgentMachinesResult = typeof AgentMachinesResult.Type;

export class AgentMachinesError extends Schema.TaggedError<AgentMachinesError>()(
  "AgentMachinesError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}
