import { cn } from "~/lib/utils";

const statusClasses = {
  "Needs you": "bg-(--you-surface) text-(--you-text) font-semibold",
  Working: "bg-(--surface-2) font-medium",
  Failed: "bg-(--bad-surface) text-(--bad-text) font-medium",
  Queued: "bg-(--surface-2) text-(--text-2)",
};

export function StatusPill({ status }: { status: keyof typeof statusClasses }) {
  return (
    <span
      data-slot="status-pill"
      className={cn(
        "inline-flex items-center whitespace-nowrap rounded-(--r-btn) px-2 py-0.5 text-(length:--fs-status) leading-5",
        statusClasses[status],
      )}
    >
      <span
        className={
          status === "Working"
            ? "bg-[linear-gradient(90deg,var(--text-3)_0%,var(--text)_40%,var(--text-3)_80%)] bg-clip-text text-transparent forced-colors:text-[CanvasText]"
            : undefined
        }
      >
        {status}
      </span>
    </span>
  );
}
