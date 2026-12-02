import type { ReactNode } from "react";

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
  const needsYou = state.items.length + state.moves.length;
  const incomplete =
    state.failed ||
    state.boards.some((board) => board.stale) ||
    state.machines.some(
      (machine) =>
        machine.state !== "online" && !state.liveEnvironmentIds.has(machine.environmentId),
    );
  return (
    <li className="relative list-none" data-testid="sidebar-global-assistant">
      <button
        type="button"
        aria-current={isActive ? "page" : undefined}
        aria-busy={opening}
        className={cn(
          "flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-[var(--r-row)] pl-2.5 pr-2 text-left workbench-sidebar-row-type leading-tight text-sidebar-foreground outline-none select-none focus-visible:ring-2 focus-visible:ring-ring",
          isActive ? "bg-sidebar-row-active" : "hover:bg-sidebar-row-hover",
        )}
        onClick={() => void open()}
      >
        <AssistantMark className="size-5" />
        <span className="min-w-0 flex-1 truncate font-medium">Assistant</span>
        {incomplete && needsYou === 0 ? (
          <span
            role="img"
            aria-label="Question list may be stale or incomplete"
            data-testid="assistant-needs-you-stale"
            className="sr-only"
          >
            Question list may be stale or incomplete
          </span>
        ) : null}
        {needsYou > 0 ? (
          <span
            data-testid={incomplete ? "assistant-needs-you-stale" : undefined}
            className="workbench-sidebar-row-count workbench-sidebar-assistant-count inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1"
            style={{
              backgroundColor: state.items.length ? "var(--assistant-cheek)" : "var(--surface-3)",
              color: state.items.length ? "var(--assistant-feat)" : "var(--text-2)",
            }}
            aria-label={`${needsYou} ${state.moves.length ? (needsYou === 1 ? "item needs" : "items need") : needsYou === 1 ? "question needs" : "questions need"} you${incomplete ? ". Question list may be stale or incomplete" : ""}`}
          >
            {needsYou}
          </span>
        ) : null}
      </button>
      {hint}
    </li>
  );
}
