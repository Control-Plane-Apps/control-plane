import { cn } from "~/lib/utils";

export const statusTextClasses = {
  "Needs you": "text-(--text) font-semibold",
  Working:
    "bg-[linear-gradient(90deg,var(--text-3)_0%,var(--text)_40%,var(--text-3)_80%)] bg-clip-text text-transparent forced-colors:text-[CanvasText] font-medium",
  Failed: "text-(--bad-text) font-medium",
  Queued: "text-(--text-2)",
};

export function StatusPill({ status }: { status: keyof typeof statusTextClasses }) {
  return (
    <span
      data-slot="status-pill"
      className={cn(
        "inline-flex items-center whitespace-nowrap text-(length:--fs-row) leading-5",
        statusTextClasses[status],
      )}
    >
      {status}
    </span>
  );
}
