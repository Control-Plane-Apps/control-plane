import type { ClaudePlanRole, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { claudeCursorAccount } from "./cursor.ts";
import { claudePlanThreadRole } from "./threadRole.ts";

export const runningOnPreviousAccount = Effect.fn("runningOnPreviousAccount")(
  function* (instanceId: ProviderInstanceId, role: ClaudePlanRole, accountId: string | null) {
    const projection = yield* ProjectionSnapshotQuery;
    const sessions = yield* (yield* ProviderService).listSessions();
    let count = 0;
    for (const session of sessions) {
      if (
        session.providerInstanceId !== instanceId ||
        (!session.activeTurnId &&
          session.status !== "running" &&
          !session.claudeHasBackgroundWork) ||
        (claudeCursorAccount(session.resumeCursor) ?? null) === accountId
      )
        continue;
      const sessionRole = yield* claudePlanThreadRole(projection, session.threadId);
      if (!sessionRole) return null;
      if (sessionRole === role) count++;
    }
    return count;
  },
  Effect.orElseSucceed(() => null),
);
