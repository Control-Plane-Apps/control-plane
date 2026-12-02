import {
  EnvironmentId,
  ThreadId,
  type ProjectStatus,
  type RemoteAgentRecord,
  type StatusRemoteAgent,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { RemoteAgentStore } from "./RemoteAgentStore.ts";

/** Runtimes without machine links have no placements. Never accept client-supplied evidence. */
export const makeStatusPlacements = Effect.gen(function* () {
  const store = Option.getOrUndefined(yield* Effect.serviceOption(RemoteAgentStore));
  return store?.listForStatus ?? Effect.succeed([] as readonly RemoteAgentRecord[]);
});

export function withStatusPlacements(
  status: ProjectStatus,
  projectId: string,
  placements: readonly RemoteAgentRecord[],
): ProjectStatus {
  const agents: StatusRemoteAgent[] = [];
  for (const record of placements) {
    if (record.homeProjectId !== projectId || !status.agents?.some((id) => id === record.threadId))
      continue;
    agents.push({
      threadId: ThreadId.make(record.threadId),
      machineId: EnvironmentId.make(record.machineId),
      machineLabel: record.machineLabel,
      title: record.title,
      phase: record.lastPhase,
      state: record.state,
      createdAt: record.createdAt,
      lastActivityAt: record.lastActivityAt,
      endedAt: record.endedAt,
      ...(record.unreachableSince ? { unreachableSince: record.unreachableSince } : {}),
    });
  }
  if (agents.length) return { ...status, remoteAgents: agents };
  if (!status.remoteAgents) return status;
  const { remoteAgents: _, ...row } = status;
  return row;
}
