/**
 * Joins the agent progress feed to what writes Status lines. Pull request and
 * release facts have their own listeners and need no model. What agents say
 * goes to the status model as evidence, and agents on no line go to new work.
 *
 * @module liveWiring
 */
import { ProjectId, ProjectStatusId } from "@cp/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import { addStatusProgressSink } from "./linkedProgress.ts";

export interface AgentEvidence {
  readonly projectId: ProjectId;
  /** One line each: the model refuses evidence that could be about several. */
  readonly statusId: ProjectStatusId;
  readonly text: string;
  readonly from: string;
  readonly at: string;
}

/** Queues evidence and returns. The model may be off, and then the line keeps its last words. */
export const AddStatusEvidence = Context.Reference<
  (evidence: AgentEvidence) => Effect.Effect<void>
>("cp/statusBoard/AddStatusEvidence", { defaultValue: () => () => Effect.void });

/** Told of a top-level agent that is on no line. Repeats are harmless. */
export const ReportNewWork = Context.Reference<
  (projectId: ProjectId, agentThreadId: string) => Effect.Effect<void>
>("cp/statusBoard/ReportNewWork", { defaultValue: () => () => Effect.void });

export const startLiveWiring = Effect.gen(function* () {
  const addEvidence = yield* AddStatusEvidence;
  const reportNewWork = yield* ReportNewWork;
  yield* addStatusProgressSink({
    progress: ({ projectId, route, text, title, at }) => {
      const id = ProjectId.make(projectId);
      return route.kind === "unrouted"
        ? reportNewWork(id, route.agentThreadId)
        : Effect.forEach(
            route.statusIds,
            (statusId) =>
              addEvidence({
                projectId: id,
                statusId: ProjectStatusId.make(statusId),
                text,
                from: title,
                at,
              }),
            { discard: true },
          );
    },
    pullRequest: ({ projectId, route }) =>
      route.kind === "unrouted"
        ? reportNewWork(ProjectId.make(projectId), route.agentThreadId)
        : Effect.void,
  });
});
