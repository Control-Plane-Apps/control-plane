import { CommandId, MessageId, type ProjectAssistant, ThreadId } from "@cp/contracts";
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
