/**
 * Records one fact the app observed on a Status line. The command ID is the
 * memory: its receipt outlives a restart, so a fact is recorded once.
 *
 * @module statusFact
 */
import { CommandId, ProjectId, ProjectStatusId } from "@cp/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine.ts";
import { withProjectWriter } from "../reach/projectMoveFence.ts";

/**
 * Starts with `status-model:`, which marks the app's own writes. Without it a
 * fact would count as an edit and hold back the coordinator's next one.
 */
export const FACT_PREFIX = "status-model:fact:";

export const recordFact = (
  engine: Pick<OrchestrationEngineShape, "dispatch">,
  sql: SqlClient.SqlClient,
  fact: {
    readonly projectId: string;
    readonly statusId: string;
    readonly commandId: string;
    readonly text: string;
    readonly at: string;
  },
) => {
  const projectId = ProjectId.make(fact.projectId);
  return withProjectWriter(
    sql,
    projectId,
    engine.dispatch({
      type: "project.status.track",
      commandId: CommandId.make(fact.commandId),
      projectId,
      statusId: ProjectStatusId.make(fact.statusId),
      createdAt: fact.at,
      expectedRevision: null,
      track: { kind: "fact", text: fact.text },
    }),
    "status",
  ).pipe(
    // A line that left the board, or a Project on the move, takes no fact.
    Effect.catch((error) =>
      Effect.logDebug("status fact skipped", {
        commandId: fact.commandId,
        detail: String(error),
      }),
    ),
    Effect.asVoid,
  );
};

/** One failed step is logged and never stops the ones after it. */
export const quietly =
  (step: string) =>
  <E, R>(effect: Effect.Effect<void, E, R>) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning(`status facts: ${step} failed`, { cause: Cause.pretty(cause) }),
      ),
    );
