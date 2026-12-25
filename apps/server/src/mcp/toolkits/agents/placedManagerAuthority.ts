import type {
  EnvironmentId,
  CommandId,
  OrchestrationProjectShell,
  OrchestrationThreadShell,
  RemoteAgentRecord,
  TurnId,
} from "@cp/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";
import type * as Semaphore from "effect/Semaphore";
import type { AgentsUnavailableError } from "./tools.ts";

export interface ValidatedPlacedManager {
  readonly invocation: null;
  /** A verified one-way answer may omit replyTo only on this append. */
  readonly answerCommand?: CommandId;
  readonly machineId: string;
  readonly peerProjectId: string;
  readonly role: "standing";
  readonly project: OrchestrationProjectShell;
  readonly environmentId: EnvironmentId;
  /** Set for new work under a claim of its own. It does not wait for `confirmedPlacement`. */
  readonly claimed?: boolean;
  /** The turn the manager's own machine shows as running. */
  readonly activeTurnId?: TurnId | null;
  readonly caller: Pick<
    OrchestrationThreadShell,
    "id" | "title" | "projectId" | "runtimeMode" | "modelSelection" | "createdAt" | "pinnedAt"
  >;
  readonly revalidate: Effect.Effect<void, AgentsUnavailableError>;
}

/**
 * A manager's placement as it reads once its machine has answered. The home clears these
 * marks only on its next look at the machine. Settled, stopped, held and moving ones stay so.
 */
export const confirmedPlacement = <
  T extends Pick<RemoteAgentRecord, "lastPhase" | "unreachableSince">,
>(
  record: T,
) => ({
  ...Struct.omit(record, ["unreachableSince"]),
  lastPhase: record.lastPhase === "stale" ? ("idle" as const) : record.lastPhase,
});

export interface ManagerAuthority {
  /** As in the validated manager. */
  readonly claimed?: boolean;
  readonly validate: Effect.Effect<ValidatedPlacedManager, AgentsUnavailableError>;
}

// Keep the existing service identity independent of the module path.
const placedManagerAuthorityKey = "t3/agents/PlacedManagerAuthority";
const agentCreateLockKey = "t3/agents/AgentCreateLock";

/** Dispatch rechecks this capability before enqueue. It is never a wire field. */
export class PlacedManagerAuthority extends Context.Service<
  PlacedManagerAuthority,
  ManagerAuthority
>()(placedManagerAuthorityKey) {}

export class AgentCreateLock extends Context.Service<
  AgentCreateLock,
  { lock: Semaphore.Semaphore; active: Set<string> }
>()(agentCreateLockKey) {}
