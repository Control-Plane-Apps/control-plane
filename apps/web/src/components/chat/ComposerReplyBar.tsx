import { ReplyIcon, XIcon } from "lucide-react";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { Button } from "../ui/button";

export function ComposerReplyBar(props: {
  label: string;
  asking?: boolean;
  drift?: "removed" | "changed" | null;
  onRemove: () => void;
}) {
  return (
    <div
      data-composer-reply-bar
      className="flex min-h-[calc(44px*var(--ui-scale))] w-full min-w-0 items-center gap-2 border-b border-(--border) py-1.5 ps-4 pe-2 text-[length:var(--fs-thread)]"
    >
      <ReplyIcon aria-hidden className="size-[15px] shrink-0 text-(--text-3)" />
      <Tooltip>
        <TooltipTrigger render={<span className="min-w-0 flex-1 truncate" />}>
          <span className="text-(--text-3)">{props.asking ? "Asking about " : "Replying to "}</span>
          <span className="font-medium text-(--text)">{props.label}</span>
          {props.drift && (
            <span className="text-(--text-3)">
              {props.drift === "removed" ? " · workstream removed" : " · question changed"}
            </span>
          )}
        </TooltipTrigger>
        <TooltipPopup>{props.label}</TooltipPopup>
      </Tooltip>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        className="size-[26px] shrink-0 text-(--text-3) hover:text-(--text)"
        aria-label={`${props.asking ? "Stop asking about" : "Stop replying to"} ${props.label}`}
        onClick={props.onRemove}
      >
        <XIcon className="size-3.5" />
      </Button>
    </div>
  );
}
