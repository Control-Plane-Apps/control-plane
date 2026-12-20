import { derivePendingRequests } from "@t3tools/client-runtime/pending-requests";
import {
  assistantThreadRole,
  type OrchestrationProjectShell,
  type OrchestrationThread,
  type OrchestrationThreadShell,
} from "@t3tools/contracts";
import { quietPreview } from "./components/quiet/quietThread.logic";
import { noticeExcerpt } from "@t3tools/shared/noticeExcerpt";

type NoticeEvent = "completion" | "approval" | "input" | "failed";
type NoticeDetail = Pick<OrchestrationThread, "messages" | "activities">;

const fallback = {
  completion: "New reply",
  approval: "Needs your approval",
  input: "Needs your answer",
  failed: "Thread failed",
} as const;

export function resolveThreadNoticeCopy(
  thread: Pick<
    OrchestrationThreadShell,
    "title" | "id" | "latestTurn" | "noticePreview" | "quietThread"
  >,
  project: Pick<OrchestrationProjectShell, "title" | "assistant"> | null | undefined,
  event: NoticeEvent,
  getDetail?: () => NoticeDetail | null,
) {
  const projectName = project?.title ?? "";
  if (assistantThreadRole(project, thread.id) !== "coordinator") {
    return { title: thread.title, fullText: thread.title, projectName };
  }

  const turn = thread.latestTurn;
  if (event === "completion" && thread.quietThread && turn?.quiet) {
    return {
      ...noticeLines(
        quietPreview(thread.quietThread, project?.assistant?.scope === "global") ??
          "Coordinating work",
      ),
      projectName,
    };
  }
  const preview = thread.noticePreview;
  if (preview && preview.turnId === turn?.turnId && preview.kind === event) {
    return { ...noticeLines(preview.text), projectName };
  }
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
  const text = source && noticeExcerpt(source);
  return { ...noticeLines(text || fallback[event]), projectName };
}

function noticeLines(fullText: string) {
  const end = fullText.indexOf("\n");
  const line = end < 0 ? fullText : fullText.slice(0, end);
  return { title: line.replace(/(?<=[^.])\.$/, ""), fullText };
}
