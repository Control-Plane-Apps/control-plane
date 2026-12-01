import { useRef, useState, type ReactNode } from "react";
import { BellIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { ChatHeaderOverflowMenu } from "../chat/ChatHeaderOverflowMenu";
import { MenuItem } from "../ui/menu";
import { Popover, PopoverPopup, PopoverTitle } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { AssistantMark } from "./AssistantMark";

// Fork-owned. Assistant identity and Pings, Memory and Schedules actions.

export interface AssistantHeaderProps {
  /** What this thread is. Shown as a tooltip on the title, not as a second line. */
  readonly description: string;
  readonly inboxCount: number;
  readonly inbox: ReactNode;
  readonly onInboxOpenChange: (open: boolean) => void;
  readonly onOpenMemory: () => void;
  /** Opens the Assistant's Schedules panel; absent when its server has no schedules. */
  readonly onOpenSchedules?: (() => void) | undefined;
  /**
   * The app's panel toggles sit fixed over the header's right edge while the
   * right panel is closed, so the header leaves room for them (as ChatHeader does).
   */
  readonly rightPanelOpen: boolean;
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
        props.rightPanelOpen ? "pr-0" : "pr-20 sm:pr-16",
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
      <div className="flex shrink-0 items-center gap-2">
        <ChatHeaderOverflowMenu
          triggerRef={triggerRef}
          onOpenMemory={props.onOpenMemory}
          onOpenSchedules={props.onOpenSchedules}
        >
          <MenuItem onClick={() => changeInboxOpen(true)}>
            <BellIcon aria-hidden /> Pings
            {props.inboxCount > 0 ? (
              <span
                data-testid="assistant-inbox-badge"
                aria-label={`${props.inboxCount} unread ${props.inboxCount === 1 ? "ping" : "pings"}`}
                className="ml-auto inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-(--you-surface) px-1 text-[0.625rem] font-semibold text-(--you-text) tabular-nums"
              >
                {props.inboxCount > 9 ? "9+" : props.inboxCount}
              </span>
            ) : null}
          </MenuItem>
        </ChatHeaderOverflowMenu>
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
