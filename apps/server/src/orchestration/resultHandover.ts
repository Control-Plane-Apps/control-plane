import {
  AGENT_PUSH_MESSAGE_PREFIX,
  CommandId,
  MessageId,
  type ProjectAssistant,
  ThreadId,
} from "@cp/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  agentDeliveryRetryId,
  agentDeliveryStartId,
  agentPushId,
  REGISTRY_RETRY_PREFIX,
} from "./agentProtocol.ts";
import type { AgentDelivery } from "./agentPushes.ts";
import type { OrchestrationEngineShape } from "./Services/OrchestrationEngine.ts";

/** Ends a result that its manager never read. */
export const blockedHandoff = (manager: string, reason: "stopped" | "settled") =>
  `Handoff blocked. Manager ${manager} ${reason === "stopped" ? "was stopped" : "was settled or archived"} before receiving this result. Do not direct the worker yourself.`;

/** A result `handOverResults` moved: the id of one push inside another. */
export const isHandedOverId = (messageId: string) =>
  messageId.startsWith(AGENT_PUSH_MESSAGE_PREFIX) &&
  messageId.includes(`:${AGENT_PUSH_MESSAGE_PREFIX}`);

/** Names the one notice about a queued message that was dropped. */
export const supersededId = (messageId: string) => `cp-queued-superseded:${messageId}`;

/** Names the record of a queued message the home gave up on (`agent-send.failed`). It may have arrived. */
export const failedSendId = (messageId: string) => `cp-queued-failed:${messageId}`;

/** What the sender of a queued message hears once its agent was settled or moved on. */
export const droppedNotice = (title: string, text: string) => ({
  summary: `Queued message dropped: ${title} was settled or moved on`,
  detail: `"${title}" was settled or took on newer work while this message waited, so it was dropped. Send it again if it still applies: ${text}`,
});

/**
 * Sends results waiting in a closed manager's thread to the coordinator. Each
 * append takes the result's own start receipt in the same commit, so the
 * manager can never start it afterwards and a retry cannot send it twice.
 */
export const handOverResults = Effect.fn("handOverResults")(function* (
  engine: OrchestrationEngineShape,
  assistant: ProjectAssistant,
  results: ReadonlyArray<
    Pick<
      AgentDelivery,
      "threadId" | "messageId" | "text" | "source" | "started" | "deferredSequence"
    >
  >,
  reason: "stopped" | "settled" = "stopped",
) {
  for (const result of results) {
    const { source, threadId, messageId } = result;
    if (source?.kind !== "agent" || !source.threadId) continue;
    const id = agentPushId(source.threadId, messageId);
    yield* engine.dispatch(
      {
        type: "thread.message.user.append",
        commandId: CommandId.make(id),
        threadId: assistant.coordinatorThreadId,
        message: {
          messageId: MessageId.make(id),
          text: `${result.text}\n\n${blockedHandoff(threadId, reason)}`,
          attachments: [],
          // The exact linked result was addressed to the manager, so it stays behind.
          source: {
            kind: "agent",
            threadId: ThreadId.make(source.threadId),
            ...(source.threadTitle ? { threadTitle: source.threadTitle } : {}),
            ...(source.replyPath ? { replyPath: source.replyPath } : {}),
          },
        },
        createdAt: DateTime.formatIso(yield* DateTime.now),
      },
      {
        handedOver: {
          from: threadId,
          claim:
            result.deferredSequence !== null
              ? REGISTRY_RETRY_PREFIX + result.deferredSequence
              : result.started
                ? agentDeliveryRetryId(messageId)
                : agentDeliveryStartId(messageId),
        },
      },
    );
  }
});
