import { RefreshIcon as RefreshGlyph } from "~/icons";

import { cn } from "~/lib/utils";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";

/** The design Refresh glyph; spins in place while its owning action runs. */
export function RefreshIcon({
  refreshing = false,
  className,
  ...props
}: React.ComponentPropsWithoutRef<typeof RefreshGlyph> & { refreshing?: boolean }) {
  return (
    <RefreshGlyph
      aria-hidden
      ref={refreshing ? observeVisibleAnimation : undefined}
      className={cn(refreshing && "motion-safe:visible-animate-spin", className)}
      {...props}
    />
  );
}
