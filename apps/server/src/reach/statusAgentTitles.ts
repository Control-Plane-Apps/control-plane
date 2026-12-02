import {
  isStatusBoardVisible,
  type OrchestrationThreadShell,
  type ProjectStatus,
  type ThreadId,
} from "@t3tools/contracts";

/** Resolve only same-Project threads explicitly linked by visible rows. */
export function statusAgentTitles(
  projectId: string,
  statuses: readonly ProjectStatus[],
  threadsById: ReadonlyMap<ThreadId, Pick<OrchestrationThreadShell, "projectId" | "title">>,
): Readonly<Record<string, string>> {
  const titles = new Map<string, string>();
  for (const row of statuses) {
    if (!isStatusBoardVisible(row)) continue;
    for (const agentId of row.agents ?? []) {
      const thread = threadsById.get(agentId);
      if (thread?.projectId === projectId) titles.set(agentId, thread.title);
    }
  }
  return Object.fromEntries(titles);
}
