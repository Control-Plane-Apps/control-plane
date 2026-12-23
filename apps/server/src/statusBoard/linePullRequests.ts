/**
 * Every pull request a Status line's agents opened, and whether that list can
 * be trusted to be complete. A gap here must never read as "all merged".
 *
 * @module linePullRequests
 */
import type { ProjectStatus, RemoteAgentRecord } from "@cp/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import type { RoutedPullRequestChange } from "./linkedProgress.ts";
import { pullRequestKey, recordedPullRequests, type LinePullRequest } from "./pullRequestFacts.ts";

export interface LinePullRequests {
  readonly pullRequests: ReadonlyMap<string, LinePullRequest>;
  /** False while an agent's machine is away, unread since this start, or unknown. */
  readonly complete: boolean;
}

/** What linked machines reported since this server started. Its own tables do not hold it. */
export function makeLinkedPullRequests() {
  const agents = new Map<
    string,
    { readonly via: string; readonly found: Map<string, LinePullRequest> }
  >();
  const machines = new Set<string>();
  return {
    record: ({ projectId, threadId, machineId, current, route }: RoutedPullRequestChange) => {
      if (machineId === null) return;
      const id = `${projectId}\n${threadId}`;
      const found = agents.get(id)?.found ?? new Map<string, LinePullRequest>();
      const key = pullRequestKey(current);
      if (current.source === "stack-dismissed") found.delete(key);
      else
        found.set(key, {
          host: current.host,
          repository: current.repository,
          number: current.number,
          state: current.snapshot?.state ?? null,
        });
      agents.set(id, { via: route.kind === "routed" ? route.via : route.agentThreadId, found });
    },
    /** A machine whose agents were all read at least once. */
    looked: (machineId: string) => void machines.add(machineId),
    hasLooked: (machineId: string) => machines.has(machineId),
    /** Those of `threadId` itself and of the workers below it. */
    of: (projectId: string, threadId: string) =>
      [...agents].flatMap(([id, agent]) =>
        id === `${projectId}\n${threadId}` ||
        (agent.via === threadId && id.startsWith(`${projectId}\n`))
          ? [agent.found]
          : [],
      ),
  };
}
export type LinkedPullRequests = ReturnType<typeof makeLinkedPullRequests>;

type Line = Pick<ProjectStatus, "id" | "agents">;

export const linePullRequests = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly projectId: string;
    /** Every line on the board, so a worker with its own line is not counted for its manager's. */
    readonly lines: readonly Line[];
    readonly records: readonly RemoteAgentRecord[];
    readonly linked: LinkedPullRequests;
  },
) {
  const { projectId, linked } = input;
  const threads = yield* sql<{ id: string; creator: string | null }>`
    SELECT thread_id AS id, created_by_thread_id AS creator FROM projection_threads
    WHERE project_id=${projectId}`;
  const records = new Map(
    input.records.flatMap((record) =>
      record.homeProjectId === projectId ? [[record.threadId, record] as const] : [],
    ),
  );
  const local = new Set(threads.map((thread) => thread.id));
  const children = Map.groupBy(
    [
      // A placed agent speaks through its own machine, never an old local copy.
      ...threads.filter((thread) => !records.has(thread.id)),
      ...[...records.values()].map((record) => ({
        id: record.threadId,
        creator: record.creatorThreadId,
      })),
    ],
    (thread) => thread.creator,
  );
  const placed = new Set<string>(input.lines.flatMap((line) => line.agents ?? []));

  return Effect.fnUntraced(function* (line: Line) {
    const agents = new Set<string>(line.agents);
    for (const id of agents)
      for (const child of children.get(id) ?? []) if (!placed.has(child.id)) agents.add(child.id);

    const pullRequests = yield* recordedPullRequests(sql, projectId, line.id);
    /** Host data replaces what was recorded, except that a merge is final. */
    const take = (key: string, pullRequest: LinePullRequest) => {
      if (pullRequests.get(key)?.state !== "merged") pullRequests.set(key, pullRequest);
    };

    let complete = true;
    const here: string[] = [];
    for (const id of agents) {
      const record = records.get(id);
      if (!record && local.has(id)) {
        here.push(id);
        continue;
      }
      const reported = linked.of(projectId, id);
      for (const found of reported) for (const [key, pullRequest] of found) take(key, pullRequest);
      if (
        !record ||
        record.state === "lost" ||
        record.unreachableSince !== undefined ||
        !(linked.hasLooked(record.machineId) || reported.length)
      )
        complete = false;
    }
    if (here.length)
      for (const row of yield* sql<LinePullRequest & { source: string }>`
        SELECT host, repository, number, source, json_extract(snapshot_json,'$.state') AS state
        FROM projection_thread_pull_requests WHERE thread_id IN ${sql.in(here)}`) {
        const key = pullRequestKey(row);
        if (row.source === "stack-dismissed") pullRequests.delete(key);
        else take(key, row);
      }
    return { pullRequests, complete } satisfies LinePullRequests;
  });
});
