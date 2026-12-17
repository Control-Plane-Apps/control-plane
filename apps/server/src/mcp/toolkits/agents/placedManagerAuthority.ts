import type {
  EnvironmentId,
  OrchestrationProjectShell,
  OrchestrationThreadShell,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Semaphore from "effect/Semaphore";
import type { AgentsUnavailableError } from "./tools.ts";

export interface ValidatedPlacedManager {
  readonly invocation: null;
  readonly machineId: string;
  readonly peerProjectId: string;
  readonly role: "standing";
  readonly project: OrchestrationProjectShell;
  readonly environmentId: EnvironmentId;
  readonly caller: Pick<
    OrchestrationThreadShell,
    "id" | "title" | "projectId" | "runtimeMode" | "modelSelection" | "createdAt" | "pinnedAt"
  >;
  readonly revalidate: Effect.Effect<void, AgentsUnavailableError>;
}

export interface ManagerAuthority {
  readonly validate: Effect.Effect<ValidatedPlacedManager, AgentsUnavailableError>;
}

/** Dispatch rechecks this capability before enqueue. It is never a wire field. */
export class PlacedManagerAuthority extends Context.Service<
  PlacedManagerAuthority,
  ManagerAuthority
>()("t3/agents/PlacedManagerAuthority") {}

export class AgentCreateLock extends Context.Service<AgentCreateLock, Semaphore.Semaphore>()(
  "t3/agents/AgentCreateLock",
) {}
