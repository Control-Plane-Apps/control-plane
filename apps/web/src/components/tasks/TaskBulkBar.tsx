import { XIcon } from "lucide-react";
import type { ComponentProps } from "react";

import { Button, buttonVariants } from "../ui/button";
import { Kbd } from "../ui/kbd";
import { AssistantMark } from "../assistant/AssistantMark";
import { cn } from "../../lib/utils";
import { TaskMoveMenu } from "./TaskMenus";

// Match the label at both Button breakpoints, including inside the narrow Assistant rail.
const actionText = "text-[0.8125rem] sm:text-[0.8125rem]";
const ghostAction = cn(buttonVariants({ variant: "ghost", size: "compact" }), actionText);

/**
 * Floating action bar for a multi-task selection. It is an overlay pinned to the bottom of the
 * Tasks pane (the parent supplies `relative`), so it never reflows the list.
 */
export function TaskBulkBar(props: {
  readonly count: number;
  readonly moveProps: Omit<ComponentProps<typeof TaskMoveMenu>, "children" | "className">;
  /** Omit where the Assistant is already the audience (its own rail). */
  readonly onHandToAssistant?: (() => void) | undefined;
  readonly canHandToAssistant?: boolean | undefined;
  readonly onDelete: () => void;
  readonly onClear: () => void;
  /** Positioning of the wrapper; the default overlays the bottom of a `relative` pane. */
  readonly className?: string | undefined;
  /** Drops the Esc hint where the pane is too narrow for it. */
  readonly hideEscHint?: boolean | undefined;
}) {
  return (
    <div
      className={cn(
        "pointer-events-none absolute inset-x-0 bottom-4 z-10 flex justify-center px-4",
        props.className,
      )}
    >
      <div
        role="toolbar"
        aria-label="Selected task actions"
        className="pointer-events-auto flex max-w-full flex-wrap items-center justify-center gap-1 rounded-(--r-panel) bg-(--surface) p-1.5 text-[0.8125rem] text-foreground shadow-(--shadow-pop)"
      >
        <span className="px-2 text-(--text-2) tabular-nums">{props.count} selected</span>
        <span aria-hidden className="mx-0.5 h-4 w-px bg-border" />
        <TaskMoveMenu {...props.moveProps} className={ghostAction}>
          Move
        </TaskMoveMenu>
        {props.onHandToAssistant ? (
          <Button
            variant="ghost"
            size="compact"
            className={actionText}
            disabled={props.canHandToAssistant === false}
            onClick={props.onHandToAssistant}
          >
            <AssistantMark className="size-3.5 shrink-0" />
            Hand to Assistant
          </Button>
        ) : null}
        <Button
          variant="ghost"
          size="compact"
          className={cn(actionText, "text-destructive hover:text-destructive")}
          onClick={props.onDelete}
        >
          Delete {props.count}
        </Button>
        <span aria-hidden className="mx-0.5 h-4 w-px bg-border" />
        <Button
          variant="ghost-muted"
          size="icon-xs"
          aria-label="Clear selection"
          onClick={props.onClear}
        >
          <XIcon aria-hidden />
        </Button>
        {props.hideEscHint ? null : (
          <Kbd aria-hidden className="me-1">
            Esc
          </Kbd>
        )}
      </div>
    </div>
  );
}
