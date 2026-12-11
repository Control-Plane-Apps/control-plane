import type { RecordInput } from "./ledgerWriter.ts";
import { type MemoryType, normalizeScope } from "./schema.ts";

// Fork-owned. Who decides whether a memory saves as current. Nick's own words
// (an explicit remember / from now on / always / don't ever, or a correction)
// save at once with no confirmation. Anything a model inferred goes to the
// inbox. The quote check stops a model from claiming words Nick never wrote:
// they must appear in a user message of the thread that is saving them.

export interface WriteRequest {
  readonly type: MemoryType;
  readonly title: string;
  readonly body: string;
  readonly scope?: string | undefined;
  readonly area?: string | undefined;
  readonly origin: "user" | "agent";
  readonly quote?: string | undefined;
  readonly design?: string | undefined;
  readonly supersedes?: ReadonlyArray<string> | undefined;
}

export interface WriteContext {
  readonly threadId: string;
  /** Slug of the thread's Project, for the default scope. */
  readonly projectSlug: string | null;
  /** Texts of the user messages in the thread. */
  readonly userMessages: ReadonlyArray<string>;
  /** "<thread title> (<model>)". */
  readonly recordedBy: string;
}

export interface WritePlan {
  readonly record: RecordInput;
  readonly note: string;
}

const MIN_QUOTE_CHARS = 6;
/** En and em dashes, spelled as escapes so the source holds neither. */
const DASHES = new RegExp("[\\u2013\\u2014]", "g");

function normalizeForMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(DASHES, "-")
    .replace(/\s+/g, " ")
    .trim();
}

export function quoteAppearsIn(quote: string, messages: ReadonlyArray<string>): boolean {
  const needle = normalizeForMatch(quote).replace(/^["']+|["'.]+$/g, "");
  if (needle.length < MIN_QUOTE_CHARS) return false;
  return messages.some((message) => normalizeForMatch(message).includes(needle));
}

export function resolveScope(
  request: Pick<WriteRequest, "scope" | "area">,
  projectSlug: string | null,
): string {
  if (request.scope) return normalizeScope(request.scope);
  if (!projectSlug) return request.area ? normalizeScope(`global/${request.area}`) : "global";
  return normalizeScope(
    request.area ? `projects/${projectSlug}/${request.area}` : `projects/${projectSlug}`,
  );
}

export function planWrite(request: WriteRequest, context: WriteContext): WritePlan {
  const scope = resolveScope(request, context.projectSlug);
  const quoteFound =
    request.origin === "user" &&
    request.quote !== undefined &&
    quoteAppearsIn(request.quote, context.userMessages);
  const status: "current" | "proposed" = quoteFound ? "current" : "proposed";
  const source = quoteFound
    ? `thread ${context.threadId}, Nick, ${JSON.stringify(request.quote!.trim().slice(0, 300))}`
    : `thread ${context.threadId}, proposed by ${context.recordedBy}`;
  let note: string;
  if (status === "current") {
    note = "Saved as current. Every agent sees it from its next session.";
  } else if (request.origin === "user") {
    note = request.quote
      ? "Saved to the inbox, not as current: the quote was not found in a user message of this thread. Copy the user's words exactly to save it as current."
      : "Saved to the inbox, not as current: origin user needs the user's exact words in quote.";
  } else {
    note = "Saved to the inbox as a proposal. The user keeps or drops it.";
  }
  return {
    record: {
      scope,
      type: request.type,
      title: request.title,
      body: request.body,
      design: request.design,
      source,
      recordedBy: context.recordedBy,
      status,
      supersedes: request.supersedes,
    },
    note,
  };
}

/** The thread a memory was recorded or proposed in, from its source line. */
export function sourceThreadOf(source: string | undefined): string | null {
  const match = /^thread ([^,\s]+),/.exec(source?.trim() ?? "");
  return match?.[1] ?? null;
}

export interface DecisionContext {
  readonly threadId: string;
  readonly userMessages: ReadonlyArray<string>;
  /** "<thread title> (<model>)". */
  readonly recordedBy: string;
}

export type DecisionPlan =
  | { readonly ok: true; readonly decidedBy: string; readonly quote: string | undefined }
  | { readonly ok: false; readonly reason: string };

function nickQuote(context: DecisionContext, quote: string | undefined): string | undefined {
  if (!quote || !quoteAppearsIn(quote, context.userMessages)) return undefined;
  return `thread ${context.threadId}, Nick, ${JSON.stringify(quote.trim().slice(0, 300))}`;
}

/** An agent may keep a proposal only on Nick's own words from this thread. */
export function planAccept(quote: string | undefined, context: DecisionContext): DecisionPlan {
  const found = nickQuote(context, quote);
  if (!found) {
    return {
      ok: false,
      reason: quote
        ? "Not kept: the quote was not found in a user message of this thread. Copy the user's words exactly."
        : "Not kept: pass the user's exact words in quote. Only the user decides what becomes current.",
    };
  }
  return { ok: true, decidedBy: `${context.recordedBy} for Nick`, quote: found };
}

/**
 * An agent may drop a proposal on Nick's own words, or without them when it
 * proposed it in this same thread and names the current memory that is an
 * exact duplicate (the writer checks the duplicate inside its lock).
 */
export function planDrop(
  input: { readonly quote?: string | undefined; readonly duplicateOf?: string | undefined },
  proposal: { readonly source?: string | undefined },
  context: DecisionContext,
): DecisionPlan & { readonly requireExactDuplicate?: boolean } {
  const found = nickQuote(context, input.quote);
  if (found) return { ok: true, decidedBy: `${context.recordedBy} for Nick`, quote: found };
  if (input.quote) {
    return {
      ok: false,
      reason:
        "Not dropped: the quote was not found in a user message of this thread. Copy the user's words exactly.",
    };
  }
  if (!input.duplicateOf) {
    return {
      ok: false,
      reason:
        "Not dropped: pass the user's exact words in quote, or duplicate_of naming the current memory this proposal duplicates.",
    };
  }
  if (sourceThreadOf(proposal.source) !== context.threadId) {
    return {
      ok: false,
      reason:
        "Not dropped: only the thread that proposed it can drop a duplicate without the user's words. Ask the user, or pass their words in quote.",
    };
  }
  return {
    ok: true,
    decidedBy: `${context.recordedBy}, its proposer`,
    quote: undefined,
    requireExactDuplicate: true,
  };
}
