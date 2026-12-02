import { ReplyIcon } from "lucide-react";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export function StatusRowReply({ title, onReply }: { title: string; onReply: () => void }) {
  return (
    <div className="flex w-0 shrink-0 items-center overflow-hidden group-hover/row:w-auto group-focus-within/row:w-auto [@media(hover:none)]:w-auto">
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="text-(--text-3) hover:text-foreground"
              aria-label={`Reply to ${title}`}
              onClick={onReply}
            />
          }
        >
          <ReplyIcon />
        </TooltipTrigger>
        <TooltipPopup>Reply</TooltipPopup>
      </Tooltip>
    </div>
  );
}
