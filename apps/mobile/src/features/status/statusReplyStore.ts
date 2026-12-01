import { CommandId, MessageId, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { makeQueuedMessageMetadata } from "../../lib/commandMetadata";
import { enqueueThreadOutboxMessage } from "../../state/thread-outbox";
export { setStatusReplyTag } from "../threads/replyContextStore";

/**
 * Sends a message to a thread through the same outbox the composer uses, so
 * it survives a dropped connection and shows as queued until delivered. The
 * thread's own model and modes apply.
 */
export async function sendThreadMessage(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly text: string;
}): Promise<void> {
  const metadata = makeQueuedMessageMetadata();
  await enqueueThreadOutboxMessage({
    environmentId: input.environmentId,
    threadId: input.threadId,
    messageId: MessageId.make(metadata.messageId),
    commandId: CommandId.make(metadata.commandId),
    text: input.text,
    attachments: [],
    createdAt: metadata.createdAt,
  });
}
