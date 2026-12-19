import {
  CommandId,
  MessageId,
  type EnvironmentId,
  type Task,
  type ThreadId,
} from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

import { makeQueuedMessageMetadata } from "../../lib/commandMetadata";
import { enqueueThreadOutboxMessage } from "../../state/thread-outbox";
import { askAssistantMessageText, type AskContext } from "./askAssistant";

// Fork-owned. The ask you last sent from Tasks, so the reply sheet over the
// list (Ask-Phone-Sheet) can follow it, wherever the composer was opened:
// the Tasks pill, or one task's sheet. One at a time: a new ask replaces it.

export interface AskSession {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: string;
  /** What you typed, shown as your bubble until the thread has it. */
  readonly text: string;
  readonly context: AskContext | null;
  /** The list when you sent, to see what the Assistant changed. */
  readonly baseline: ReadonlyArray<Task>;
}

let session: AskSession | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

export function clearAskSession() {
  session = null;
  emit();
}

export function useAskSession(): AskSession | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => session,
  );
}

/**
 * Sends the ask to the Assistant's thread through the same outbox the
 * composer uses (it waits out a dropped connection) and opens the sheet on it.
 */
export async function sendAsk(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly text: string;
  readonly context: AskContext | null;
  readonly baseline: ReadonlyArray<Task>;
}): Promise<void> {
  const metadata = makeQueuedMessageMetadata();
  await enqueueThreadOutboxMessage({
    environmentId: input.environmentId,
    threadId: input.threadId,
    messageId: MessageId.make(metadata.messageId),
    commandId: CommandId.make(metadata.commandId),
    text: askAssistantMessageText(input.text, input.context),
    attachments: [],
    createdAt: metadata.createdAt,
  });
  session = {
    environmentId: input.environmentId,
    threadId: input.threadId,
    messageId: metadata.messageId,
    text: input.text.trim(),
    context: input.context,
    baseline: input.baseline,
  };
  emit();
}
