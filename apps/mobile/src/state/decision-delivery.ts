import { parseStatusReply, type AssistantNeedsYouEntry } from "@t3tools/contracts";
import { scopedThreadKey } from "../lib/scopedEntities";
import type { threadOutboxManager } from "./thread-outbox";
import { Atom } from "effect/unstable/reactivity";
import { appAtomRegistry } from "./atom-registry";
import type { QueuedThreadMessage } from "./thread-outbox-model";

/** Only acknowledged answers leave the decision deck. Pending taps are gated
 * separately so the exact question and Other editor survive a failed send. */
export const sentNeedsYouKeysAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:assistant:sent-needs-you"),
);
export const pendingNeedsYouKeysAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:assistant:pending-needs-you"),
);

export function isDecisionPending(key: string) {
  return appAtomRegistry.get(pendingNeedsYouKeysAtom).has(key);
}

export function sentNeedsYouKey(item: AssistantNeedsYouEntry): string {
  return JSON.stringify([
    item.environmentId,
    item.projectId,
    item.coordinatorThreadId,
    item.status.id,
    item.status.decision.openedAt,
  ]);
}

export async function submitDecision(key: string, deliver: () => Promise<void>) {
  const pending = appAtomRegistry.get(pendingNeedsYouKeysAtom);
  if (pending.has(key) || appAtomRegistry.get(sentNeedsYouKeysAtom).has(key)) return false;
  appAtomRegistry.set(pendingNeedsYouKeysAtom, new Set([...pending, key]));
  try {
    await deliver();
    const sent = appAtomRegistry.get(sentNeedsYouKeysAtom);
    appAtomRegistry.set(sentNeedsYouKeysAtom, new Set([...sent, key]));
    return true;
  } finally {
    const remaining = new Set(appAtomRegistry.get(pendingNeedsYouKeysAtom));
    remaining.delete(key);
    appAtomRegistry.set(pendingNeedsYouKeysAtom, remaining);
  }
}

// A direct send from a previous app lifetime may still be queued even if
// this device now reaches the same coordinator through the Assistant.
export function deliverDecision(
  item: AssistantNeedsYouEntry,
  outbox: typeof threadOutboxManager,
  deliver: () => Promise<void>,
) {
  return submitDecision(sentNeedsYouKey(item), async () => {
    if (!(await outbox.load())) throw new Error("Could not check queued answers. Try again.");
    const queue =
      appAtomRegistry.get(outbox.queuedMessagesByThreadKeyAtom)[
        scopedThreadKey(item.environmentId, item.coordinatorThreadId)
      ] ?? [];
    const version = Date.parse(item.status.decision.openedAt);
    const queued = queue.some((message) => {
      // Older entries identify the owning Project only by its coordinator.
      if (message.decisionProjectId !== undefined && message.decisionProjectId !== item.projectId)
        return false;
      const reply = parseStatusReply(message.text);
      return reply?.statusId === item.status.id && reply.revision === version;
    });
    if (queued) throw new Error("An answer to this question is already queued.");
    await deliver();
  });
}

const waiting = new Map<string, { text: string; settle: (accepted: boolean) => void }>();
function deliveryId(message: QueuedThreadMessage) {
  return JSON.stringify([
    message.environmentId,
    message.threadId,
    message.messageId,
    message.commandId,
  ]);
}

// Register before enqueue publishes the message. The drain may already have
// completed by the time the local write promise resumes.
export async function enqueueDecision(
  message: QueuedThreadMessage,
  outbox: typeof threadOutboxManager,
) {
  const id = deliveryId(message);
  const outcome = new Promise<boolean>((settle) => waiting.set(id, { text: message.text, settle }));
  try {
    await outbox.enqueue(message);
    if (!(await outcome))
      throw new Error("The answer was not delivered. Check the coordinator draft before retrying.");
  } finally {
    waiting.delete(id);
  }
}

export function finishDecisionDelivery(message: QueuedThreadMessage, accepted: boolean) {
  if (!waiting.size) return;
  const id = deliveryId(message);
  const pendingDelivery = waiting.get(id);
  if (!pendingDelivery) return;
  pendingDelivery.settle(accepted && pendingDelivery.text === message.text);
  waiting.delete(id);
}
