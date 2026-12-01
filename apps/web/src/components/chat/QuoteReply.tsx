import { ReplyIcon } from "lucide-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

/** Hover action on a message: starts a quote reply in the composer. */
export const ReplyToMessageButton = memo(function ReplyToMessageButton(props: {
  readonly onReply: () => void;
  readonly shortcutLabel?: string | null;
  readonly className?: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-label="Reply to this message"
            data-quote-reply-button
            className={cn("text-muted-foreground hover:text-foreground", props.className)}
            onClick={(event) => {
              event.stopPropagation();
              props.onReply();
            }}
            onKeyDown={(event) => event.stopPropagation()}
          />
        }
      >
        <ReplyIcon className="size-3" />
      </TooltipTrigger>
      <TooltipPopup>
        <p>
          Reply
          {props.shortcutLabel ? (
            <span className="ms-1.5 text-muted-foreground">{props.shortcutLabel}</span>
          ) : null}
        </p>
      </TooltipPopup>
    </Tooltip>
  );
});
