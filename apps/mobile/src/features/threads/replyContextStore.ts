import { isPulseReply } from "@cp/client-runtime/state/coordinatorPulse";
import {
  getComposerDraftSnapshot,
  setProgressQuote,
  useComposerDraft,
} from "../../state/use-composer-drafts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/unstable/reactivity";
import { appAtomRegistry } from "../../state/atom-registry";
import type { StatusReplyTag } from "../status/projectStatus.logic";
import type { QuoteReplyDraft } from "./quoteReply.logic";

export type ReplyContext =
  | { readonly kind: "status"; readonly tag: StatusReplyTag }
  | { readonly kind: "quote"; readonly quote: QuoteReplyDraft };

const contexts = Atom.make<Readonly<Record<string, ReplyContext>>>({}).pipe(Atom.keepAlive);

function setReplyContext(key: string, context: ReplyContext) {
  setProgressQuote(key, undefined);
  appAtomRegistry.set(contexts, { ...appAtomRegistry.get(contexts), [key]: context });
}

export function setStatusReplyTag(key: string, tag: StatusReplyTag) {
  setReplyContext(key, { kind: "status", tag });
}

// A task or notification can open another line over an existing composer.
export function setStatusAskIfEmpty(key: string, tag: StatusReplyTag) {
  const draft = getComposerDraftSnapshot(key);
  if (
    draft.text.trim() ||
    draft.attachments.length ||
    draft.context?.records.length ||
    readReplyContext(key)
  )
    return;
  setStatusReplyTag(key, tag);
}

export function setQuoteReply(key: string, quote: QuoteReplyDraft) {
  if (isPulseReply(quote)) {
    clearReplyContext(key);
    setProgressQuote(key, quote);
    return;
  }
  setReplyContext(key, { kind: "quote", quote });
}

export function clearReplyContext(key: string) {
  setProgressQuote(key, undefined);
  const current = appAtomRegistry.get(contexts);
  if (!(key in current)) return;
  const { [key]: _removed, ...rest } = current;
  appAtomRegistry.set(contexts, rest);
}

export function readReplyContext(key: string) {
  const quote = getComposerDraftSnapshot(key).progressQuote;
  return appAtomRegistry.get(contexts)[key] ?? (quote ? { kind: "quote" as const, quote } : null);
}

export function useReplyContext(key: string) {
  const quote = useComposerDraft(key).progressQuote;
  return useAtomValue(contexts)[key] ?? (quote ? { kind: "quote" as const, quote } : null);
}
