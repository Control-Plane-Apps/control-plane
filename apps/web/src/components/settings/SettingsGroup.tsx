import type { ComponentProps } from "react";

import { cn } from "../../lib/utils";

/**
 * Settings rows sit directly on the page (Settings-*.dc.html): no card, a
 * hairline under every row, and with `topRule` one above the first row for a
 * section without a visible heading. `plain` keeps free-form content without
 * dividers.
 */
export function SettingsGroup({
  variant = "grouped",
  divided = true,
  topRule = false,
  className,
  ...props
}: ComponentProps<"div"> & {
  variant?: "grouped" | "plain";
  divided?: boolean;
  topRule?: boolean;
}) {
  return (
    <div
      {...props}
      data-slot="settings-group"
      className={cn(
        "relative overflow-visible text-foreground",
        variant === "plain" && "space-y-1",
        variant === "grouped" && divided && "[&>*]:border-b [&>*]:border-settings-divider",
        topRule && "border-t border-settings-divider",
        className,
      )}
    />
  );
}
