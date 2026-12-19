import type { AssistantEntry } from "@t3tools/client-runtime/state/assistants";
import { countRunningAgents } from "@t3tools/client-runtime/state/assistants";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  hasUnseenCompletion,
  resolveSidebarThreadStatus,
} from "@t3tools/client-runtime/state/thread-status";

import { scopedProjectKey, scopedThreadKey } from "../../lib/scopedEntities";

// Fork-owned. One tile per Project on the iPhone's Main screen (board
// Phone-Main-Tiles): a pulsing dot and the running count while any of its
// threads works, a blue dot when one finished since it was last opened.

export interface HomeProjectTile {
  readonly key: string;
  readonly project: EnvironmentProject;
  readonly working: boolean;
  /** Running agents, the coordinator excluded; hidden at 0. */
  readonly running: number;
  readonly finished: boolean;
}

export function buildHomeProjectTiles(
  entries: ReadonlyArray<AssistantEntry<EnvironmentProject, EnvironmentThreadShell>>,
  lastVisitedAtById: Readonly<Record<string, string>>,
): HomeProjectTile[] {
  return entries.map((entry) => {
    const threads = entry.coordinator ? [entry.coordinator, ...entry.agents] : entry.agents;
    const working = threads.some((thread) => {
      const status = resolveSidebarThreadStatus(thread);
      return status === "working" || status === "monitoring";
    });
    const finished =
      !working &&
      threads.some((thread) =>
        hasUnseenCompletion({
          latestTurn: thread.latestTurn,
          lastVisitedAt: lastVisitedAtById[scopedThreadKey(thread.environmentId, thread.id)],
        }),
      );
    return {
      key: scopedProjectKey(entry.project.environmentId, entry.project.id),
      project: entry.project,
      working,
      running: countRunningAgents(entry.agents),
      finished,
    };
  });
}
