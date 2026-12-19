import { useRef, useState, type ReactNode } from "react";
import { BellIcon, ChevronUpIcon } from "~/icons";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { AssistantMark } from "./AssistantMark";

// Fork-owned. Assistant identity and Pings.

export interface AssistantHeaderProps {
  /** What this thread is. Shown as a tooltip on the title, not as a second line. */
  readonly description: string;
  readonly inboxCount: number;
  readonly inbox: ReactNode;
  readonly onInboxOpenChange: (open: boolean) => void;
  /**
   * The app's panel toggles sit fixed over the header's right edge while the
   * right panel is closed, so the header leaves room for them (as ChatHeader does).
   */
  readonly rightPanelOpen: boolean;
  /** Set while the Assistant home covers the Today conversation. */
  readonly onShowEarlier?: (() => void) | undefined;
}

export function AssistantHeader(props: AssistantHeaderProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [inboxOpen, setInboxOpen] = useState(false);
  function changeInboxOpen(open: boolean) {
    setInboxOpen(open);
    props.onInboxOpenChange(open);
  }

  return (
    <div
      className={cn(
        "flex min-w-0 flex-1 items-center gap-3",
        props.rightPanelOpen ? "pr-0" : "pr-10 sm:pr-8",
      )}
      data-testid="assistant-header"
    >
      <div className="flex min-w-0 flex-1 items-center">
        <Tooltip>
          <TooltipTrigger
            render={
              <div
                className="flex min-w-0 items-center gap-2"
                data-testid="assistant-header-title"
              />
            }
          >
            <AssistantMark className="size-[22px] shrink-0" />
            <span className="truncate text-(length:--fs-heading) leading-(--lh-heading) font-semibold text-foreground">
              Assistant
            </span>
          </TooltipTrigger>
          {props.description !== "" ? (
            <TooltipPopup side="bottom" align="start">
              {props.description}
            </TooltipPopup>
          ) : null}
        </Tooltip>
      </div>
      {props.onShowEarlier ? (
        <button
          type="button"
          // Centred on the header row; on a phone it sits just below the row so
          // it never covers the title.
          className="surface-card absolute top-1/2 left-1/2 flex h-8 -translate-x-1/2 -translate-y-1/2 cursor-pointer max-sm:top-full max-sm:z-10 max-sm:mt-1 max-sm:translate-y-0 items-center gap-1.5 rounded-pill ps-2.5 pe-3.5 text-(length:--fs-secondary) leading-(--lh-secondary) font-medium whitespace-nowrap text-(--text)"
          onClick={props.onShowEarlier}
        >
          <ChevronUpIcon aria-hidden className="size-3.5" />
          Show earlier chats
        </button>
      ) : null}
      <div className="flex shrink-0 items-center gap-2">
        <Button
          ref={triggerRef}
          variant="ghost"
          size="icon-sm"
          aria-label="Pings"
          aria-expanded={inboxOpen}
          className="workbench-header-icon relative"
          onClick={() => changeInboxOpen(!inboxOpen)}
        >
          <BellIcon aria-hidden />
          {props.inboxCount > 0 ? (
            <span
              data-testid="assistant-inbox-badge"
              aria-label={`${props.inboxCount} unread ${props.inboxCount === 1 ? "ping" : "pings"}`}
              className="absolute -right-1 -top-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-(--you-surface) px-1 text-[0.625rem] font-semibold text-(--you-text) tabular-nums"
            >
              {props.inboxCount > 9 ? "9+" : props.inboxCount}
            </span>
          ) : null}
        </Button>
        <Popover open={inboxOpen} onOpenChange={changeInboxOpen}>
          <PopoverPopup
            anchor={triggerRef}
            finalFocus={triggerRef}
            side="bottom"
            align="end"
            className="w-[min(420px,calc(100vw-24px))]"
            viewportClassName="p-0"
          >
            <PopoverTitle className="px-4 pt-4 text-sm font-semibold">Pings</PopoverTitle>
            {props.inbox}
          </PopoverPopup>
        </Popover>
      </div>
    </div>
  );
}
