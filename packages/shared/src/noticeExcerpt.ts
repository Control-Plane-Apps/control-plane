import { NOTICE_EXCERPT_MAX_LENGTH } from "@t3tools/contracts";
import MarkdownIt from "markdown-it";
import type Token from "markdown-it/lib/token.mjs";

const parser = new MarkdownIt("commonmark");
const greeting =
  /^(?:hi|hey|hello|good morning|good afternoon|good evening)(?:[, ]+\p{L}[\p{L}'’-]*)?[!.:,\s]*$/iu;
const sectionLabel =
  /^(?:verdict|summary|result|results|update|status|answer|conclusion|findings|details|next steps)[:\s]*$/i;

function inlineText(tokens: readonly Token[]): string {
  let text = "";
  for (const token of tokens) {
    switch (token.type) {
      case "text":
      case "text_special":
        text += token.content.replace(/https?:\/\/[^\s]+/gi, "").replace(/~~(.+?)~~/g, "$1");
        break;
      case "code_inline":
        text += token.content;
        break;
      case "image":
        text += inlineText(token.children ?? []);
        break;
      case "hardbreak":
      case "softbreak":
        text += "\n";
        break;
    }
  }
  return text;
}

function meaningfulText(markdown: string, sourceTruncated: boolean, partial = false): string {
  const blocks: Token[] = [];
  const env = {};
  // Block parsing resolves reference definitions anywhere in the document.
  // Only parse inline Markdown for the blocks that contribute to the excerpt.
  parser.block.parse(
    markdown.replace(/\r\n?/g, "\n").replace(/\0/g, "\ufffd"),
    parser,
    env,
    blocks,
  );
  if (partial) {
    // Suffix lines can continue the last paragraph, list item, or code fence.
    // Discard its inline content until the full document is available.
    const last = blocks.findLastIndex(
      (token) => token.type === "inline" || token.type === "code_block" || token.type === "fence",
    );
    if (last >= 0) blocks.length = last;
  }
  let text = "";
  let inList = 0;
  for (const [index, block] of blocks.entries()) {
    if (block.type === "list_item_open") inList++;
    if (block.type === "list_item_close") inList--;
    let content: string;
    if (block.type === "inline") {
      if (
        !text &&
        blocks[index - 1]?.type === "heading_open" &&
        (sourceTruncated || index + 2 < blocks.length)
      )
        continue;
      const tokens: Token[] = [];
      parser.inline.parse(block.content, parser, env, tokens);
      content = inlineText(tokens);
      if (inList) content = content.replace(/^\[[ xX]\]\s+/, "");
    } else if (block.type === "code_block" || block.type === "fence") {
      content = block.content;
    } else {
      continue;
    }
    for (const raw of content.split("\n")) {
      const line = raw.trim();
      if (!line || (!text && (greeting.test(line) || sectionLabel.test(line)))) continue;
      text += (text ? "\n" : "") + line;
      if (text.length > NOTICE_EXCERPT_MAX_LENGTH) return text;
    }
  }
  return text;
}

export function noticeExcerpt(markdown: string, sourceTruncated = false): string {
  let text: string;
  try {
    // Most long reports fill the excerpt in the first few blocks. A reference
    // definition in the suffix can change earlier inline text, so parse the
    // whole document when it contains definitions.
    const window = NOTICE_EXCERPT_MAX_LENGTH * 3;
    const end =
      markdown.length > window * 2 && !markdown.includes("]:")
        ? markdown.lastIndexOf("\n", window)
        : -1;
    text = end > 0 ? meaningfulText(markdown.slice(0, end), true, true) : "";
    if (text.length <= NOTICE_EXCERPT_MAX_LENGTH) text = meaningfulText(markdown, sourceTruncated);
  } catch {
    // A malformed reply must not prevent the server from publishing the shell.
    return "";
  }
  if (!text || (!sourceTruncated && text.length <= NOTICE_EXCERPT_MAX_LENGTH)) return text;
  // Avoid splitting a surrogate pair at the wire limit.
  return (
    text
      .slice(0, NOTICE_EXCERPT_MAX_LENGTH - 1)
      .replace(/[\uD800-\uDBFF]$/, "")
      .trimEnd() + "…"
  );
}
