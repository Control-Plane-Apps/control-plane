import { memo } from "react";
import { cn } from "~/lib/utils";

/** Diff panel "+N −N" counts: addition then deletion, typographic minus, no padding grid. */
export const DiffCounts = memo(function DiffCounts(props: {
  additions: number;
  deletions: number;
  className?: string;
}) {
  return (
    <span
      role="group"
      aria-label={`${props.additions} additions, ${props.deletions} deletions`}
      className={cn("inline-flex items-center gap-2 tabular-nums", props.className)}
    >
      <span aria-hidden="true" className="text-diff-addition-text">
        +{props.additions}
      </span>
      <span aria-hidden="true" className="text-diff-deletion-text">
        {"\u2212"}
        {props.deletions}
      </span>
    </span>
  );
});
