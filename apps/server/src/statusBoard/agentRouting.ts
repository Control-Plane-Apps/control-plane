/**
 * Which Status lines an agent's progress belongs to. Pure.
 *
 * @module agentRouting
 */
import type { ProjectStatus, RemoteAgentRecord } from "@cp/contracts";

export type AgentRoute =
  /** `via` is the linked agent: this one, or the nearest manager above it. */
  | { readonly kind: "routed"; readonly statusIds: readonly string[]; readonly via: string }
  /** This Project's agent, on no line. `agentThreadId` is the top one, below the coordinator. */
  | { readonly kind: "unrouted"; readonly agentThreadId: string }
  /** Not provably this Project's agent, such as one another machine placed here. Ignore it. */
  | { readonly kind: "unowned" };

/** Who created a thread: null for none, undefined when this Project does not know the thread. */
export type CreatorOf = (threadId: string) => string | null | undefined;

export function creatorLookup(input: {
  readonly projectId: string;
  readonly records: readonly Pick<
    RemoteAgentRecord,
    "threadId" | "homeProjectId" | "creatorThreadId"
  >[];
  /** Links a verified snapshot proved, for workers a remote manager started on its own machine. */
  readonly snapshot?: ReadonlyMap<string, string>;
  readonly local: ReadonlyMap<
    string,
    { readonly projectId: string; readonly createdByThreadId?: string | null | undefined }
  >;
}): CreatorOf {
  const records = new Map(input.records.map((record) => [record.threadId, record]));
  return (threadId) => {
    const record = records.get(threadId);
    if (record)
      return record.homeProjectId === input.projectId ? record.creatorThreadId : undefined;
    const observed = input.snapshot?.get(threadId);
    if (observed !== undefined) return observed;
    const thread = input.local.get(threadId);
    return thread?.projectId === input.projectId ? (thread.createdByThreadId ?? null) : undefined;
  };
}

export function routeAgent(
  threadId: string,
  coordinatorThreadId: string,
  rows: readonly Pick<ProjectStatus, "id" | "agents" | "dismissedAt" | "scheduleId">[],
  creatorOf: CreatorOf,
): AgentRoute {
  const seen = new Set<string>();
  let current = threadId;
  while (current !== coordinatorThreadId && !seen.has(current)) {
    seen.add(current);
    const creator = creatorOf(current);
    if (creator === undefined) break;
    const statusIds = rows
      .filter(
        (row) =>
          !row.dismissedAt && !row.scheduleId && row.agents?.some((agent) => agent === current),
      )
      .map((row) => row.id);
    if (statusIds.length) return { kind: "routed", statusIds, via: current };
    if (creator === null || creator === coordinatorThreadId)
      return { kind: "unrouted", agentThreadId: current };
    current = creator;
  }
  return { kind: "unowned" };
}
