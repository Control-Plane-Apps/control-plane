import type { ComponentProps } from "react";
import { cn } from "~/lib/utils";

export function Panel({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      {...props}
      data-slot="panel"
      className={cn(
        "rounded-(--r-panel) bg-(--surface) [border:var(--panel-border)] shadow-(--panel-shadow)",
        className,
      )}
    />
  );
}

export const listRowClassName =
  "flex min-h-(--row-h) items-center gap-2.5 rounded-(--r-row) px-2.5 text-(length:--fs-row) leading-(--lh-row)";
