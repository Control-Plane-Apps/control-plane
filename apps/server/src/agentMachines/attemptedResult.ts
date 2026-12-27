import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { AgentMachinesShape } from "./AgentMachines.ts";
import type { RemoteAgentQueuedSend, RemoteAgentRecord } from "./RemoteAgentStore.ts";

/**
 * Whether a send whose reply was lost reached the agent, read from the agent's
 * own thread, archived or not. Null means its machine does not have the thread.
 * Fails when the machine cannot be read.
 */
export const findAttempt = Effect.fn("findAttempt")(function* (
  machines: Pick<AgentMachinesShape, "thread">,
  record: RemoteAgentRecord,
  send: RemoteAgentQueuedSend,
) {
  let cursor: string | undefined;
  while (true) {
    const detail = Option.getOrNull(
      yield* machines.thread(record.machineId, record.threadId, 16, cursor, undefined, true),
    );
    if (!detail || detail.thread.projectId !== record.peerProjectId) return null;
    const { messages } = detail.thread;
    if (messages.some((message) => message.id === send.messageId)) return "arrived" as const;
    const next = detail.page?.hasMore ? detail.page.beforeCursor : undefined;
    // It can only follow the turn that was the latest when it was sent.
    if (
      !next ||
      next === cursor ||
      (send.baselineTurnId != null &&
        messages.some((message) => message.turnId === send.baselineTurnId))
    )
      return "absent" as const;
    cursor = next;
  }
});
