import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  ProviderInstanceId,
  statusRemoteAgentLabel,
  statusRemoteAgentOfflineAt,
  type StatusRemoteAgent,
} from "@t3tools/contracts";
import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";

export function isRemoteAgentOffline(agent: StatusRemoteAgent, nowMs: number): boolean {
  const offlineAt = statusRemoteAgentOfflineAt(agent);
  return offlineAt !== null && nowMs >= offlineAt;
}

export function remoteAgentConnectionHint(
  agent: StatusRemoteAgent,
  connectionPhase: string | undefined,
  hasShell: boolean,
): string | null {
  if (connectionPhase === undefined)
    return `Add ${agent.machineLabel} under Settings, Connections to open this thread`;
  if (connectionPhase !== "connected")
    return `Reconnect to ${agent.machineLabel} to open this thread`;
  return hasShell ? null : `Thread unavailable on ${agent.machineLabel}`;
}

function remoteAgentState(agent: StatusRemoteAgent, nowMs: number) {
  if (isRemoteAgentOffline(agent, nowMs)) return "Offline";
  if (agent.verificationRequired) return "needs verification";
  if (agent.state === "lost") return "failed";
  if (agent.state === "pending") return "working";
  if (agent.state !== "open") return "idle";
  switch (agent.phase) {
    case "waiting_for_input":
      return "needs input";
    case "waiting_for_approval":
      return "needs approval";
    case "failed":
      return "failed";
    case "starting":
    case "running":
      return "working";
    default:
      return "idle";
  }
}

export function describeRemoteAgent(
  agent: StatusRemoteAgent,
  connectionPhase: string | undefined,
  hasShell: boolean,
  nowMs: number,
) {
  const state = remoteAgentState(agent, nowMs);
  const tone: "working" | "attention" | "idle" =
    state === "idle" || state === "working" ? state : "attention";
  const fullLabel = statusRemoteAgentLabel(agent, nowMs);
  const hint = remoteAgentConnectionHint(agent, connectionPhase, hasShell);
  return {
    label: tone === "attention" ? `${agent.title} · ${state}` : agent.title,
    tone,
    canOpen: hint === null,
    description: hint ? `${fullLabel}. ${hint}` : fullLabel,
  };
}

// The home's placement records who placed the agent; a linked destination
// never stores it on its own thread, so prefer the placement.
export function remoteAgentCreator(
  agent: StatusRemoteAgent,
  worker: EnvironmentThreadShell | undefined,
) {
  const createdByThreadId = agent.createdByThreadId ?? worker?.createdByThreadId;
  return createdByThreadId ? { createdByThreadId } : {};
}

/** A list-only view. An actual thread and its commands always use the worker connection. */
export function remoteProjectAgentRow(
  project: EnvironmentProject,
  agent: StatusRemoteAgent,
  worker: EnvironmentThreadShell | undefined,
  nowMs: number,
): EnvironmentThreadShell {
  const state = remoteAgentState(agent, nowMs);
  const at = agent.endedAt ?? agent.lastActivityAt ?? agent.createdAt;
  // The home records the worker shell's updatedAt as lastActivityAt. Compare only
  // timestamps from that worker, never the home clock or the client's clock.
  if (
    worker &&
    agent.state === "open" &&
    statusRemoteAgentOfflineAt(agent) === null &&
    agent.lastActivityAt != null &&
    Date.parse(worker.updatedAt) > Date.parse(agent.lastActivityAt)
  ) {
    return { ...worker, remoteAgent: agent, ...remoteAgentCreator(agent, worker) };
  }
  const settled = agent.state === "settled" || worker?.settledOverride === "settled";
  return {
    // Placements carry no model details. Only a real shell can supply those.
    modelSelection: { instanceId: ProviderInstanceId.make("unknown"), model: "Unknown" },
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    runtimeMode: DEFAULT_RUNTIME_MODE,
    projectId: project.id,
    pullRequests: [],
    branch: null,
    worktreePath: null,
    archivedAt: null,
    latestUserMessageAt: null,
    createdAt: agent.createdAt,
    ...worker,
    id: agent.threadId,
    environmentId: agent.machineId,
    remoteAgent: agent,
    ...remoteAgentCreator(agent, worker),
    title: worker?.title ?? agent.title,
    updatedAt: worker?.updatedAt ?? at,
    settledOverride: settled ? "settled" : (worker?.settledOverride ?? null),
    snoozedUntil: settled ? null : worker?.snoozedUntil,
    settledAt: settled ? (worker?.settledAt ?? at) : null,
    // A disconnected client's cached worker shell can still supply order, pin and read data.
    // Live state comes from the home that is polling this worker, including the outage grace.
    hasPendingApprovals: !settled && state === "needs approval",
    hasPendingUserInput: !settled && state === "needs input",
    hasActionableProposedPlan:
      !settled &&
      state !== "Offline" &&
      worker?.updatedAt === agent.lastActivityAt &&
      !!worker?.hasActionableProposedPlan,
    latestTurn:
      state === "Offline" || state === "working" || worker?.latestTurn?.state === "running"
        ? null
        : (worker?.latestTurn ?? null),
    backgroundLiveness: null,
    session:
      !settled && (state === "working" || state === "failed")
        ? {
            threadId: agent.threadId,
            status: state === "working" ? "running" : "error",
            runtimeMode: worker?.runtimeMode ?? DEFAULT_RUNTIME_MODE,
            providerName: null,
            activeTurnId: null,
            lastError: null,
            updatedAt: at,
          }
        : null,
  };
}
