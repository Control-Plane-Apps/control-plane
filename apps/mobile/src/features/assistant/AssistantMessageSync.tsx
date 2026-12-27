import { requestOlderThreadTurns } from "@cp/client-runtime/state/threads";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { useEffect } from "react";

import { appAtomRegistry } from "../../state/atom-registry";
import { environmentThreads } from "../../state/threads";
import { useDemoModeActive } from "../demo/demoMode";
import { assistantHistoryLoader } from "./assistantHistory";
import { useAssistantDestination } from "./useAssistantEntry";

// Start the same SQLite read and cursor subscription the screen uses as soon
// as the shell identifies the Assistant. Keep one reference across navigation
// so updates continue offscreen while iOS lets the app run. Subscribe outside
// React, so tokens never re-render it and no message is marked as read.
export function AssistantMessageSync() {
  const demo = useDemoModeActive();
  const { picked } = useAssistantDestination();
  const environmentId = picked?.environmentId;
  const threadId = picked?.project?.assistant?.coordinatorThreadId;
  useEffect(() => {
    if (demo || !environmentId || !threadId) return;
    const history = assistantHistoryLoader(() => requestOlderThreadTurns(environmentId, threadId));
    const unsubscribe = appAtomRegistry.subscribe(
      environmentThreads.stateAtom(environmentId, threadId),
      (result) => {
        const state = Option.getOrUndefined(AsyncResult.value(result));
        if (state) history.next(state);
      },
      { immediate: true },
    );
    return () => {
      unsubscribe();
      history.stop();
    };
  }, [demo, environmentId, threadId]);
  return null;
}
