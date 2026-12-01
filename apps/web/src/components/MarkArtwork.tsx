import type { ReactNode } from "react";
import { cn } from "~/lib/utils";

export function MarkArtwork({
  children,
  className,
}: {
  children: ReactNode;
  className?: string | undefined;
}) {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={cn("block size-5 shrink-0 overflow-visible", className)}
    >
      <g filter="url(#cp-rough-s)" className="isolate">
        {children}
      </g>
    </svg>
  );
}
