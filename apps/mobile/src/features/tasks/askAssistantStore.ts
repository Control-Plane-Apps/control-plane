import { CommandId, MessageId, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

import { makeQueuedMessageMetadata } from "../../lib/commandMetadata";
import { enqueueThreadOutboxMessage } from "../../state/thread-outbox";
import type { AskTask } from "./askAssistant";

// Fork-owned. The ask you last sent from Tasks, so the reply sheet over the
// list (Ask-Phone-Sheet) can follow it, wherever the composer was opened:
// the Tasks pill, or one task's sheet. One at a time: a new ask replaces it.

export interface AskSession {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: string;
  /** What you typed, shown as your bubble until the thread has it. */
  readonly text: string;
  readonly task: AskTask | null;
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
 * Sends the finished message text (task tag included) to the Assistant's
 * thread through the same outbox the composer uses, so it waits out a dropped
 * connection, and opens the reply sheet on it.
 */
export async function sendAskMessage(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** The text the Assistant gets. */
  readonly message: string;
  /** What you typed, for your bubble. */
  readonly text: string;
  readonly task: AskTask | null;
}): Promise<void> {
  const metadata = makeQueuedMessageMetadata();
  await enqueueThreadOutboxMessage({
    environmentId: input.environmentId,
    threadId: input.threadId,
    messageId: MessageId.make(metadata.messageId),
    commandId: CommandId.make(metadata.commandId),
    text: input.message,
    attachments: [],
    createdAt: metadata.createdAt,
  });
  session = {
    environmentId: input.environmentId,
    threadId: input.threadId,
    messageId: metadata.messageId,
    text: input.text.trim(),
    task: input.task,
  };
  emit();
}
