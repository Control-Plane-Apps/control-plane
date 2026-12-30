import type { Root, RootContent } from "mdast";
import type { Parser as UnifiedParser, Plugin } from "unified";

type Parser = UnifiedParser<Root>;

interface ParsedPrefix {
  /** Text that must be unchanged for the cache to hold. It can reach past `offset`. */
  source: string;
  offset: number;
  line: number;
  children: RootContent[];
}

function hasDefinitions(node: Root | RootContent): boolean {
  return (
    node.type === "definition" ||
    node.type === "footnoteDefinition" ||
    ("children" in node && node.children.some((child) => hasDefinitions(child)))
  );
}

function shiftPositions(node: Root | RootContent, offset: number, lines: number): void {
  if (node.position) {
    for (const point of [node.position.start, node.position.end]) {
      if (point.offset !== undefined) point.offset += offset;
      point.line += lines;
    }
  }
  if ("children" in node) {
    for (const child of node.children) shiftPositions(child, offset, lines);
  }
}

/** Parsed nodes are plain data, which this copies much faster than structuredClone. */
function cloneData<T>(value: T): T {
  if (Array.isArray(value)) return value.map(cloneData) as T;
  if (value === null || typeof value !== "object") return value;
  const copy: Record<string, unknown> = {};
  for (const key in value) copy[key] = cloneData(value[key]);
  return copy as T;
}

const lineStart = (source: string, offset: number) => source.lastIndexOf("\n", offset - 1) + 1;

/** micromark treats the line after indented code and a blank line as if it
 * interrupted a paragraph: `3) text` is a list there only when parsed alone.
 * Indented code directly after an empty list item is affected as well.
 */
function isIndentedCode(node: RootContent | undefined, source: string): boolean {
  if (node?.type !== "code") return false;
  const start = lineStart(source, node.position?.start.offset ?? 0);
  return !/^ {0,3}[`~]/.test(source.slice(start, start + 4));
}

/** Finds the last top-level block that starts after a blank line. The parser
 * itself decided that this line continues nothing above it, so no quote, HTML
 * block or fence is still open there and later text cannot change the blocks
 * before it. Only a list can still grow: `1` after a list is a paragraph until
 * the line becomes `1. next`, so there the line has to be complete. `checked`
 * is the end of the text this decision used, which includes that line.
 */
function findBoundary(root: Root, source: string, after: number) {
  for (let index = root.children.length - 1; index > 0; index--) {
    const start = root.children[index]?.position?.start;
    if (start?.offset === undefined) continue;
    const offset = lineStart(source, start.offset);
    if (offset <= after) return undefined;
    const previous = root.children[index - 1];
    const lineEnd = source.indexOf("\n", start.offset);
    if (
      (previous?.type !== "list" || lineEnd !== -1) &&
      /^ {0,3}[^ \t]/.test(source.slice(offset, offset + 4)) &&
      source.slice(offset, start.offset).trim() === "" &&
      /^[ \t]*$/.test(source.slice(lineStart(source, offset - 1), offset - 1)) &&
      !isIndentedCode(previous, source)
    ) {
      const checked = previous?.type === "list" ? lineEnd + 1 : offset;
      return { index, offset, checked, line: start.line };
    }
  }
  return undefined;
}

/** Keep the full document pipeline while avoiding parsing completed blocks on
 * every update. Definitions are document-wide, so they require a full parse.
 */
function createIncrementalMarkdownParser(parse: Parser): Parser {
  let cached: ParsedPrefix | undefined;

  return (source, file) => {
    // A streaming CR can become half of a CRLF. A BOM at the suffix boundary
    // would be stripped by a new parser although it is inside the full document.
    if (source.includes("\r") || source.includes("\uFEFF")) return parse(source, file);

    const prefix = cached && source.startsWith(cached.source) ? cached : undefined;
    const root = parse(prefix ? source.slice(prefix.offset) : source, file);
    if (hasDefinitions(root)) {
      // Without a cache, later updates of this document parse it only once.
      cached = undefined;
      return prefix ? parse(source, file) : root;
    }
    if (prefix) {
      shiftPositions(root, prefix.offset, prefix.line - 1);
      if (root.position) root.position.start = { line: 1, column: 1, offset: 0 };
    }

    // A stray `[ ]` after an empty list item sets `checked` on the root, which
    // the cached blocks could not restore.
    const boundary =
      "checked" in root ? undefined : findBoundary(root, source, prefix?.offset ?? 0);
    const completed = boundary ? cloneData(root.children.slice(0, boundary.index)) : [];
    // Remark transforms mutate their input. The cache owns pristine nodes and
    // each render receives its own copy, including source positions.
    if (prefix) root.children = [...cloneData(prefix.children), ...root.children];
    if (boundary) {
      cached = {
        source: source.slice(0, boundary.checked),
        offset: boundary.offset,
        line: boundary.line,
        children: prefix ? [...prefix.children, ...completed] : completed,
      };
    }
    return root;
  };
}

/** One cache per streaming renderer. Extra syntax plugins must use the normal
 * parser because their document-wide dependencies are not known here.
 */
export function createIncrementalMarkdownPlugin(): Plugin<[], Root> {
  let parser: Parser | undefined;
  return function () {
    const original = this.parser;
    if (!original) return;
    parser ??= createIncrementalMarkdownParser((source, file) => original(source, file) as Root);
    const parseDocument = parser;
    // ReactMarkdown creates a processor per render. Its first parse is the
    // document; transforms can then parse synthetic recovery text on that same
    // processor. Those parses must not read or replace the document's cache.
    let documentParsed = false;
    this.parser = (source, file) => {
      if (documentParsed) return original(source, file);
      documentParsed = true;
      return parseDocument(source, file);
    };
  };
}
