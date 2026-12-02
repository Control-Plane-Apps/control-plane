import * as NodeCrypto from "node:crypto";
import {
  AssistantNeedsYouError,
  CommandId,
  TaskId,
  type AssistantStatusActionInput,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";

const encodeIdentity = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

/** Retries on another client reserve the same task in the user's normal task store. */
export const makeStatusUserAction = Effect.gen(function* () {
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const engine = yield* OrchestrationEngineService;
  const snapshots = yield* ProjectionSnapshotQuery;
  return (input: AssistantStatusActionInput) =>
    Effect.gen(function* () {
      if (input.environmentId !== (yield* environment.getEnvironmentId)) {
        return yield* new AssistantNeedsYouError({
          detail: "This action belongs to another machine.",
        });
      }
      const key = NodeCrypto.createHash("sha256")
        .update(
          encodeIdentity([
            input.environmentId,
            input.projectId,
            input.coordinatorThreadId,
            input.statusId,
            input.version,
          ]),
        )
        .digest("hex");
      const taskId = TaskId.make(NodeCrypto.randomUUID());
      // Every preparation validates the row again. A completed transfer can safely replay its receipt.
      const receipt = input.action === "prepare-task" ? NodeCrypto.randomUUID() : key;
      yield* engine
        .dispatch({
          type: "project.status.action",
          commandId: CommandId.make(`status-action:${input.action}:${receipt}`),
          projectId: input.projectId,
          coordinatorThreadId: input.coordinatorThreadId,
          statusId: input.statusId,
          version: input.version,
          action: input.action,
          taskId,
          createdAt: DateTime.formatIso(yield* DateTime.now),
        })
        .pipe(Effect.mapError((e) => new AssistantNeedsYouError({ detail: e.message })));
      if (input.action !== "prepare-task") return {};
      const shell = yield* snapshots.getProjectShellById(input.projectId).pipe(
        Effect.mapError(
          () =>
            new AssistantNeedsYouError({
              detail: "Could not read the reserved task. Retry Add to Tasks.",
            }),
        ),
      );
      const row = Option.getOrUndefined(shell)?.assistant?.statuses?.find(
        (row) => row.id === input.statusId,
      );
      if (!row?.taskId || row.kind !== "your-move" || row.kindSince !== input.version)
        return yield* new AssistantNeedsYouError({
          detail: "This action changed while reserving the task. Refresh the board.",
        });
      return { taskId: row.taskId };
    });
});
