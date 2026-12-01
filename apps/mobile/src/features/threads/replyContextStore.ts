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
  appAtomRegistry.set(contexts, { ...appAtomRegistry.get(contexts), [key]: context });
}

export function setStatusReplyTag(key: string, tag: StatusReplyTag) {
  setReplyContext(key, { kind: "status", tag });
}

export function setQuoteReply(key: string, quote: QuoteReplyDraft) {
  setReplyContext(key, { kind: "quote", quote });
}

export function clearReplyContext(key: string) {
  const current = appAtomRegistry.get(contexts);
  if (!(key in current)) return;
  const { [key]: _removed, ...rest } = current;
  appAtomRegistry.set(contexts, rest);
}

export function readReplyContext(key: string) {
  return appAtomRegistry.get(contexts)[key] ?? null;
}

export function useReplyContext(key: string) {
  return useAtomValue(contexts)[key] ?? null;
}
