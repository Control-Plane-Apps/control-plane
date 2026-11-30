import { isStatusNeedingUser, sortProjectStatuses, type ProjectStatus } from "@t3tools/contracts";
import { ChevronDownIcon, ReplyIcon, XIcon } from "lucide-react";
import { useMemo, useState, type KeyboardEvent } from "react";

import { useQueuedMessages } from "../../queuedMessageStore";
import type { ComposerBannerStackItem } from "../chat/ComposerBannerStack";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import {
  formatDeadlineShort,
  isDeadlineOverdue,
  isRecommendationPending,
  orderByDeadline,
  recommendationButtonLabel,
  shortStatusTitle,
} from "./projectStatus.logic";
import { useMinuteNow } from "./ProjectStatusPanel";

/**
 * The amber bar above the coordinator's composer while workstreams wait on
 * the user: one line, "6 need you · <first title> +5", that opens a list of
 * every waiting question with its recommended answer and a Reply action. Open
 * status shows when the panel is closed. Null when nothing waits.
 */
export function useStatusComposerBanner(input: {
  readonly enabled: boolean;
  readonly threadKey: string | null;
  readonly statuses: ReadonlyArray<ProjectStatus>;
  readonly panelOpen: boolean;
  readonly onReply: (status: ProjectStatus) => void;
  readonly onGoWithRecommendation: (status: ProjectStatus) => void;
  /** "Go with recommendation" messages already in the thread, by question version. */
  readonly sentRecommendations: ReadonlySet<string>;
  readonly onOpenStatus: () => void;
}): ComposerBannerStackItem | null {
  const {
    enabled,
    threadKey,
    statuses,
    panelOpen,
    onReply,
    onGoWithRecommendation,
    sentRecommendations,
    onOpenStatus,
  } = input;
  // Held here, not in the bar: the composer remounts the banner when its editor
  // blurs, which a click on the bar does, and that must not close the list.
  const [openThreadKey, setOpenThreadKey] = useState<string | null>(null);
  const open = threadKey !== null && openThreadKey === threadKey;
  return useMemo(() => {
    if (!enabled || threadKey === null) return null;
    // Same rule as the header and sidebar counts: a question already answered waits on the coordinator.
    const waiting = orderByDeadline(sortProjectStatuses(statuses).filter(isStatusNeedingUser));
    if (waiting.length === 0) return null;
    return {
      id: `status-needs-you:${threadKey}`,
      variant: "warning",
      priority: "notice",
      icon: <span aria-hidden className="size-1.5 rounded-full bg-warning" />,
      title: (
        <StatusNeedsBar
          threadKey={threadKey}
          open={open}
          onOpenChange={(next) => setOpenThreadKey(next ? threadKey : null)}
          waiting={waiting}
          onReply={onReply}
          onGoWithRecommendation={onGoWithRecommendation}
          sentRecommendations={sentRecommendations}
        />
      ),
      ...(panelOpen
        ? {}
        : {
            actions: (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                className="text-warning-foreground"
                onClick={onOpenStatus}
              >
                Open status
              </Button>
            ),
          }),
    } satisfies ComposerBannerStackItem;
  }, [
    enabled,
    onGoWithRecommendation,
    onOpenStatus,
    onReply,
    open,
    panelOpen,
    sentRecommendations,
    statuses,
    threadKey,
  ]);
}

/** Arrow keys move between the list's buttons, as Tab does. */
function moveFocusInList(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  const buttons = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"),
  );
  if (buttons.length === 0) return;
  event.preventDefault();
  const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
  const step = event.key === "ArrowDown" ? 1 : -1;
  const next = index === -1 ? 0 : (index + step + buttons.length) % buttons.length;
  buttons[next]?.focus();
}

