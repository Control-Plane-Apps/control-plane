import { isAssistantChannel, type ClaudePlanRole, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";

export const claudePlanThreadRole = Effect.fnUntraced(function* (
  projection: ProjectionSnapshotQuery["Service"] | undefined,
  threadId: ThreadId | undefined,
): Effect.fn.Return<ClaudePlanRole | undefined> {
  if (!threadId) return "projects";
  if (!projection) return undefined;
  const thread = yield* projection
    .getThreadShellById(threadId)
    .pipe(Effect.orElseSucceed(() => Option.none()));
  if (Option.isNone(thread)) return undefined;
  const project = yield* projection
    .getProjectShellById(thread.value.projectId)
    .pipe(Effect.orElseSucceed(() => Option.none()));
  if (Option.isNone(project)) return undefined;
  return isAssistantChannel(project.value, thread.value) ? "assistant" : "projects";
});
