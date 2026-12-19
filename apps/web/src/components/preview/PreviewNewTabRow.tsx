import type { ReactNode } from "react";

import { cn } from "~/lib/utils";

/** Plain new tab row: icon, name on the left, address on the right. */
export function PreviewNewTabRow(props: {
  icon: ReactNode;
  name: string;
  detail?: string | undefined;
  onOpen: () => void;
  /** Overlay shown on hover in place of the detail (e.g. a remove button). */
  trailing?: ReactNode;
}) {
  return (
    <div className="group relative">
      <button
        type="button"
        onClick={props.onOpen}
        className="-mx-2 flex min-h-[34px] w-[calc(100%+1rem)] items-center gap-2.5 rounded-md px-2 text-left text-[13px] leading-5 text-foreground hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {props.icon}
        <span className="min-w-0 flex-1 truncate">{props.name}</span>
        {props.detail ? (
          <span
            className={cn(
              "shrink-0 whitespace-nowrap tabular-nums text-muted-foreground",
              props.trailing && "group-hover:invisible group-focus-within:invisible",
            )}
          >
            {props.detail}
          </span>
        ) : null}
      </button>
      {props.trailing}
    </div>
  );
}
