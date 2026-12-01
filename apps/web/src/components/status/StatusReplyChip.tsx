import { XIcon } from "lucide-react";

import { Button } from "../ui/button";

/** The composer's "Re: <workstream>" tag. Removing it keeps the draft. */
export function StatusReplyChip(props: {
  readonly title: string;
  /** The workstream left the board, or its question changed, since this reply started. */
  readonly drift: "removed" | "changed" | null;
  readonly onRemove: () => void;
}) {
  return (
    <div className="mb-2 flex">
      <span className="inline-flex max-w-full items-center gap-1 rounded-md border border-(--border) bg-(--you-surface) py-0.5 ps-2 pe-0.5 text-(--you-text) text-xs">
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
          className="size-5 text-(--you-text) hover:bg-(--hover)"
          aria-label={`Stop replying to ${props.title}`}
          onClick={props.onRemove}
        >
          <XIcon className="size-3" />
        </Button>
      </span>
    </div>
  );
}
