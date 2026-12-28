import type { OrchestrationThreadShell } from "@cp/contracts";
import * as Effect from "effect/Effect";

import type { ProjectionSnapshotQueryShape } from "./Services/ProjectionSnapshotQuery.ts";

/** The per-Project thread reads over a list a test keeps, in the list's own order. */
export const activeThreadReads = (threads: () => Iterable<OrchestrationThreadShell>) => {
  const active = (projectId: string) =>
    [...threads()].filter((t) => t.projectId === projectId && t.archivedAt === null);
  return {
    getActiveThreadTitles: (projectId) => Effect.sync(() => active(projectId)),
    getActiveThreadShells: ({ projectId, threadIds, withoutSettled }) =>
      Effect.sync(() =>
        active(projectId).filter(
          (t) =>
            (threadIds === undefined || threadIds.includes(t.id)) &&
            (withoutSettled !== true || t.settledAt === null),
        ),
      ),
  } satisfies Partial<ProjectionSnapshotQueryShape>;
};
