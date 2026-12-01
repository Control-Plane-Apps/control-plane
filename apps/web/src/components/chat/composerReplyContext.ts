import { useQuoteReplyStore, type QuoteReplyDraft } from "./quoteReplyStore";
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
