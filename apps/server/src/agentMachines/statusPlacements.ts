import {
  EnvironmentId,
  ThreadId,
  type ProjectStatus,
  type RemoteAgentRecord,
  type StatusRemoteAgent,
} from "@cp/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { RemoteAgentStore } from "./RemoteAgentStore.ts";

/** Runtimes without machine links have no placements. Never accept client-supplied evidence. */
export const makeStatusPlacements = Effect.gen(function* () {
  const store = Option.getOrUndefined(yield* Effect.serviceOption(RemoteAgentStore));
  return store?.listForStatus ?? Effect.succeed([] as readonly RemoteAgentRecord[]);
});

/** Only these placement fields are public in Project and Status shells. */
export function projectRemoteAgent(record: RemoteAgentRecord): StatusRemoteAgent {
  return {
    threadId: ThreadId.make(record.threadId),
    machineId: EnvironmentId.make(record.machineId),
    machineLabel: record.machineLabel,
    title: record.title,
    phase: record.lastPhase,
    state: record.state,
    createdAt: record.createdAt,
    lastActivityAt: record.lastActivityAt,
    endedAt: record.endedAt,
    ...(record.creatorThreadId ? { createdByThreadId: ThreadId.make(record.creatorThreadId) } : {}),
    ...(record.waitId && record.state === "open" ? { verificationRequired: true } : {}),
    ...(record.unreachableSince ? { unreachableSince: record.unreachableSince } : {}),
  };
}

export function withStatusPlacements(
  status: ProjectStatus,
  remoteAgents: readonly StatusRemoteAgent[],
): ProjectStatus {
  const agents = remoteAgents.filter((agent) => status.agents?.includes(agent.threadId));
  const working = remoteAgents.some(
    (agent) =>
      agent.state === "open" &&
      !agent.unreachableSince &&
      (agent.phase === "starting" || agent.phase === "running") &&
      (status.agents?.includes(agent.threadId) ||
        (agent.createdByThreadId && status.agents?.includes(agent.createdByThreadId))),
  );
  if (working && status.state === "queued" && status.kind !== "waiting") {
    return { ...status, state: "working", kind: "in-progress", remoteAgents: agents };
  }
  if (agents.length) return { ...status, remoteAgents: agents };
  if (!status.remoteAgents) return status;
  const { remoteAgents: _, ...row } = status;
  return row;
}
