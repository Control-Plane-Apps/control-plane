import type { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { ProviderService } from "../provider/Services/ProviderService.ts";
import { claudeCursorAccount } from "./cursor.ts";

export const runningOnPreviousAccount = Effect.fn("runningOnPreviousAccount")(
  function* (instanceId: ProviderInstanceId, accountId: string | null) {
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
      count++;
    }
    return count;
  },
  Effect.orElseSucceed(() => null),
);
