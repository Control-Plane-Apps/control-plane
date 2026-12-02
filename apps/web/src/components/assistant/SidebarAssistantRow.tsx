import { assistantDecisionLabel } from "@t3tools/client-runtime/state/assistant-home";
import type { ReactNode } from "react";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { cn } from "~/lib/utils";
import { AssistantMark } from "./AssistantMark";
import { useOpenAssistant } from "./useAssistant";

import { useAssistantNeedsYouState } from "./useAssistantNeedsYou";

// Fork-owned. The sidebar's first row: the cross-Project Assistant, with how
// many Status questions wait on the user across every Project in its reach.

export function SidebarAssistantRow({
  isActive,
  hint,
}: {
  readonly isActive: boolean;
  /** The shortcut badge shown while the jump modifier is held. */
  readonly hint?: ReactNode;
}) {
  const { open, opening } = useOpenAssistant();
  const state = useAssistantNeedsYouState();
  const count = state.items.length;
  const incomplete =
    state.failed ||
    state.boards.some((board) => board.stale) ||
    state.machines.some(
      (machine) =>
        machine.state !== "online" && !state.liveEnvironmentIds.has(machine.environmentId),
    );
  const label = assistantDecisionLabel(count, incomplete);
  return (
    <li className="relative list-none" data-testid="sidebar-global-assistant">
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              aria-label={label}
              data-testid={incomplete ? "assistant-needs-you-stale" : undefined}
              aria-current={isActive ? "page" : undefined}
              aria-busy={opening}
              className={cn(
                "flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-[var(--r-row)] pl-2.5 pr-2 text-left workbench-sidebar-row-type leading-tight text-sidebar-foreground outline-none select-none focus-visible:ring-2 focus-visible:ring-ring",
                isActive ? "bg-sidebar-row-active" : "hover:bg-sidebar-row-hover",
              )}
              onClick={() => void open()}
            />
          }
        >
          <AssistantMark className="size-5" />
          <span className="min-w-0 flex-1 truncate font-medium">Assistant</span>
          {count > 0 ? (
            <span
              data-testid="assistant-decision-count"
              className="workbench-sidebar-row-count workbench-sidebar-assistant-count inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-0.5"
            >
              {count}
            </span>
          ) : null}
        </TooltipTrigger>
        <TooltipPopup side="right">{label}</TooltipPopup>
      </Tooltip>
      {hint}
    </li>
  );
}
