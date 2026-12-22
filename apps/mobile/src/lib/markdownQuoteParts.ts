import type { MarkdownNode } from "react-native-nitro-markdown/headless";

export interface MarkdownQuotePart {
  /** Byte offset in the source: a stable key while a message streams. */
  readonly start: number;
  readonly markdown: string;
  readonly nodes: ReadonlyArray<MarkdownNode>;
  /** Set when this part is one top-level quote. */
  readonly quote: MarkdownNode | null;
}

const QUOTE_LINE = /^ {0,3}>/m;
const REFERENCE_DEFINITION = /^ {0,3}\[[^\]]+\]:/m;
const BARE_FENCE = /^ {0,3}(?:```|~~~)/;
const NEWLINE = 10;

/** Cheap check that spares messages without a quote a second parse. */
export function mayContainMarkdownQuote(markdown: string): boolean {
  // Splitting a document with reference definitions would change the scope of its links.
  return QUOTE_LINE.test(markdown) && !REFERENCE_DEFINITION.test(markdown);
}

function lastTextEnd(node: MarkdownNode): number {
  // Container ends are unreliable (MD4C reports zero for quotes and lists), leaf ends are not.
  const children = node.children ?? [];
  return children.length > 0 ? Math.max(...children.map(lastTextEnd)) : (node.end ?? 0);
}

function lineStart(bytes: Uint8Array, offset: number): number {
  let start = offset;
  while (start > 0 && bytes[start - 1] !== NEWLINE) start -= 1;
  return start;
}

/** The offset just past the line holding `offset`, newline included. */
function nextLine(bytes: Uint8Array, offset: number): number {
  const newline = bytes.indexOf(NEWLINE, offset);
  return newline === -1 ? bytes.length : newline + 1;
}

function startsQuoteLine(bytes: Uint8Array, offset: number): boolean {
  let cursor = offset;
  while (cursor < offset + 3 && bytes[cursor] === 32) cursor += 1;
  return bytes[cursor] === 62;
}

/** Whether the line at `offset` holds text that `next`, the following block, does not start with. */
function leavesTextUnparsed(
  bytes: Uint8Array,
  offset: number,
  next: MarkdownNode | undefined,
): boolean {
  const line = new TextDecoder().decode(bytes.subarray(offset, nextLine(bytes, offset)));
  if (line.trim().length === 0) return false;
  return next?.beg === undefined || lineStart(bytes, next.beg) !== offset;
}

function endsInCode(node: MarkdownNode): boolean {
  const last = node.children?.at(-1);
  return node.type === "code_block" || (last !== undefined && endsInCode(last));
}

/**
 * Splits a message around its top-level quotes so each can carry its own button.
 * Returns null when there is nothing to split. Quotes inside a list or another
 * quote stay part of the block that holds them.
 */
export function splitMarkdownQuotes(
  markdown: string,
  document: MarkdownNode,
): ReadonlyArray<MarkdownQuotePart> | null {
  const blocks = document.children ?? [];
  if (!blocks.some((node) => node.type === "blockquote")) return null;

  // Parser offsets count UTF-8 bytes, not string indices.
  const bytes = new TextEncoder().encode(markdown);
  const decoder = new TextDecoder();
  const parts: MarkdownQuotePart[] = [];
  let cursor = 0;
  let pending: MarkdownNode[] = [];
  const flushPending = (end: number) => {
    if (pending.length > 0) {
      parts.push({
        start: cursor,
        markdown: decoder.decode(bytes.subarray(cursor, end)),
        nodes: pending,
        quote: null,
      });
    }
    pending = [];
  };

  for (const [index, node] of blocks.entries()) {
    if (node.type !== "blockquote") {
      pending.push(node);
      continue;
    }
    if (node.beg === undefined) return null;
    const start = lineStart(bytes, node.beg);
    if (start < cursor || !startsQuoteLine(bytes, start)) return null;
    flushPending(start);
    // The last text can sit on an unmarked continuation line. A code line's end
    // counts its newline, which already belongs to the following line.
    const textEnd = Math.max(node.beg, lastTextEnd(node));
    let end = nextLine(bytes, bytes[textEnd - 1] === NEWLINE ? textEnd - 1 : textEnd);
    while (end < bytes.length && startsQuoteLine(bytes, end)) end = nextLine(bytes, end);
    // MD4C lets an unmarked fence close code left open inside the quote. Whether it
    // closes or opens can't be told from the quote alone, so leave the message whole.
    if (endsInCode(node) && BARE_FENCE.test(decoder.decode(bytes.subarray(end, end + 8)))) {
      return null;
    }
    // Syntax with no text of its own, such as a link's closing part, can sit alone on an
    // unmarked line. Cutting there would break it.
    if (leavesTextUnparsed(bytes, end, blocks[index + 1])) return null;
    parts.push({
      start,
      markdown: decoder.decode(bytes.subarray(start, end)),
      nodes: [node],
      quote: node,
    });
    cursor = end;
  }
  flushPending(bytes.length);
  return parts;
}
