import type {
  EnvironmentId,
  CommandId,
  OrchestrationProjectShell,
  OrchestrationThreadShell,
  TurnId,
} from "@cp/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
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
  /** The turn the manager's own machine shows as running. */
  readonly activeTurnId?: TurnId | null;
  readonly caller: Pick<
    OrchestrationThreadShell,
    "id" | "title" | "projectId" | "runtimeMode" | "modelSelection" | "createdAt" | "pinnedAt"
  >;
  readonly revalidate: Effect.Effect<void, AgentsUnavailableError>;
}

export interface ManagerAuthority {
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