/** Owns its minute tick and queue read, so a moving deadline re-renders the bar, not the chat. */
function StatusNeedsBar(props: {
  readonly threadKey: string;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly waiting: ReadonlyArray<ProjectStatus>;
  readonly onReply: (status: ProjectStatus) => void;
  readonly onGoWithRecommendation: (status: ProjectStatus) => void;
  readonly sentRecommendations: ReadonlySet<string>;
}) {
  const { open, onOpenChange, waiting, onReply, onGoWithRecommendation } = props;
  const now = useMinuteNow(waiting.some((status) => status.decision?.deadline !== undefined));
  const queue = useQueuedMessages(props.threadKey);
  const first = waiting[0]!;
  const rest = waiting.length - 1;
  const countLabel = `${waiting.length} need${waiting.length === 1 ? "s" : ""} you`;
  return (
    <Popover open={open} onOpenChange={(next) => onOpenChange(next)}>
      <PopoverTrigger
        // Keep the composer's focus on press, like its own controls, so the
        // click lands on this trigger instead of a remounted one.
        onPointerDown={(event) => event.preventDefault()}
        className="flex h-6 min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-md text-start outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label={`${countLabel}: ${waiting.map((status) => status.title).join(", ")}. Show all`}
      >
        <span className="shrink-0 font-medium text-warning-foreground">{countLabel}</span>
        <span aria-hidden className="shrink-0 text-muted-foreground">
          ·
        </span>
        <span className="min-w-0 truncate">{shortStatusTitle(first.title)}</span>
        <DeadlineHint status={first} now={now} />
        {rest > 0 ? (
          <span className="shrink-0 text-muted-foreground tabular-nums">+{rest}</span>
        ) : null}
        <ChevronDownIcon
          aria-hidden
          className={`size-3.5 shrink-0 text-muted-foreground transition-transform ${open ? "rotate-180" : ""}`}
        />
      </PopoverTrigger>
      <PopoverPopup
        side="top"
        align="start"
        sideOffset={8}
        className="w-[min(28rem,calc(100vw-2rem))]"
        viewportClassName="max-h-[min(24rem,var(--available-height))] py-2 [--viewport-inline-padding:--spacing(0)]"
      >
        <ul
          aria-label="Questions waiting on you"
          className="flex flex-col"
          onKeyDown={moveFocusInList}
        >
          {waiting.map((status, index) => {
            const decision = status.decision;
            const sending =
              decision !== undefined &&
              isRecommendationPending({ status, queue, sentKeys: props.sentRecommendations });
            return (
              <li
                key={status.id}
                className={`flex flex-col gap-1.5 px-3 py-2.5 ${index > 0 ? "border-border border-t" : ""}`}
              >
                <div className="flex min-w-0 items-baseline gap-2">
                  <span className="min-w-0 font-medium text-sm [overflow-wrap:anywhere]">
                    {status.title}
                  </span>
                  <DeadlineHint status={status} now={now} />
                </div>
                {decision !== undefined ? (
                  <p className="line-clamp-3 text-muted-foreground text-xs">{decision.question}</p>
                ) : null}
                <div className="flex flex-wrap items-center gap-1.5">
                  {decision !== undefined ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      className="max-w-full border-warning/32 bg-warning/8 font-normal dark:bg-warning/16"
                      disabled={sending}
                      aria-label={`${recommendationButtonLabel(decision)}, the recommended answer to ${status.title}`}
                      onClick={() => onGoWithRecommendation(status)}
                    >
                      <span className="truncate">
                        {sending ? "Sending..." : recommendationButtonLabel(decision)}
                      </span>
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className="font-normal text-muted-foreground"
                    aria-label={`Reply to ${status.title}`}
                    onClick={() => {
                      onOpenChange(false);
                      onReply(status);
                    }}
                  >
                    <ReplyIcon aria-hidden className="size-3" />
                    Reply
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      </PopoverPopup>
    </Popover>
  );
}

function DeadlineHint(props: { readonly status: ProjectStatus; readonly now: number }) {
  const deadline = props.status.decision?.deadline;
  if (deadline === undefined) return null;
  const overdue = isDeadlineOverdue(deadline, props.now);
  return (
    <span
      className={`shrink-0 text-xs ${overdue ? "text-destructive-foreground" : "text-muted-foreground"}`}
    >
      {overdue ? "overdue" : `by ${formatDeadlineShort(deadline, props.now)}`}
    </span>
  );
}

/** The composer's "Re: <workstream>" tag. Removing it keeps the draft. */
export function StatusReplyChip(props: {
  readonly title: string;
  /** The workstream left the board, or its question changed, since this reply started. */
  readonly drift: "removed" | "changed" | null;
  readonly onRemove: () => void;
}) {
  return (
    <div className="mb-2 flex">
      <span className="inline-flex max-w-full items-center gap-1 rounded-md border border-warning/24 bg-warning/8 py-0.5 ps-2 pe-0.5 text-warning-foreground text-xs dark:bg-warning/16">
        <span className="min-w-0 truncate">Re: {props.title}</span>
        {props.drift !== null ? (
          <span className="shrink-0 text-muted-foreground">
            {props.drift === "removed" ? "· workstream removed" : "· question changed"}
          </span>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="size-5 text-warning-foreground hover:bg-warning/16"
          aria-label={`Stop replying to ${props.title}`}
          onClick={props.onRemove}
        >
          <XIcon className="size-3" />
        </Button>
      </span>
    </div>
  );
}
