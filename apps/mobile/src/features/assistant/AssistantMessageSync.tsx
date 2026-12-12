import { useEffect } from "react";

import { appAtomRegistry } from "../../state/atom-registry";
import { environmentThreads } from "../../state/threads";
import { useDemoModeActive } from "../demo/demoMode";
import { useAssistantDestination } from "./useAssistantEntry";

// Start the same SQLite read and cursor subscription the screen uses as soon
// as the shell identifies the Assistant. Keep one reference across navigation
// so updates continue offscreen while iOS lets the app run. Mount only, without
// subscribing React to every token or marking any message as read.
export function AssistantMessageSync() {
  const demo = useDemoModeActive();
  const { picked } = useAssistantDestination();
  const environmentId = picked?.environmentId;
  const threadId = picked?.project?.assistant?.coordinatorThreadId;
  useEffect(() => {
    if (demo || !environmentId || !threadId) return;
    return appAtomRegistry.mount(environmentThreads.stateAtom(environmentId, threadId));
  }, [demo, environmentId, threadId]);
  return null;
}
