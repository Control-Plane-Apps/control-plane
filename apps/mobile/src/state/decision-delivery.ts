import { parseStatusReply } from "@t3tools/contracts";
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
const pending = new Set<string>();

export async function submitDecision(key: string, deliver: () => Promise<void>) {
  if (pending.has(key) || appAtomRegistry.get(sentNeedsYouKeysAtom).has(key)) return false;
  pending.add(key);
  try {
    await deliver();
    const sent = appAtomRegistry.get(sentNeedsYouKeysAtom);
    appAtomRegistry.set(sentNeedsYouKeysAtom, new Set([...sent, key]));
    return true;
  } finally {
    pending.delete(key);
  }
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
  // A previous app lifetime may already have queued this version.
  if (!(await outbox.load())) throw new Error("Could not check queued answers. Try again.");
  const queue =
    appAtomRegistry.get(outbox.queuedMessagesByThreadKeyAtom)[
      scopedThreadKey(message.environmentId, message.threadId)
    ] ?? [];
  const target = parseStatusReply(message.text);
  if (
    target?.statusId &&
    target.revision !== undefined &&
    queue.some((existing) => {
      const queued = parseStatusReply(existing.text);
      return queued?.statusId === target.statusId && queued?.revision === target.revision;
    })
  )
    throw new Error("An answer to this question is already queued.");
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
