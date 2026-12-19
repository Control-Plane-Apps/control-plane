import { cn } from "~/lib/utils";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import type { ChatConnectionNotice } from "../ChatView.logic";

/**
 * Loading-Flow's connection line, in the composer's placeholder slot as on
 * the phone. Reconnecting shimmers and an unreachable machine is plain text,
 * both retry on click; offline never offers a retry.
 */
export function ChatConnectionNoticeLine({
  notice,
  onRetry,
}: {
  notice: ChatConnectionNotice;
  onRetry: (() => void) | undefined;
}) {
  const textClassName = "min-w-0 truncate font-normal text-(--text-placeholder)";
  if (notice.kind !== "offline" && onRetry) {
    return (
      <button
        type="button"
        data-chat-connection-notice={notice.kind}
        aria-label={`${notice.kind === "reconnecting" ? `Reconnecting to ${notice.machine}` : notice.text}. Retry now`}
        onClick={onRetry}
        className="group/connection pointer-events-auto inline-flex min-w-0 max-w-full cursor-pointer rounded-sm text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span
          ref={notice.kind === "reconnecting" ? observeVisibleAnimation : undefined}
          className={cn(
            textClassName,
            notice.kind === "reconnecting"
              ? "text-shimmer"
              : "group-hover/connection:text-foreground",
          )}
        >
          {notice.text}
        </span>
      </button>
    );
  }
  return (
    <span role="status" data-chat-connection-notice={notice.kind} className={textClassName}>
      {notice.text}
    </span>
  );
}
