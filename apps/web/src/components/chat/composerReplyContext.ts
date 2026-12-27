import { useQueuedMessageStore, type QueuedComposerMessage } from "../../queuedMessageStore";
import { readQuoteReplyDraft, useQuoteReplyStore, type QuoteReplyDraft } from "./quoteReplyStore";
import { useStatusReplyStore, type StatusReplyTag } from "../status/statusReplyStore";

/** Older clients persisted these separately. A new reply replaces either kind. */
export function setComposerReply(
  threadKey: string,
  reply: { kind: "status"; tag: StatusReplyTag } | { kind: "quote"; draft: QuoteReplyDraft },
) {
  if (reply.kind === "status") {
    useQuoteReplyStore.getState().clearDraft(threadKey);
    useStatusReplyStore.getState().setTag(threadKey, reply.tag);
  } else {
    useStatusReplyStore.getState().clearTag(threadKey);
    useQuoteReplyStore.getState().setDraft(threadKey, reply.draft);
  }
}

export function clearComposerReply(threadKey: string) {
  useQuoteReplyStore.getState().clearDraft(threadKey);
  useStatusReplyStore.getState().clearTag(threadKey);
}

// The queue owns the versioned prompt only after enqueue succeeds.
export function enqueueComposerReply(
  threadKey: string,
  message: Omit<QueuedComposerMessage, "id">,
  tag: StatusReplyTag | null,
  quote: QuoteReplyDraft | null,
) {
  let entry: QueuedComposerMessage;
  try {
    entry = useQueuedMessageStore.getState().enqueue(threadKey, message);
  } catch {
    return null;
  }
  if (
    (tag || quote) &&
    (useStatusReplyStore.getState().tagsByThreadKey[threadKey] ?? null) === tag &&
    (tag || readQuoteReplyDraft(threadKey) === quote)
  )
    clearComposerReply(threadKey);
  return entry;
}

// Sending can yield for attachment preparation. Only clear the reply the user submitted.
export function statusDraftReplaced(
  threadKey: string | null | undefined,
  tag: StatusReplyTag | null,
  submitted: string,
  current: string,
) {
  return (
    !!threadKey &&
    !!tag?.openedAt &&
    (useStatusReplyStore.getState().tagsByThreadKey[threadKey] !== tag || current !== submitted)
  );
}
