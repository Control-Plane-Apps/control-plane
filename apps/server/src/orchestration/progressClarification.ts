import { parseQuoteReply, pulseReplyId, type QuietThreadState } from "@t3tools/contracts";

export function isProgressQuestion(text: string) {
  return parseQuoteReply(text)?.messageId.startsWith("agent:pulse:") === true;
}

export function isProgressExchange(message: { role: string; id?: string; text: string }) {
  return message.role === "user"
    ? isProgressQuestion(message.text)
    : message.role === "assistant" && message.id?.startsWith("clarification:") === true;
}

// Use only the selected publication and the owner's current published facts.
// A shared provider session cannot distinguish a steering question from a grant.
export function publishedAnswer(state: QuietThreadState, text: string, threadId: string) {
  const reply = parseQuoteReply(text);
  if (!reply || !isProgressQuestion(text)) return undefined;
  const publication = [state, ...state.history].find((version) =>
    version.items.some(
      (item) =>
        item.id === "agent:pulse" &&
        reply.messageId === pulseReplyId(version.revision, item.updatedAt, threadId),
    ),
  );
  if (!publication) return undefined;
  const latest = state.items.find((item) => item.id === "agent:pulse");
  const details = publication.items.filter((item) => item.id !== "agent:pulse");
  const words = new Set(
    reply.body
      .slice(0, 512)
      .toLowerCase()
      .match(/[\p{L}\p{N}]{4,}/gu) ?? [],
  );
  const relevant = details.filter((item) =>
    [...words].some((word) =>
      [item.title, item.text, item.waitingOn].join(" ").toLowerCase().includes(word),
    ),
  );
  const facts = (relevant.length ? relevant : details)
    .slice(0, 4)
    .map((item) =>
      [item.title, item.text, item.waitingOn && `Waiting on ${item.waitingOn}`]
        .filter(Boolean)
        .join(". "),
    );
  if (latest && latest.text !== reply.text) facts.push(`Latest update. ${latest.text}`);
  if (/\b(how many|who|active|working)\b/i.test(reply.body))
    facts.push(`${state.activeCount} active ${state.activeCount === 1 ? "agent" : "agents"}.`);
  return facts.join("\n\n") || "The published update has no further detail. No action was taken.";
}
