import { NOTICE_EXCERPT_MAX_LENGTH } from "@t3tools/contracts";
import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";

function plainText(node: Nodes): string {
  switch (node.type) {
    case "text":
      return node.value.replace(/https?:\/\/[^\s]+/gi, "").replace(/~~(.+?)~~/g, "$1");
    case "code":
    case "inlineCode":
      return node.value;
    case "image":
    case "imageReference":
      return node.alt ?? "";
    case "break":
      return "\n";
    case "definition":
    case "footnoteDefinition":
    case "footnoteReference":
    case "yaml":
    case "html":
    case "thematicBreak":
      return "";
    case "listItem":
      return node.children
        .map(plainText)
        .join("\n")
        .replace(/^\[[ xX]\]\s+/, "");
    default:
      return node.children
        .map(plainText)
        .join(["root", "list", "blockquote"].includes(node.type) ? "\n" : "");
  }
}

// A greeting or standalone section label is rarely the substance of a notice.
const greeting =
  /^(?:hi|hey|hello|good morning|good afternoon|good evening)(?:[, ]+\p{L}[\p{L}'’-]*)?[!.:,\s]*$/iu;
const sectionLabel =
  /^(?:verdict|summary|result|results|update|status|answer|conclusion|findings|details|next steps)[:\s]*$/i;

function meaningfulText(markdown: string, sourceTruncated: boolean): string {
  const blocks = fromMarkdown(markdown).children;
  const lines: string[] = [];
  for (const block of blocks) {
    if (
      block.type === "heading" &&
      lines.length === 0 &&
      (block !== blocks.at(-1) || sourceTruncated)
    )
      continue;
    for (const raw of plainText(block).split("\n")) {
      const line = raw.trim();
      if (!line || (!lines.length && (greeting.test(line) || sectionLabel.test(line)))) continue;
      lines.push(line);
    }
  }
  return lines.join("\n");
}

export function noticeExcerpt(markdown: string, sourceTruncated = false): string {
  let text: string;
  try {
    text = meaningfulText(markdown, sourceTruncated);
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
