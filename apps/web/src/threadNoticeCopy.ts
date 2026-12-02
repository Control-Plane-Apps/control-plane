import { derivePendingRequests } from "@t3tools/client-runtime/pending-requests";
import {
  assistantThreadRole,
  type OrchestrationProjectShell,
  type OrchestrationThread,
  type OrchestrationThreadShell,
} from "@t3tools/contracts";
import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";

type NoticeEvent = "completion" | "approval" | "input" | "failed";
type NoticeDetail = Pick<OrchestrationThread, "messages" | "activities">;

const fallback = {
  completion: "New reply",
  approval: "Needs your approval",
  input: "Needs your answer",
  failed: "Thread failed",
} as const;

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

export function resolveThreadNoticeCopy(
  thread: Pick<OrchestrationThreadShell, "title" | "id" | "latestTurn">,
  project: Pick<OrchestrationProjectShell, "title" | "assistant"> | null | undefined,
  event: NoticeEvent,
  getDetail?: () => NoticeDetail | null,
) {
  const projectName = project?.title ?? "";
  if (assistantThreadRole(project, thread.id) !== "coordinator") {
    return { title: thread.title, fullText: thread.title, projectName };
  }

  const turn = thread.latestTurn;
  const detail = turn && event !== "failed" ? getDetail?.() : null;
  let source: string | undefined;
  if (detail && turn) {
    if (event === "completion" && turn.assistantMessageId) {
      source = detail.messages.find(
        (message) =>
          message.id === turn.assistantMessageId &&
          message.turnId === turn.turnId &&
          message.role === "assistant" &&
          !message.streaming,
      )?.text;
    } else if (event === "input" || event === "approval") {
      // Terminal activities can lack a turn id. Keep them when reducing pending
      // state, but only admit requests explicitly associated with this turn.
      const pending = derivePendingRequests(
        detail.activities.filter(
          (activity) => !activity.kind.endsWith(".requested") || activity.turnId === turn.turnId,
        ),
      );
      source =
        event === "approval"
          ? pending.approvals.at(-1)?.detail
          : pending.userInputs
              .at(-1)
              ?.questions.map(({ question }) => question)
              .join("\n");
    }
  }
  const lines = source
    ? plainText(fromMarkdown(source))
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
    : [];
  const first = lines[0] ?? fallback[event];
  return {
    title: lines.length > 1 ? first + "…" : first,
    fullText: lines.length ? lines.join("\n") : first,
    projectName,
  };
}
